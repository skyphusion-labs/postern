"""Dependency-light client for the Postern mailbox API (CONTRACT section 4).

Postern is a token-gated HTTP mailbox API served by the inbound/store worker.
This client is the reusable Python surface over it so crew agents and humans hit
the same API without rebuilding tooling each session. It is pure stdlib (urllib),
mirroring the IMAP proxy's client, so it has zero runtime dependencies and is
unit-testable without a live server (the transport is injectable).

PER-USER OWN KEY: the API origin and token come from the environment
(POSTERN_API_URL / POSTERN_API_TOKEN) or are passed explicitly; this module never
hardcodes either and never logs the token. Each user brings their own key.

SCOPES (docs/AUTH-CONTRACT.md): reads and read-state writes (seen / flags / move)
need `read`; send / reply / drafts need `send`; DELETE needs `delete`. Drafts are
identity-owned, so they additionally require a token that BINDS an identity (a
per-identity send credential); a static operator token gets a clean
E_IDENTITY_REQUIRED rather than a silent estate-wide draft box.
"""

from __future__ import annotations

import base64
import json
import mimetypes
import os
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Mapping, Optional, Sequence, Union

__all__ = [
    "PosternClient",
    "PosternError",
    "PosternAuthError",
    "Attachment",
    "OutboundAttachment",
    "from_env",
]

# A recipient field accepts a single address or a list; mirrors SendRequest.
Addresses = Union[str, Sequence[str]]


class PosternError(Exception):
    """A non-2xx response or transport failure from the Postern API.

    `code` is the API's stable error code (e.g. E_NOT_FOUND) when present.

    `body` is the worker's parsed refusal body, or `{}` for a transport failure or a
    non-JSON response (#730). A refusal is not only a status: a 404 from a read route
    carries `identityScope`, the scope the refusal was produced under, which is the one
    fact that separates "not in the mailbox" from "not in your slice". It is always a
    dict, so a caller never has to guard the attribute itself.
    """

    def __init__(
        self,
        message: str,
        status: Optional[int] = None,
        code: Optional[str] = None,
        body: Optional[dict[str, Any]] = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.body: dict[str, Any] = body or {}


class PosternAuthError(PosternError):
    """401 from the Postern API: the bearer token is missing or wrong."""


@dataclass
class Attachment:
    """The bytes + metadata of one fetched attachment."""

    body: bytes
    mime: str
    filename: str


@dataclass
class OutboundAttachment:
    """One attachment to SEND (mailbox.ts SendAttachment).

    The worker takes attachment bytes as standard base64 over JSON (#70 send,
    #363 reply); this holds the raw bytes and does the encoding at emit time, so
    a caller never hand-rolls base64. filename / mime_type are optional and the
    transport fills sane defaults. The worker caps attachment count and total
    decoded bytes and answers an over-cap send with E_PAYLOAD_TOO_LARGE, so the
    caps stay server-authoritative and are deliberately NOT duplicated here.
    """

    content: bytes
    filename: Optional[str] = None
    mime_type: Optional[str] = None

    @classmethod
    def from_path(
        cls,
        path: str,
        *,
        filename: Optional[str] = None,
        mime_type: Optional[str] = None,
    ) -> "OutboundAttachment":
        """Read a file into an attachment, guessing the MIME type from its name."""
        with open(path, "rb") as fh:
            content = fh.read()
        name = filename or os.path.basename(path)
        mime = mime_type or mimetypes.guess_type(name)[0] or "application/octet-stream"
        return cls(content=content, filename=name, mime_type=mime)

    def to_json(self) -> dict[str, Any]:
        """The wire shape: {content: base64, filename?, mimeType?} (camelCase)."""
        out: dict[str, Any] = {"content": base64.b64encode(self.content).decode("ascii")}
        if self.filename is not None:
            out["filename"] = self.filename
        if self.mime_type is not None:
            out["mimeType"] = self.mime_type
        return out


# A returned message body longer than this is cut, and the result says so.
# POSTERN_MAX_BODY_CHARS overrides it. 64 KiB is enough for a normal message
# and small enough that one row cannot fill a caller on its own.
_DEFAULT_MAX_BODY_CHARS = 64 * 1024
_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


def _prepare_base(base_url: str) -> str:
    """Normalize an API base URL.

    https is required except for localhost. Userinfo is refused. The query and
    fragment are dropped, so a token or other parameter on the base is neither
    stored nor sent nor repeated in an error.
    """
    raw = (base_url or "").strip()
    parts = urllib.parse.urlsplit(raw)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise PosternError("POSTERN_API_URL must be an http or https origin")
    if parts.username or parts.password:
        raise PosternError("POSTERN_API_URL must not include userinfo")
    host = parts.hostname.lower()
    if parts.scheme != "https" and host not in _LOOPBACK_HOSTS:
        raise PosternError(
            f"POSTERN_API_URL must use https (got http://{host}). "
            "http is accepted only for localhost."
        )
    path = parts.path.rstrip("/")
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, path, "", ""))


def _origin_of(url: str) -> tuple[str, str, int]:
    parts = urllib.parse.urlsplit(url)
    scheme = (parts.scheme or "").lower()
    host = (parts.hostname or "").lower()
    if parts.port is not None:
        port = parts.port
    elif scheme == "https":
        port = 443
    else:
        port = 80
    return scheme, host, port


def _same_origin(base: str, newurl: str) -> bool:
    absolute = urllib.parse.urljoin(base, newurl)
    return _origin_of(base) == _origin_of(absolute)


class _DropCrossOriginAuth(urllib.request.HTTPRedirectHandler):
    """Copy of urllib's redirect, minus Authorization when the origin changes.

    Same-origin redirects keep the header. A different scheme, host, or port
    does not: the configured origin is the only one that should see the token.
    """

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is None or _same_origin(req.full_url, newurl):
            return new
        for key in list(new.headers):
            if key.lower() == "authorization":
                del new.headers[key]
        extra = getattr(new, "unredirected_hdrs", None)
        if isinstance(extra, dict):
            for key in list(extra):
                if key.lower() == "authorization":
                    del extra[key]
        return new


def _cap_bodies(node: Any, limit: int) -> None:
    """Cut bodyText and bodyHtml over `limit` and flag the object that held them."""
    if isinstance(node, dict):
        truncated = False
        for key in ("bodyText", "bodyHtml"):
            value = node.get(key)
            if isinstance(value, str) and len(value) > limit:
                node[key + "Length"] = len(value)
                node[key] = value[:limit]
                node[key + "Truncated"] = True
                truncated = True
        if truncated:
            node["bodyTruncated"] = True
        for value in list(node.values()):
            if isinstance(value, (dict, list)):
                _cap_bodies(value, limit)
    elif isinstance(node, list):
        for value in node:
            if isinstance(value, (dict, list)):
                _cap_bodies(value, limit)


# Injectable transport so tests supply a fake without a live server. Takes a
# fully-formed urllib Request, returns (status, headers, body_bytes).
class _UrllibTransport:
    def __init__(self, timeout: float) -> None:
        self._timeout = timeout
        self._opener = urllib.request.build_opener(_DropCrossOriginAuth)

    def __call__(self, req: urllib.request.Request) -> tuple[int, Mapping[str, str], bytes]:
        try:
            with self._opener.open(req, timeout=self._timeout) as resp:
                return resp.status, dict(resp.headers), resp.read()
        except urllib.error.HTTPError as e:
            return e.code, dict(e.headers or {}), e.read()
        except urllib.error.URLError as e:
            # The reason can carry the request URL. Keep the part before any query.
            reason = str(e.reason).split("?", 1)[0]
            raise PosternError(f"request failed: {reason}") from e


def _addr_list(value: Optional[Addresses]) -> Optional[list[str]]:
    if value is None:
        return None
    if isinstance(value, str):
        return [value]
    return list(value)


def _attachment_list(value: Optional[Sequence[OutboundAttachment]]) -> Optional[list[dict[str, Any]]]:
    """Serialize outbound attachments, refusing anything that is not one.

    A wrong type here would otherwise reach the worker as malformed JSON and come
    back as an opaque 400, so it fails loudly and locally instead.
    """
    if value is None:
        return None
    out: list[dict[str, Any]] = []
    for i, att in enumerate(value):
        if not isinstance(att, OutboundAttachment):
            raise PosternError(f"attachments[{i}] must be an OutboundAttachment")
        out.append(att.to_json())
    return out


def _bool_param(value: bool) -> str:
    # The worker accepts 0|1|true|false on hasAttachment / seen; send the
    # explicit spelling so a logged URL reads unambiguously.
    return "true" if value else "false"


def _quote_id(value: str) -> str:
    # `.` and `..` survive quoting and then change which route the path names.
    # Refuse them, and an empty id, before the path is built.
    if not value or value in (".", ".."):
        raise PosternError("id must not be empty, '.' or '..'")
    return urllib.parse.quote(value, safe="")


def _quote_header(value: str) -> str:
    # A header value is not a path id. `.` and `..` are ordinary names here.
    return urllib.parse.quote(value, safe="")


class PosternClient:
    """Client over the Postern mailbox API (read + write halves).

    base_url is the worker origin (e.g. https://postern.example); token is the
    Postern API token sent as Authorization: Bearer. The token is never logged.
    Methods return the API's parsed JSON (dicts/lists) so the shapes match the
    CONTRACT exactly; callers read the documented keys.
    """

    def __init__(
        self,
        base_url: str,
        token: str,
        timeout: float = 30.0,
        transport: Any = None,
        max_body_chars: Optional[int] = None,
    ) -> None:
        if not base_url:
            raise PosternError("base_url (POSTERN_API_URL) is required")
        if not token:
            raise PosternError("token (POSTERN_API_TOKEN) is required")
        self._base = _prepare_base(base_url)
        self._token = token
        self._transport = transport or _UrllibTransport(timeout)
        self._ua = "postern-client"
        if max_body_chars is None:
            self._max_body_chars = _DEFAULT_MAX_BODY_CHARS
        elif max_body_chars < 1:
            raise PosternError("max_body_chars must be a positive integer")
        else:
            self._max_body_chars = max_body_chars

    # --- write half ---------------------------------------------------------

    def send(
        self,
        to: Addresses,
        subject: str,
        *,
        text: Optional[str] = None,
        html: Optional[str] = None,
        from_addr: Optional[str] = None,
        reply_to: Optional[str] = None,
        cc: Optional[Addresses] = None,
        bcc: Optional[Addresses] = None,
        headers: Optional[Mapping[str, str]] = None,
        attachments: Optional[Sequence[OutboundAttachment]] = None,
        forward_message_id: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> dict[str, Any]:
        """POST /api/send. Returns the SendResult ({messageId, threadId, from, sendId, state, ...}).

        `idempotency_key` (1-128 chars of A-Z a-z 0-9 . _ : -) makes a retry safe: the same
        key from the same credential and From reconciles to ONE send record and never
        dispatches twice. A 409 E_SEND_OUTCOME_UNKNOWN means the first attempt may have been
        sent: read it with `get_send`, and send again only with a NEW key. `threadId` is None
        and `sentCopy` False when the provider accepted the send but the Sent copy was not
        saved (the mail WAS sent).

        `from` is the address the worker actually used. A bound identity overrides
        `from_addr`, so read this field rather than assuming the address you passed.
        The same address is stored on the sent copy.

        `attachments` are base64-encoded over JSON (the worker contract);
        `forward_message_id` quotes a stored message as a forward, with the
        recipients still caller-selected.
        """
        body: dict[str, Any] = {"to": _addr_list(to), "subject": subject}
        if text is not None:
            body["text"] = text
        if html is not None:
            body["html"] = html
        if from_addr is not None:
            body["from"] = from_addr
        if reply_to is not None:
            body["replyTo"] = reply_to
        if cc is not None:
            body["cc"] = _addr_list(cc)
        if bcc is not None:
            body["bcc"] = _addr_list(bcc)
        if headers:
            body["headers"] = dict(headers)
        if attachments is not None:
            body["attachments"] = _attachment_list(attachments)
        if forward_message_id is not None:
            body["forwardMessageId"] = forward_message_id
        if idempotency_key is not None:
            body["idempotencyKey"] = idempotency_key
        return self._json("POST", "/api/send", body=body)

    def reply(
        self,
        message_id: str,
        *,
        text: Optional[str] = None,
        html: Optional[str] = None,
        from_addr: Optional[str] = None,
        cc: Optional[Addresses] = None,
        bcc: Optional[Addresses] = None,
        mode: Optional[str] = None,
        quote_original: Optional[bool] = None,
        attachments: Optional[Sequence[OutboundAttachment]] = None,
        idempotency_key: Optional[str] = None,
    ) -> dict[str, Any]:
        """POST /api/reply to a stored message. Returns the SendResult.

        `idempotency_key` works exactly as on `send`.

        `from` in the result is the address the worker actually used. A bound
        identity overrides `from_addr`.

        `mode` is reply|replyAll (replyAll derives the original To/Cc
        server-side, excluding the sender); `quote_original` appends a
        server-built quote from stored state; `attachments` use the same shape
        as send (#363).
        """
        body: dict[str, Any] = {"messageId": message_id}
        if text is not None:
            body["text"] = text
        if html is not None:
            body["html"] = html
        if from_addr is not None:
            body["from"] = from_addr
        if cc is not None:
            body["cc"] = _addr_list(cc)
        if bcc is not None:
            body["bcc"] = _addr_list(bcc)
        if mode is not None:
            body["mode"] = mode
        if quote_original is not None:
            body["quoteOriginal"] = quote_original
        if attachments is not None:
            body["attachments"] = _attachment_list(attachments)
        if idempotency_key is not None:
            body["idempotencyKey"] = idempotency_key
        return self._json("POST", "/api/reply", body=body)

    def get_send(self, send_id: str) -> dict[str, Any]:
        """GET /api/sends/{sendId}: the durable record of one send (#986).

        Returns {state: pending|accepted|failed|unknown, messageId, providerMessageId,
        threadId, sentCopy, attempts, errorCode, recipientCount, createdAt, updatedAt}.
        Only the credential that made the send can read it; any other id is the same 404.
        It holds no address, subject or body.
        """
        return self._json("GET", f"/api/sends/{_quote_id(send_id)}")

    # --- read half ----------------------------------------------------------

    def list_messages(
        self,
        *,
        to: Optional[str] = None,
        from_addr: Optional[str] = None,
        thread: Optional[str] = None,
        direction: Optional[str] = None,
        lens: Optional[str] = None,
        mailbox: Optional[str] = None,
        seen_for: Optional[str] = None,
        q: Optional[str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        fields: Optional[Sequence[str]] = None,
        after: Optional[str] = None,
        before: Optional[str] = None,
    ) -> dict[str, Any]:
        """GET /api/messages. Returns {items: [summary...], cursor: str|None}.

        `direction` filters the STORED wire fact (inbound|outbound), so
        to=X + direction=inbound is what actually ARRIVED for X and never the
        stored sent copy. `lens` (inbox|sent) asks for X's own VIEW instead; it
        needs `to` and cannot be combined with `direction` (CONTRACT 10.9).
        `mailbox` (archive|trash|junk|all) scopes the durable folders; omit it
        for the direction-default INBOX/Sent view. `seen_for` sets WHOSE read
        state is projected (#404) without touching which rows come back, which
        is what a shared role queue needs (to=the role, seen_for=the human).

        `fields` is a RESPONSE PROJECTION (#646): the summary keys each row
        carries, not which rows come back. A 100-row page is ~64k characters
        over 27 keys; ``fields=["uid", "date", "from", "subject"]`` is ~17k, so
        a wide survey fits where the full projection does not. An unknown name
        is REFUSED by the worker with the full allowed list, never dropped.

        `after` / `before` are INCLUSIVE ISO-8601 bounds on the message date
        (#647). Either end takes a bare date (``2026-01-31``) or a full
        timestamp; a bare `before` covers that WHOLE day through 23:59:59.999,
        so ``after="2026-01-01", before="2026-01-31"`` is all of that January.
        The worker validates the shape AND the calendar and refuses a bogus
        value, so a typo is a 400 rather than a silently empty window.
        """
        params: dict[str, str] = {}
        if to:
            params["to"] = to
        if from_addr:
            params["from"] = from_addr
        if thread:
            params["thread"] = thread
        if direction:
            params["direction"] = direction
        if lens:
            params["lens"] = lens
        if mailbox:
            params["mailbox"] = mailbox
        if seen_for:
            params["seenFor"] = seen_for
        if q:
            params["q"] = q
        if limit is not None:
            params["limit"] = str(limit)
        if cursor:
            params["cursor"] = cursor
        # `is not None`, not truthiness: an explicitly EMPTY projection is a caller
        # error and must earn the worker's 400 rather than be read here as "no
        # projection asked for", which is the same accepted-and-dropped defect
        # `fields` exists to avoid.
        if fields is not None:
            params["fields"] = ",".join(fields)
        # Inclusive date bounds (#647). Forwarded verbatim: the worker owns the
        # shape, calendar and canonicalization rules, so a second opinion here
        # could only disagree with it.
        if after:
            params["after"] = after
        if before:
            params["before"] = before
        return self._json("GET", "/api/messages", params=params, cap_bodies=True)

    def count_messages(
        self,
        *,
        to: Optional[str] = None,
        from_addr: Optional[str] = None,
        thread: Optional[str] = None,
        direction: Optional[str] = None,
        lens: Optional[str] = None,
        mailbox: Optional[str] = None,
        seen_for: Optional[str] = None,
        q: Optional[str] = None,
        after: Optional[str] = None,
        before: Optional[str] = None,
    ) -> int:
        """GET /api/messages?countOnly=1. How many messages match (#648).

        Returns the total only. "How many match this" was otherwise answerable
        only by paging the whole result and counting, which for any window worth
        asking about is a payload problem. It is also the cheapest way to decide
        whether to spend a real query, and the only way to tell "nothing
        matches" from "the page was truncated".

        The total honours every filter below AND the same access scope the rows
        get, because the worker computes it from the same predicate. So it is
        always a number you could reach by paging the same query.

        There is deliberately no `limit`, `cursor` or `fields` parameter here.
        All three describe the rows a count does not return, and the worker
        REFUSES them alongside countOnly rather than ignoring one, so offering
        them would only let a caller build a request that cannot succeed.
        """
        params: dict[str, str] = {"countOnly": "1"}
        if to:
            params["to"] = to
        if from_addr:
            params["from"] = from_addr
        if thread:
            params["thread"] = thread
        if direction:
            params["direction"] = direction
        if lens:
            params["lens"] = lens
        if mailbox:
            params["mailbox"] = mailbox
        if seen_for:
            params["seenFor"] = seen_for
        if q:
            params["q"] = q
        if after:
            params["after"] = after
        if before:
            params["before"] = before
        body = self._json("GET", "/api/messages", params=params)
        total = body.get("total")
        return int(total) if isinstance(total, (int, float)) else 0

    def get_message(self, message_id: str) -> Optional[dict[str, Any]]:
        """GET /api/messages/{id}. Returns the message dict, or None if absent.

        **A None here does NOT prove the message is absent from the mailbox.** Under a
        narrowed read it also means "not in your slice", and this return type cannot say
        which. Use `get_message_envelope` when that matters; it carries the scope the
        answer was produced under. This method keeps its shape for the callers that
        already depend on it, and is a projection of that one (#730).
        """
        return self.get_message_envelope(message_id)["message"]

    def get_message_envelope(self, message_id: str) -> dict[str, Any]:
        """GET /api/messages/{id} as ``{"message": dict|None, "identity_scope": ...}``.

        `identity_scope` is the scope the read was ANSWERED UNDER (#717): kind "estate"
        means the whole mailbox was searched, so a None message is evidence of absence;
        kind "member" or "role" means a slice was, so a None means "not in your slice"
        and a wider credential may still find it. Absent when the worker sent none, which
        an older deployment genuinely does; it is never substituted with a guess.

        **The two misses are deliberately the SAME ANSWER.** A withheld message and an
        absent one both yield `{"message": None, ...}` with an identical scope, because
        the worker's 404 bodies are byte-identical by design (#728) and this client must
        not reconstruct a difference the worker was careful not to expose. The scope rides
        on a HIT as well for the same reason: a field that appeared only on a miss would
        make its own presence the existence oracle.
        """
        scope: Any = None
        try:
            body = self._json("GET", f"/api/messages/{_quote_id(message_id)}", cap_bodies=True)
        except PosternError as e:
            if e.status == 404:
                # The refusal BODY is the answer on this route, not just the status: it
                # carries the scope. Discarding it is what left this client unable to say
                # anything about a None at all.
                scope = (e.body or {}).get("identityScope")
                return {"message": None, "identity_scope": scope}
            raise
        msg = body.get("message")
        return {
            "message": msg if isinstance(msg, dict) else None,
            "identity_scope": body.get("identityScope"),
        }

    def get_thread(
        self,
        thread_id: str,
        *,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> list[dict[str, Any]]:
        """GET /api/threads/{id}. ONE PAGE of message dicts, oldest first.

        The worker bounds this read (#649): it used to return every message in
        the thread, bodies included, and now returns at most `limit` (default
        20). So this is a PAGE, not necessarily the thread, and the return type
        cannot say which one you got.

        Use `get_thread_page` when that matters. It returns the cursor as well,
        and a cursor of None is the worker's positive claim that you have the
        whole thread. This method is kept returning a list for the callers that
        already depend on that shape.
        """
        return self.get_thread_page(thread_id, limit=limit, cursor=cursor)["messages"]

    def get_thread_page(
        self,
        thread_id: str,
        *,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> dict[str, Any]:
        """GET /api/threads/{id} as ``{"messages", "cursor", "identity_scope"}``.

        `cursor` distinguishes a complete thread PAGE from a first page: None means there
        are no more messages to return, and a string means there are, and must be passed
        back to continue. A caller that reads `messages` and ignores `cursor` can silently
        present a truncated conversation as a whole one.

        **`cursor: None` is a claim about what YOU may read, not about the thread.** Read
        `identity_scope` to know which: under kind "estate" it means the whole thread,
        and under kind "member" or "role" it means every message in the thread you are
        allowed to see, with the rest omitted and not counted.

        That caveat applies to ANY narrowed read and is not new. A thread read has been
        scoped to the bound member plus its role queues since #425 (2026-07-25), so this
        docstring's older claim that None "means there are genuinely no more messages" was
        overclaiming for every bound member from that day. What changed is only that the
        worker now SAYS so: #717 named the defect and #728 put `identityScope` on the
        thread envelope, and #730 relays it here.
        """
        params: dict[str, str] = {}
        if limit is not None:
            params["limit"] = str(limit)
        if cursor:
            params["cursor"] = cursor
        body = self._json("GET", f"/api/threads/{_quote_id(thread_id)}", params=params, cap_bodies=True)
        msgs = body.get("messages", [])
        # Additive: a caller reading ["messages"] or ["cursor"] is untouched, which is why
        # this method needed no new sibling the way get_message did (#730).
        return {
            "messages": list(msgs) if isinstance(msgs, list) else [],
            "cursor": body.get("cursor"),
            "identity_scope": body.get("identityScope"),
        }

    def search(
        self,
        q: str,
        *,
        mode: Optional[str] = None,
        field: Optional[str] = None,
        direction: Optional[str] = None,
        lens: Optional[str] = None,
        to: Optional[str] = None,
        from_addr: Optional[str] = None,
        mailbox: Optional[str] = None,
        seen_for: Optional[str] = None,
        after: Optional[str] = None,
        before: Optional[str] = None,
        has_attachment: Optional[bool] = None,
        seen: Optional[bool] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        fields: Optional[Sequence[str]] = None,
        collapse: Optional[bool] = None,
        collapse_threads: Optional[bool] = None,
        family_cap: Optional[int] = None,
    ) -> dict[str, Any]:
        """GET /api/search. Returns {items: [{message, ...}], cursor: str|None}.

        `mode` is fts|substr|semantic|hybrid; `field` (subject|body|text) is the
        substr column selector and is ignored by the other modes. The remaining
        filters mirror /api/messages exactly: `direction` is the stored wire
        fact, `lens` the viewer view (needs `to`, refuses `direction`),
        `mailbox` scopes a durable folder so a Trash search cannot match
        arrival-view rows, `seen_for` sets the read-state projection key.
        `after` / `before` are INCLUSIVE bounds on the message date and take a
        bare date or a full timestamp, a bare `before` covering its whole named
        day (#647); `has_attachment` and `seen` are booleans. The worker validates all of these strictly, so a typo is a
        clean 400 rather than a silently-dropped filter.

        `collapse` (#813, mode semantic only): the worker folds near-identical
        notifications from one sender into one hit carrying `similar` by default;
        False lists every member. True outside mode semantic is refused (400).
        `collapse_threads` (#926, semantic only) folds one thread's hits into its
        best hit, which carries `threadHits` (on by default). `family_cap` (#930,
        hybrid only) keeps at most that many hits per notification family
        (default 2; 0 lists all; non-zero outside hybrid is refused); the
        members it leaves off ride on the family's best kept hit as
        `similar` (#940).

        Mind the PAIR here: `field` (singular) selects the substr COLUMN
        matched; `fields` (plural) projects each hit's `message` to the named
        summary keys. Different axes -- what is matched versus what is returned.

        `fields` is a RESPONSE PROJECTION (#646): the summary keys each row
        carries, not which rows come back. A 100-row page is ~64k characters
        over 27 keys; ``fields=["uid", "date", "from", "subject"]`` is ~17k, so
        a wide survey fits where the full projection does not. An unknown name
        is REFUSED by the worker with the full allowed list, never dropped.
        """
        params: dict[str, str] = {"q": q}
        if mode:
            params["mode"] = mode
        if field:
            params["field"] = field
        if direction:
            params["direction"] = direction
        if lens:
            params["lens"] = lens
        if to:
            params["to"] = to
        if from_addr:
            params["from"] = from_addr
        if mailbox:
            params["mailbox"] = mailbox
        if seen_for:
            params["seenFor"] = seen_for
        if after:
            params["after"] = after
        if before:
            params["before"] = before
        if has_attachment is not None:
            params["hasAttachment"] = _bool_param(has_attachment)
        if seen is not None:
            params["seen"] = _bool_param(seen)
        if collapse is not None:
            params["collapse"] = _bool_param(collapse)
        if collapse_threads is not None:
            params["collapseThreads"] = _bool_param(collapse_threads)
        if family_cap is not None:
            params["familyCap"] = str(family_cap)
        if limit is not None:
            params["limit"] = str(limit)
        if cursor:
            params["cursor"] = cursor
        # See list_messages: an explicit empty list is forwarded so the worker refuses it.
        if fields is not None:
            params["fields"] = ",".join(fields)
        return self._json("GET", "/api/search", params=params, cap_bodies=True)

    def get_attachment(self, message_id: str, index: int) -> Attachment:
        """GET /api/messages/{id}/attachments/{i}. Returns the raw Attachment bytes."""
        path = f"/api/messages/{_quote_id(message_id)}/attachments/{int(index)}"
        status, hdrs, raw = self._request("GET", path, accept="*/*")
        if status == 401:
            raise PosternAuthError("Postern API rejected the token", status=401)
        if status >= 400:
            raise PosternError(f"Postern API error (HTTP {status})", status=status)
        mime = hdrs.get("content-type") or hdrs.get("Content-Type") or "application/octet-stream"
        disp = hdrs.get("content-disposition") or hdrs.get("Content-Disposition") or ""
        filename = _filename_from_disposition(disp) or f"attachment-{index}"
        return Attachment(body=raw, mime=mime, filename=filename)

    def get_folders(self, *, to: Optional[str] = None) -> list[dict[str, Any]]:
        """GET /api/folders. Server-authoritative folder list + unread counts.

        `to` scopes the unread counts to one viewer, mirroring list/search; a
        bound session identity wins over it server-side.

        A zero unread count here carries the same ambiguity a None message does: under a
        narrowed read it means none in YOUR slice. Use `get_folders_envelope` when that
        matters. A projection of that method (#730).
        """
        return self.get_folders_envelope(to=to)["folders"]

    def get_folders_envelope(self, *, to: Optional[str] = None) -> dict[str, Any]:
        """GET /api/folders as ``{"folders": [...], "identity_scope": ...}``.

        The counts are computed server-side under the SAME predicates a read uses, so they
        agree with what `list_messages` returns for the same folder. `identity_scope` is
        what makes a zero interpretable: it means a different thing under an estate read
        than under a member one (#717).
        """
        params = {"to": to} if to else {}
        body = self._json("GET", "/api/folders", params=params)
        folders = body.get("folders", [])
        return {
            "folders": list(folders) if isinstance(folders, list) else [],
            "identity_scope": body.get("identityScope"),
        }

    # --- read state + placement ---------------------------------------------

    def set_seen(
        self,
        message_ids: Sequence[str],
        seen: bool,
        *,
        for_addr: Optional[str] = None,
    ) -> int:
        """POST /api/messages/seen. Returns the number of rows the worker changed.

        `read`-scoped (marking read is a side effect of reading), idempotent, and
        unknown ids are skipped server-side. `for_addr` makes the mark a
        per-recipient override (message_seen_by) instead of the row-level estate
        write. An empty id list is a local no-op that never hits the network.
        """
        ids = list(message_ids)
        if not ids:
            return 0
        body: dict[str, Any] = {"ids": ids, "seen": seen}
        if for_addr:
            body["for"] = for_addr
        return _updated_count(self._json("POST", "/api/messages/seen", body=body))

    def set_flags(
        self,
        message_ids: Sequence[str],
        *,
        flagged: Optional[bool] = None,
        answered: Optional[bool] = None,
    ) -> int:
        """POST /api/messages/flags. Durable Flagged / Answered; returns updated count.

        At least one of flagged / answered must be given; neither is a local
        no-op (the worker would answer 400).
        """
        ids = list(message_ids)
        if not ids or (flagged is None and answered is None):
            return 0
        flags: dict[str, Any] = {}
        if flagged is not None:
            flags["flagged"] = flagged
        if answered is not None:
            flags["answered"] = answered
        return _updated_count(self._json("POST", "/api/messages/flags", body={"ids": ids, "set": flags}))

    def move_messages(self, message_ids: Sequence[str], mailbox: Optional[str]) -> int:
        """POST /api/messages/move. Returns the updated count.

        mailbox is archive|trash|junk, or None to restore the message to its
        direction-default view. Trash here is the SOFT delete; delete_message is
        the hard one.
        """
        ids = list(message_ids)
        if not ids:
            return 0
        return _updated_count(self._json("POST", "/api/messages/move", body={"ids": ids, "mailbox": mailbox}))

    def delete_message(self, message_id: str) -> None:
        """DELETE /api/messages/{id}. Hard delete; needs a `delete`-scoped token.

        Raises PosternError with status 403 when the token lacks the scope and
        404 when the message is not there.
        """
        self._json("DELETE", f"/api/messages/{_quote_id(message_id)}")

    # --- drafts (identity-owned) --------------------------------------------
    #
    # Server-side drafts belong to an identity, so these need a token that BINDS
    # one (a per-identity send credential, docs/SEND-IDENTITIES.md). A static
    # operator token is deliberately insufficient and gets E_IDENTITY_REQUIRED:
    # no trustworthy owner can be derived from it.

    def list_drafts(self) -> list[dict[str, Any]]:
        """GET /api/drafts. The bound identity's drafts."""
        body = self._json("GET", "/api/drafts")
        drafts = body.get("drafts", [])
        return list(drafts) if isinstance(drafts, list) else []

    def get_draft(self, draft_id: str) -> Optional[dict[str, Any]]:
        """GET /api/drafts/{id}. The draft dict, or None if absent."""
        try:
            body = self._json("GET", f"/api/drafts/{_quote_id(draft_id)}")
        except PosternError as e:
            if e.status == 404:
                return None
            raise
        draft = body.get("draft")
        return draft if isinstance(draft, dict) else None

    def create_draft(
        self,
        *,
        to: Optional[str] = None,
        cc: Optional[str] = None,
        bcc: Optional[str] = None,
        subject: Optional[str] = None,
        body_text: Optional[str] = None,
        body_html: Optional[str] = None,
        in_reply_to: Optional[str] = None,
        thread_id: Optional[str] = None,
        compose_mode: Optional[str] = None,
        source_message_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """POST /api/drafts. Returns {id, draft}; the worker mints the id.

        Recipient fields are the raw compose STRINGS (the worker splits them on
        comma / newline / semicolon at send time), not lists. `compose_mode` is
        new|reply|replyAll|forward.
        """
        return self._json("POST", "/api/drafts", body=_draft_body(
            to, cc, bcc, subject, body_text, body_html, in_reply_to, thread_id, compose_mode, source_message_id,
        ))

    def update_draft(
        self,
        draft_id: str,
        *,
        to: Optional[str] = None,
        cc: Optional[str] = None,
        bcc: Optional[str] = None,
        subject: Optional[str] = None,
        body_text: Optional[str] = None,
        body_html: Optional[str] = None,
        in_reply_to: Optional[str] = None,
        thread_id: Optional[str] = None,
        compose_mode: Optional[str] = None,
        source_message_id: Optional[str] = None,
        updated_at: Optional[str] = None,
    ) -> dict[str, Any]:
        """PUT /api/drafts/{id}. Full-document autosave; returns {draft}.

        `updated_at` is REQUIRED to update an EXISTING draft and must equal the
        draft's current updatedAt: the worker treats any other value, including
        an absent one, as a conflict (409 / E_CONFLICT) and changes nothing. So
        the call is always read-modify-write: get_draft, edit, PUT back with the
        updatedAt you just read. Omit it only when PUTting an id that does not
        exist yet, which creates the draft.

        The worker stores the document as given, so a field left unset here is
        CLEARED on the stored draft. That is the same reason to read first.
        """
        body = _draft_body(
            to, cc, bcc, subject, body_text, body_html, in_reply_to, thread_id, compose_mode, source_message_id,
        )
        if updated_at is not None:
            body["updatedAt"] = updated_at
        return self._json("PUT", f"/api/drafts/{_quote_id(draft_id)}", body=body)

    def delete_draft(self, draft_id: str) -> None:
        """DELETE /api/drafts/{id}."""
        self._json("DELETE", f"/api/drafts/{_quote_id(draft_id)}")

    def send_draft(self, draft_id: str) -> dict[str, Any]:
        """POST /api/drafts/{id}/send. Returns the SendResult.

        `from` in the result is the address the worker actually used (the
        caller's bound identity; drafts require one).

        The worker sends (or replies, for a reply/replyAll draft) with the
        staged attachments and only then deletes the draft, so a failure leaves
        it retryable.
        """
        return self._json("POST", f"/api/drafts/{_quote_id(draft_id)}/send")

    def list_draft_attachments(self, draft_id: str) -> list[dict[str, Any]]:
        """GET /api/drafts/{id}/attachments. The staged attachment metadata."""
        body = self._json("GET", f"/api/drafts/{_quote_id(draft_id)}/attachments")
        atts = body.get("attachments", [])
        return list(atts) if isinstance(atts, list) else []

    def add_draft_attachment(
        self,
        draft_id: str,
        content: bytes,
        *,
        filename: Optional[str] = None,
        mime_type: Optional[str] = None,
    ) -> dict[str, Any]:
        """POST /api/drafts/{id}/attachments. Stages one attachment; returns it.

        This route takes the RAW bytes (not base64): the body is the file, the
        Content-Type is its MIME type, and the filename rides percent-encoded in
        X-Postern-Filename because a header cannot carry arbitrary bytes.
        """
        headers = {"Content-Type": mime_type or "application/octet-stream"}
        if filename:
            headers["X-Postern-Filename"] = _quote_header(filename)
        path = f"/api/drafts/{_quote_id(draft_id)}/attachments"
        body = self._json("POST", path, data=content, headers=headers)
        att = body.get("attachment")
        return att if isinstance(att, dict) else {}

    def delete_draft_attachment(self, draft_id: str, attachment_id: str) -> None:
        """DELETE /api/drafts/{id}/attachments/{attachmentId}."""
        self._json("DELETE", f"/api/drafts/{_quote_id(draft_id)}/attachments/{_quote_id(attachment_id)}")

    # --- human user management (operator; needs the `both` token) ----------
    #
    # Contract docs/design/webmail-v2-contracts.md 1.10.4 (#790). A user is one
    # smtp_credentials row: the same login the webmail, IMAP and SMTP submission
    # verify. Every answer is the worker JSON; a user object never carries a hash.
    # A password is only ever returned when the worker GENERATED it, once.

    def list_users(self, *, limit: Optional[int] = None, cursor: Optional[str] = None) -> dict[str, Any]:
        """GET /api/admin/users. Returns {users, nextCursor}; page with the cursor."""
        params: dict[str, str] = {}
        if limit is not None:
            params["limit"] = str(limit)
        if cursor is not None:
            params["cursor"] = cursor
        return self._json("GET", "/api/admin/users", params=params or None)

    def get_user(self, username: str) -> Optional[dict[str, Any]]:
        """GET /api/admin/users/{username}. The user dict, or None if absent."""
        try:
            body = self._json("GET", f"/api/admin/users/{_quote_id(username)}")
        except PosternError as e:
            if e.status == 404:
                return None
            raise
        user = body.get("user")
        return user if isinstance(user, dict) else None

    def create_user(
        self,
        username: str,
        *,
        from_addr: Optional[str] = None,
        display_name: Optional[str] = None,
        password: Optional[str] = None,
    ) -> dict[str, Any]:
        """POST /api/admin/users. Never overwrites (E_CONFLICT, 409, if it exists).

        Omit `password` and the worker generates one and returns it ONCE.
        """
        body: dict[str, Any] = {"username": username}
        if from_addr is not None:
            body["from"] = from_addr
        if display_name is not None:
            body["displayName"] = display_name
        if password is not None:
            body["password"] = password
        return self._json("POST", "/api/admin/users", body=body)

    def update_user(
        self,
        username: str,
        *,
        disabled: Optional[bool] = None,
        display_name: Optional[str] = None,
        from_addr: Optional[str] = None,
    ) -> dict[str, Any]:
        """PATCH /api/admin/users/{username}. `display_name=""` clears the name.

        Disabling, or moving the bound `from`, ends the user's webmail sessions.
        """
        body: dict[str, Any] = {}
        if disabled is not None:
            body["disabled"] = disabled
        if display_name is not None:
            body["displayName"] = display_name
        if from_addr is not None:
            body["from"] = from_addr
        return self._json("PATCH", f"/api/admin/users/{_quote_id(username)}", body=body)

    def reset_password(self, username: str, *, password: Optional[str] = None) -> dict[str, Any]:
        """POST /api/admin/users/{username}/password. Ends the user's sessions.

        Omit `password` and the worker generates one and returns it ONCE.
        """
        body: dict[str, Any] = {}
        if password is not None:
            body["password"] = password
        return self._json("POST", f"/api/admin/users/{_quote_id(username)}/password", body=body)

    def delete_user(self, username: str) -> dict[str, Any]:
        """DELETE /api/admin/users/{username}. Ends the user's sessions."""
        return self._json("DELETE", f"/api/admin/users/{_quote_id(username)}")

    # --- runtime agent identities (#801) -------------------------------------
    #
    # docs/SEND-IDENTITIES.md section 10. Operator routes: they need the `both` token. A
    # token is returned ONCE, by the mint, and is never retrievable again.

    def mint_identity(
        self,
        from_addr: str,
        scopes: list[str],
        *,
        display_name: Optional[str] = None,
        label: Optional[str] = None,
    ) -> dict[str, Any]:
        """POST /api/admin/identities. Returns {id, token, ...}; keep the token now.

        `scopes` is a non-empty subset of read, send, organize.
        """
        body: dict[str, Any] = {"from": from_addr, "scopes": list(scopes)}
        if display_name is not None:
            body["displayName"] = display_name
        if label is not None:
            body["label"] = label
        return self._json("POST", "/api/admin/identities", body=body)

    def list_identities(
        self,
        *,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        include_revoked: bool = False,
    ) -> dict[str, Any]:
        """GET /api/admin/identities. Returns {items, cursor}.

        Never carries a token or its hash. Active identities only unless
        `include_revoked`.
        """
        params: dict[str, str] = {}
        if limit is not None:
            params["limit"] = str(limit)
        if cursor is not None:
            params["cursor"] = cursor
        if include_revoked:
            params["includeRevoked"] = "1"
        return self._json("GET", "/api/admin/identities", params=params or None)

    def revoke_identity(self, identity_id: str) -> dict[str, Any]:
        """DELETE /api/admin/identities/{id}. Effective on the next request."""
        return self._json("DELETE", f"/api/admin/identities/{_quote_id(identity_id)}")

    # --- delegation grants (#740 S1) ---------------------------------------------
    #
    # docs/DELEGATION.md. Operator routes: they need the `both` token. A grant names an
    # agent identity, a human address and a set of powers (read, organize, quote,
    # send_as; each implies read). S1 stores grants only: nothing enforces them yet.

    def grant_delegation(
        self,
        grantee_id: str,
        address: str,
        powers: list[str],
        *,
        label: Optional[str] = None,
    ) -> dict[str, Any]:
        """POST /api/admin/delegations. The grantee must be a live agent identity."""
        body: dict[str, Any] = {"granteeId": grantee_id, "address": address, "powers": list(powers)}
        if label is not None:
            body["label"] = label
        return self._json("POST", "/api/admin/delegations", body=body)

    def list_delegations(
        self,
        *,
        grantee: Optional[str] = None,
        address: Optional[str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        include_revoked: bool = False,
    ) -> dict[str, Any]:
        """GET /api/admin/delegations. Returns {items, cursor}; active grants unless include_revoked."""
        params: dict[str, str] = {}
        if grantee is not None:
            params["grantee"] = grantee
        if address is not None:
            params["address"] = address
        if limit is not None:
            params["limit"] = str(limit)
        if cursor is not None:
            params["cursor"] = cursor
        if include_revoked:
            params["includeRevoked"] = "1"
        return self._json("GET", "/api/admin/delegations", params=params or None)

    def revoke_delegation(self, delegation_id: str) -> dict[str, Any]:
        """DELETE /api/admin/delegations/{id}. Idempotent."""
        return self._json("DELETE", f"/api/admin/delegations/{_quote_id(delegation_id)}")

    # --- the principal layer, read only (#854 M3a) ------------------------------
    #
    # docs/IDENTITY.md. Operator routes: they need the `both` token. Nothing here
    # carries a credential lookup or secret.

    def list_principals(
        self,
        *,
        kind: Optional[str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        include_disabled: bool = False,
    ) -> dict[str, Any]:
        """GET /api/admin/principals. Returns {items, cursor}.

        `kind` is human, agent or service. Enabled principals only unless
        `include_disabled`.
        """
        params: dict[str, str] = {}
        if kind is not None:
            params["kind"] = kind
        if limit is not None:
            params["limit"] = str(limit)
        if cursor is not None:
            params["cursor"] = cursor
        if include_disabled:
            params["includeDisabled"] = "1"
        return self._json("GET", "/api/admin/principals", params=params or None)

    def get_principal(self, principal_id: str) -> dict[str, Any]:
        """GET /api/admin/principals/{id}. {principal, credentials, addresses}."""
        return self._json("GET", f"/api/admin/principals/{_quote_id(principal_id)}")

    def list_audit(self, *, limit: Optional[int] = None, cursor: Optional[str] = None) -> dict[str, Any]:
        """GET /api/admin/audit. The audit log, newest first: {items, cursor}."""
        params: dict[str, str] = {}
        if limit is not None:
            params["limit"] = str(limit)
        if cursor is not None:
            params["cursor"] = cursor
        return self._json("GET", "/api/admin/audit", params=params or None)

    def search_debug(
        self,
        q: str,
        *,
        mode: Optional[str] = None,
        limit: Optional[int] = None,
        gold: Optional[str] = None,
    ) -> dict[str, Any]:
        """GET /api/admin/search-debug (#950). The operator (both) token only; the
        admin-only slot is refused. 404 unless the deploy
        sets SEARCH_DEBUG=1 and a SEARCH_DEBUG_UNTIL at most 2h ahead. The raw Vectorize matches for `q` before any fusion, the fused
        page from the same call, and, with `gold` (a Message-ID), where that message's own
        vectors sit. `mode` is semantic (default) or hybrid. Ids and scores only.
        """
        params: dict[str, str] = {"q": q}
        if mode is not None:
            params["mode"] = mode
        if limit is not None:
            params["limit"] = str(limit)
        if gold is not None:
            params["gold"] = gold
        return self._json("GET", "/api/admin/search-debug", params=params)

    def ping(self) -> bool:
        """Validate the token by hitting an authed endpoint; True if accepted."""
        try:
            self._json("GET", "/api/messages", params={"limit": "1"})
            return True
        except PosternAuthError:
            return False

    # --- internals ----------------------------------------------------------

    def _request(
        self,
        method: str,
        path: str,
        *,
        params: Optional[dict[str, str]] = None,
        body: Optional[dict[str, Any]] = None,
        data: Optional[bytes] = None,
        headers: Optional[Mapping[str, str]] = None,
        accept: str = "application/json",
    ) -> tuple[int, Mapping[str, str], bytes]:
        if body is not None and data is not None:
            raise PosternError("internal: pass a JSON body or raw data, never both")
        url = self._base + path
        if params:
            # urlencode quotes every value, so caller-supplied filters cannot
            # smuggle extra query params or break the URL (injection-safe).
            url += "?" + urllib.parse.urlencode(params)
        payload = json.dumps(body).encode("utf-8") if body is not None else data
        req = urllib.request.Request(url, data=payload, method=method)
        req.add_header("Authorization", f"Bearer {self._token}")
        req.add_header("Accept", accept)
        if body is not None:
            req.add_header("Content-Type", "application/json")
        for key, value in (headers or {}).items():
            req.add_header(key, value)
        # urllib's default User-Agent trips Cloudflare error 1010; identify.
        req.add_header("User-Agent", self._ua)
        return self._transport(req)

    def _json(
        self,
        method: str,
        path: str,
        *,
        params: Optional[dict[str, str]] = None,
        body: Optional[dict[str, Any]] = None,
        data: Optional[bytes] = None,
        headers: Optional[Mapping[str, str]] = None,
        cap_bodies: bool = False,
    ) -> dict[str, Any]:
        status, _hdrs, raw = self._request(
            method, path, params=params, body=body, data=data, headers=headers,
        )
        parsed: dict[str, Any] = {}
        if raw:
            try:
                loaded = json.loads(raw.decode("utf-8"))
                if isinstance(loaded, dict):
                    parsed = loaded
            except (ValueError, UnicodeDecodeError) as e:
                if status < 400:
                    raise PosternError(f"invalid JSON from Postern API: {e}") from e
        if status == 401:
            raise PosternAuthError(
                parsed.get("message") or "Postern API rejected the token",
                status=401,
                code=parsed.get("error"),
                body=parsed,
            )
        if status >= 400:
            raise PosternError(
                parsed.get("message") or f"Postern API error (HTTP {status})",
                status=status,
                code=parsed.get("error"),
                body=parsed,
            )
        # Only message reads ask for this. Drafts, send and reply results, and
        # admin responses keep every character the server sent.
        if cap_bodies:
            _cap_bodies(parsed, self._max_body_chars)
        return parsed


def _updated_count(body: Mapping[str, Any]) -> int:
    updated = body.get("updated", 0)
    return int(updated) if isinstance(updated, (int, float)) else 0


def _draft_body(
    to: Optional[str],
    cc: Optional[str],
    bcc: Optional[str],
    subject: Optional[str],
    body_text: Optional[str],
    body_html: Optional[str],
    in_reply_to: Optional[str],
    thread_id: Optional[str],
    compose_mode: Optional[str],
    source_message_id: Optional[str],
) -> dict[str, Any]:
    """The draft document in the worker's camelCase shape (api.ts draftInput).

    Only the fields the caller set are emitted; the worker reads an absent field
    as null, which is what clears it on a PUT.
    """
    fields: dict[str, Any] = {}
    for key, value in (
        ("to", to),
        ("cc", cc),
        ("bcc", bcc),
        ("subject", subject),
        ("bodyText", body_text),
        ("bodyHtml", body_html),
        ("inReplyTo", in_reply_to),
        ("threadId", thread_id),
        ("composeMode", compose_mode),
        ("sourceMessageId", source_message_id),
    ):
        if value is not None:
            fields[key] = value
    return fields


def _filename_from_disposition(disp: str) -> Optional[str]:
    # content-disposition: attachment; filename="safe-name.ext"
    marker = "filename="
    i = disp.find(marker)
    if i < 0:
        return None
    name = disp[i + len(marker):].strip()
    if name.startswith('"'):
        end = name.find('"', 1)
        return name[1:end] if end > 0 else name[1:]
    return name.split(";")[0].strip() or None


def from_env(
    env: Optional[Mapping[str, str]] = None,
    *,
    base_url: Optional[str] = None,
    transport: Any = None,
) -> PosternClient:
    """Build a PosternClient from POSTERN_API_URL / POSTERN_API_TOKEN.

    Per-user own key: both come from the environment, never hardcoded. The token
    is ALWAYS read from POSTERN_API_TOKEN (never an argument), so it cannot leak
    into argv; only the non-secret origin may be overridden via `base_url`. Raises
    PosternError naming the missing variable so the user knows what to export.
    """
    e = os.environ if env is None else env
    base = (base_url if base_url is not None else (e.get("POSTERN_API_URL") or "")).strip()
    token = e.get("POSTERN_API_TOKEN") or ""
    if not base:
        raise PosternError("POSTERN_API_URL is not set (export the Postern API origin)")
    if not base.startswith(("http://", "https://")):
        raise PosternError("POSTERN_API_URL must start with http:// or https://")
    if not token:
        raise PosternError("POSTERN_API_TOKEN is not set (export your Postern API token)")
    timeout_raw = (e.get("POSTERN_API_TIMEOUT") or "").strip()
    timeout = 30.0
    if timeout_raw:
        try:
            timeout = float(timeout_raw)
        except ValueError as exc:
            raise PosternError("POSTERN_API_TIMEOUT must be a number") from exc
    body_raw = (e.get("POSTERN_MAX_BODY_CHARS") or "").strip()
    max_body: Optional[int] = None
    if body_raw:
        try:
            max_body = int(body_raw)
        except ValueError as exc:
            raise PosternError("POSTERN_MAX_BODY_CHARS must be a positive integer") from exc
        if max_body < 1:
            raise PosternError("POSTERN_MAX_BODY_CHARS must be a positive integer")
    return PosternClient(base, token, timeout=timeout, transport=transport, max_body_chars=max_body)
