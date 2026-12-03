"""Twisted IMailbox over the Postern mailbox API.

A SELECT snapshots the mailbox: we pull message summaries from the API
(paging through cursors, body-free), order them oldest-first (IMAP sequence
numbers are 1-based and ascending by arrival), and present a window of them.
fetch() wraps each in a PosternIMAPMessage that hydrates its body ONLY on demand
(#102).

Windowing (#102 Stage 1): INBOX/Sent are capped to the most-recent W messages
(POSTERN_IMAP_WINDOW); All is unbounded. Live refresh polls while selected.

The live refresh is SPLIT across two threads (#485), and the split is load-bearing:
refresh_now is a blocking worker read and runs in the reactor threadpool;
notify_new_messages pushes untagged EXISTS to listeners, which writes to the protocol
transport, and therefore stays on the reactor thread. Both callers (server.do_NOOP and the
timed _poll_tick) drive the pair in that order.

UID model: INBOX/Sent/All use messages.id under the config UIDVALIDITY. Durable
folders (Trash/Junk/Archive/Drafts) use per-folder UIDs (#352 section 2.6).

#352 durable mailbox ops: APPEND persists or refuses (never silent OK+drop);
COPY/MOVE to Trash/Junk/Archive soft-places via POST /api/messages/move;
EXPUNGE hard-deletes; \\Flagged/\\Answered via POST /api/messages/flags.
Notes stays an empty placeholder.
"""

from __future__ import annotations

import email
import dataclasses
import email.utils
import re
import uuid
from bisect import bisect_right
from datetime import datetime, timedelta, timezone
from email.message import Message as PyMessage
from typing import TYPE_CHECKING, Any, List, Optional, Tuple

from zope.interface import implementer

from twisted.mail import imap4

from .client import Draft, Message, MessageSummary, PosternClient, PosternError
from .rfc822 import _encode_address_header, header_text
from .measure import Meter
from .message import PosternIMAPMessage
from .serialqueue import SerialQueue

if TYPE_CHECKING:
    from twisted.internet.task import LoopingCall

_UID_VALIDITY = 1
_SEARCH_PAGE_LIMIT = 200
_SEARCH_MAX_PAGES_UNBOUNDED = 1000
_SENT_MATCH_WINDOW = timedelta(minutes=10)
# #352 §2.4.1: how long a same (to, subject) draft is treated as "the same logical
# draft, being autosaved again" rather than a genuinely new one. Generous compared
# to _SENT_MATCH_WINDOW: an editing session (pauses included) can run much longer
# than a submit-then-APPEND-copy race.
_DRAFT_REVISION_WINDOW = timedelta(hours=12)


class ReadOnlyError(imap4.MailboxException):
    """Raised for any write operation the mailbox refuses."""


class AppendRejectedError(imap4.MailboxException):
    """APPEND refused: no honest persist path (RFC 3501 tagged NO, never silent drop)."""


class OrganizeRejectedError(imap4.MailboxException):
    """An organize write had no honest credential to present (#686).

    POST /api/messages/{seen,flags,move} are `organize`-scoped (#685). When this door
    holds no token that carries that scope, the write is refused HERE with a message
    naming what to configure, rather than sent with a token the worker will reject.
    Loud by construction: a tagged NO the operator can read, never a silent no-op and
    never a fallback to the read token (a silent fallback turns a loud failure into a
    quiet one, and the read token would 403 anyway).
    """


class MailboxLoadError(imap4.MailboxException):
    """The mailbox snapshot could not be loaded from the Postern read API (#144)."""


def _read_message_bytes(message) -> bytes:
    if isinstance(message, (bytes, bytearray)):
        return bytes(message)
    if hasattr(message, "read"):
        data = message.read()
        if isinstance(data, str):
            return data.encode("utf-8", "replace")
        return bytes(data or b"")
    return b""


def _parse_rfc822(raw: bytes) -> PyMessage:
    return email.message_from_bytes(raw)


def _header_addrs(msg: PyMessage, name: str) -> str:
    # header_text, not str(): an APPEND carrying raw 8-bit header bytes parses to an
    # email.header.Header, which has no .strip(), and the AttributeError surfaced to the
    # client as the literal refusal text "APPEND failed: Header object has no attribute
    # strip" (#517). Same root cause as the serve-side divergence: a Header where a str
    # was assumed.
    return header_text(msg.get(name, "") or "").strip()


def _bare_addr(value: str) -> str:
    if not value:
        return ""
    _name, addr = email.utils.parseaddr(value)
    return (addr or value).strip().lower()


def _norm_subject(value: str) -> str:
    return re.sub(r"\s+", " ", (value or "").strip().lower())


def _message_id_header(msg: PyMessage) -> Optional[str]:
    mid = header_text(msg.get("Message-ID") or msg.get("Message-Id") or "").strip()
    if not mid:
        return None
    if mid.startswith("<") and mid.endswith(">"):
        mid = mid[1:-1]
    return mid or None


def _body_text(msg: PyMessage) -> str:
    if msg.is_multipart():
        for part in msg.walk():
            if part.get_content_type() == "text/plain":
                payload = part.get_payload(decode=True)
                if isinstance(payload, bytes):
                    charset = part.get_content_charset() or "utf-8"
                    return payload.decode(charset, "replace")
        return ""
    payload = msg.get_payload(decode=True)
    if isinstance(payload, bytes):
        charset = msg.get_content_charset() or "utf-8"
        return payload.decode(charset, "replace")
    text = msg.get_payload(decode=False)
    return text if isinstance(text, str) else ""


def _limit_message_set(messages, present: List[int]) -> None:
    """Point a MessageSet at the ids that exist.

    Twisted's default step is ``prev + 1``, so an explicit range is walked one
    number at a time even when the snapshot holds a handful of ids. ``getnext``
    jumps to the next id in the sorted snapshot. Past the last id it returns
    infinity, which ends the range without stepping through the gap.
    """
    ordered = sorted(present)

    def getnext(prev):
        try:
            prev_n = int(prev)
        except (TypeError, ValueError):
            prev_n = -1
        i = bisect_right(ordered, prev_n)
        if i >= len(ordered):
            return float("inf")
        return ordered[i]

    messages.getnext = getnext


def _same_stored_message(existing: Message, parsed: PyMessage) -> bool:
    """Is a stored row carrying this Message-ID actually the SAME message (#643)?

    `messages.message_id` is UNIQUE in the store (inbound/migrations 0000 / 0005), so
    an id identifies a ROW, never a message. The store therefore defines message
    identity separately, as FROM + SUBJECT + BODY and deliberately NOT date and NOT
    recipients (`sameMessageAs` / `sameMessageSql` in inbound/src/store.ts, refs
    GHSA-pjv6-4xmx-29cw), and uses that predicate to decide between a dedup and
    storing the delivery under a derived id. The door asks the SAME question, against
    the same three fields, so the two seams cannot disagree about what "already
    stored" means; that disagreement was the whole defect.

    The ASYMMETRY here is deliberate and is what makes this safe. Being stricter than
    the store costs one import round trip, which the worker then settles
    authoritatively (it answers `stored: false` for a true duplicate). Being looser
    drops the message while reporting OK, which is #643. So when the comparison cannot
    be made confidently, it must come out FALSE and let the store decide.
    """
    return (
        (existing.from_addr or "") == header_text(parsed.get("From") or "").strip()
        and (existing.subject or "") == header_text(parsed.get("Subject") or "")
        and (existing.body_text or "") == _body_text(parsed)
    )


@implementer(imap4.IMailbox)
class PosternMailbox:
    """An IMAP view of the Postern mailbox, scoped by direction and/or mailbox=."""

    def __init__(
        self,
        client: PosternClient,
        *,
        direction: Optional[str] = None,
        lens: Optional[str] = None,
        to: Optional[str] = None,
        seen_for: Optional[str] = None,
        from_addr: Optional[str] = None,
        viewer: Optional[str] = None,
        special_use: Optional[List[str]] = None,
        list_view: bool = False,
        empty: bool = False,
        page_size: int = 200,
        window: int = 0,
        poll_seconds: int = 0,
        uidvalidity: int = _UID_VALIDITY,
        clock=None,
        pool=None,
        meter: Optional[Meter] = None,
        writable_signal: bool = False,
        seen_writable: bool = False,
        delete_writable: bool = False,
        flags_writable: bool = False,
        delete_client: Optional[PosternClient] = None,
        mailbox_filter: Optional[str] = None,
        role_queue: bool = False,
        imap_client: Optional[PosternClient] = None,
        organize_client: Optional[PosternClient] = None,
        organize_refusal: Optional[str] = None,
        identity: Optional[str] = None,
        draft_revisions: Optional[set] = None,
        bcc_viewer: Optional[str] = None,
    ) -> None:
        self._client = client
        self._delete_client = delete_client
        # #352 core unblocker 1/2/3: the least-privilege client + asserted identity
        # for /api/imap/drafts* and /api/imap/import. None when the operator has not
        # configured POSTERN_API_TOKEN_IMAP or no identity could be derived --
        # Drafts/import then fail closed (AppendRejectedError) rather than guess.
        self._imap_client = imap_client
        # #686: the client the three `organize`-scoped writes present (seen, flags,
        # move). The read client is NOT it in the common native/ldap/system setup,
        # where the primary token is a read-scoped service token, so these writes
        # needed a credential of their own rather than an operator having to widen the
        # door's read token.
        #
        # Exactly one of these two is ever set by PosternAccount, and each answers a
        # different question:
        #   organize_client  -- WHO to present. None falls back to the primary read
        #                       client, which keeps a `both`-token door (and every
        #                       direct construction of this class) working unchanged.
        #   organize_refusal -- WHY there is nobody to present. Set only when the
        #                       account KNOWS the primary token cannot carry organize,
        #                       and the three writes then refuse at the point of USE.
        #
        # Refusal is at the point of use and not at construction, deliberately: this
        # same mailbox serves reads, and refusing early would break SELECT for a door
        # that reads perfectly well.
        self._organize_client = organize_client
        self._organize_refusal = organize_refusal
        self._identity = identity
        # Whose door this is, for the Bcc rule: a sent copy's Bcc list belongs to its sender.
        # Set (to the derived viewer address) only for a per_account login; None means an
        # estate operator, who sees rows as stored. The door reads with its own service
        # token, so the worker cannot tell it who the login is: this is the one place the
        # rule can be applied.
        self._bcc_viewer = _bare_addr(bcc_viewer or "") or None
        # Shared across every Drafts mailbox instance the account constructs (see
        # PosternAccount._draft_revisions); a fresh local set when unset (e.g. a
        # test constructing PosternMailbox directly) so the code path is uniform.
        self._draft_revisions: set = draft_revisions if draft_revisions is not None else set()
        self._meter = meter or Meter(False)
        self._direction = direction
        # #403: the viewer-relative view name (inbox|sent) when this folder IS a
        # lens, e.g. the per-account INBOX. `direction` then stays None: the two are
        # mutually exclusive at the API, and a lens is not a direction.
        self._lens = lens
        self._to = to
        # #404 role folders: the effective-seen KEY for reads, when it is not the
        # membership filter. A personal lens keys seen off its own viewer address
        # (to == V, so this stays None and the wire is unchanged); a role folder
        # filters on the role address R but must render and persist READ STATE for
        # the human V, so it passes seen_for=V and the worker COALESCEs the (id, V)
        # override instead of the (id, R) one.
        self._seen_for = seen_for
        # #357/#366: sender filter for the per-account Sent lens (from=V, outbound).
        # None in estate mode. SEARCH passes from=V to /api/search (#366); the snapshot
        # intersection below is only for window/folder membership, not from= scoping.
        self._from = from_addr
        self._viewer = viewer
        self._special_use = list(special_use or [])
        self._list_view = list_view
        self._empty = empty
        self._page_size = page_size
        self._window = window
        self._poll_seconds = poll_seconds
        self._uidvalidity = uidvalidity
        self._writable_signal = writable_signal
        self._seen_writable = seen_writable
        self._delete_writable = delete_writable
        self._flags_writable = flags_writable
        self._mailbox_filter = mailbox_filter
        # #404: this view is a shared role queue (Roles/<role>). Read plus a
        # per-viewer \\Seen only; every other write is refused honestly. The flag
        # lives here, not just in the account folder table, so the refusal holds
        # even for a caller that builds a PosternMailbox directly.
        self._role_queue = role_queue
        self._is_drafts = mailbox_filter == "drafts"
        self._summaries: List[MessageSummary] = []
        self._loaded = False
        self._newest_uid = 0
        self._newest_id: Optional[str] = None
        self._listeners: list = []
        self._poll: Optional["LoopingCall"] = None
        self._clock: Optional[Any] = clock
        # #485: HOW a blocking refresh gets off the reactor thread. None means the real
        # seam (threaded.in_pool), which is what production always takes. It is injectable
        # only so a test driving a virtual clock can make the dispatch synchronous, or
        # hold one open on purpose; nothing in the door ever passes it, so there is
        # exactly ONE production dispatch path and test_reactor_surface proves that one
        # live, over a socket, against real thread identities.
        self._pool = pool
        # ONE operation at a time on THIS mailbox (#492), FIFO, on the reactor thread.
        # It replaces the #485 refresh mutex, and covers strictly more: the mutex
        # serialized _refresh against ITSELF (two overlapping refreshes read the same
        # boundary and appended the same arrivals twice) while leaving a refresh free to
        # run against a concurrent store or expunge, which is the #492 stale-index class.
        # A mutex could not be widened to cover that: it would have made the second caller
        # wait INSIDE a pool thread, and ten such waiters is the whole pool consumed by
        # calls doing nothing -- the #416 starvation, one level down. See serialqueue.py.
        self._serial = SerialQueue(self._dispatch)

    def preload(self) -> None:
        """Load this mailbox snapshot NOW (#416).

        The account calls this inside the reactor threadpool, before Twisted ever touches
        the mailbox, so the synchronous IMailbox accessors that lazily load
        (getMessageCount, getUIDNext, getUID, firstUnseen, getUnseenCount) become memory
        reads. Those accessors have no Deferred seam to hang I/O on, so the load has to
        happen before them or it happens ON the reactor thread.

        A FAILED load is CAPTURED, not raised here. Preloading moved the load earlier in
        the command flow, and raising at the new spot would move the error report with
        it: a STATUS against an unreachable worker answered NO [UNAVAILABLE] from
        requestStatus, and would have started answering the generic Twisted
        select-failed text instead. The stored failure is re-raised by _ensure_loaded, so
        every caller still sees the same exception from the same place -- without a
        second, reactor-blocking attempt to produce it.
        """
        try:
            self._ensure_loaded()
        except Exception as exc:  # re-raised verbatim by _ensure_loaded
            self._preload_error: Optional[BaseException] = exc

    def _ensure_loaded(self) -> None:
        if self._loaded:
            return
        # A failure captured by preload() (#416) is re-raised HERE, which is where it
        # would have been raised before preloading existed.
        preload_error: Optional[BaseException] = getattr(self, "_preload_error", None)
        if preload_error is not None:
            self._preload_error = None
            raise preload_error
        if self._empty:
            self._summaries = []
            self._loaded = True
            return
        try:
            with self._meter.timed(
                "cold_sync",
                direction=self._mailbox_filter or self._direction or "all",
            ) as span:
                if self._is_drafts:
                    items = self._load_drafts()
                    pages = 1
                else:
                    items, pages = self._load_messages()
                items.sort(key=lambda s: s.uid)
                n = len(items)
                self._newest_uid = items[-1].uid if items else 0
                self._newest_id = items[-1].message_id if items else None
                if self._window and n > self._window:
                    self._summaries = items[n - self._window :]
                else:
                    self._summaries = items
                self._loaded = True
                span.set(
                    pages=pages,
                    collected=n,
                    presented=len(self._summaries),
                    window=self._window,
                    windowed=bool(self._window and n > self._window),
                    newest_uid=self._newest_uid,
                )
        except PosternError as exc:
            if self._is_drafts and exc.status in (401, 403):
                self._summaries = []
                self._loaded = True
                return
            raise MailboxLoadError(
                "mailbox temporarily unavailable; please retry"
            ) from exc

    def _load_drafts(self) -> List[MessageSummary]:
        if self._imap_client is None or not self._identity:
            # No IMAP-service seam configured / no derivable identity: fail closed
            # to an empty Drafts view rather than 401/403-ing the whole SELECT.
            return []
        return [d.as_summary() for d in self._imap_client.list_imap_drafts(self._identity)]

    def _load_messages(self) -> tuple[List[MessageSummary], int]:
        items: List[MessageSummary] = []
        cursor: Optional[str] = None
        pages = 0
        while True:
            page = self._client.list_messages(
                direction=self._direction,
                lens=self._lens,
                to=self._to,
                seen_for=self._seen_for,
                from_addr=self._from,
                mailbox=self._mailbox_filter,
                limit=self._page_size,
                cursor=cursor,
            )
            items.extend(page.items)
            pages += 1
            cursor = page.cursor
            if not cursor:
                break
        return items, pages

    def _refresh(self) -> int:
        """Append any new arrivals to the snapshot; return how many were added."""
        if self._empty or not self._loaded or self._is_drafts:
            return 0
        boundary = self._newest_id
        max_uid = self._newest_uid
        new_items: List[MessageSummary] = []
        cursor: Optional[str] = None
        found = False
        while True:
            page = self._client.list_messages(
                direction=self._direction,
                lens=self._lens,
                to=self._to,
                seen_for=self._seen_for,
                from_addr=self._from,
                mailbox=self._mailbox_filter,
                limit=self._page_size,
                cursor=cursor,
            )
            for s in page.items:
                if boundary is not None and s.message_id == boundary:
                    found = True
                    break
                if s.uid > max_uid:
                    new_items.append(s)
            if found or not page.cursor:
                break
            cursor = page.cursor
        if boundary is not None and not found and not new_items:
            return 0
        if not new_items:
            return 0
        new_items.sort(key=lambda s: s.uid)
        # The high-water mark moves BEFORE the snapshot grows (#485). Every collected item
        # has uid > the previous newest, so new_items[-1] IS the new mark and the value is
        # identical either way; the ORDER only matters to a reader on another thread, and
        # this one can briefly show UIDNEXT ahead of EXISTS, never EXISTS ahead of UIDNEXT
        # (a client told about a message whose uid the mailbox does not admit yet). The
        # snapshot is grown IN PLACE, never rebound: a concurrent expunge deleting from
        # the same list must not be lost to a copy-then-replace.
        self._newest_uid = new_items[-1].uid
        self._newest_id = new_items[-1].message_id
        # NO re-sort of the live snapshot here (#492). It would reorder nothing (the
        # list is uid-ascending by construction and every collected item has uid > the
        # previous mark, so the extend already lands in order), and it is not free:
        # CPython DETACHES the backing array for the whole duration of a keyed sort, so
        # a reactor-thread accessor reading this list mid-refresh (getUID after a STORE,
        # getMessageCount after an APPEND) sees an EMPTY mailbox and the door pushes
        # * 0 EXISTS for a folder that has mail. `new_items` is sorted above, on ITS own
        # local list, which no other thread can see.
        self._summaries.extend(new_items)
        return len(new_items)


    # --- IMailbox: identity / status ---

    def getUIDValidity(self) -> int:
        return self._uidvalidity

    def getUIDNext(self) -> int:
        self._ensure_loaded()
        return self._newest_uid + 1

    def getUID(self, message: int) -> int:
        self._ensure_loaded()
        return self._summaries[message - 1].uid

    def getMessageCount(self) -> int:
        self._ensure_loaded()
        return len(self._summaries)

    def getRecentCount(self) -> int:
        return 0

    def getUnseenCount(self) -> int:
        self._ensure_loaded()
        return sum(1 for s in self._summaries if not s.seen)

    def firstUnseen(self) -> int:
        self._ensure_loaded()
        for i, s in enumerate(self._summaries):
            if not s.seen:
                return i + 1
        return 0

    def getPermanentFlags(self) -> List[str]:
        if self._writable_signal:
            return ["\\Answered", "\\Flagged", "\\Deleted", "\\Seen", "\\Draft", "\\*"]
        flags: List[str] = []
        if self._seen_writable:
            flags.append("\\Seen")
        if self._flags_writable:
            flags.extend(["\\Flagged", "\\Answered"])
        if self._delete_writable:
            flags.append("\\Deleted")
        if self._is_drafts:
            flags.append("\\Draft")
            if self._delete_writable and "\\Deleted" not in flags:
                flags.append("\\Deleted")
        return flags

    def isWriteable(self) -> bool:
        return (
            self._writable_signal
            or self._seen_writable
            or self._flags_writable
            or (self._delete_writable and (not self._empty or self._is_drafts))
            or self._is_drafts
        )

    def getHierarchicalDelimiter(self) -> str:
        return "/"

    def getFlags(self) -> List[str]:
        if self._list_view:
            return self._special_use + ["\\HasNoChildren"]
        if self._writable_signal:
            return ["\\Answered", "\\Flagged", "\\Deleted", "\\Seen", "\\Draft"]
        if self._is_drafts:
            return ["\\Draft", "\\Seen", "\\Deleted"]
        flags = ["\\Seen", "Trusted", "Untrusted", "Inbound", "Outbound"]
        if self._flags_writable:
            flags[1:1] = ["\\Flagged", "\\Answered"]
        if self._delete_writable:
            flags.insert(1, "\\Deleted")
        return flags

    def getDefaultFlags(self) -> List[str]:
        return ["\\Seen"]

    def requestStatus(self, names):
        self._ensure_loaded()
        data = {
            "MESSAGES": len(self._summaries),
            "RECENT": 0,
            "UIDNEXT": self._newest_uid + 1,
            "UIDVALIDITY": self._uidvalidity,
            "UNSEEN": sum(1 for s in self._summaries if not s.seen),
        }
        return {name: data[name] for name in names if name in data}

    def _bcc_hidden(self, item) -> bool:
        """True when this login may not see the item's Bcc list: a viewer-scoped door and
        the viewer is not the sender of the sent copy."""
        if self._bcc_viewer is None or not item.bcc:
            return False
        return not (item.direction == "outbound" and _bare_addr(item.from_addr) == self._bcc_viewer)

    def _for_viewer(self, item):
        """The item as this login may see it: the Bcc field dropped unless the viewer sent it."""
        if item is None or not self._bcc_hidden(item):
            return item
        changes: dict[str, Any] = {"bcc": None}
        # RFC822.SIZE must equal the octets served: the view has no Bcc line, so the
        # cached projection (which counted it) shrinks by that line.
        cached = getattr(item, "projected_size", None)
        if cached is not None:
            line = ("Bcc: %s\r\n" % _encode_address_header(item.bcc)).encode("utf-8")
            changes["projected_size"] = max(0, int(cached) - len(line))
        return dataclasses.replace(item, **changes)

    def _wrap(self, seq: int):
        idx0 = seq - 1
        summary = self._for_viewer(self._summaries[idx0])
        mid = summary.message_id

        def fetch_attachment(index: int, message_id: str = mid) -> bytes:
            return self._client.get_attachment(message_id, index).body

        def hydrate():
            if self._is_drafts:
                if self._imap_client is None or not self._identity:
                    return None
                draft = self._imap_client.get_imap_draft(self._identity, mid)
                if draft is None:
                    return None
                return Message(
                    message_id=draft.id,
                    direction="outbound",
                    thread_id=draft.thread_id or draft.id,
                    from_addr=draft.identity,
                    to_addr=draft.to_addr or "",
                    subject=draft.subject or "",
                    date=draft.updated_at or draft.created_at,
                    in_reply_to=draft.in_reply_to,
                    body_text=draft.body_text or "",
                    body_html=draft.body_html,
                    trusted=True,
                    received_at=draft.updated_at or draft.created_at,
                    attachments=[],
                )
            return self._for_viewer(self._client.get_message(mid))

        return seq, PosternIMAPMessage(
            summary,
            uid=summary.uid,
            seq=seq,
            hydrate=hydrate,
            fetch_attachment=fetch_attachment,
            meter=self._meter,
        )

    def fetch(self, messages, uid):
        return list(self._iter_fetch(messages, uid))

    def _iter_fetch(self, messages, uid):
        self._ensure_loaded()
        n = len(self._summaries)
        if n == 0:
            return
        if uid:
            by_uid = {s.uid: i + 1 for i, s in enumerate(self._summaries)}
            messages.last = self._summaries[-1].uid
            _limit_message_set(messages, [s.uid for s in self._summaries])
            for num in messages:
                if num is None:
                    continue
                seq = by_uid.get(num)
                if seq is None:
                    continue
                yield self._wrap(seq)
        else:
            messages.last = n
            _limit_message_set(messages, list(range(1, n + 1)))
            for num in messages:
                if num is None or num < 1 or num > n:
                    continue
                yield self._wrap(num)

    def search_substr(self, field: str, term: str, uid: bool) -> List[int]:
        self._ensure_loaded()
        if not self._summaries or self._is_drafts:
            # Drafts: no search API; fall through empty (manual path unused for drafts).
            return []
        by_uid = {s.uid: i + 1 for i, s in enumerate(self._summaries)}
        out: List[int] = []
        bcc_only: List[Tuple[int, int]] = []
        cursor: Optional[str] = None
        pages = 0
        max_pages = self._search_max_pages()
        while True:
            page = self._client.search_page(
                term,
                mode="substr",
                field=field,
                direction=self._direction,
                lens=self._lens,
                to=self._to,
                seen_for=self._seen_for,
                from_addr=self._from,
                mailbox=self._mailbox_filter,
                cursor=cursor,
                limit=_SEARCH_PAGE_LIMIT,
            )
            for h in page.items:
                seq = by_uid.get(h.uid)
                if seq is None:
                    # Outside this folder's snapshot / window: drop it. Sent from=V
                    # scoping is server-side via from= (#366); this intersection is
                    # only the window/folder membership filter.
                    continue
                if self._bcc_only_hit(self._summaries[seq - 1], field, term):
                    # Only the Bcc list explains it as far as the headers go; a body match
                    # may still be real. Decided once below, from a BODY search.
                    bcc_only.append((h.uid, seq))
                    continue
                out.append(h.uid if uid else seq)
            cursor = page.cursor
            pages += 1
            if not cursor:
                break
            if pages >= max_pages:
                from twisted.python import log

                log.msg(
                    "postern-imap: SEARCH pagination hit the %d-page cap "
                    "(field=%s, direction=%s); the reply may be incomplete -- narrow "
                    "the query or raise POSTERN_IMAP_WINDOW."
                    % (max_pages, field, self._direction)
                )
                break
        if bcc_only:
            # TEXT = header matches (minus Bcc) + a BODY search: a body match is never dropped.
            body_uids = set(self.search_substr("body", term, uid=True))
            for h_uid, seq in bcc_only:
                if h_uid in body_uids:
                    out.append(h_uid if uid else seq)
        out.sort()
        return out

    def _bcc_only_hit(self, summary, field: str, term: str) -> bool:
        """A hit this login must not get because only the Bcc list can explain it.

        The worker searches as the estate for this door, so TEXT matches the Bcc column.
        For a login that may not see that list, drop a hit whose term occurs in the Bcc
        list and in no other header we hold. That also drops a body-only match whose term
        happens to occur in the Bcc list; search_substr gives those back by asking for a BODY
        search, so TEXT is the header matches (minus Bcc) plus the body matches."""
        if field != "text" or not self._bcc_hidden(summary):
            return False
        needle = (term or "").lower()
        if needle not in summary.bcc.lower():
            return False
        others = " ".join(
            v or ""
            for v in (
                summary.subject, summary.from_addr, summary.to_addr, summary.cc,
                summary.sender, summary.reply_to, summary.message_id, summary.in_reply_to,
            )
        ).lower()
        return needle not in others

    def _search_max_pages(self) -> int:
        if self._window and self._window > 0:
            return max(2, (self._window + _SEARCH_PAGE_LIMIT - 1) // _SEARCH_PAGE_LIMIT + 1)
        return _SEARCH_MAX_PAGES_UNBOUNDED

    def store(self, messages, flags, mode, uid):
        """Persist \\Seen / \\Flagged / \\Answered and session-local \\Deleted."""
        self._ensure_loaded()
        if self._empty:
            raise ReadOnlyError("this folder stores no messages; flags are not settable")
        if not (
            self._seen_writable or self._delete_writable or self._flags_writable or self._is_drafts
        ):
            raise ReadOnlyError("postern-imap is read-only; flags are not stored")

        norm = {str(f).lower() for f in (flags or [])}
        allowed = set()
        if self._seen_writable:
            allowed.add("\\seen")
        if self._flags_writable:
            allowed.update({"\\flagged", "\\answered"})
        if self._delete_writable or self._is_drafts:
            allowed.add("\\deleted")
        if self._is_drafts:
            allowed.add("\\draft")  # informational; always present on drafts
        if norm - allowed:
            raise ReadOnlyError(
                "postern-imap only persists allowed permanent flags; other flags are read-only"
            )

        wants_seen = "\\seen" in norm
        wants_deleted = "\\deleted" in norm
        wants_flagged = "\\flagged" in norm
        wants_answered = "\\answered" in norm

        if uid:
            by_uid = {s.uid: i + 1 for i, s in enumerate(self._summaries)}
            messages.last = self._summaries[-1].uid if self._summaries else 0
            _limit_message_set(messages, [s.uid for s in self._summaries])
            seqs = [by_uid[num] for num in messages if num is not None and num in by_uid]
        else:
            n = len(self._summaries)
            messages.last = n
            _limit_message_set(messages, list(range(1, n + 1)))
            seqs = [num for num in messages if num is not None and 1 <= num <= n]
        if not seqs:
            return {}

        def apply_bool(current: bool, wants: bool) -> bool:
            if mode == 0:
                return wants
            if mode == 1:
                return True if wants else current
            return False if wants else current

        seen_targets: dict[int, bool] = {}
        deleted_targets: dict[int, bool] = {}
        flagged_targets: dict[int, bool] = {}
        answered_targets: dict[int, bool] = {}
        for seq in seqs:
            summary = self._summaries[seq - 1]
            if self._seen_writable:
                seen_targets[seq] = apply_bool(summary.seen, wants_seen)
            if self._delete_writable or self._is_drafts:
                deleted_targets[seq] = apply_bool(summary.deleted, wants_deleted)
            if self._flags_writable:
                if mode == 0 or "\\flagged" in norm:
                    flagged_targets[seq] = apply_bool(summary.flagged, wants_flagged)
                if mode == 0 or "\\answered" in norm:
                    answered_targets[seq] = apply_bool(summary.answered, wants_answered)

        to_read = [
            self._summaries[s - 1].message_id
            for s, t in seen_targets.items()
            if t and not self._summaries[s - 1].seen
        ]
        to_unread = [
            self._summaries[s - 1].message_id
            for s, t in seen_targets.items()
            if not t and self._summaries[s - 1].seen
        ]
        if to_read:
            self._organize().set_seen(to_read, True, for_addr=self._viewer)
        if to_unread:
            self._organize().set_seen(to_unread, False, for_addr=self._viewer)
        for seq, target in seen_targets.items():
            self._summaries[seq - 1].seen = target
        for seq, target in deleted_targets.items():
            self._summaries[seq - 1].deleted = target

        # Batch flag writes by target state.
        for want_flagged in (True, False):
            ids = [
                self._summaries[s - 1].message_id
                for s, t in flagged_targets.items()
                if t is want_flagged and self._summaries[s - 1].flagged is not want_flagged
            ]
            if ids:
                self._organize().set_flags(ids, flagged=want_flagged)
                for s, t in flagged_targets.items():
                    if t is want_flagged:
                        self._summaries[s - 1].flagged = want_flagged
        for want_answered in (True, False):
            ids = [
                self._summaries[s - 1].message_id
                for s, t in answered_targets.items()
                if t is want_answered and self._summaries[s - 1].answered is not want_answered
            ]
            if ids:
                self._organize().set_flags(ids, answered=want_answered)
                for s, t in answered_targets.items():
                    if t is want_answered:
                        self._summaries[s - 1].answered = want_answered

        return {seq: list(self._wrap(seq)[1].getFlags()) for seq in seqs}

    def _organize(self) -> PosternClient:
        """The client for the `organize`-scoped writes, or an honest refusal (#686).

        Never falls back to the primary token on a 403, and never falls back silently:
        a fallback would turn a loud, diagnosable failure into a quiet one, and the
        read-scoped token it would fall back TO is exactly the token the worker refuses.
        """
        if self._organize_refusal is not None:
            raise OrganizeRejectedError(self._organize_refusal)
        return self._organize_client or self._client

    def addMessage(self, message, flags=(), date=None):
        """APPEND persist-or-refuse (#352 section 3.2). Never silent OK+drop."""
        from twisted.internet import defer

        if self._empty:
            return defer.fail(
                AppendRejectedError(
                    "this folder does not store messages; APPEND is not supported"
                )
            )
        try:
            raw = _read_message_bytes(message)
            parsed = _parse_rfc822(raw)
            if self._is_drafts:
                self._append_draft(parsed)
            elif self._mailbox_filter in ("trash", "junk", "archive"):
                self._append_placement(parsed, raw, self._mailbox_filter)
            elif self._direction == "outbound" and self._mailbox_filter is None:
                self._append_sent(parsed, raw)
            else:
                # INBOX / All: refuse -- no honest home for a genuine new APPEND.
                return defer.fail(
                    AppendRejectedError(
                        "APPEND into this folder is not supported; "
                        "use Sent for outbound copies or a durable folder"
                    )
                )
        except AppendRejectedError as exc:
            return defer.fail(exc)
        except PosternError as exc:
            return defer.fail(
                AppendRejectedError(f"APPEND failed: {exc}")
            )
        except Exception as exc:
            return defer.fail(AppendRejectedError(f"APPEND failed: {exc}"))
        return defer.succeed(None)

    def _append_draft(self, parsed: PyMessage) -> None:
        if self._imap_client is None or not self._identity:
            raise AppendRejectedError(
                "Drafts APPEND requires an imap-scoped credential and a bound identity"
            )
        fields = {
            "to": _header_addrs(parsed, "To") or None,
            "cc": _header_addrs(parsed, "Cc") or None,
            "bcc": _header_addrs(parsed, "Bcc") or None,
            "subject": (parsed.get("Subject") or "") or None,
            "bodyText": _body_text(parsed) or None,
            "inReplyTo": _message_id_header(parsed) and (parsed.get("In-Reply-To") or None),
        }
        # Normalize empty strings to None for the API.
        clean = {k: (v if v else None) for k, v in fields.items()}
        try:
            revision = self._find_draft_revision_target(clean)
            if revision is not None:
                self._imap_client.update_imap_draft(
                    self._identity,
                    revision.id,
                    clean,
                    updated_at=revision.updated_at or None,
                )
                # #352 §2.4.1: this draft id's OLD (pre-revision) uid, still sitting
                # in some session's live snapshot marked \Deleted, must NOT be
                # hard-deleted when that session's EXPUNGE reaches it -- the PUT
                # above already rewrote the SAME row under a new, higher uid.
                self._draft_revisions.add(revision.id)
            else:
                self._imap_client.create_imap_draft(self._identity, clean)
        except PosternError as exc:
            if exc.status in (401, 403):
                raise AppendRejectedError(
                    "Drafts APPEND requires an imap-scoped credential and a bound identity"
                ) from exc
            raise

    def _find_draft_revision_target(self, fields: dict) -> Optional[Draft]:
        """Contract §2.4.1: an autosave revision of an existing draft mints a NEW,
        higher UID for the SAME draft id instead of piling up a second draft.

        do_APPEND always selects a fresh, unloaded PosternMailbox for the target
        folder (see server.py), so there is no session-local \\Deleted snapshot to
        correlate against at this point -- match against SERVER-side truth instead:
        the most recent draft for this identity with the same (to, subject), within
        a generous recency window. Mirrors the fallback-matcher pattern
        _append_sent already uses for Sent (same idea, applied to Drafts).
        """
        to = fields.get("to") or ""
        subject = fields.get("subject") or ""
        if not to and not subject:
            return None
        if self._imap_client is None or not self._identity:
            return None
        try:
            drafts = self._imap_client.list_imap_drafts(self._identity)
        except PosternError:
            return None
        now = datetime.now(timezone.utc)
        best: Optional[Tuple[datetime, Draft]] = None
        for d in drafts:
            if _bare_addr(d.to_addr or "") != _bare_addr(to):
                continue
            if _norm_subject(d.subject or "") != _norm_subject(subject):
                continue
            src = d.updated_at or d.created_at
            try:
                ts = datetime.fromisoformat(src.replace("Z", "+00:00"))
                if ts.tzinfo is None:
                    ts = ts.replace(tzinfo=timezone.utc)
            except ValueError:
                continue
            if abs(now - ts) > _DRAFT_REVISION_WINDOW:
                continue
            if best is None or ts > best[0]:
                best = (ts, d)
        return best[1] if best else None

    def _append_placement(self, parsed: PyMessage, raw: bytes, mailbox: str) -> None:
        mid = _message_id_header(parsed)
        if mid:
            existing = self._client.get_message(mid)
            # A Message-ID identifies a ROW, never a message (see
            # `_same_stored_message`), so an id match alone does not justify a move:
            # it would relocate an unrelated message and store nothing while the
            # client is told OK (the Sent-branch defect of #643). Move only when the
            # stored row is the same message as the payload: same content, and the
            # direction the payload implies (sent by the bound identity => outbound,
            # otherwise inbound). When the identity is unknown the direction cannot
            # be inferred, so content alone decides. Anything else falls through to
            # the import seam, where the store settles dedup authoritatively.
            if (
                existing is not None
                and _same_stored_message(existing, parsed)
                and self._placement_direction_matches(existing, parsed)
                and self._viewer_owns_row(existing)
            ):
                # APPEND's contract is persist-or-refuse with AppendRejectedError
                # (#352 3.2), so an organize refusal is converted rather than raised
                # as itself; the reason text is carried through unchanged.
                try:
                    # The stored id, not the header id: an import is stored under a derived
                    # id and the worker answers a header-id lookup with that row.
                    self._organize().move_messages([existing.message_id or mid], mailbox)
                except OrganizeRejectedError as exc:
                    raise AppendRejectedError(str(exc)) from exc
                return
        # #352 core unblocker 3: a genuine new Trash/Junk/Archive APPEND (no
        # matching existing message) is now PERSISTED via the IMAP-service import
        # seam instead of refused -- never silently dropped.
        self._import_or_reject(raw, mailbox)

    def _viewer_owns_row(self, existing: Message) -> bool:
        """True when this session may place the stored row.

        No viewer means an estate-wide session. A viewer may place a row only
        when ``delivered_to`` includes that viewer. An old row that omits
        ``deliveredTo`` already falls back to its ``to`` address in
        ``_delivered_to``, so this check does not read ``to_addr`` again.
        """
        viewer = _bare_addr(self._viewer or "")
        if not viewer:
            return True
        owned = {_bare_addr(addr) for addr in (existing.delivered_to or []) if addr}
        return viewer in owned

    def _placement_direction_matches(self, existing: Message, parsed: PyMessage) -> bool:
        if not self._identity:
            return True
        sender = _bare_addr(_header_addrs(parsed, "From"))
        implied = "outbound" if sender == _bare_addr(self._identity) else "inbound"
        return existing.direction == implied

    def _append_sent(self, parsed: PyMessage, raw: bytes) -> None:
        """Sent APPEND: fallback matcher (#352 section 3.2). Hit -> OK; miss ->
        persist via the IMAP-service import seam (core unblocker 3), never refuse.

        The submission path already stored outbound copies with a core-minted
        Message-ID, so a client APPEND carries a different id. Matching recent
        outbound by from+to+subject within a short window avoids the copy-failed
        regression without a spurious second row on a genuine hit.

        Two matchers, and they answer different questions. The id check is an exact
        dedup: same id AND same message (`_same_stored_message`, the store's own
        predicate), which means this message is already filed. The from+to+subject
        window matcher below is the deliberate heuristic for the case the ids
        legitimately DIFFER, so it cannot compare bodies: a client's own copy and the
        core's stored copy of one message are not byte-identical. Its looseness is
        bounded by _SENT_MATCH_WINDOW; the id check has no such bound, which is why it
        is the one that must be exact (#643).
        """
        mid = _message_id_header(parsed)
        if mid:
            existing = self._client.get_message(mid)
            if (
                existing is not None
                and existing.direction == "outbound"
                and _same_stored_message(existing, parsed)
            ):
                # A genuine duplicate: this message IS in the mailbox, so the OK the
                # caller reports is honest and a second row would be spurious.
                return
            # An id match on a DIFFERENT message is NOT evidence of storage (#643).
            # Fall through to the matcher and then to the import seam, so the APPEND
            # either lands or is refused out loud -- never OK with nothing stored.
        from_addr = _bare_addr(_header_addrs(parsed, "From"))
        to_addr = _bare_addr(_header_addrs(parsed, "To"))
        subject = _norm_subject(parsed.get("Subject") or "")
        now = datetime.now(timezone.utc)
        date_hdr = parsed.get("Date")
        try:
            msg_dt = email.utils.parsedate_to_datetime(date_hdr) if date_hdr else now
            if msg_dt.tzinfo is None:
                msg_dt = msg_dt.replace(tzinfo=timezone.utc)
        except (TypeError, ValueError, IndexError):
            msg_dt = now
        page = self._client.list_messages(direction="outbound", limit=50)
        for s in page.items:
            if _bare_addr(s.from_addr) != from_addr:
                continue
            if _bare_addr(s.to_addr) != to_addr:
                continue
            if _norm_subject(s.subject) != subject:
                continue
            # received_at / date within window of the APPEND's Date (or now).
            src = s.received_at or s.date
            try:
                stored_dt = datetime.fromisoformat(src.replace("Z", "+00:00"))
                if stored_dt.tzinfo is None:
                    stored_dt = stored_dt.replace(tzinfo=timezone.utc)
            except ValueError:
                continue
            if abs(stored_dt - msg_dt) <= _SENT_MATCH_WINDOW or abs(stored_dt - now) <= _SENT_MATCH_WINDOW:
                return
        self._import_or_reject(raw, "sent")

    def _import_or_reject(self, raw: bytes, folder: str) -> None:
        """POST /api/imap/import (#352 core unblocker 3), or an honest refusal.

        Fails closed -- never silently drops -- when the IMAP-service seam is not
        configured or no identity could be derived; a live 401/403 from the worker
        (token present but lacking `imap` scope) maps to the same clean refusal.
        """
        if self._imap_client is None or not self._identity:
            raise AppendRejectedError(
                "APPEND of a new message into this folder requires "
                "an imap-scoped credential and a bound identity; refusing rather "
                "than silently discarding"
            )
        try:
            self._imap_client.import_message(self._identity, folder, raw)
        except PosternError as exc:
            if exc.status in (401, 403):
                raise AppendRejectedError(
                    "APPEND import requires an imap-scoped credential"
                ) from exc
            raise AppendRejectedError(f"APPEND import failed: {exc}") from exc

    def expunge(self):
        """Hard-delete messages marked \\Deleted; return sequence numbers high-to-low."""
        self._ensure_loaded()
        if self._empty:
            return []
        if not self._delete_writable and not self._is_drafts:
            return []

        remove_at: List[int] = []
        for i, summary in enumerate(self._summaries):
            if not summary.deleted:
                continue
            try:
                if self._is_drafts:
                    if summary.message_id in self._draft_revisions:
                        # #352 §2.4.1: already superseded in place by an autosave
                        # PUT (see _append_draft) -- the row is NOT gone, it was
                        # rewritten under a new uid; deleting it now would destroy
                        # the just-saved revision. Just drop the stale local row.
                        self._draft_revisions.discard(summary.message_id)
                    elif self._imap_client is not None and self._identity:
                        self._imap_client.delete_imap_draft(self._identity, summary.message_id)
                    else:
                        raise ReadOnlyError(
                            "EXPUNGE of a draft requires an imap-scoped credential "
                            "and a bound identity"
                        )
                else:
                    delete_client = self._delete_client or self._client
                    delete_client.delete_message(summary.message_id)
            except PosternError as exc:
                if exc.status in (401, 403):
                    raise ReadOnlyError(
                        "EXPUNGE was refused: this credential cannot delete (a service door needs "
                        "POSTERN_API_TOKEN_DELETE; a user credential needs the delete scope)",
                    ) from exc
                raise ReadOnlyError(f"EXPUNGE failed: {exc}") from exc
            remove_at.append(i)

        expunged_seqs = [i + 1 for i in reversed(remove_at)]
        for i in reversed(remove_at):
            del self._summaries[i]
        return expunged_seqs

    def _matches_own_filter(self, mailbox_value: Optional[str]) -> bool:
        """Would a row with this `mailbox` placement still appear in THIS view?

        Mirrors the server-side predicate list_messages(mailbox=self._mailbox_filter)
        applies: "all" sees every placement; trash/junk/archive see only their own
        exact placement; the direction-default views (INBOX/Sent, mailbox_filter is
        None) see only unplaced (mailbox IS NULL) rows. Used after a soft-move to
        decide whether the row genuinely LEFT this session's snapshot (#352 review:
        COPY/MOVE from All to Trash must not strip a row All still owns).
        """
        if self._mailbox_filter == "all":
            return True
        if self._mailbox_filter in ("trash", "junk", "archive"):
            return mailbox_value == self._mailbox_filter
        return mailbox_value is None

    def soft_move_fetched_messages(
        self,
        fetched,
        mailbox: Optional[str],
        *,
        required_direction: Optional[str] = None,
    ) -> List[int]:
        """Soft-move fetched messages via POST /api/messages/move (#352).

        mailbox is archive|trash|junk, or None to restore to the direction-default
        view. `required_direction` (#352 core unblocker 5) rejects a restore whose
        source messages do not match the destination's direction (e.g. an outbound
        Sent copy restored to INBOX, or an inbound message restored to Sent) --
        checked BEFORE the move so a mixed batch fails atomically, never partially.

        Returns the 1-based sequence numbers (descending) that were actually
        REMOVED from this view's live snapshot -- i.e. rows that no longer match
        this mailbox's own filter after the move (see _matches_own_filter). The
        caller (server._cbMoved) emits an untagged EXPUNGE for exactly these,
        for BOTH COPY and MOVE: this mailbox mutates the SAME exclusive placement
        either way (there is no real dual-membership COPY here), so a client that
        is not told via EXPUNGE would hold a stale, now-wrong sequence mapping
        regardless of which verb it used (the bug locked in by the old
        test_copy_emits_no_untagged_expunge).
        """
        self._ensure_loaded()
        if self._empty or self._is_drafts:
            raise ReadOnlyError("move is not enabled on this mailbox")
        if self._role_queue:
            # #404: a COPY/MOVE out of a shared role queue would soft-place
            # estate-wide state on behalf of every other member (the message
            # leaves the queue for all of them). That is queue-handled workflow,
            # deliberately not modeled yet, so refuse loudly instead of letting
            # one member silently clear another member queue.
            raise ReadOnlyError(
                "this folder is a shared role queue; COPY/MOVE out of it is not supported"
            )
        items = [(seq, msg._summary) for seq, msg in fetched]
        if not items:
            return []
        if required_direction is not None:
            bad = [s.message_id for _seq, s in items if s.direction != required_direction]
            if bad:
                raise ReadOnlyError(
                    f"cannot restore {required_direction!r}-incompatible message(s) "
                    "to this folder"
                )
        ids = [s.message_id for _seq, s in items]
        try:
            self._organize().move_messages(ids, mailbox)
        except PosternError as exc:
            raise ReadOnlyError(f"move failed: {exc}") from exc
        moved_ids = set(ids)
        remove_at: List[int] = []
        for i, s in enumerate(self._summaries):
            if s.message_id not in moved_ids:
                continue
            s.mailbox = mailbox
            if not self._matches_own_filter(mailbox):
                remove_at.append(i)
        removed_seqs = sorted((i + 1 for i in remove_at), reverse=True)
        for i in reversed(remove_at):
            del self._summaries[i]
        return removed_seqs

    def copy_or_move(
        self,
        messages,
        uid,
        mailbox: Optional[str],
        *,
        required_direction: Optional[str] = None,
    ) -> List[int]:
        """Resolve the source rows AND move them, as ONE serialized operation (#492).

        COPY/MOVE crossed into the pool TWICE: the door fetched the source rows, and the
        move ran from the callback on that fetch. Between the two, the reactor is free, so
        a pipelined EXPUNGE or a poll tick could delete rows from the same snapshot after
        the sequence numbers had been resolved and before they were used -- and the
        untagged EXPUNGE the caller then emits carries positions that no longer mean what
        the client thinks. Queueing alone cannot fix that: two entries are two turns by
        definition. The two halves have to be ONE entry, which is this method.

        Returns exactly what soft_move_fetched_messages returns: the 1-based sequence
        numbers (descending) that actually LEFT this view.
        """
        return self.soft_move_fetched_messages(
            self.fetch(messages, uid), mailbox, required_direction=required_direction
        )

    def delete_fetched_messages(self, fetched) -> List[int]:
        """Back-compat alias: soft-move to trash (prefer soft_move_fetched_messages)."""
        return self.soft_move_fetched_messages(fetched, "trash")

    def destroy(self):
        raise ReadOnlyError("postern-imap is read-only; mailboxes cannot be destroyed")


    # --- IMailbox: listeners (live refresh via a poll while selected) ---

    def addListener(self, listener):
        # Twisted registers the IMAP4Server protocol as a listener on SELECT; we
        # push untagged EXISTS to it from the poll so new mail surfaces mid-session.
        self._listeners.append(listener)
        self._maybe_start_poll()
        return None

    def removeListener(self, listener):
        try:
            self._listeners.remove(listener)
        except ValueError:
            pass
        if not self._listeners:
            self._stop_poll()
        return None

    def refresh_now(self) -> int:
        """BLOCKING: read the store, grow the snapshot, return how many arrived.

        THE READ HALF of the live poll (#485), and the only half that talks to the worker.
        It runs in the reactor THREADPOOL, never on the reactor thread: _refresh is a
        body-free worker read, and #416 part 2 measured that one blocking worker call on
        the single reactor thread stalls EVERY connected client for the call full
        duration (up to api_timeout). Both callers reach it through that seam -- do_NOOP
        through ThreadedMailbox (threaded._DEFERRED_METHODS), the timed tick through
        _dispatch -- and nothing in here touches a listener or a transport, which is
        precisely what makes running it off the reactor safe.

        The same append-only, body-free refresh either caller wants: new arrivals grow
        EXISTS at the high end, existing sequence numbers and UIDs are untouched (RFC 3501
        forbids renumbering). A no-op before the snapshot is loaded (a NOOP racing the
        lazy load) or on a folder that stores nothing.

        Errors are NOT swallowed here. They cross the Deferred to the caller, which
        decides: both callers log and carry on, because a transient store blip must never
        fail a NOOP or tear down the poll loop.

        NOT serialized by this method (#492). It used to take a mutex against itself; the
        ordering now belongs to the mailbox SerialQueue, which both callers enter through
        run_serialized, so two refreshes cannot be in flight together and neither can a
        refresh and a store. Calling this directly, off the queue, is a caller bug.
        """
        if not self._loaded or self._empty:
            return 0
        return self._refresh()

    def notify_new_messages(self, added: int) -> int:
        """REACTOR THREAD ONLY: push untagged EXISTS for `added` new arrivals.

        THE NOTIFY HALF of the split (#485). listener.newMessages writes to the protocol
        transport, and a Twisted transport write from a pool thread is a corruption class
        rather than a stall, so this half never moves off the reactor and is deliberately
        absent from threaded._DEFERRED_METHODS (a proxy that pooled it would move the push
        off the reactor, which is the failure the split exists to avoid).

        Dead listeners are pruned FIRST: the read half now finishes in a later reactor
        turn than the one it started in, so the client that triggered it can be gone by
        the time this runs (IMAP4Server.connectionLost does not removeListener on an
        abrupt drop). Returns `added` so it can sit unchanged in a Deferred chain.
        """
        if not added:
            return 0
        self._listeners = [l for l in self._listeners if _listener_alive(l)]
        count = len(self._summaries)
        for listener in list(self._listeners):
            listener.newMessages(count, None)
        return added

    def _dispatch(self, fn):
        """Run a blocking mailbox read off the reactor thread; returns a Deferred.

        threaded.in_pool is the real seam (and itself runs the work inline when no reactor
        is running, so a reactor-less caller still gets an already-fired Deferred).
        self._pool is the test-only override; see __init__.
        """
        if self._pool is not None:
            return self._pool(fn)
        from .threaded import in_pool

        return in_pool(fn)

    def run_serialized(self, fn):
        """THE seam every worker-touching mailbox operation enters; returns a Deferred.

        One at a time, in submission order, per mailbox instance (#492). Twisted does not
        serialize commands per connection, so without this two commands against the same
        snapshot run concurrently in the pool and the second resolves sequence numbers
        against rows the first is deleting. Both entry points are here and there is no
        third: ThreadedMailbox routes every deferred-capable method through it, and
        _poll_tick submits its own refresh through it.

        Submit a COMPOUND operation as ONE callable (see copy_or_move). Two submissions
        are two turns, and another operation may run between them.
        """
        return self._serial.run(fn)

    def _maybe_start_poll(self) -> None:
        if (
            self._poll is not None
            or self._empty
            or self._poll_seconds <= 0
            or not self._listeners
        ):
            return
        from twisted.internet.task import LoopingCall

        self._poll = LoopingCall(self._poll_tick)
        if self._clock is not None:
            self._poll.clock = self._clock
        # now=False: do not poll immediately (SELECT already loaded the snapshot).
        self._poll.start(self._poll_seconds, now=False).addErrback(self._poll_crashed)

    def _stop_poll(self) -> None:
        if self._poll is not None and self._poll.running:
            self._poll.stop()
        self._poll = None

    def _poll_tick(self):
        """One timed poll: refresh in the pool, push EXISTS back on the reactor (#485).

        RETURNS THE DEFERRED, and that return is what stops ticks from overlapping:
        LoopingCall does not schedule the next interval until the previous call Deferred
        fires, so a refresh slower than POSTERN_IMAP_POLL_SECONDS delays the next tick
        instead of stacking a second worker read on top of the first. Returns None when
        there is nothing to poll for, which LoopingCall treats as an instant tick.
        """
        # IMAP4Server.connectionLost does NOT call removeListener on an abrupt
        # client disconnect (only CLOSE / SELECT-away / idle-timeout do), so the
        # poll prunes listeners whose transport is gone and stops itself when none
        # remain. That bounds any orphaned poll to a single interval and self-heals.
        self._listeners = [l for l in self._listeners if _listener_alive(l)]
        if not self._listeners:
            self._stop_poll()
            return None
        listeners = len(self._listeners)

        def refresh() -> int:
            # Timed inside the POOL: elapsed_ms is the refresh own duration. Before #485
            # it was also the per-tick reactor stall, which is exactly the measurement
            # that got this split filed (see imap/MEASUREMENT.md).
            with self._meter.timed("poll_refresh", direction=self._direction or "all") as span:
                added = self.refresh_now()
                span.set(added=added, listeners=listeners)
                return added

        # #492: the timed poll takes its turn like every other operation. It used to go
        # straight to the pool through _dispatch, which is precisely the side door that
        # let a tick land in the middle of a client STORE or EXPUNGE.
        d = self.run_serialized(refresh)
        d.addCallback(self._cb_poll_notify)
        d.addErrback(self._eb_poll_failed)
        return d

    def _cb_poll_notify(self, added: int) -> int:
        """Back on the reactor thread, with the read already done: push the EXISTS."""
        if not added:
            return 0
        from twisted.python import log

        log.msg(
            "postern-imap: %d new message(s); pushing EXISTS to %d listener(s)"
            % (added, len(self._listeners))
        )
        return self.notify_new_messages(added)

    def _eb_poll_failed(self, failure) -> int:
        """A store blip must not tear down the loop (pre-#485 behavior, kept).

        The failure is CONSUMED rather than re-raised: a Failure returned from here would
        errback the LoopingCall own Deferred and stop the poll for the rest of the session
        (_poll_crashed), turning one transient 5xx into a mailbox that never sees new mail
        again. _poll_crashed stays for what it actually means -- the loop itself broke,
        not a call inside it.
        """
        from twisted.python import log

        log.err(failure, "postern-imap: mailbox poll failed")
        return 0

    def _poll_crashed(self, failure) -> None:
        from twisted.python import log

        log.err(failure, "postern-imap: mailbox poll loop stopped")
        self._poll = None


def _listener_alive(listener) -> bool:
    """True unless we can prove the listener's connection is gone.

    A real IMAP4Server carries a transport whose `connected` flag drops to false
    after the socket closes; a test listener without a transport is assumed alive
    (we cannot tell, so we never prune it).
    """
    if not hasattr(listener, "transport"):
        return True
    transport = listener.transport
    if transport is None:
        return False
    return bool(getattr(transport, "connected", True))
