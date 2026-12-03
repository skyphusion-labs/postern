"""Twisted IAccount for an authenticated postern-imap session.

One account == one Postern API token (the avatar the realm hands back after
login, #32). It exposes a fixed set of mailboxes over the one underlying store:

  INBOX    -> inbound mail with mailbox IS NULL (direction-default view)
  Sent     -> outbound mail with mailbox IS NULL; RFC 6154 \\Sent
  All      -> mailbox=all (union including placed folders); \\All
  Drafts   -> identity-owned /api/drafts; \\Drafts (#352 durable)
  Trash    -> mailbox=trash (soft-delete); \\Trash
  Junk     -> mailbox=junk; \\Junk
  Archive  -> mailbox=archive; \\Archive
  Notes    -> present-but-empty placeholder; NO special-use (bare flags)

The special-use attributes (RFC 6154) let a real mail client (Thunderbird) map
its Sent/Drafts/Trash/Junk/Archive folders onto ours automatically, instead of
erroring or trying to CREATE them.

Notes stays an empty placeholder (#218 Experiment A): SELECT reports READ-WRITE
so iOS can provision; APPEND/STORE stay refused. Drafts/Trash/Junk/Archive are
real durable views (#352): they hit the store, APPEND persists or refuses loudly
(never silent OK+drop), and COPY/MOVE to Trash is a soft placement.

INBOX/Sent/All keep messages.id as the IMAP UID under the config UIDVALIDITY
(no bump for durable-folder introduction). Trash/Junk/Archive/Drafts use
per-folder UIDs under stable folder UIDVALIDITY constants.

Per-account view scoping (#357, POSTERN_IMAP_VIEWER_MODE=per_account): the real
views become viewer-relative to the authenticated login's address V.

Role queues (#404): a viewer resolves to a SET of addresses -- V, plus every
role address V is a member of. Membership is single-sourced on the Worker
(POSTERN_VIEWER_ROLES) and READ from it since #438, never configured here. Each role publishes as
its OWN folder, Roles/<local part>, under a \\Noselect Roles parent; role mail is
never merged into INBOX, which stays personal. A role folder filters on the ROLE
address but keeps read state PER VIEWER (to=R with seenFor=V, and \\Seen STOREs
write for=V), so "Ada read it" never renders as "the queue is handled" -- that
workflow is deliberately not modeled yet, which is also why a role folder is read
plus \\Seen only (no delete, no flags, no APPEND, no COPY/MOVE).
"""

from __future__ import annotations

import logging
import re
from typing import Callable, Dict, List, Mapping, Optional, Tuple

from zope.interface import implementer

from twisted.mail import imap4

from .breaker import breaker_for
from .client import PosternAuthError, PosternClient, PosternError
from .config import ROLE_FOLDER_PREFIX, USER_TOKEN_MODES, Config, role_folder_name, SERVICE_TOKEN_MODES
from .mailbox import PosternMailbox
from .roles import viewer_roles
from .measure import Meter

_log = logging.getLogger(__name__)

_DURABLE_FOLDERS = ("archive", "trash", "junk", "drafts")

# Hard bounds on a LIST/LSUB mailbox pattern (CWE-1333, the class of
# CVE-2026-106454 / GHSA-8pqf-f4m5-798g).
#
# #761 replaced the glob-to-regex converter with a linear two-pointer
# matcher, which retires the backtracking class. The caps stay as defence
# in depth: a linear matcher does not need them for safety, but they
# remain a sane input bound on a protocol path, and the #759 tests keep
# them observable.
#
# _MAX_WILDCARDS = 4 is the #759 measurement against the old engine.
# The longest name this door can advertise is Roles/<local part>, and
# RFC 5321 bounds a local part at 64 octets, so ~70 characters; 4
# wildcards stayed under 0.07s even at DOUBLE that, and the namespace
# is one level deep (Roles/abuse), so no 5-wildcard pattern can match
# a name a 4-wildcard pattern does not. The linear matcher makes the
# cost argument historical; do not raise the cap without editing the
# pin in test_list_pattern_bounds.py.
#
# _MAX_PATTERN_LEN is fail-closed hygiene. The longest legitimate
# pattern is a full role folder name, ~70.
_MAX_PATTERN_LEN = 128
_MAX_WILDCARDS = 4


def _list_pattern_refusal(pattern: str) -> Optional[str]:
    """Why this LIST/LSUB pattern must not be matched, or None to allow it.

    Fails CLOSED: this returns a reason for anything it cannot vouch for, and
    the caller serves nothing for a refused pattern. Runs BEFORE
    ``_wildcard_match``, so a refused pattern never reaches the matcher.
    """
    if len(pattern) > _MAX_PATTERN_LEN:
        return "longer than %d characters" % _MAX_PATTERN_LEN
    wildcards = pattern.count("*") + pattern.count("%")
    if wildcards > _MAX_WILDCARDS:
        return "more than %d wildcards" % _MAX_WILDCARDS
    return None


def _imap_char_eq(left: str, right: str) -> bool:
    """Case-insensitive equality matching the previous ``re.I`` matcher.

    ASCII uses ``str.lower``. Non-ASCII uses one escaped character against
    ``re.I``, which has no quantifier and cannot backtrack; it is the same
    Unicode folding the #427 matcher applied to literals. ``str.lower``
    and ``str.casefold`` disagree with ``re.I`` on a handful of pairs
    (Turkish I, Greek final sigma), and a LIST verdict must not change
    on those names.
    """
    if left == right:
        return True
    if left.isascii() and right.isascii():
        return left.lower() == right.lower()
    return re.fullmatch(re.escape(left), right, re.I) is not None


def _is_hierarchy_delimiter(ch: str, delim: str) -> bool:
    """True when ``ch`` is the IMAP hierarchy delimiter.

    RFC 3501 6.3.8: ``%`` matches any characters except the hierarchy
    delimiter. The delimiter is a single character; this door advertises
    it through ``getPersonalNamespaces``. Comparison is case-insensitive
    to match the previous ``re.I`` matcher.
    """
    if not delim:
        return False
    if len(delim) == 1:
        return _imap_char_eq(ch, delim)
    return any(_imap_char_eq(ch, d) for d in delim)


def _wildcard_match(pattern: str, name: str, delim: str = "/") -> bool:
    """RFC 3501 6.3.8 mailbox pattern, linear time (#761).

    6.3.8 gives the pattern exactly TWO wildcards, and they are the only
    characters with meaning:

      ``*``  zero or more characters, INCLUDING the hierarchy delimiter
      ``%``  zero or more characters, EXCLUDING the hierarchy delimiter

    Every other character is LITERAL, and 6.3.8 matches the pattern against
    the WHOLE mailbox name.

    Two-pointer glob with a backtrack anchor per wildcard kind. ``*`` can
    consume any character (including the delimiter); ``%`` cannot. Expanding
    ``*`` resets the ``%`` anchor, because the star now owns that character
    and any later ``%`` restarts after it. Worst case O(len(pattern) *
    len(name)): each name index is consumed at most once per star/percent
    expansion, with no exponential backtracking.

    Case-insensitive: RFC 3501 5.1 makes INBOX case-insensitive, and the
    previous matcher used ``re.I`` for every name. Keeping that is a
    compatibility constraint, not a new choice.

    We do not use ``imap4.wildcardToRegexp`` and we no longer compile a
    glob to a regex. The #427 converter escaped every non-wildcard so
    ``IN.OX`` could not match INBOX, but it still handed the wildcards to
    a backtracking engine. This matcher keeps the literals literal and
    retires the engine.
    """
    i = 0
    j = 0
    star_i = -1
    star_j = -1
    pct_i = -1
    pct_j = -1
    plen = len(pattern)
    nlen = len(name)

    while j < nlen:
        if i < plen and pattern[i] == "*":
            star_i = i
            star_j = j
            pct_i = -1
            pct_j = -1
            i += 1
        elif i < plen and pattern[i] == "%":
            pct_i = i
            pct_j = j
            i += 1
        elif (
            i < plen
            and pattern[i] != "*"
            and pattern[i] != "%"
            and _imap_char_eq(pattern[i], name[j])
        ):
            i += 1
            j += 1
        # On this retry ``%`` absorbs name[pct_j], the first character the
        # anchor has not yet consumed. name[j] is where the match failed,
        # which may be a later literal. ``%/`` against ``/a/`` matches the
        # first ``/`` as the literal, then the retry must refuse to pull
        # that ``/`` into ``%``. A refused absorption falls through to the
        # ``*`` anchor, or fails (RFC 3501 6.3.8).
        elif pct_i != -1 and not _is_hierarchy_delimiter(name[pct_j], delim):
            pct_j += 1
            j = pct_j
            i = pct_i + 1
        elif star_i != -1:
            star_j += 1
            j = star_j
            i = star_i + 1
            pct_i = -1
            pct_j = -1
        else:
            return False

    while i < plen and (pattern[i] == "*" or pattern[i] == "%"):
        i += 1
    return i == plen


# A loose but sufficient shape check for "does this login look like a mail
# address" (#352 core unblocker: derive an IMAP-service identity from the
# authenticated login in estate mode, where there is no per_account viewer).
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


class _Folder:
    """Static description of one advertised mailbox."""

    __slots__ = (
        "direction",
        "special_use",
        "empty",
        "windowed",
        "writable_signal",
        "seen_writable",
        "delete_writable",
        "flags_writable",
        "mailbox",
        "viewer_to",
        "viewer_from",
        "viewer_seen",
        "role",
    )

    def __init__(
        self,
        direction: Optional[str],
        special_use: List[str],
        empty: bool,
        windowed: bool = False,
        writable_signal: bool = False,
        seen_writable: bool = False,
        delete_writable: bool = False,
        flags_writable: bool = False,
        mailbox: Optional[str] = None,
        viewer_to: bool = False,
        viewer_from: bool = False,
        viewer_seen: bool = False,
        role: Optional[str] = None,
    ) -> None:
        self.direction = direction
        self.special_use = special_use
        self.empty = empty
        self.windowed = windowed
        self.writable_signal = writable_signal
        self.seen_writable = seen_writable
        self.delete_writable = delete_writable
        # #352: persist \\Flagged / \\Answered via POST /api/messages/flags.
        self.flags_writable = flags_writable
        # Durable placement filter for list_messages mailbox= (#352).
        # "drafts" is special-cased in the mailbox (list_drafts, not messages list).
        self.mailbox = mailbox
        self.viewer_to = viewer_to
        self.viewer_from = viewer_from
        self.viewer_seen = viewer_seen
        # #404: the role ADDRESS this folder is the queue for (None for the fixed
        # personal set). Set = filter on to=<role>, key read state on the viewer.
        self.role = role


# name (as the client sees it) -> folder description.
_MAILBOXES: Dict[str, _Folder] = {
    "INBOX": _Folder(
        "inbound", [], False,
        windowed=True, seen_writable=True, delete_writable=True, flags_writable=True,
        viewer_to=True, viewer_seen=True,
    ),
    "Sent": _Folder(
        "outbound", ["\\Sent"], False,
        windowed=True, seen_writable=True, delete_writable=True, flags_writable=True,
        viewer_from=True,
    ),
    "All": _Folder(
        None, ["\\All"], False,
        seen_writable=True, delete_writable=True, flags_writable=True,
        mailbox="all", viewer_to=True, viewer_seen=True,
    ),
    "Drafts": _Folder(
        None, ["\\Drafts"], False,
        delete_writable=True, mailbox="drafts",
    ),
    # #352 review: Trash/Junk/Archive MUST scope to the viewer in per_account mode
    # (viewer_to + viewer_seen) exactly like INBOX/All -- these are DELIVERED-mail
    # placements, not sent copies, so they key off delivered-set membership (`to`),
    # never `from` (that stays Sent-only). Without this, user A could list/move/
    # EXPUNGE user B's trash: the placement filter (mailbox=trash) is estate-wide,
    # so the viewer boundary MUST be layered on top the same way INBOX/All are.
    "Trash": _Folder(
        None, ["\\Trash"], False,
        seen_writable=True, delete_writable=True, flags_writable=True,
        mailbox="trash", viewer_to=True, viewer_seen=True,
    ),
    "Junk": _Folder(
        None, ["\\Junk"], False,
        seen_writable=True, delete_writable=True, flags_writable=True,
        mailbox="junk", viewer_to=True, viewer_seen=True,
    ),
    "Archive": _Folder(
        None, ["\\Archive"], False,
        seen_writable=True, delete_writable=True, flags_writable=True,
        mailbox="archive", viewer_to=True, viewer_seen=True,
    ),
    # Notes stays a placeholder (#218 Experiment A). writable_signal only.
    "Notes": _Folder(None, [], True, writable_signal=True),
}


class RolesParentNode:
    """The \\Noselect parent of the role hierarchy (#404, RFC 3501 7.2.2).

    LIST is the only command that ever touches this object -- Twisted asks a listed
    mailbox for getFlags + getHierarchicalDelimiter and nothing else. SELECT of the
    parent goes through PosternAccount.select, which does not resolve the name and
    answers NO: exactly what \\Noselect means. It deliberately does NOT claim
    IMailbox, because there is no store behind it. Without this node a client whose
    discovery is LIST "%" (which does not cross the "/" delimiter) would see no
    Roles entry at all and could never reach the children.
    """

    def getFlags(self) -> List[str]:
        return ["\\Noselect", "\\HasChildren"]

    def getHierarchicalDelimiter(self) -> str:
        return "/"


def role_folders_for(
    viewer: Optional[str], viewer_roles: Mapping[str, tuple]
) -> Dict[str, _Folder]:
    """The role folders THIS viewer may see: {folder name: folder} (#404).

    Membership is checked against the viewer ADDRESS, so it composes with the 1:1
    POSTERN_IMAP_VIEWER_MAP by construction (login -> V resolves first). A viewer of
    None (estate mode, or per_account with an underivable login) yields NOTHING:
    membership is unanswerable without V, and the fail-closed answer is no folders,
    never a guess. Config order is preserved so LIST output is deterministic.
    """
    out: Dict[str, _Folder] = {}
    if not viewer or not viewer_roles:
        return out
    for role, members in viewer_roles.items():
        if viewer in members:
            out[role_folder_name(role)] = _Folder(
                "inbound",
                [],
                False,
                windowed=True,
                seen_writable=True,
                role=role,
            )
    return out


class ReadOnlyAccountError(imap4.MailboxException):
    """Raised for mutating account operations (the mailbox set is fixed in v1)."""


@implementer(imap4.IAccount, imap4.INamespacePresenter)
class PosternAccount:
    def __init__(
        self, cfg: Config, username: str, token: str, identity: Optional[str] = None
    ) -> None:
        self._cfg = cfg
        self._username = username
        self._token = token
        # token / fixed mode: the password IS the user's own token, and `identity` is what
        # the Worker binds that token to. The door acts as that token and no wider: the
        # IMAP username is free text and is never an identity, and no door-held service
        # token is ever paired with the user's.
        self._user_token_mode = cfg.auth_mode in USER_TOKEN_MODES
        # #1008: native door login. `token` is a short-lived DOOR CREDENTIAL, the Worker knows
        # whose it is, and `identity` is the address it returned. Every call presents that
        # credential; drafts and import use the bound routes; no service token exists.
        # #1008 part 5: in token / fixed mode a PERSONAL token (pst_, minted by a signed-in human)
        # is a human credential too. The Worker knows whose it is, so it takes the same bound
        # routes as a door credential: drafts and import without an asserted identity, EXPUNGE
        # and organize with its own caps, role queues from its own whoami. A static estate
        # token (anything else) keeps the user-token behaviour of part 3, unchanged.
        self._door = cfg.door_login or (cfg.auth_mode in USER_TOKEN_MODES and token.startswith("pst_"))
        # Set by the server after login (T8): called, from any thread, when the Worker says
        # this door credential is no longer valid.
        self.on_credential_lost: Optional[Callable[[], None]] = None
        self._identity = identity
        # A door credential is always one human: the viewer is the identity whatever the
        # configured viewer mode says, never derived from the login text.
        self._per_account = cfg.viewer_mode == "per_account" or self._door
        if self._per_account and (self._user_token_mode or self._door):
            # The Worker's answer for the presented token, or NONE: a token with no bound
            # identity gets no viewer, so LIST and SELECT answer as they do for an
            # underivable viewer. The IMAP username is free text and never a viewer here.
            self._viewer: Optional[str] = identity
        else:
            self._viewer = (
                derive_viewer(username, cfg.viewer_domain, cfg.viewer_map)
                if self._per_account
                else None
            )
        # #404: the viewer resolves to a SET -- V plus every role V belongs to. Empty in
        # estate mode and empty when the viewer is underivable, so the feature is
        # unreachable outside a per_account login that is truly a member.
        #
        # #438: that membership now comes FROM THE WORKER, so it is resolved lazily, on
        # the first LIST or SELECT, and never in this constructor. Two reasons, both
        # load-bearing. The constructor runs on the reactor thread (the realm builds the
        # avatar during login), while LIST and SELECT are the entry points Twisted runs
        # through the thread pool (threaded.ThreadedAccount), which is the only place a
        # blocking Worker call belongs since #416. And the synchronous account accessors
        # -- isSubscribed, appendability, _folder_for -- must stay pure: they read
        # whatever this has already resolved and never fetch. A client cannot name a role
        # folder it has not seen in a LIST, and a blind APPEND to one answers NO either
        # way, so nothing user-visible depends on resolving them any earlier.
        self._role_folders_cache: Optional[Dict[str, _Folder]] = None
        self._meter = Meter(cfg.measure)
        # #458: the Worker circuit breaker is SHARED per endpoint, process-wide, and
        # resolved once here. The account mints a fresh PosternClient per mailbox and
        # per session, so a breaker owned by a client would count consecutive failures
        # in isolation and never reach the threshold; the seam being watched is the
        # door -> Worker path, which is one fact for the whole process.
        self._breaker = breaker_for(cfg)
        # #352 core unblocker 4: durable-folder UIDVALIDITY is read through from
        # the worker's GET /api/folders (mailbox_uid_counter), not a client-side
        # hardcoded table. Cached per account/session (one login, one durable
        # UIDVALIDITY for its whole lifetime) so every SELECT/LIST after the first
        # does not pay a round trip; a fetch failure degrades to the config
        # default rather than failing every mailbox open.
        self._durable_uidvalidity_cache: Optional[Dict[str, int]] = None
        # #352 §2.4.1 draft autosave: draft ids already revised in place (PUT) this
        # session, so a later EXPUNGE of the stale pre-revision summary (held in a
        # DIFFERENT PosternMailbox instance -- APPEND always selects a fresh
        # throwaway mailbox, see server.do_APPEND) skips re-deleting the row the
        # revision just wrote. Shared across every Drafts mailbox instance this
        # account constructs, which is the only reason it lives here and not on
        # PosternMailbox itself.
        self._draft_revisions: set = set()

    def _client(self) -> PosternClient:
        if self._door:
            return PosternClient(
                self._cfg.api_url,
                self._token,
                timeout=self._cfg.api_timeout,
                meter=self._meter,
                breaker=self._breaker,
                bound=True,
                on_unauthorized=self._credential_lost,
            )
        return PosternClient(
            self._cfg.api_url,
            self._token,
            timeout=self._cfg.api_timeout,
            meter=self._meter,
            breaker=self._breaker,
        )

    @property
    def holds_revocable_credential(self) -> bool:
        """True when this login acts with a credential the Worker can end (a door
        credential or a personal token), so the connection has to keep checking it."""
        return self._door

    @property
    def credential_check_seconds(self) -> float:
        """How often an idle connection re-checks the credential (its own interval, not the
        mail poll's: POSTERN_IMAP_POLL_SECONDS=0 does not turn the revoke check off)."""
        return float(self._cfg.imap_credential_check_seconds or 0)

    def check_credential_live(self) -> None:
        """BLOCKING: ask the Worker whether this credential still stands (#1028).

        One cheap authed read (whoami). A 401 reaches on_credential_lost through the client,
        which ends the connection, and is then raised; any other failure is the caller's to
        log, never a reason to end the connection. Runs in the threadpool, never on the
        reactor. A no-op for a login that holds no revocable credential.
        """
        if self._door:
            self._client().whoami()

    def _credential_lost(self) -> None:
        hook = self.on_credential_lost
        if hook is not None:
            hook()

    def _delete_client(self) -> Optional[PosternClient]:
        if self._door:
            return self._client()  # the credential's own delete cap; the Worker keeps the trash rule
        if self._user_token_mode:
            return None  # hard delete (EXPUNGE) is not offered in token and fixed mode
        delete_token = self._cfg.service_delete_token
        if not delete_token:
            return None
        return PosternClient(
            self._cfg.api_url,
            delete_token,
            timeout=self._cfg.api_timeout,
            meter=self._meter,
            breaker=self._breaker,
        )

    def _imap_client(self) -> Optional[PosternClient]:
        """The least-privilege client for /api/imap/drafts* + /api/imap/import

        (#352 core unblocker 1): a SEPARATE token from read/delete, held only for
        those two write seams. None when POSTERN_API_TOKEN_IMAP is unset -- Drafts
        and the APPEND-import fallback then fail closed at the point of use
        (AppendRejectedError), never silently reusing a read-scoped token that
        would just 403 at the worker anyway.
        """
        if self._user_token_mode or self._door:
            return self._client()  # the user's own credential; the Worker decides its scope
        imap_token = self._cfg.service_imap_token
        if not imap_token:
            return None
        return PosternClient(
            self._cfg.api_url,
            imap_token,
            timeout=self._cfg.api_timeout,
            meter=self._meter,
            breaker=self._breaker,
        )

    def _organize_refusal(self) -> Optional[str]:
        """Why this door cannot perform an `organize` write, or None when it can (#686).

        POST /api/messages/{seen,flags,move} became `organize`-scoped in #685. An `imap`
        token carries that scope and a `read` token deliberately does not, so the answer
        turns on WHICH token the door would present.

        POSTERN_API_TOKEN_IMAP set: that is the credential, no refusal. This is the fix:
        the door picks the right token itself instead of the operator having to widen the
        door's primary read token.

        Unset, in `token` or `fixed` mode: the primary token is the END USER'S OWN
        credential (in token mode the IMAP password IS the Postern token), so it may well
        be a `both` or `imap` token that legitimately carries organize. Refusing here
        would break doors that work today, so these modes fall back to it and let the
        worker be the authority on that token's scope.

        Unset, in native/ldap/system: the primary token is the DOOR-held per-function
        service token, documented as the token the proxy READS the store with, and #685
        records that it is read-scoped in the common configuration. Presenting it can only
        earn a 403, so the write is refused HERE with a message naming the variable to
        set. That is louder and far more diagnosable than a worker 403 relayed through
        IMAP, and it is the one case where this door KNOWS the token is wrong.

        One line, no CR/LF: this text reaches an IMAP tagged NO (see
        tests/test_error_passthrough.py on why the wire shape matters).
        """
        if self._door or self._cfg.service_imap_token:
            return None
        if self._cfg.auth_mode not in SERVICE_TOKEN_MODES:
            return None
        return (
            f"read state, flags and placement need POSTERN_API_TOKEN_IMAP in "
            f"{self._cfg.auth_mode} auth mode: the service token this door reads with is "
            "read-scoped and the organize routes would refuse it; refusing here rather "
            "than sending a token that cannot carry the scope"
        )

    def _ensure_role_folders(self) -> Dict[str, _Folder]:
        """Resolve this session role folders, fetching the map at most once (#438).

        Called only from LIST and SELECT, both of which run in the thread pool. The map
        itself is cached process-wide with a TTL (roles.viewer_roles), so this is one
        Worker call per TTL for the whole door, not one per login; the SNAPSHOT is taken
        per session on purpose, so a queue cannot appear or vanish underneath a client
        mid-session. A fetch that fails yields no role folders and says so loudly: the
        fail-closed answer, unchanged from when the map was parsed at startup.
        """
        if self._role_folders_cache is None and self._user_token_mode and not self._door:
            # Role queues are not served in token and fixed mode: the membership read needs
            # the imap-scoped service token, and a process-wide cache filled with one
            # session's token must never serve another session. No fetch, no folders.
            self._role_folders_cache = {}
        if self._role_folders_cache is None and self._door:
            self._role_folders_cache = self._door_role_folders()
        if self._role_folders_cache is None:
            self._role_folders_cache = role_folders_for(
                self._viewer if self._per_account else None,
                viewer_roles(self._cfg, self._imap_client()),
            )
        return self._role_folders_cache

    def _door_role_folders(self) -> Dict[str, _Folder]:
        """Role queues for a door credential: the Worker's own answer for THIS credential.

        GET /api/whoami lists the queues the credential's address belongs to (roleQueues),
        read with the credential itself, so nothing is held door-side and nothing is shared
        between sessions. A failure yields no queues, loudly (fail closed, as roles.py does).
        """
        if self._viewer is None:
            return {}
        try:
            queues = self._client().whoami().get("roleQueues")
        except PosternAuthError:
            raise
        except PosternError as exc:
            _log.warning("postern-imap: role queues unavailable for a door login: %s", exc)
            return {}
        if not isinstance(queues, list):
            return {}
        members = {q: (self._viewer,) for q in queues if isinstance(q, str) and q}
        return role_folders_for(self._viewer, members)

    @property
    def _role_folders(self) -> Dict[str, _Folder]:
        """The role folders ALREADY resolved for this session; never a fetch.

        Every synchronous, non-pooled caller reads through here (see _ensure_role_folders
        for why that matters), so an unresolved session answers exactly as a login with
        no queues does: nothing.
        """
        return self._role_folders_cache or {}

    def _imap_identity(self) -> Optional[str]:
        """The identity asserted on IMAP-service calls (drafts / import, #352).

        per_account mode: the derived viewer address IS the identity -- it is
        already a real mail address on the configured domain. estate mode has no
        viewer concept, so this falls back to the login itself ONLY when it looks
        like a mail address (the common case: `POSTERN_IMAP_USERNAME` /
        token-mode username set to the mailbox address); otherwise None, and
        Drafts/import fail closed with an honest error rather than guessing.
        """
        if self._user_token_mode or self._door:
            # Whoever the Worker says the presented token is; None (so Drafts and APPEND
            # refuse) for a token with no bound identity. Never the login text.
            return self._identity
        if self._viewer is not None:
            return self._viewer
        candidate = (self._username or "").strip().lower()
        return candidate if _EMAIL_RE.match(candidate) else None

    def _durable_uidvalidity(self) -> Dict[str, int]:
        if self._durable_uidvalidity_cache is None:
            cache: Dict[str, int] = {}
            try:
                for f in self._client().get_folders():
                    if f.id in _DURABLE_FOLDERS and f.uid_validity:
                        cache[f.id] = f.uid_validity
            except PosternError:
                pass  # degrade to the config default below; never fail SELECT/LIST.
            self._durable_uidvalidity_cache = cache
        return self._durable_uidvalidity_cache

    def _mailbox(self, folder: _Folder, *, list_view: bool) -> PosternMailbox:
        delete_enabled = (
            folder.delete_writable
            and (self._door or (not self._user_token_mode and self._cfg.service_delete_token is not None))
        )
        # Built once and handed to both the IMAP-service seam (drafts/import) and the
        # organize seam (seen/flags/move): one token, one breaker, one object.
        imap_client = self._imap_client()
        scoped = self._per_account and self._viewer is not None
        to: Optional[str]
        from_addr: Optional[str]
        viewer: Optional[str]
        seen_for: Optional[str]
        lens: Optional[str]
        direction: Optional[str]
        if folder.role is not None:
            # #404 role queue. The membership filter is the ROLE address; read state
            # stays per-member (seen_for=V on reads, for=V on \\Seen writes), so two
            # members of one queue never inherit each other unread counts. Only ever
            # constructed for a member (role_folders_for), so no membership re-check
            # belongs here. The queue arrival view is the NAMED lens (#403): filtering
            # on direction=inbound would drop the same-domain sends delivered TO the
            # queue, which is exactly the blindness class #350/#357 exist to fix.
            lens = "inbox"
            direction = None
            to = folder.role
            from_addr = None
            viewer = self._viewer
            seen_for = self._viewer
        else:
            # #403: with a viewer, an arrival view is the NAMED lens (lens=inbox), not
            # direction=inbound -- the worker now filters `direction` on the stored wire
            # fact, so an INBOX asking for direction=inbound would go blind to same-domain
            # sends again (the fc#792 class #350 fixed). Estate mode has no viewer and
            # keeps the stored-direction filter, which IS the honest estate arrival view.
            lens = "inbox" if (scoped and folder.viewer_to and folder.direction == "inbound") else None
            direction = None if lens else folder.direction
            to = self._viewer if (scoped and folder.viewer_to) else None
            from_addr = self._viewer if (scoped and folder.viewer_from) else None
            viewer = self._viewer if (scoped and folder.viewer_seen) else None
            # A personal lens keys read state off its own address, which IS `to`, so
            # nothing extra goes on the wire (byte-identical to pre-#404).
            seen_for = None
        # Durable folders get their own UIDVALIDITY (read through from the worker,
        # #352 core unblocker 4); arrival views (INBOX/Sent/All) keep config.
        if folder.mailbox in _DURABLE_FOLDERS:
            uidvalidity = self._durable_uidvalidity().get(folder.mailbox, self._cfg.imap_uidvalidity)
        else:
            uidvalidity = self._cfg.imap_uidvalidity
        return PosternMailbox(
            self._client(),
            direction=direction,
            lens=lens,
            to=to,
            seen_for=seen_for,
            from_addr=from_addr,
            viewer=viewer,
            special_use=folder.special_use,
            empty=folder.empty,
            list_view=list_view,
            window=self._cfg.imap_window if folder.windowed else 0,
            poll_seconds=self._cfg.imap_poll_seconds,
            uidvalidity=uidvalidity,
            meter=self._meter,
            writable_signal=folder.writable_signal,
            seen_writable=folder.seen_writable,
            delete_writable=delete_enabled,
            flags_writable=folder.flags_writable,
            delete_client=self._delete_client(),
            mailbox_filter=folder.mailbox,
            role_queue=folder.role is not None,
            imap_client=imap_client,
            # #686: the organize writes present the imap-scoped token when there is one.
            # When there is not, organize_refusal says so and the write refuses at the
            # point of use; see _organize_refusal for why that is mode-dependent.
            organize_client=imap_client,
            organize_refusal=self._organize_refusal(),
            identity=self._imap_identity(),
            draft_revisions=self._draft_revisions,
            bcc_viewer=self._viewer if scoped else None,
        )

    def _folder_for(self, name: str) -> Optional[_Folder]:
        """The folder behind a client-visible name: the fixed personal set plus the
        role queues THIS login belongs to (#404). A non-member resolves nothing here,
        so every name-keyed operation (SELECT, APPEND, COPY, subscription) answers
        exactly as it would for a mailbox that does not exist -- no existence
        disclosure, no estate fallback."""
        folder = _MAILBOXES.get(_canonical(name))
        if folder is not None:
            return folder
        return self._role_folders.get(name)

    # --- IAccount: read ---

    def listMailboxes(self, ref: str, wildcard: str) -> List[Tuple[str, imap4.IMailbox]]:
        if self._per_account and self._viewer is None:
            self._log_viewer_gap("LIST")
            return []
        # In the pool (ThreadedAccount.listMailboxes), which is where the Worker read of
        # the role map belongs (#438).
        self._ensure_role_folders()
        # RFC 3501 6.3.8 matches the pattern against the WHOLE name, never a
        # prefix: `LIST "" "IN"` used to return every folder because IN is a
        # prefix of INBOX, and `LIST "" "%"` used to return children below the
        # delimiter because the child's empty prefix satisfied the pattern (#427).
        # This is the one matching site for both LIST and LSUB: Twisted's
        # _listWork calls listMailboxes for either command and filters LSUB by
        # subscription afterwards.
        # Bound the pattern BEFORE matching it. The matcher is linear, so
        # the caps are defence in depth rather than a ReDoS fence (CWE-1333,
        # the class of CVE-2026-106454). A refused pattern serves nothing,
        # which is also the RFC 3501 6.3.8 answer for a pattern that matches
        # no mailbox: a tagged OK with no untagged LIST lines.
        refusal = _list_pattern_refusal(wildcard)
        if refusal is not None:
            self._log_pattern_refused(wildcard, refusal)
            return []
        # RFC 3501 6.3.8: % does not match the hierarchy delimiter. The
        # delimiter this door advertises is the NAMESPACE one
        # (getPersonalNamespaces), which is also getHierarchicalDelimiter
        # on every listed mailbox.
        delim = self.getPersonalNamespaces()[0][1]
        out: List[Tuple[str, imap4.IMailbox]] = []
        for name, folder in _MAILBOXES.items():
            if _wildcard_match(wildcard, name, delim):
                out.append((name, self._mailbox(folder, list_view=True)))  # type: ignore[arg-type]
        if self._role_folders:
            if _wildcard_match(wildcard, ROLE_FOLDER_PREFIX, delim):
                out.append((ROLE_FOLDER_PREFIX, RolesParentNode()))  # type: ignore[arg-type]
            for name, folder in self._role_folders.items():
                if _wildcard_match(wildcard, name, delim):
                    out.append((name, self._mailbox(folder, list_view=True)))  # type: ignore[arg-type]
        return out

    def select(self, name: str, rw: bool = True):
        if self._per_account and self._viewer is None:
            self._log_viewer_gap("SELECT")
            return None
        # Also in the pool (ThreadedAccount.select), so a client that SELECTs a role
        # folder without LISTing first still resolves membership (#438).
        self._ensure_role_folders()
        folder = self._folder_for(name)
        if folder is None:
            return None
        return self._mailbox(folder, list_view=False)

    def isSubscribed(self, name: str) -> bool:
        if name == ROLE_FOLDER_PREFIX:
            return bool(self._role_folders)
        return self._folder_for(name) is not None

    def appendability(self, name: str) -> str:
        """Classify a mailbox for APPEND (#352 §3.2 persist-or-refuse).

        Returns:
          * "refuse"     -- INBOX/All: tagged NO (no honest home for a new message).
          * "sent"       -- Sent: id-exact + fallback matcher; OK on a hit, and on a
                            MISS persisted via POST /api/imap/import (core
                            unblocker 3), not refused.
          * "drafts"     -- Drafts: persist via POST /api/imap/drafts.
          * "placement"  -- Trash/Junk/Archive: move an existing message, or persist
                            a genuinely new one via the same import seam.
          * "placeholder"-- Notes: reject cleanly (tagged NO).
          * "unknown"    -- no such mailbox -> NO [TRYCREATE].
        """
        folder = self._folder_for(name)
        if folder is None:
            return "unknown"
        if folder.empty:
            return "placeholder"
        if folder.mailbox == "drafts":
            return "drafts"
        if folder.mailbox in ("trash", "junk", "archive"):
            return "placement"
        if folder.direction == "outbound" and folder.mailbox is None:
            return "sent"
        # INBOX (inbound) and All (mailbox=all): refuse new APPENDs.
        return "refuse"

    def copyability(self, name: str) -> str:
        """Classify a mailbox for COPY/MOVE (#352 soft-move).

        Returns:
          * "soft_move"  -- Trash/Junk/Archive: set mailbox placement (soft).
          * "restore"    -- INBOX/Sent/All: move_messages(..., null).
          * "placeholder"-- Drafts/Notes: reject COPY.
          * "unknown"    -- no such mailbox.
        """
        folder = self._folder_for(name)
        if folder is None:
            return "unknown"
        if folder.role is not None:
            # #404: a role queue is fed by delivery, never by another member COPY.
            # Without this it would classify as "restore", and a COPY into it would
            # clear the source message durable placement estate-wide.
            return "placeholder"
        if folder.mailbox in ("trash", "junk", "archive"):
            return "soft_move"
        if folder.empty or folder.mailbox == "drafts":
            return "placeholder"
        return "restore"

    def placement_mailbox(self, name: str) -> Optional[str]:
        """Return the durable placement key for a soft-move destination, or None."""
        folder = self._folder_for(name)
        if folder is None:
            return None
        if folder.mailbox in ("trash", "junk", "archive"):
            return folder.mailbox
        return None

    def restore_direction(self, name: str) -> Optional[str]:
        """The direction a restore DESTINATION (copyability()=="restore") requires

        of its source messages (#352 core unblocker 5): "inbound" for INBOX,
        "outbound" for Sent, None for All (accepts either). Only meaningful for
        INBOX/Sent/All; any other name returns None (no constraint), which is safe
        because callers only consult this for the "restore" kind.
        """
        folder = self._folder_for(name)
        if folder is None:
            return None
        return folder.direction

    # --- IAccount: write (mostly rejected; fixed read-only set) ---

    def addMailbox(self, name, mbox=None):
        raise ReadOnlyAccountError("postern-imap exposes a fixed mailbox set")

    def create(self, pathspec):
        raise ReadOnlyAccountError("postern-imap exposes a fixed mailbox set")

    def delete(self, name):
        raise ReadOnlyAccountError("postern-imap exposes a fixed mailbox set")

    def rename(self, oldname, newname):
        raise ReadOnlyAccountError("postern-imap exposes a fixed mailbox set")

    def subscribe(self, name):
        return None

    def unsubscribe(self, name):
        return None

    def _log_viewer_gap(self, op: str) -> None:
        from twisted.python import log

        log.msg(
            "postern-imap: per_account is on but login %r has no derivable viewer "
            "address (empty local part); refusing %s, serving nothing (fail closed)."
            % (self._username, op)
        )

    def _log_pattern_refused(self, pattern: str, reason: str) -> None:
        from twisted.python import log

        log.msg(
            "postern-imap: refusing LIST/LSUB pattern %r (%s); serving nothing "
            "(fail closed). Bounding the pattern keeps a wildcard-heavy pattern "
            "from stalling the reactor for every connected client (CWE-1333)."
            % (pattern, reason)
        )

    def getPersonalNamespaces(self):
        return [["", "/"]]

    def getSharedNamespaces(self):
        return None

    def getUserNamespaces(self):
        return None


def _canonical(name: str) -> str:
    if name.upper() == "INBOX":
        return "INBOX"
    return name


def derive_viewer(
    login: str, domain: Optional[str], viewer_map: Mapping[str, str]
) -> Optional[str]:
    """Map an authenticated IMAP login to its viewer address V (#357)."""
    key = login.strip().lower()
    local = key.split("@", 1)[0]
    if key in viewer_map:
        return viewer_map[key]
    if local and local in viewer_map:
        return viewer_map[local]
    if not local or not domain:
        return None
    return "%s@%s" % (local, domain.lower())
