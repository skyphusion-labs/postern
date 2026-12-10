"""The Twisted IMAP4 server: wire a portal to a listening factory.

`build_factory(cfg)` returns a protocol factory whose IMAP4Server instances are
backed by the #32 auth portal (auth.build_portal). Twisted's IMAP4Server already
defers LOGIN to `self.portal.login(IUsernamePassword, None, IAccount)`, so wiring
auth is just setting `proto.portal`.

`run(cfg)` binds the listener (plain TCP, or TLS when a cert+key are configured)
and starts the reactor.

Twisted is imported here and in the adapter modules only; the pure layers
(client, rfc822, config, the resolve_token half of auth) never drag in Twisted.

Security note: the IMAP password is a Postern API token (or, in fixed mode, a
chosen password). Run behind TLS (set POSTERN_IMAP_TLS_CERT/KEY) or on loopback
fronted by stunnel; do not expose a plaintext listener to the internet.
"""

from __future__ import annotations

import copy
import re
import sys
from typing import Optional

from twisted.cred import credentials
from twisted.cred.error import UnauthorizedLogin
from twisted.internet import protocol
from twisted.internet.defer import Deferred, maybeDeferred
from twisted.mail import imap4
from twisted.python import log
from twisted.python.compat import networkString

from .auth import build_portal
from .limit import LoginLimited
from .config import DOOR_MAX_CHECK_MISSES, Config
from .fetchwarm import fetch_reads
from .mailbox import MailboxLoadError, _read_message_bytes
from .proxywrap import wrap_listener_factory
from .rfc822 import fix_bodystructure_disposition
from .threaded import configure_pool_watch, in_pool

# The three SEARCH keys whose single-term form we can push to the store's substr
# endpoint (#148). Maps the RFC 3501 search key to the /api/search field selector
# (CONTRACT 10.8 / #216 mode=substr). FROM/TO are deliberately absent: the endpoint
# has no field=from/to and field=text cannot isolate a single header, so those stay
# on the stock manual-search fallback.
_SUBSTR_SEARCH_FIELD = {b"SUBJECT": "subject", b"BODY": "body", b"TEXT": "text"}

# SEARCH keys whose VALUE argument(s) Twisted's manual-search matchers compare
# against str data -- str headers from getHeaders(), or parseTime() on a date
# string -- so the wire BYTES arg must be decoded to str before the stock manual
# path runs, or the matcher raises "cannot use a string pattern on a bytes-like
# object" and the command returns BAD (#218/#222). Grounded in the RFC 3501 6.4.4
# search-key grammar.
#   * _SEARCH_STR_ARG1: keys with ONE string/date value arg (a header substring,
#     or a DD-Mon-YYYY date).
#   * _SEARCH_STR_ARG2: HEADER takes TWO string args (field-name, then value).
# Everything NOT listed here deliberately keeps its wire bytes:
#   * BODY/TEXT match via text.strFile against getBodyFile() (a BytesIO), so their
#     arg MUST stay bytes;
#   * UID and a bare message-set token feed parseIdList(), which splits on b"," --
#     bytes;
#   * the KEY tokens themselves stay bytes so _singleSearchStep's membership test
#     against _requiresLastMessageInfo ({b"OR", b"UID", b"NOT"}) still matches and
#     OR/NOT/UID keep their lastIDs argument.
# So a blind "decode every token" is WRONG -- it breaks BODY/TEXT, message-set, and
# OR/NOT/UID dispatch. This selective, arity-aware decode is the compliant
# workaround for the upstream Twisted str/bytes bug (the upstream report stays open,
# tracked on #222; our decode is the fix that lets real clients populate folders).
_SEARCH_STR_ARG1 = frozenset(
    {
        b"FROM", b"TO", b"CC", b"BCC", b"SUBJECT",
        b"BEFORE", b"ON", b"SINCE", b"SENTBEFORE", b"SENTON", b"SENTSINCE",
    }
)
_SEARCH_STR_ARG2 = frozenset({b"HEADER"})
# Keys that take a value arg we must NOT decode (kept as wire bytes). Listed so the
# walker consumes the arg positionally and never re-reads a value as a key -- e.g.
# BODY "SINCE" must not treat the body term "SINCE" as a date key.
_SEARCH_BYTES_ARG1 = frozenset(
    {b"BODY", b"TEXT", b"UID", b"LARGER", b"SMALLER", b"KEYWORD", b"UNKEYWORD"}
)

# A LOGIN / AUTHENTICATE command line carries the password INLINE (e.g.
# `a02 LOGIN "user" "secret"`). The #218 wire-trace lever (POSTERN_IMAP_WIRE_TRACE)
# logs received command lines, so we MUST redact those args BEFORE the line reaches
# the logger -- at capture, never at read -- or the trace would leak the password.
_WIRE_TRACE_REDACT = re.compile(rb"^(\s*\S+\s+(?:LOGIN|AUTHENTICATE))\b.*$", re.IGNORECASE)


_CRED_CMD = re.compile(rb"^\s*(\S+)\s+(?:LOGIN|AUTHENTICATE)\b", re.IGNORECASE)


def _trace_inbound(line: bytes, open_tag: Optional[bytes]) -> tuple[bytes, Optional[bytes]]:
    """Redact one received line for the wire trace.

    A LOGIN or AUTHENTICATE line is redacted and opens a credential command.
    Every received line until that command's tagged response is replaced, so a
    password that arrives on the following line is not written out.
    """
    if open_tag:
        return b"<REDACTED>", open_tag
    match = _CRED_CMD.match(line)
    tag = match.group(1) if match else None
    return _redact_wire_trace(line), tag


def _append_byte_limit(protocol) -> int:
    """The APPEND literal ceiling for this connection, in octets.

    Falls back to the worker import ceiling when the factory has no config,
    which is what a unit that builds a bare protocol sees.
    """
    from .config import DEFAULT_MAX_APPEND_BYTES

    cfg = getattr(getattr(protocol, "factory", None), "_cfg", None)
    n = getattr(cfg, "max_append_bytes", None)
    if isinstance(n, int) and n > 0:
        return n
    return DEFAULT_MAX_APPEND_BYTES


def _redact_wire_trace(line: bytes) -> bytes:
    """Redact a credential-bearing IMAP command line for the wire trace (#218).

    Keeps only `<tag> LOGIN` / `<tag> AUTHENTICATE` and replaces everything after the
    command word with ` <REDACTED>`; any non-credential line passes through unchanged.
    Note: this door advertises no SASL mechanism and known clients (iOS Mail included)
    send LOGIN as inline quoted strings, which this catches. A LOGIN that splits an
    argument into a literal leaves the rest of the command on the next received line.
    `_trace_inbound` redacts that line too, until the tagged response. Redaction
    happens AT CAPTURE."""
    return _WIRE_TRACE_REDACT.sub(rb"\1 <REDACTED>", line)


# RFC 6855: a server that has not had UTF8=ACCEPT enabled MUST refuse an APPEND whose
# HEADERS carry 8-bit characters. Ours refused already, but only by accident and with a
# useless diagnostic: the 8-bit header parsed to an email.header.Header, a .strip() on it
# raised AttributeError, and mailbox.addMessage caught it in its generic handler, so the
# client was told "APPEND failed: Header object has no attribute strip" (#517). The
# outcome was right and the reason was noise. This makes the refusal explicit and
# attributable BEFORE any parse, which also means the fix to header_text (which stops the
# AttributeError) cannot silently start ACCEPTING 8-bit APPENDs in the gap before the
# UTF8=ACCEPT gate lands in #504.
_UTF8_APPEND_REFUSAL = (
    b"[CANNOT] APPEND failed: this message carries 8-bit characters in its headers; "
    b"RFC 6855 requires the connection to negotiate ENABLE UTF8=ACCEPT first"
)


def _has_8bit_headers(raw: bytes) -> bool:
    """True when the APPEND header block holds a byte outside US-ASCII.

    Scoped to the HEADER block on purpose. RFC 6855 gates header characters; an 8-bit
    BODY is ordinary 8BITMIME traffic and refusing it would break normal mail. The header
    block is everything before the first empty line, and a message with no empty line is
    all headers.
    """
    head = raw
    for sep in (b"\r\n\r\n", b"\n\n"):
        if sep in raw:
            head = raw.split(sep, 1)[0]
            break
    return any(b > 127 for b in head)


class PosternIMAP4Server(imap4.IMAP4Server):
    """IMAP4Server that returns a tagged NO (not BAD) for a refused APPEND.

    RFC 3501: a well-formed APPEND the server declines is a tagged NO. Twisted's
    do_APPEND maps every addMessage failure to BAD via the (name-mangled) __ebAppend
    handler, so we override it: a deliberate reject we raise as a MailboxException
    (e.g. AppendRejectedError on a placeholder folder, #109) becomes NO with the
    reason text; any other (unexpected) failure keeps the BAD + log behaviour. This
    is a deliberate, documented conformance shim; if a future Twisted renames the
    handler the override simply stops applying and the response degrades to BAD (the
    APPEND still fails -- no silent data loss either way).
    """

    def connectionMade(self):
        # Disable Nagle on the accepted socket. The RFC822/BODY[] response is written as
        # several segments (the {size} literal line, the body, the trailing ")"); with
        # Nagle on, the small trailing segment waits for the client's ACK, which the
        # client's delayed-ACK timer holds ~40ms -- a ~40ms stall on EVERY message open
        # (measured: FETCH RFC822 ~50ms vs FETCH ENVELOPE ~0.8ms on loopback). A mail
        # client opening or backfilling many messages pays it per message (#229).
        # RFC 6855 (#504) starts OFF for every connection, and this default is what
        # guarantees no byte moves for any client that exists today: the extension can
        # only change a response on a connection that has explicitly run ENABLE.
        self._utf8_accept = False
        imap4.IMAP4Server.connectionMade(self)
        try:
            self.transport.setTcpNoDelay(True)  # type: ignore[union-attr]  # None raises AttributeError, caught below
        except (AttributeError, RuntimeError):
            # PROXY-wrapped / TLS transports may not expose setTcpNoDelay; harmless.
            pass
        self._enable_tcp_keepalive()

    # #1037 M4: a client that vanished without a FIN (a phone leaving wifi) must not hold its
    # slot for the life of the credential. The post-login idle timeout (Twisted's POSTAUTH_TIMEOUT,
    # 30 min, the RFC 3501 floor) frees a silent one; keepalive frees a half-open one in about
    # keepalive_seconds + 60 s. The factory sets both from the config.
    _tcp_keepalive_seconds = 60
    # Probe interval and count after the idle time (the kernel then waits count * interval).
    _KEEPALIVE_INTERVAL = 15
    _KEEPALIVE_COUNT = 4

    def _raw_socket(self):
        """The TCP socket under this connection, or None.

        Behind the PROXY wrapper on the TLS stack, `transport.getHandle()` is the OpenSSL
        memory-BIO object, which has no socket; walk down the transport chain to the layer
        whose handle is a real socket."""
        import socket

        t = self.transport
        for _ in range(4):
            if t is None:
                return None
            getter = getattr(t, "getHandle", None)
            if getter is not None:
                try:
                    handle = getter()
                except (AttributeError, RuntimeError, OSError):
                    handle = None
                if isinstance(handle, socket.socket):
                    return handle
                if handle is not None and hasattr(handle, "setsockopt"):
                    return handle  # a listenSSL transport: an SSL connection over the socket
            t = getattr(t, "transport", None)
        return None

    def _enable_tcp_keepalive(self):
        seconds = self._tcp_keepalive_seconds
        if not seconds or seconds <= 0:
            return
        import socket

        try:
            self.transport.setTcpKeepAlive(1)  # type: ignore[union-attr]  # SO_KEEPALIVE
        except (AttributeError, RuntimeError, OSError) as exc:
            # TM S1: never silent. This swallow hid the proxied-connection gap in #1037.
            log.msg(f"postern-imap: could not enable TCP keepalive ({type(exc).__name__})")
            return
        sock = self._raw_socket()
        if sock is None:
            log.msg("postern-imap: TCP keepalive is on but its timers could not be set (no socket handle)")
            return
        # Idle time: TCP_KEEPIDLE on Linux, TCP_KEEPALIVE on macOS (Python names both when present).
        idle = getattr(socket, "TCP_KEEPIDLE", None) or getattr(socket, "TCP_KEEPALIVE", None)
        for opt, value in (
            (idle, seconds),
            (getattr(socket, "TCP_KEEPINTVL", None), self._KEEPALIVE_INTERVAL),
            (getattr(socket, "TCP_KEEPCNT", None), self._KEEPALIVE_COUNT),
        ):
            if opt is None:
                continue
            try:
                sock.setsockopt(socket.IPPROTO_TCP, opt, value)
            except (OSError, AttributeError):
                pass

    def _IMAP4Server__ebLogin(self, failure, tag):  # noqa: N802 (name-mangled Twisted hook)
        """A login refused because the account is at its connection limit is `NO [LIMIT]`
        (RFC 5530), not `NO LOGIN failed`, so a mail client says "too many connections" instead
        of asking for the password again (#1037 S1). Every other failure is Twisted's."""
        if failure.check(LoginLimited):
            self.sendNegativeResponse(tag, b"[LIMIT] too many connections for this account")
            return None
        return imap4.IMAP4Server._IMAP4Server__ebLogin(self, failure, tag)  # type: ignore[attr-defined]

    def authenticateLogin(self, user, passwd):
        """Defer LOGIN to the portal, tagging the credentials with the connection's
        peer address (#183).

        The #105 throttle keys token/fixed attempts on the SOURCE address instead
        of the attacker-chosen username (auth.build_portal / throttle_account), so
        the checker needs to know who is connecting. When PROXY protocol is on,
        the wrapper (proxywrap.py) has already swapped the transport's peer
        for the recovered real client IP, so getPeer() is the true source. The
        stock behavior is otherwise unchanged (portal.login with IUsernamePassword).
        """
        if not self.portal:
            raise UnauthorizedLogin()
        creds = credentials.UsernamePassword(user, passwd)
        peer = self.transport.getPeer() if self.transport is not None else None
        # UNIXAddress has no host attribute; None falls back to the shared bucket.
        setattr(creds, "peer_host", getattr(peer, "host", None))
        d = self.portal.login(creds, None, imap4.IAccount)
        d.addCallback(self._watch_credential)
        return d

    def _watch_credential(self, result):
        """#1008 (T8): give the account a way to end this connection when its door
        credential stops being valid, whichever command or poll finds out first."""
        avatar = result[1] if isinstance(result, tuple) and len(result) > 1 else None
        account = getattr(avatar, "account", avatar)
        if account is not None and hasattr(account, "on_credential_lost"):
            account.on_credential_lost = self._credential_lost
            if getattr(account, "holds_revocable_credential", False):
                self._door_account = account
                self._start_door_poll(account)
        return result

    # #1028: a connection that holds a revocable credential keeps checking it, whatever the
    # client is doing. Without this the only checks were a folder refresh (which the Drafts
    # folder never makes) and the client's next real command, so an idle Drafts client, or one
    # that never SELECTs, heard of a revoke late.
    _door_account = None
    _door_poll = None

    def _start_door_poll(self, account):
        from twisted.internet.task import LoopingCall

        seconds = getattr(account, "credential_check_seconds", 0)
        if seconds <= 0 or self._door_poll is not None:
            return
        self._door_poll = LoopingCall(self._door_loop_body)
        if self._door_clock is not None:
            self._door_poll.clock = self._door_clock
        # S4: the first tick lands a random fraction of one interval after login, and the loop is
        # then RE-PHASED from that tick: LoopingCall keeps its schedule on multiples of the interval
        # from its start, so restoring the interval alone moves only the first tick and clients that
        # reconnect together would tick together again from the second one on.
        self._door_every = seconds
        first = max(0.001, self._door_jitter() * seconds)
        self._door_poll.start(first, now=False).addErrback(self._door_poll_died)

    # Injectable for tests: the random source for the first-tick delay and the clock behind it.
    _door_jitter = staticmethod(__import__("random").random)
    _door_clock = None
    _door_every = 0
    _door_rephased = False

    def _door_loop_body(self):
        if not self._door_rephased and self._door_poll is not None and self._door_every:
            self._door_rephased = True
            from twisted.internet.task import LoopingCall

            old = self._door_poll
            fresh = LoopingCall(self._door_loop_body)
            if self._door_clock is not None:
                fresh.clock = self._door_clock
            self._door_poll = fresh
            # The next tick is one full interval after THIS one, so the phase follows the draw.
            fresh.start(self._door_every, now=False).addErrback(self._door_poll_died)
            old.stop()
        return self._door_tick()

    def _door_poll_died(self, failure):
        """The tick loop itself broke (not a check inside it, which is counted). An unwatched
        connection is not a safe one: fail CLOSED."""
        log.err(failure, "postern-imap: credential check loop stopped; closing the connection")
        poll, self._door_poll = self._door_poll, None
        if poll is not None and poll.running:
            poll.stop()  # the re-phased loop may still be live when the first one broke
        self._bye_credential_ended()

    def _stop_door_poll(self):
        poll, self._door_poll = self._door_poll, None
        if poll is not None and poll.running:
            poll.stop()

    def _door_tick(self):
        """One timed check. Returns the Deferred so ticks cannot overlap."""
        return self._door_liveness()

    # How many checks in a row may go unanswered (a 5xx, a timeout, an open breaker) before the
    # connection is closed. "Could not ask" is not "still valid": a Worker that is down cannot
    # vouch for the credential, and the client could not read new data or log in again anyway.
    _DOOR_MAX_MISSES = DOOR_MAX_CHECK_MISSES
    # A positive answer this young is reused, so a NOOP loop is not one Worker read each.
    _DOOR_FRESH_SECONDS = 5.0
    _door_pending = None
    _door_misses = 0
    _door_ok_at = None

    def _door_liveness(self):
        """Check the credential in the threadpool; None when there is nothing to ask.

        A 401 already ended the connection through the client hook. Any other failure is
        counted: it never ends the connection by itself and never fails a NOOP, but
        _DOOR_MAX_MISSES in a row close it. A positive answer resets the count.
        """
        import time

        account = self._door_account
        if account is None or getattr(self, "_credential_ended", False):
            return None
        if self._door_ok_at is not None and time.monotonic() - self._door_ok_at < self._DOOR_FRESH_SECONDS:
            return None
        # Checks in flight are shared: NOOPs pipelined before the first answer wait for it
        # instead of each starting a Worker read.
        if self._door_pending is not None:
            waiter = Deferred()

            def release(result):
                waiter.callback(None)
                return result

            self._door_pending.addBoth(release)
            return waiter
        d = in_pool(account.check_credential_live)
        self._door_pending = d

        def done(result):
            self._door_pending = None
            return result

        d.addBoth(done)
        d.addCallbacks(self._door_answered, self._door_unanswered)
        return d

    def _door_answered(self, _result):
        import time

        self._door_misses = 0
        self._door_ok_at = time.monotonic()

    def _door_unanswered(self, failure):
        from .client import PosternAuthError

        if failure.check(PosternAuthError):
            return None  # the Worker said no: the hook has already closed the connection
        self._door_misses += 1
        log.msg(
            "postern-imap: credential check unanswered (%d of %d): %s"
            % (self._door_misses, self._DOOR_MAX_MISSES, failure.getErrorMessage())
        )
        if self._door_misses >= self._DOOR_MAX_MISSES:
            self._bye_credential_ended()
        return None

    def connectionLost(self, reason=protocol.connectionDone) -> None:
        self._stop_door_poll()
        imap4.IMAP4Server.connectionLost(self, reason)

    def _credential_lost(self):
        """Any thread: hop to the reactor, then say BYE and close."""
        from twisted.internet import reactor

        reactor.callFromThread(self._bye_credential_ended)

    def _bye_credential_ended(self):
        if getattr(self, "_credential_ended", False):
            return
        self._credential_ended = True
        self._stop_door_poll()
        if self.transport is None:
            return
        log.msg("postern-imap: door credential ended, closing the connection")
        self.sendLine(b"* BYE credential no longer valid")
        self.transport.loseConnection()  # type: ignore[misc]

    def do_FETCH(self, tag, messages, query, uid=0):
        """FETCH with the response body hydrated in the threadpool, not the reactor (#457).

        #416 part 2 moved every worker call off the reactor thread EXCEPT this one.
        Twisted renders a FETCH by calling IMessage accessors (getHeaders, getBodyFile,
        getSize, getSubPart) straight from the protocol as it writes the response, and
        that path has no maybeDeferred seam, so a body hydration inside it froze the
        whole door for every connected client, once per rendered message, for up to
        api_timeout each time.

        The fix is a step, not a rewrite of the Twisted FETCH machinery: after mbox.fetch
        answers and before the messages reach __cbFetch, PRE-RUN the accessor reads the
        render is about to make (fetchwarm.fetch_reads) inside the pool. Everything
        memoizes, so the render then reads memory. The Twisted rendering path itself is
        untouched.

        Lazy hydration is PRESERVED, not traded away (#102): the reads are derived from
        the query, and each message applies its own summary-versus-body rules to them, so
        an ENVELOPE or header scan still fetches no body. A query needing nothing from
        the worker (FETCH UID FLAGS) produces no reads and skips the pool hop entirely.
        """
        if not query:
            return imap4.IMAP4Server.do_FETCH(self, tag, messages, query, uid)
        self._oldTimeout = self.setTimeout(None)
        (
            maybeDeferred(self.mbox.fetch, messages, uid=uid)  # type: ignore[union-attr,call-overload]  # mbox is set once SELECTED; Twisted types it None
            .addCallback(self._stamp_utf8)
            .addCallback(self._warm_fetch, query)
            .addCallback(iter)
            .addCallback(self._IMAP4Server__cbFetch, tag, query, uid)  # type: ignore[attr-defined]  # mypy does not model name mangling
            .addErrback(self._IMAP4Server__ebFetch, tag)  # type: ignore[attr-defined]  # mypy does not model name mangling
        )

    # dispatchCommand reads the class tuple by state name, not getattr(self, "do_FETCH"),
    # so the override only takes effect once it is rebound here.
    select_FETCH = (  # type: ignore[assignment]
        do_FETCH,
        imap4.IMAP4Server.arg_seqset,
        imap4.IMAP4Server.arg_fetchatt,
    )

    def _stamp_utf8(self, results):
        """Stamp this connection's RFC 6855 state onto the messages of ONE fetch (#504).

        THIS is where the connection-dependence lives, and it lives nowhere else. A
        message object exists for exactly one FETCH (see PosternIMAPMessage), the account
        and mailbox are per-connection (the portal logs in per connection), so a stamp
        here cannot leak into another client's response. The alternative, teaching the
        store or the projection about connections, is the layer violation this design
        exists to avoid: what form an id is STORED in is a worker question, what bytes
        THIS socket may receive is a door question.

        Returns the list so it can sit in the callback chain without changing it.
        """
        fetched = list(results)
        for _seq, msg in fetched:
            setter = getattr(msg, "set_utf8_accept", None)
            if setter is not None:
                setter(self._utf8_accept)
        return fetched

    def _warm_fetch(self, results, query):
        """Pre-run the accessor reads of the render in the pool; pass the messages through.

        Returns the fetch result UNCHANGED. The warm can only move where a wait happens,
        never what the FETCH answers: PosternIMAPMessage.prehydrate swallows its own
        failures and the render re-raises them from the memo.
        """
        reads = fetch_reads(query)
        if not reads:
            return results
        fetched = list(results)
        warmable = [
            msg for _seq, msg in fetched if callable(getattr(msg, "prehydrate", None))
        ]
        if not warmable:
            return fetched

        def warm():
            for msg in warmable:
                msg.prehydrate(reads)
            return fetched

        return in_pool(warm)

    def _IMAP4Server__ebAppend(self, failure, tag):  # overrides IMAP4Server.__ebAppend
        if failure.check(imap4.MailboxException):
            self.sendNegativeResponse(
                tag, b"APPEND failed: " + networkString(str(failure.value))
            )
            return
        self.sendBadResponse(tag, b"APPEND failed: " + networkString(str(failure.value)))
        log.err(failure)

    def _ebSelectWork(self, failure, cmdName, tag):  # overrides IMAP4Server._ebSelectWork
        """Map an upstream mailbox-load failure on SELECT/EXAMINE to a tagged NO (#144).

        Twisted's stock _ebSelectWork answers every SELECT-path failure with a tagged
        BAD 'Server error' and log.err()s the traceback. A transient store/auth blip on
        the lazy load (`_ensure_loaded`, surfaced via getMessageCount in _cbSelectWork)
        is not a protocol error: it should degrade to a clean tagged NO with an
        [UNAVAILABLE] hint (RFC 5530) the client can retry, with no noisy traceback. A
        MailboxLoadError gets that treatment; any other (genuinely unexpected) failure
        keeps the stock BAD + log so real defects stay loud. Name-unmangled single
        underscore, so this is a plain override; if a future Twisted renames it the
        response simply degrades to the stock BAD (no crash, SELECT still fails).
        """
        if failure.check(MailboxLoadError):
            self.sendNegativeResponse(
                tag,
                b"[UNAVAILABLE] " + cmdName + b" failed: " + networkString(str(failure.value)),
            )
            return
        self.sendBadResponse(tag, cmdName + b" failed: Server error")
        log.err(failure)

    def _cbSelectWork(self, mbox, cmdName, tag):
        """SELECT/EXAMINE with the RFC 3501 6.3.1 SHOULD fields Twisted's stock
        _cbSelectWork omits: UIDNEXT and PERMANENTFLAGS (#218). Apple Mail drives
        folder population off the SELECT response and is intolerant of a missing
        UIDNEXT; the stock response emitted only EXISTS/RECENT/FLAGS/UIDVALIDITY, so
        we add:
          * OK [UIDNEXT n]         -- mbox.getUIDNext() (the store already knows it;
                                      STATUS returns it), so a client can size its sync.
          * OK [PERMANENTFLAGS ...] -- writability-dependent (see below).
        FLAGS reports every keyword a FETCH can actually return (the selected-view
        getFlags was widened to \\Seen + the Trusted/Untrusted + Inbound/Outbound
        keywords), so a client is never handed an unannounced keyword.

        Writability + PERMANENTFLAGS (#218 Experiment A): almost every folder is
        READ-ONLY, so the mode is READ-ONLY and PERMANENTFLAGS is the empty list. The
        ONE exception is Notes (mbox.isWriteable() True): round 5 convicted, on the
        live device trace, that a read-only Notes folder fails Apple's Notes-over-IMAP
        provisioning -- iOS SELECTs Notes, sees [READ-ONLY]/PERMANENTFLAGS (), gives up
        WITHOUT ever attempting a write (window-wide APPEND count = 0), never advances
        to INBOX, and the whole account is left unverified (so maild never syncs Mail).
        Experiment A answers Notes with READ-WRITE + the RFC-standard writable set + \\*
        (the normal read-write mailbox signal iOS needs) so provisioning completes. This
        is a SIGNAL, not a storage promise: an actual STORE/APPEND to Notes is still
        refused with a loud tagged NO (mailbox.store raises ReadOnlyError, addMessage
        AppendRejectedError), so nothing is ever silently dropped. EXAMINE stays
        READ-ONLY for every folder (protocol requires it). The louder, data-lossy
        alternative (no-op-accept APPEND) is Experiment B, gated on Conrad's explicit
        word. None of this changes message identity or the body projection, so NO
        UIDVALIDITY bump (Notes is empty -- nothing cached to invalidate). Plain
        override (name-unmangled; _selectWork calls self._cbSelectWork), so a future
        Twisted rework simply degrades this to the stock (still-valid) response."""
        if mbox is None:
            self.sendNegativeResponse(tag, b"No such mailbox")
            return
        if "\\noselect" in [flag.lower() for flag in mbox.getFlags()]:
            self.sendNegativeResponse(tag, b"Mailbox cannot be selected")
            return
        flags = [networkString(flag) for flag in mbox.getFlags()]
        # EXAMINE is read-only by protocol regardless of the mailbox; only SELECT of a
        # writable-signalling mailbox (Notes, #218 Experiment A) reports READ-WRITE.
        writable = mbox.isWriteable() and cmdName != b"EXAMINE"
        self.sendUntaggedResponse(b"%d EXISTS" % (mbox.getMessageCount(),))
        self.sendUntaggedResponse(b"%d RECENT" % (mbox.getRecentCount(),))
        self.sendUntaggedResponse(b"FLAGS (" + b" ".join(flags) + b")")
        if writable:
            # The flags this mailbox actually persists, from mbox.getPermanentFlags():
            #   * a seen-writable real view (INBOX/Sent/All) -> (\\Seen), so a client's
            #     mark-read sticks (#seen);
            #   * Notes (#218 Experiment A) -> the RFC-standard writable set + \\*, the
            #     "normal read-write mailbox" signal iOS needs to finish provisioning.
            # It is a SIGNAL of what is settable, not a blanket storage promise: APPEND
            # of a new message and any flag other than \\Seen are still refused with a
            # loud tagged NO (mailbox.store / addMessage), so nothing is silently dropped.
            perm = " ".join(mbox.getPermanentFlags()).encode("ascii")
            self.sendPositiveResponse(None, b"[PERMANENTFLAGS (" + perm + b")]")
        else:
            # Read-only folder (EXAMINE, or a view that persists nothing): PERMANENTFLAGS
            # is the empty list (no \\* -- new keywords cannot be created either).
            self.sendPositiveResponse(None, b"[PERMANENTFLAGS ()] No permanent flags permitted")
        # #seen: RFC 3501 6.3.1 OK [UNSEEN n] points the client at its first unread
        # message. Sent only when there IS unread mail and the mailbox tracks it
        # (getattr-guard: a future/other IMailbox may not implement firstUnseen).
        first_unseen = getattr(mbox, "firstUnseen", lambda: 0)()
        if first_unseen:
            self.sendPositiveResponse(None, b"[UNSEEN %d]" % (first_unseen,))
        self.sendPositiveResponse(None, b"[UIDVALIDITY %d]" % (mbox.getUIDValidity(),))
        self.sendPositiveResponse(None, b"[UIDNEXT %d]" % (mbox.getUIDNext(),))
        s = writable and b"READ-WRITE" or b"READ-ONLY"
        mbox.addListener(self)
        self.sendPositiveResponse(tag, b"[" + s + b"] " + cmdName + b" successful")
        self.state = "select"
        self.mbox = mbox

    def _IMAP4Server__ebStatus(self, failure, tag, box):  # overrides IMAP4Server.__ebStatus
        """Fix the STATUS error path: bytes-safe response + upstream-error -> NO (#143).

        Twisted 26.4.0's __ebStatus builds `b"STATUS " + box + ...` where `box` is a
        str (the parsed mailbox name), so a STATUS whose backend call FAILS raises
        `TypeError: can't concat str to bytes` inside the errback -- an unhandled error
        on a hostile/buggy client's malformed or failing STATUS. We rebuild the response
        with bytes throughout (encode the box name as imap4-utf-7, matching __cbStatus),
        and additionally map our transient mailbox-load failure (MailboxLoadError, e.g. a
        stale read token / upstream 5xx surfaced via requestStatus) to a clean tagged NO
        with an [UNAVAILABLE] hint instead of a BAD. Any other failure keeps a bytes-safe
        BAD + log so unexpected defects stay loud. Name-mangled like __ebAppend; if a
        future Twisted renames the handler the override stops applying and STATUS simply
        falls back to the library default (the command still fails -- no silent loss)."""
        box_bytes = box.encode("imap4-utf-7") if isinstance(box, str) else box
        if failure.check(MailboxLoadError):
            self.sendNegativeResponse(
                tag,
                b"[UNAVAILABLE] STATUS "
                + box_bytes
                + b" failed: "
                + networkString(str(failure.value)),
            )
            return
        self.sendBadResponse(
            tag, b"STATUS " + box_bytes + b" failed: " + networkString(str(failure.value))
        )
        log.err(failure)

    def do_NOOP(self, tag):
        """Refresh the selected mailbox on NOOP so new mail surfaces on demand (#102).

        RFC 3501 6.1.2: NOOP is a client explicit poll for status updates, and any
        command may carry untagged status. Twisted stock do_NOOP only acks, so a
        NOOP-polling client (or any client between timed polls, or with the poll off)
        never saw new mail.

        THE REFRESH RUNS OFF THE REACTOR THREAD (#485). It is a blocking worker read, and
        Thunderbird and Apple Mail send NOOP on a keep-alive cadence per connection, so
        running it here stalled every OTHER connected client for the read duration (up to
        api_timeout) on the door most frequent command. mbox.refresh_now goes through the
        threadpool seam (ThreadedMailbox); the untagged EXISTS push stays on the reactor
        because it writes to the protocol transport (mbox.notify_new_messages), which is
        the whole reason this is a split and not a wrapper.

        ORDER IS PRESERVED: the EXISTS is pushed from the callback, before the tagged OK
        that addBoth appends, so a client still learns about new mail within the NOOP it
        asked with. A failed refresh is logged and the NOOP still answers OK -- a store
        blip is not a protocol error. Only meaningful in the selected state (mbox set);
        every other state takes the stock synchronous path unchanged.
        """
        mbox = getattr(self, "mbox", None)
        refresh = getattr(mbox, "refresh_now", None)
        # #1028: a revocable credential is checked on every NOOP, whatever the folder (or none).
        live = self._door_liveness()
        if not callable(refresh):
            if live is None:
                imap4.IMAP4Server.do_NOOP(self, tag)
                return None
            live.addBoth(lambda _ignored: imap4.IMAP4Server.do_NOOP(self, tag))
            return live
        d = live if live is not None else maybeDeferred(lambda: None)
        d.addCallback(lambda _ignored: maybeDeferred(refresh))
        d.addCallback(self._cbNoopRefresh, mbox)
        d.addErrback(self._ebNoopRefresh)
        d.addBoth(lambda _ignored: imap4.IMAP4Server.do_NOOP(self, tag))
        return d

    def _cbNoopRefresh(self, added, mbox):
        """On the reactor thread: push the untagged EXISTS the refresh earned."""
        notify = getattr(mbox, "notify_new_messages", None)
        if added and callable(notify):
            notify(added)
        return added

    def _ebNoopRefresh(self, failure):
        """A refresh that failed must not fail the NOOP (pre-#485 behavior, kept).

        poll_now used to swallow this itself; with the read in the pool the failure
        arrives as a Failure instead, and it is consumed HERE so the tagged OK still goes
        out and trial never sees an unhandled error.
        """
        log.err(failure, "postern-imap: NOOP refresh failed")
        return 0

    # Rebind the command table entries so dispatchCommand (which reads the class-level
    # tuple, not getattr(self, "do_NOOP")) routes to the override above.
    unauth_NOOP = (do_NOOP,)  # type: ignore[assignment]
    auth_NOOP = unauth_NOOP  # type: ignore[assignment]
    select_NOOP = unauth_NOOP  # type: ignore[assignment]
    logout_NOOP = unauth_NOOP  # type: ignore[assignment]

    # ------------------------------------------------------------------
    # RFC 6855 wire serialisation (#504).
    #
    # Twisted cannot put UTF-8 on the wire and says so: collapseNestedLists does
    # `i.encode("ascii")` with the comment "anything besides ASCII will have to wait for
    # an RFC 5738 implementation", and _formatHeaders ends in networkString(), which is
    # also an ASCII encode. Measured live before these overrides existed: with the gate
    # on, a FETCH (ENVELOPE) over a non-ASCII identifier died with
    # UnicodeEncodeError inside collapseNestedLists and the client got a dropped
    # connection. Every unit suite was green at that moment. That is the #500 lesson
    # again: the serializer runs INSIDE the protocol, so only a live FETCH can see it.
    #
    # These three overrides are the ONLY vendored twisted code here, and each one runs
    # its vendored branch ONLY when the connection has enabled the extension. A
    # connection that has not (which is every connection in existence today) falls
    # straight through to the stock implementation, so its bytes cannot move and cannot
    # drift if twisted changes.
    # ------------------------------------------------------------------

    @staticmethod
    def _utf8_wire(value):
        """Recursively hand twisted BYTES for anything it would ASCII-encode.

        collapseNestedLists quotes or literalises a `bytes` item correctly; it is only
        the `str` branch that is ASCII-only. So encoding our strings to UTF-8 before it
        sees them is enough, and RFC 6855 section 3 is satisfied: the ENVELOPE
        quoted-string carries UTF-8 to a client that asked for it.
        """
        if isinstance(value, str):
            return value.encode("utf-8")
        if isinstance(value, (list, tuple)):
            return type(value)(PosternIMAP4Server._utf8_wire(v) for v in value)
        return value

    @staticmethod
    def _format_headers_utf8(headers) -> bytes:
        """_formatHeaders, but UTF-8 clean. Same shape, same order, same CRLF join."""
        lines = [
            ": ".join((k.title(), "\r\n".join(v.splitlines())))
            for (k, v) in headers.items()
        ]
        return ("\r\n".join(lines) + "\r\n").encode("utf-8")

    def spew_envelope(self, id, msg, _w=None, _f=None):
        if not self._utf8_accept:
            return imap4.IMAP4Server.spew_envelope(self, id, msg, _w=_w, _f=_f)
        if _w is None:
            _w = self.transport.write  # type: ignore[union-attr]  # transport is set while a command runs
        envelope = self._utf8_wire(imap4.getEnvelope(msg))
        _w(b"ENVELOPE " + imap4.collapseNestedLists([envelope]))

    def spew_rfc822header(self, id, msg, _w=None, _f=None):
        if not self._utf8_accept:
            return imap4.IMAP4Server.spew_rfc822header(self, id, msg, _w=_w, _f=_f)
        if _w is None:
            _w = self.transport.write  # type: ignore[union-attr]  # transport is set while a command runs
        hdrs = self._format_headers_utf8(msg.getHeaders(True))
        _w(b"RFC822.HEADER " + imap4._literal(hdrs))

    def spew_body(self, part, id, msg, _w=None, _f=None):
        """Only the HEADER and MIME branches need us; everything else is stock.

        Both of those branches end in a LITERAL, which is 8-bit clean by RFC 3501, so
        serving the canonical bytes there is legal. It is also necessary: an enabled
        connection that got the raw form in the ENVELOPE and a folded form in
        BODY[HEADER] would be #517 rebuilt inside the extension.
        """
        if not self._utf8_accept or not (part.header or part.mime):
            return imap4.IMAP4Server.spew_body(self, part, id, msg, _w=_w, _f=_f)
        if _w is None:
            _w = self.transport.write  # type: ignore[union-attr]  # transport is set while a command runs
        # Same part walk as the stock method; it rebinds msg to the addressed subpart.
        for p in part.part:
            if msg.isMultipart():
                msg = msg.getSubPart(p)
            elif p > 0:
                raise TypeError("Requested subpart of non-multipart message")
        if part.header:
            hdrs = msg.getHeaders(part.header.negate, *part.header.fields)
        else:
            hdrs = msg.getHeaders(True)
        _w(part.__bytes__() + b" " + imap4._literal(self._format_headers_utf8(hdrs)))

    def spew_bodystructure(self, id, msg, _w=None, _f=None):
        """BODYSTRUCTURE with disposition filename and Content-Type name unescaped.

        Stock: `_w(b"BODYSTRUCTURE " + collapseNestedLists([getBodyStructure(msg, True)]))`.
        Twisted mis-handles RFC 2822 quoted-string parameters on two paths (see
        rfc822.fix_bodystructure_disposition): disposition never strips the wrapper
        (#531), and Content-Type unquote() strips the wrapper but not backslash
        escapes (#534). This corrects both before the structure is serialized;
        the rest of Twisted's structure is untouched.
        """
        if _w is None:
            _w = self.transport.write  # type: ignore[union-attr]  # transport is set while a command runs
        structure = fix_bodystructure_disposition(imap4.getBodyStructure(msg, True))
        _w(b"BODYSTRUCTURE " + imap4.collapseNestedLists([structure]))

    def do_ENABLE(self, tag, line):
        """RFC 5161 ENABLE, implementing RFC 6855 UTF8=ACCEPT (#504).

        Twisted has no ENABLE at all: `twisted.mail.imap4` (26.4.0) contains zero
        occurrences of ENABLE, 5161, 6855 or UTF8, and `lookupCommand` answers
        "Unsupported command" for it in every state. So the command, the capability and
        the per-connection state are all ours.

        STATE. RFC 5161 section 3.1: ENABLE is valid only in the AUTHENTICATED state,
        before a mailbox is selected, and a server SHOULD reply BAD if a client issues
        it once selected. Binding ONLY `auth_ENABLE` below gives exactly that for free:
        `lookupCommand` builds the attribute name from `self.state`, so the unauth and
        select states find nothing and fall through to BAD. That is deliberate, not an
        oversight; do not add a `select_ENABLE` alias.

        A capability we do not implement is silently not enabled, which is what RFC 5161
        requires: the ENABLED response lists only what the server actually turned on, and
        the command still completes OK.
        """
        requested = [atom for atom in (line or b"").upper().split() if atom]
        enabled = []
        if b"UTF8=ACCEPT" in requested:
            self._utf8_accept = True
            enabled.append(b"UTF8=ACCEPT")
        # RFC 5161 section 3.1: the untagged ENABLED response is sent even when empty.
        self.sendUntaggedResponse(b"ENABLED " + b" ".join(enabled) if enabled else b"ENABLED")
        self.sendPositiveResponse(tag, b"ENABLE completed")

    # Authenticated state ONLY, on purpose. See the docstring: the absence of a
    # select_ENABLE binding IS the RFC 5161 "BAD once a mailbox is selected" behaviour.
    auth_ENABLE = (do_ENABLE, imap4.IMAP4Server.arg_line)

    def do_APPEND(self, tag, mailbox, flags, date, message):
        """APPEND persist-or-refuse (#352 section 3.2); never silent OK+drop.

        Classifies via account.appendability, then either refuses with a tagged NO
        or routes into the mailbox addMessage path (Drafts persist, Sent matcher,
        Trash/Junk/Archive placement). EXISTS is omitted on success (RFC 3501
        optional) so Sent APPEND does not force a full Sent SELECT (#233).
        """
        from twisted.internet.defer import maybeDeferred

        name = imap4._parseMbox(mailbox)
        classify = getattr(self.account, "appendability", None)
        if classify is None:
            imap4.IMAP4Server.do_APPEND(self, tag, mailbox, flags, date, message)
            return
        kind = classify(name)
        if kind == "unknown":
            self.sendNegativeResponse(tag, b"[TRYCREATE] No such mailbox")
            return
        if kind == "placeholder":
            self.sendNegativeResponse(
                tag, b"APPEND failed: this folder does not store messages; APPEND is not supported"
            )
            return
        if kind == "refuse":
            self.sendNegativeResponse(
                tag,
                b"APPEND failed: this folder does not accept new messages; "
                b"APPEND is not supported",
            )
            return
        # RFC 6855 header gate (#517), BEFORE any parse so the refusal names its own
        # reason. Read the literal once here and hand the BYTES down; addMessage accepts
        # bytes, so nothing re-reads a consumed stream. The stock-path branch above
        # returns before this point and still passes the original object through.
        raw = _read_message_bytes(message)
        if not self._utf8_accept and _has_8bit_headers(raw):
            self.sendNegativeResponse(tag, _UTF8_APPEND_REFUSAL)
            return
        # sent / drafts / placement: select the mailbox object without emitting
        # EXISTS from a cold load in the stock path -- call addMessage directly.
        # #416: select now answers with a Deferred (it builds AND preloads in the reactor
        # threadpool), so the tail chains off it. maybeDeferred keeps a plain synchronous
        # account working through the identical path, which is what the account-level and
        # mailbox-level suites drive.
        def _selected(mbox):
            if mbox is None:
                self.sendNegativeResponse(tag, b"[TRYCREATE] No such mailbox")
                return None
            appended = maybeDeferred(mbox.addMessage, raw, flags or (), date)
            return appended.addCallback(
                lambda _r: self.sendPositiveResponse(tag, b"APPEND complete")
            )

        d = maybeDeferred(self.account.select, name)  # type: ignore[union-attr,call-overload]  # account is set once authenticated
        d.addCallback(_selected)
        d.addErrback(self._IMAP4Server__ebAppend, tag)

    def arg_append_literal(self, line):
        """Parse an APPEND literal and refuse one over the configured ceiling.

        The refusal is raised before ``_fileLiteral`` sends the continuation, so
        the bytes are not read. ``IllegalOperation`` becomes a tagged NO.
        """
        if not line:
            raise imap4.IllegalClientResponse("Missing argument")
        if line[:1] != b"{":
            raise imap4.IllegalClientResponse("Missing literal")
        if line[-1:] != b"}":
            raise imap4.IllegalClientResponse("Malformed literal")
        try:
            size = int(line[1:-1])
        except ValueError:
            raise imap4.IllegalClientResponse(f"Bad literal size: {line[1:-1]!r}")
        if size < 0:
            raise imap4.IllegalClientResponse("Bad literal size")
        limit = _append_byte_limit(self)
        if size > limit:
            raise imap4.IllegalOperation(
                f"[TOOBIG] APPEND literal is {size} octets, over the {limit} octet limit"
            )
        return imap4.IMAP4Server._fileLiteral(self, size)

    def sendNegativeResponse(self, tag=None, message=b""):
        """A tagged NO.

        Twisted's command dispatch prefixes ``IllegalOperation`` with
        ``Illegal operation: `` before it calls this. A response code has to
        be the first token after NO, so a ``[TOOBIG]`` refusal is written
        that way.
        """
        if isinstance(message, str):
            message = message.encode("utf-8", "replace")
        prefix = b"Illegal operation: "
        if message.startswith(prefix + b"[TOOBIG]"):
            message = message[len(prefix):]
        imap4.IMAP4Server.sendNegativeResponse(self, tag, message)

    # Route APPEND through the override in both states it is valid (authenticated +
    # selected). dispatchCommand reads the class tuple, not getattr(self, "do_APPEND").
    # The message literal is checked against the ceiling before the continuation.
    auth_APPEND = (  # type: ignore[assignment]
        do_APPEND,
        imap4.IMAP4Server.arg_astring,
        imap4.IMAP4Server.opt_plist,
        imap4.IMAP4Server.opt_datetime,
        arg_append_literal,
    )
    select_APPEND = auth_APPEND  # type: ignore[assignment]

    def do_COPY(self, tag, messages, mailbox, uid=0):
        """Answer COPY; durable folders use soft-move (#352)."""
        self._copy_or_move_to_mailbox(tag, messages, mailbox, uid, is_move=False)

    def do_MOVE(self, tag, messages, mailbox, uid=0):
        """RFC 6851 MOVE with soft-move for Trash/Junk/Archive (#352)."""
        self._copy_or_move_to_mailbox(tag, messages, mailbox, uid, is_move=True)

    def _copy_or_move_to_mailbox(self, tag, messages, mailbox, uid=0, is_move=False):
        verb = b"MOVE" if is_move else b"COPY"
        dest = imap4._parseMbox(mailbox)
        classify = getattr(self.account, "copyability", None)
        src = getattr(self, "mbox", None)
        if classify is None or src is None:
            imap4.IMAP4Server.do_COPY(self, tag, messages, mailbox, uid)
            return
        kind = classify(dest)
        if kind in ("soft_move", "restore"):
            placement = None
            required_direction = None
            if kind == "soft_move":
                placement = getattr(self.account, "placement_mailbox", lambda _n: None)(dest)
                if placement is None:
                    self.sendNegativeResponse(
                        tag, verb + b" failed: unknown durable destination"
                    )
                    return
            else:
                # #352 core unblocker 5: restoring TO INBOX/Sent/All must reject a
                # direction-incompatible source (inbound can't restore to Sent,
                # outbound can't restore to INBOX) -- checked here, before the
                # move, so the whole batch fails atomically on a mismatch.
                required_direction = getattr(
                    self.account, "restore_direction", lambda _n: None
                )(dest)
            # #492: ONE crossing. This used to fetch the source rows, then move them
            # from the callback on that fetch, which is two trips into the pool with the
            # reactor free in between -- long enough for a pipelined EXPUNGE or a poll
            # tick to delete rows from the same snapshot after the sequence numbers were
            # resolved and before they were used. copy_or_move does both halves in one
            # serialized turn, so nothing can run between them.
            mover = getattr(src, "copy_or_move", None)
            if not callable(mover):
                self.sendNegativeResponse(
                    tag, verb + b" failed: this folder does not support move"
                )
                return
            d = maybeDeferred(
                mover, messages, uid, placement, required_direction=required_direction
            )
            d.addCallbacks(
                self._cbMoved,
                self._ebMoveFailed,
                callbackArgs=(tag, is_move),
                errbackArgs=(tag, verb),
            )
            return
        if kind == "placeholder":
            self.sendNegativeResponse(
                tag, verb + b" failed: this folder does not store messages"
            )
            return
        imap4.IMAP4Server.do_COPY(self, tag, messages, mailbox, uid)

    def _cbMoved(self, removed_seqs, tag, is_move=False):
        """The move is done: tell the client which rows left, then answer OK.

        #352 review: emit untagged EXPUNGE for whichever source rows the move ACTUALLY
        removed from the live snapshot of this view -- for BOTH COPY and MOVE (there is
        no true dual-membership copy in this exclusive-placement model; a client not
        told would hold a stale sequence mapping regardless of verb). This replaces the
        old is_move-only gate that left COPY silently FETCH-unstable.

        Pure protocol, no worker call: it runs on the reactor thread, after the one
        serialized turn that did the fetch and the move together (#492).
        """
        verb = b"MOVE" if is_move else b"COPY"
        if removed_seqs:
            for seq in removed_seqs:
                self.sendUntaggedResponse(b"%d EXPUNGE" % (seq,))
        self.sendPositiveResponse(tag, verb + b" completed")

    def _ebMoveFailed(self, reason, tag, verb=b"COPY"):
        """One failure path for the whole operation (#492).

        Resolving the source rows and moving them are now one turn, so they fail into
        one errback. A MailboxException (the door ReadOnlyError and MailboxLoadError) is
        the server saying it could not do this: tagged NO. Anything else is unexpected
        and stays BAD, as before.

        ONE deliberate change: a source-row read failing with MailboxException (an
        unreachable worker on a cold snapshot, MailboxLoadError) used to answer BAD,
        because it arrived through the fetch errback rather than the move one. It
        answers NO now. BAD means the client sent something the server could not parse;
        a worker the door cannot reach is not a protocol error, and the identical
        failure one call later in the same command already answered NO.
        """
        if reason.check(imap4.MailboxException):
            self.sendNegativeResponse(
                tag, verb + b" failed: " + networkString(str(reason.value))
            )
        else:
            self.sendBadResponse(
                tag, verb + b" failed: " + networkString(str(reason.value))
            )

    auth_COPY = (
        do_COPY,
        imap4.IMAP4Server.arg_seqset,
        imap4.IMAP4Server.arg_finalastring,
    )
    select_COPY = auth_COPY  # type: ignore[assignment]

    auth_MOVE = (
        do_MOVE,
        imap4.IMAP4Server.arg_seqset,
        imap4.IMAP4Server.arg_finalastring,
    )
    select_MOVE = auth_MOVE

    def _wire_trace_enabled(self) -> bool:
        cfg = getattr(getattr(self, "factory", None), "_cfg", None)
        return bool(getattr(cfg, "imap_wire_trace", False))

    def lineReceived(self, line):
        """#218 diagnostic lever (POSTERN_IMAP_WIRE_TRACE, default OFF): trace the
        RECEIVED command line, REDACTED at capture (the raw line may carry the LOGIN
        password). We log the redacted copy but hand the ORIGINAL line to the stock
        parser, so auth is unaffected. OFF => a pure passthrough (zero behavior
        change), so the un-instrumented read path is byte-for-byte preserved."""
        if self._wire_trace_enabled():
            shown, tag = _trace_inbound(line, getattr(self, "_wire_credential_tag", None))
            if tag:
                self._wire_credential_tag: Optional[bytes] = tag
            log.msg("wire C: " + shown.decode("latin-1", "replace"))
        return imap4.IMAP4Server.lineReceived(self, line)

    def sendLine(self, line):
        """Trace the SENT response line under the same gate (server->client lines carry
        no credential). OFF => pure passthrough."""
        if self._wire_trace_enabled():
            log.msg("wire S: " + line.decode("latin-1", "replace"))
            tag = getattr(self, "_wire_credential_tag", None)
            if tag and line.startswith(tag + b" "):
                rest = line[len(tag) + 1:]
                if re.match(rb"(?i)(OK|NO|BAD)\b", rest):
                    self._wire_credential_tag = None
        return imap4.IMAP4Server.sendLine(self, line)

    def capabilities(self):
        """Advertise IDLE (RFC 2177) only when a live push path exists (#102).

        IDLE requires the server to push an unsolicited EXISTS when new mail arrives
        while the client idles. Our push path is the timed poll (POSTERN_IMAP_POLL_
        SECONDS); with it disabled (0) nothing pushes during IDLE, so advertising IDLE
        would be non-compliant. We drop IDLE from CAPABILITY in that case (NOOP still
        surfaces new mail on demand via do_NOOP). With the poll enabled (the default,
        30s) IDLE is advertised and the poll delivers EXISTS to the idling client."""
        cap = imap4.IMAP4Server.capabilities(self)
        cfg = getattr(getattr(self, "factory", None), "_cfg", None)
        if cfg is None or getattr(cfg, "imap_poll_seconds", 0) <= 0:
            cap.pop(b"IDLE", None)
        # RFC 2971: advertise ID so a client knows the server implements it (#218).
        cap[b"ID"] = None
        # RFC 6851: advertise MOVE (#304). do_MOVE implements it fully for the Trash
        # delete sink (untagged EXPUNGE per moved message, then tagged OK).
        cap[b"MOVE"] = None
        # RFC 7889: tell the client the largest literal APPEND will accept.
        cap[b"APPENDLIMIT"] = [str(_append_byte_limit(self)).encode("ascii")]
        # RFC 6855: advertise UTF8=ACCEPT (#504). listCapabilities renders a list-valued
        # entry as NAME=VALUE, so this emits exactly "UTF8=ACCEPT". Advertising it is
        # honest only because do_ENABLE below actually implements it and the serve gate
        # actually honours it; a capability we did not implement would be a lie the
        # client acts on.
        cap[b"UTF8"] = [b"ACCEPT"]
        return cap

    @staticmethod
    def _pushable_substr_search(charset, query):
        """Return (field, term) when the whole SEARCH is one pushable substring key,
        else None (the caller then takes the stock manual-search fallback) -- #148.

        We push ONLY when the entire parsed query is exactly one of SUBJECT / BODY /
        TEXT with a single plain-ASCII string argument and no CHARSET was given.
        EVERYTHING else -- FROM/TO (the substr endpoint cannot isolate a single
        header), compound / OR / NOT queries, message-set / date / flag keys, and any
        charset or non-ASCII term -- returns None and stays on Twisted's faithful
        manual path (the mailbox is intentionally not ISearchableMailbox).

        Twisted's own client wraps the whole query in parens, so
        `SEARCH (SUBJECT "x")` parses to [[b"SUBJECT", b"x"]] while
        `SEARCH SUBJECT "x"` parses to [b"SUBJECT", b"x"]; both are the same single
        key, so we unwrap one nested level before the [KEY, arg] shape test.
        """
        if charset is not None:
            return None
        q = query
        if len(q) == 1 and isinstance(q[0], list):
            q = q[0]  # unwrap the parenthesized single-key form
        if len(q) != 2:
            return None
        key, arg = q
        if not isinstance(key, bytes) or not isinstance(arg, bytes):
            return None
        field = _SUBSTR_SEARCH_FIELD.get(key.upper())
        if field is None:
            return None
        try:
            term = arg.decode("ascii")
        except UnicodeDecodeError:
            return None
        return field, term

    @staticmethod
    def _to_search_str(tok):
        """Decode one wire-bytes SEARCH argument to str for Twisted's manual
        matchers. UTF-8 first (what real clients send for header substrings; date
        args are ASCII), latin-1 as the never-fails fallback so a pathological
        term degrades to a harmless non-match instead of crashing the connection.
        A non-bytes token (already str, or a nested list) passes through unchanged."""
        if not isinstance(tok, bytes):
            return tok
        try:
            return tok.decode("utf-8")
        except UnicodeDecodeError:
            return tok.decode("latin-1")

    @classmethod
    def _decode_manual_search(cls, query):
        """Selectively decode a parsed SEARCH query's string/date VALUE args from
        wire bytes to str so Twisted's manual-search matchers get the type they
        compare against, fixing #218/#222 for string AND date keys in one move.

        The walk is arity-aware per RFC 3501 6.4.4: a key that takes a str/date
        value has that value decoded (HEADER decodes two); a key that takes a bytes
        value (BODY/TEXT/UID/message-set) keeps it as wire bytes; key tokens and
        bare message-set tokens stay bytes; parenthesized sub-lists recurse.
        Consuming EVERY arg-bearing key positionally means a value that happens to
        spell a key name (e.g. SUBJECT "SINCE") is never re-interpreted as a key.
        NOT/OR need no special case: their following terms are simply the next keys
        the walk visits, and each decodes its own args. This is a projection-free,
        read-only transform of the parsed query list (a fresh list is returned; the
        input is not mutated)."""
        out = []
        i = 0
        n = len(query)
        while i < n:
            tok = query[i]
            if isinstance(tok, list):
                out.append(cls._decode_manual_search(tok))
                i += 1
                continue
            out.append(tok)  # key token / bare message-set / flag stays as-is (bytes)
            key = tok.upper() if isinstance(tok, bytes) else tok
            if key in _SEARCH_STR_ARG2:  # HEADER: two str args (field-name, value)
                for j in (1, 2):
                    if i + j < n:
                        out.append(cls._to_search_str(query[i + j]))
                i += 3
                continue
            if key in _SEARCH_STR_ARG1:  # one str/date arg -> decode to str
                if i + 1 < n:
                    out.append(cls._to_search_str(query[i + 1]))
                i += 2
                continue
            if key in _SEARCH_BYTES_ARG1:  # one arg, kept as wire bytes
                if i + 1 < n:
                    out.append(query[i + 1])
                i += 2
                continue
            i += 1
        return out

    def do_SEARCH(self, tag, charset, query, uid=0):
        """Push a single SUBJECT/BODY/TEXT substring SEARCH to the store (#148).

        For a pushable query (see _pushable_substr_search) we ask the mailbox to run
        the match server-side (mode=substr) and map the hits back to this folder's
        snapshot, then reply exactly as Twisted's __cbSearch does (an untagged SEARCH
        with the ids, then a tagged OK). For anything else we defer to the stock
        do_SEARCH, whose manual-search fallback (__cbManualSearch) keeps full RFC 3501
        fidelity -- so declining to push is always the safe, faithful default. The
        error path reuses the library's __ebSearch (tagged BAD + log), matching the
        stock manual path's behavior on an upstream failure.
        """
        pushable = self._pushable_substr_search(charset, query)
        if pushable is None:
            # Manual-search fallback. Decode the string/date VALUE args from wire
            # bytes to str first, so Twisted's stock matchers (which the upstream
            # str/bytes bug breaks on bytes) evaluate string AND date keys
            # correctly -- #218/#222. The pushdown predicate above already ran on
            # the ORIGINAL bytes query, so #148 pushdown behavior is unchanged;
            # only this non-pushable path is decoded (and only its str/date args --
            # see _decode_manual_search).
            imap4.IMAP4Server.do_SEARCH(
                self, tag, charset, self._decode_manual_search(query), uid=uid
            )
            return
        field, term = pushable
        maybeDeferred(self.mbox.search_substr, field, term, bool(uid)).addCallback(  # type: ignore[union-attr,call-overload]  # mbox is set once SELECTED
            self._cb_push_search, tag
        ).addErrback(self._IMAP4Server__ebSearch, tag)  # type: ignore[attr-defined]  # mypy does not model name mangling

    @staticmethod
    def _search_untagged(id_tokens):
        """Build the untagged SEARCH response bytes (#218 round 4). RFC 3501 7.2.5: a
        successful SEARCH MUST send an untagged SEARCH reply even with NO matches --
        a bare `* SEARCH` with no ids and NO trailing space. id_tokens is a list of
        already-formatted id byte strings; empty => bare `SEARCH`."""
        if id_tokens:
            return b"SEARCH " + b" ".join(id_tokens)
        return b"SEARCH"

    def _cb_push_search(self, ids, tag):
        """Emit the pushed-search result, replicating IMAP4Server.__cbSearch (which is
        name-mangled and so not callable directly): an untagged SEARCH with the ids
        (already the UIDs when this was a UID SEARCH -- the mailbox emitted them),
        then the tagged OK. `ids` is a list of ints from mailbox.search_substr. An
        EMPTY result still emits the mandatory bare `* SEARCH` (RFC 3501 7.2.5), via
        the shared _search_untagged helper -- not the old `b"SEARCH " + b""`
        trailing-space form (#218 round 4)."""
        tokens = [networkString(str(i)) for i in ids]
        self.sendUntaggedResponse(self._search_untagged(tokens))
        self.sendPositiveResponse(tag, b"SEARCH completed")

    def _IMAP4Server__cbManualSearch(  # overrides IMAP4Server.__cbManualSearch
        self, result, tag, mbox, query, uid, searchResults=None
    ):
        """Always emit the untagged SEARCH reply, even on an empty result set (#218
        round 4). Twisted 24.3.0's stock __cbManualSearch skips the untagged response
        when there are no matches (`if searchResults: sendUntaggedResponse(...)`),
        which violates RFC 3501 7.2.5 (a successful SEARCH MUST send `* SEARCH`, bare
        when empty). iOS Mail SELECTs the empty Notes placeholder, runs UID SEARCH
        (e.g. `1:* NOT DELETED`) as part of its per-folder sync, and stalls forever
        waiting for the untagged reply that never comes -- eternal spinner, no further
        commands. This is the same str/bytes-era rot as #222; it stayed hidden because
        every prior search we replayed had matches. Upstream Twisted bug (goes in the
        parked report alongside #222); this is the compliant workaround.

        A verbatim copy of the stock body with two changes: the final branch always
        sends via the shared _search_untagged helper (bare `SEARCH` when empty), and
        the batched-recursion callLater references the EXPLICIT mangled name
        self._IMAP4Server__cbManualSearch (writing self.__cbManualSearch here would
        mangle to this subclass and miss the override). Name-mangled like the
        __ebStatus / __ebAppend overrides; a future Twisted rework of the search
        callback simply stops this from applying (SEARCH degrades to the stock, still
        empty-skipping behavior -- re-copy then)."""
        if searchResults is None:
            searchResults = []
        i = 0

        # result is a list of tuples (sequenceId, Message)
        lastSequenceId = result and result[-1][0]
        lastMessageId = result and result[-1][1].getUID()
        for i, (msgId, msg) in list(zip(range(5), result)):
            # searchFilter and singleSearchStep will mutate the query.  Dang.
            # Copy it here or else things will go poorly for subsequent messages.
            if self._searchFilter(
                copy.deepcopy(query), msgId, msg, lastSequenceId, lastMessageId
            ):
                searchResults.append(b"%d" % (msg.getUID() if uid else msgId,))

        if i == 4:
            from twisted.internet import reactor

            reactor.callLater(
                0,  # type: ignore[arg-type]  # zope interface method has no self; mypy reads delay as self
                self._IMAP4Server__cbManualSearch,
                list(result[5:]),
                tag,
                mbox,
                query,
                uid,
                searchResults,
            )
        else:
            # RFC 3501 7.2.5: ALWAYS send the untagged SEARCH, bare when empty.
            self.sendUntaggedResponse(self._search_untagged(searchResults))
            self.sendPositiveResponse(tag, b"SEARCH completed")

    # Rebind the SELECTED-state SEARCH dispatch tuple so dispatchCommand routes to the
    # override above. dispatchCommand reads the class tuple by state name
    # (select_SEARCH), not getattr(self, "do_SEARCH"), and UID SEARCH re-dispatches
    # through the SAME tuple with uid=1 (do_UID), so this one rebind catches both
    # SEARCH and UID SEARCH. The parse callables (charset + search keys) are the stock
    # ones, unchanged. SEARCH is only valid in the selected state, so there is no
    # auth_/unauth_ SEARCH tuple to rebind.
    select_SEARCH = (  # type: ignore[assignment]
        do_SEARCH,
        imap4.IMAP4Server.opt_charset,
        imap4.IMAP4Server.arg_searchkeys,
    )

    def _listWork(self, tag, ref, mbox, sub, cmdName):
        """Answer LIST "" "" with the RFC 3501 6.3.8 delimiter/root reply (#218).

        An empty mailbox pattern is NOT a wildcard: 6.3.8 makes it a special probe
        for the hierarchy delimiter and the reference's root name. iOS Mail and
        Evolution issue LIST "" "" to learn the delimiter before they build any
        folder path; Twisted's stock _listWork treats "" as a pattern and returns
        the whole folder set, so those clients never learn the delimiter (and the
        wire-convicted symptom is folders that exist but never populate). We answer
        with the single \\Noselect root row: delimiter "/" (getHierarchicalDelimiter),
        and our flat namespace has no reference root so the root name is "". Only
        LIST carries this special case -- LSUB (6.3.9) has no empty-pattern rule --
        so we gate on cmdName; every other LIST (and all LSUB) takes the stock path
        byte-for-byte unchanged."""
        if cmdName == b"LIST" and imap4._parseMbox(mbox) == "":
            self.sendUntaggedResponse(b'LIST (\\Noselect) "/" ""')
            self.sendPositiveResponse(tag, cmdName + b" completed")
            return
        imap4.IMAP4Server._listWork(self, tag, ref, mbox, sub, cmdName)

    # Route LIST through the override (dispatchCommand reads the class tuple, not
    # getattr(self, "_listWork")). We rebind ONLY the LIST tuples; the LSUB tuples
    # still hold the parent _listWork, and the cmdName gate makes a non-empty LIST
    # identical to the stock behavior.
    auth_LIST = (  # type: ignore[assignment]
        _listWork,
        imap4.IMAP4Server.arg_astring,
        imap4.IMAP4Server.arg_astring,
        0,
        b"LIST",
    )
    select_LIST = auth_LIST  # type: ignore[assignment]

    def _arg_idparams(self, line, final=False):
        """Consume the ID command argument (RFC 2971): NIL or a parenthesized
        field/value list. We do not interpret it -- the whole remainder is taken as one
        opaque token so dispatch is satisfied -- and reply with our own server ID."""
        return (line.strip(), b"")

    def do_ID(self, tag, params):
        """RFC 2971 ID. iOS Mail issues ID as its first command after LOGIN; Twisted's
        stock IMAP4Server has no ID handler, so dispatchCommand answered
        `BAD Unsupported command`, which Apple Mail treats as fatal and aborts the sync
        before populating the folder (#218). We answer compliantly: an untagged server
        ID (a fixed, non-sensitive name -- no version, to avoid build fingerprinting)
        then a tagged OK. The client's params are accepted and ignored (RFC 2971 permits
        this). Valid in any state, so unauth/auth/select tuples are registered below."""
        self.sendUntaggedResponse(b'ID ("name" "postern-imap")')
        self.sendPositiveResponse(tag, b"ID completed")

    # dispatchCommand routes `<state>_ID` from the class tuple; ID is valid in any
    # state (RFC 2971), so bind unauth/auth/select to the same (handler, argparser).
    unauth_ID = (do_ID, _arg_idparams)
    auth_ID = unauth_ID
    select_ID = unauth_ID


class PosternIMAPFactory(protocol.Factory):
    """Builds IMAP4Server protocols bound to the proxy's auth portal."""

    def __init__(self, cfg: Config):
        self._cfg = cfg
        self._portal = build_portal(cfg)

    def buildProtocol(self, addr):
        proto = PosternIMAP4Server()
        # IMAP4Server.authenticateLogin defers LOGIN to this portal, which
        # resolves credentials to a PosternAccount (auth.build_portal / #32).
        proto.portal = self._portal
        proto.factory = self
        proto.POSTAUTH_TIMEOUT = self._cfg.imap_idle_timeout_seconds
        proto._tcp_keepalive_seconds = self._cfg.imap_tcp_keepalive_seconds
        return proto


def _build_tls_context_factory(cert_path: str, key_path: str):
    """An IMAPS context factory with a TLS 1.2 floor (#106) that presents the
    full certificate chain (#175).

    Twisted's stock DefaultOpenSSLContextFactory negotiates down to TLS 1.0/1.1,
    which are deprecated and must not be offered. We build it on TLS_METHOD and
    raise the minimum protocol version to TLS 1.2, mirroring the SMTP relay's
    tls.VersionTLS12 floor so both doors share one posture. TLS deps are imported
    lazily here so a non-TLS (loopback) deployment never needs pyOpenSSL.

    DefaultOpenSSLContextFactory loads the cert with use_certificate_file, which
    sends the LEAF only. A client then sees Verify code 21 (unable to verify the
    first certificate) because the intermediate(s) are absent. We reload the cert
    as a CHAIN with use_certificate_chain_file so the intermediate(s) are sent,
    matching the 587 door (Verify 0). cert_path MUST be the Let's Encrypt
    fullchain.pem (leaf + intermediate), not the leaf-only cert.pem; a single-cert
    PEM still loads correctly (chain of one), so loopback self-signed tests pass.
    """
    from twisted.internet import ssl
    from OpenSSL import SSL

    factory = ssl.DefaultOpenSSLContextFactory(key_path, cert_path, sslmethod=SSL.TLS_METHOD)
    # getContext() returns the cached context served to every connection.
    ctx = factory.getContext()
    # Present leaf + intermediate(s), not just the leaf the default factory loaded.
    ctx.use_certificate_chain_file(cert_path)
    ctx.set_min_proto_version(SSL.TLS1_2_VERSION)
    return factory


def build_factory(cfg: Config) -> PosternIMAPFactory:
    # #458: apply the pool-saturation log rate here rather than in run(), so every path
    # that actually builds a door (including the e2e tests) carries the configured value.
    configure_pool_watch(cfg)
    return PosternIMAPFactory(cfg)


def run(cfg: Config) -> None:
    from twisted.internet import reactor

    log.startLogging(sys.stdout)
    factory = build_factory(cfg)

    proxy = cfg.proxy_protocol
    if cfg.tls_cert and cfg.tls_key:
        ctx = _build_tls_context_factory(cfg.tls_cert, cfg.tls_key)
        scheme = "imaps"
        if proxy.enabled():
            # 993 is implicit TLS, but when PROXY protocol is on the header is prepended
            # on the RAW TCP stream ahead of the TLS ClientHello. So we listen plain TCP with the
            # PROXY wrapper OUTERMOST (it strips the header off the raw bytes) and the
            # TLS factory as the wrapped factory: raw bytes -> PROXY strip -> TLS ->
            # IMAP. (docs/PROXY-PROTOCOL.md section 8.)
            from twisted.protocols.tls import TLSMemoryBIOFactory

            tls_factory = TLSMemoryBIOFactory(ctx, False, factory)  # type: ignore[arg-type]
            wrapped = wrap_listener_factory(proxy, tls_factory, reactor=reactor)
            reactor.listenTCP(cfg.listen_port, wrapped, interface=cfg.listen_host)  # type: ignore
        else:
            # Unchanged default path: native IMAPS, no PROXY handling.
            reactor.listenSSL(cfg.listen_port, factory, ctx, interface=cfg.listen_host)
    else:
        scheme = "imap"
        # Plaintext/loopback listener; PROXY wrapper applied only when enabled (else
        # the factory is returned unwrapped -- byte-for-byte the prior behavior).
        wrapped = wrap_listener_factory(proxy, factory, reactor=reactor)
        reactor.listenTCP(cfg.listen_port, wrapped, interface=cfg.listen_host)  # type: ignore

    # Never log the token or any secret. URL + mode only.
    log.msg(
        f"postern-imap listening {scheme}://{cfg.listen_host}:{cfg.listen_port} "
        f"-> {cfg.api_url} (auth_mode={cfg.auth_mode}, native_login={'door' if cfg.door_login else ('service-token' if cfg.auth_mode == 'native' else 'n/a')}, proxy_protocol={cfg.proxy_protocol.mode})"
    )
    reactor.run()  # type: ignore
