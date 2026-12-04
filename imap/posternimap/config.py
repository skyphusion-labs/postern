"""Env-driven configuration for the postern-imap proxy.

House style (see worker/relay): config comes from the environment, no flag
parsing, so it drops cleanly into a systemd EnvironmentFile or a container. The
proxy is a *client* of the Postern mailbox API, so its only hard requirement is
where that API lives (POSTERN_API_URL). How a login maps to an API token is the
#32 auth question, handled in auth.py and summarized here.

#77 shared-credential parity: the proxy mirrors the SMTP relay's pluggable auth
(relay/auth.go) so ONE credential opens BOTH doors (IMAP read + SMTP send). Five
modes now (see auth.py):

  token / fixed   the original #32 modes. The IMAP password resolves directly to
                  an API token (password IS the token, or one configured pair);
                  the proxy holds no per-user secret (token) or one pair (fixed).
  native          validate {username, secret} against the worker POST
                  /api/smtp-auth, the SAME endpoint the Go relay's native backend
                  uses (gated by POSTERN_TRANSPORT_TOKEN).
  ldap            bind username/password against the directory over TLS.
  system          authenticate against local Unix accounts via PAM.

In native/ldap/system the proxy authenticates the USER, then reads the store with
a per-function SERVICE token it holds (POSTERN_API_TOKEN). The env var names
mirror relay/config.go so an operator configures both doors from one vocabulary.
This is a documented posture shift: in token mode the proxy holds NO secret; in
native/ldap/system it holds a per-function service token (see imap/README.md).
"""

from __future__ import annotations

import re

import os
from dataclasses import dataclass, field
from typing import Mapping, Optional

from . import proxyproto

# The auth modes that authenticate the USER and then read the store with the
# proxy-held service token (POSTERN_API_TOKEN). Kept as a set so resolve_token and
# from_env agree on exactly one definition of "service-token mode".
SERVICE_TOKEN_MODES = ("native", "ldap", "system")
# The modes where the IMAP password IS the user's own Postern token: the door acts as that
# token and no wider (never alongside a door-held service token).
# #1037 M3. The Worker counts a door credential as IN USE for DOOR_IN_USE_WINDOW_SECONDS after
# its last recorded use (inbound/src/humancred.ts DOOR_IN_USE_WINDOW_MS; a test pins the pair).
# Use is recorded at most once a minute, and a connection that misses DOOR_MAX_CHECK_MISSES checks
# in a row is closed, so a live connection's last recorded use can be as old as
#   DOOR_USE_WRITE_THROTTLE_SECONDS + (DOOR_MAX_CHECK_MISSES * tick).
# The tick must keep that under the window, or every live credential looks idle at the cap and
# the churn this window exists to stop comes back.
DOOR_IN_USE_WINDOW_SECONDS = 300
DOOR_USE_WRITE_THROTTLE_SECONDS = 60
DOOR_MAX_CHECK_MISSES = 3
DOOR_MAX_CHECK_SECONDS = (DOOR_IN_USE_WINDOW_SECONDS - DOOR_USE_WRITE_THROTTLE_SECONDS) // DOOR_MAX_CHECK_MISSES

# #1037 M4. RFC 3501 6.3 / 5.4: a server SHOULD NOT time a client out in under 30 minutes.
IMAP_IDLE_TIMEOUT_FLOOR_SECONDS = 30 * 60

USER_TOKEN_MODES = ("token", "fixed")
ALL_AUTH_MODES = ("token", "fixed") + SERVICE_TOKEN_MODES

# Same byte ceiling as inbound/src/api.ts MAX_IMPORT_MIME_BYTES. An APPEND larger
# than this is refused before the literal is read.
DEFAULT_MAX_APPEND_BYTES = 22 * 1024 * 1024


class ConfigError(ValueError):
    """A required setting is missing or malformed."""


@dataclass(frozen=True)
class Config:
    # Where the Postern mailbox API lives (the worker origin), e.g.
    # https://postern.example. The proxy reads through its token-gated endpoints.
    api_url: str

    # IMAP listener. Default to loopback: like the relay, this is an internal
    # bridge, not an internet-facing service (auth is a Postern token, but TLS
    # termination and exposure are the operator's call). 1143 avoids needing root.
    listen_host: str = "127.0.0.1"
    listen_port: int = 1143
    # Largest APPEND literal, in octets. Over this the door refuses before reading.
    max_append_bytes: int = DEFAULT_MAX_APPEND_BYTES

    # Optional TLS (recommended whenever the listener is not loopback): paths to
    # a PEM cert + key. If both are set the proxy serves IMAPS over the listener.
    tls_cert: Optional[str] = None
    tls_key: Optional[str] = None

    # Auth mode (see auth.py / #32 / #77):
    #   "token"  (default): the IMAP *password* IS the Postern API token; the
    #            username is a free label. Zero secrets stored in the proxy.
    #   "fixed": a single configured (username, token) pair; the proxy holds the
    #            token so a normal mail client logs in with a chosen password.
    #   "native": validate the login against the worker POST /api/smtp-auth.
    #   "ldap":  bind the login against the directory over TLS.
    #   "system": authenticate the login against local Unix accounts via PAM.
    auth_mode: str = "token"

    # Used only in "fixed" mode.
    fixed_username: Optional[str] = None
    fixed_token: Optional[str] = None

    # The per-function SERVICE token (POSTERN_API_TOKEN) the proxy uses to READ the
    # store in native/ldap/system modes, AFTER the user is authenticated. Cleanly
    # separated from the auth-the-user step: this token never authenticates the
    # client, it only lets the proxy act as an API client on the client's behalf.
    service_token: Optional[str] = None

    # Optional per-function DELETE token (POSTERN_API_TOKEN_DELETE): a member of the
    # worker POSTERN_API_TOKEN (`both`) set, held ONLY by the IMAP door for EXPUNGE
    # (#278). Read stays on service_token; delete never shares the read-scoped token.
    service_delete_token: Optional[str] = None

    # Optional per-function IMAP token (POSTERN_API_TOKEN_IMAP, #352): the least-
    # privilege token the worker gates its /api/imap/drafts* and /api/imap/import
    # routes on (identity-asserted-in-body, not session-derived). Held ONLY for
    # those two write seams -- Drafts CRUD and the APPEND-miss import fallback --
    # never for read/send/delete. When unset, drafts + import fail closed with a
    # clear error at the point of use rather than silently reusing service_token
    # (which lacks the `imap` scope and would just 403 at the worker).
    service_imap_token: Optional[str] = None
    # POSTERN_IMAP_TOKEN_IDENTITY: the one address the door asserts for a token that has no
    # bound identity (a static estate token) in token / fixed mode. Operator-set, never
    # derived from the IMAP username. None: such a token asserts no identity.
    token_identity: Optional[str] = None

    # --- native mode: worker POST /api/smtp-auth (mirrors relay native) ---
    # The endpoint that validates {username, secret}; defaults to the api_url
    # origin + /api/smtp-auth. Gated by the transport token, NOT the API token.
    smtp_auth_url: Optional[str] = None
    transport_token: Optional[str] = None  # POSTERN_TRANSPORT_TOKEN
    # #1008: the `door` slot (POSTERN_API_TOKEN_DOOR). Set in native mode, it turns the IMAP
    # login into the SAME password login webmail uses: the door exchanges (username,
    # password, client address) at POST /api/door/login for a short-lived door credential and
    # acts with that credential and nothing else. It can reach no mail route itself.
    door_token: Optional[str] = None

    @property
    def door_login(self) -> bool:
        """True when the native login is bound at the Worker (a door credential per login)."""
        return self.auth_mode == "native" and self.door_token is not None

    # --- ldap mode (mirrors relay/auth_ldap.go env knobs, byte-symmetric #182) ---
    # Direct-bind + self-read is the model of record (docs/AUTH-CONTRACT.md 5b):
    # the door binds AS the templated user DN (auth success == bind success) and,
    # when a group gate is configured, self-reads that user's OWN entry for the
    # authz check. The search+bind path (privileged service account) is RETIRED on
    # both doors; its env vars (LDAP_BIND_DN / LDAP_BIND_PASSWORD / LDAP_SEARCH_*)
    # are a loud startup error, never silently ignored. LDAP_MAIL_ATTR is relay-only
    # (the IMAP door reads the store with its service token, not the directory mail).
    ldap_url: Optional[str] = None  # ldaps://host:636 (preferred) or ldap://host:389
    ldap_starttls: bool = False  # upgrade an ldap:// connection before binding
    ldap_bind_dn_template: Optional[str] = None  # direct-bind DN template, e.g. cn=%s,ou=users,dc=ex,dc=com
    # LDAP_REQUIRE_GROUP: a group DN the bound user must carry in LDAP_GROUP_ATTR on
    # a base-scope self-read of their own entry (the mail-users authz gate). Empty =
    # no gate (today's behavior). When set the gate is FAIL-CLOSED: a failed or
    # empty self-read, or an entry without the group, DENIES the login.
    ldap_require_group: Optional[str] = None
    ldap_group_attr: str = "memberOf"  # LDAP_GROUP_ATTR, the attribute listing the user's groups
    # --- TLS-to-directory trust (#153; same knobs + semantics as the Go relay) ---
    # LDAP_TLS_CA: PEM CA bundle path; when set it is the ONLY trust anchor (full
    # verification against a pinned root, never added to the system roots).
    # LDAP_TLS_PIN_SHA256: exact-leaf SHA-256 pin (hex, colons optional, any case),
    # SAN-independent -- THE mechanism for Authentik's default outpost cert.
    # Mutually exclusive with LDAP_TLS_CA. Neither set = full verification against
    # the system roots and the LDAP_URL host (a private-CA directory fails closed).
    ldap_tls_ca: Optional[str] = None
    ldap_tls_server_name: Optional[str] = None  # LDAP_TLS_SERVER_NAME, extra accepted cert name (CA and system-roots mode)
    ldap_tls_pin_sha256: Optional[str] = None
    # LDAP_TIMEOUT (integer seconds, default 10): bounds BOTH the directory connect
    # and the bind/search operations, so a dead or slow directory cannot hang a
    # login. Shared cross-language contract name: must match the Go relay 1:1
    # (relay/auth_ldap.go DialWithDialer + SetTimeout). 0 disables (no timeout).
    ldap_timeout: int = 10

    # --- system mode (mirrors relay AUTH_SYSTEM_* env knobs) ---
    pam_service: str = "postern"  # AUTH_SYSTEM_PAM_SERVICE, the PAM service name
    system_domain: Optional[str] = None  # AUTH_SYSTEM_DOMAIN, optional display suffix

    # Per-request timeout to the Postern API, seconds (POSTERN_API_TIMEOUT).
    #
    # 5s, lowered from 15s in #458 on MEASUREMENT, not taste. 680 live calls against the
    # production Worker over a ten-minute window, in the door's own call mix and through
    # the door's own transport shape (see the #458 PR for the full table):
    #
    #   GET /api/messages?limit=50   p50 372ms   p99 598ms   max 626ms   (n=200)
    #   GET /api/messages?limit=1    p50 307ms   p99 448ms   max 1306ms  (n=200)
    #   GET /api/messages/{id}       p50 317ms   p99 424ms   max 424ms   (n=80)
    #   GET /api/search              p50 287ms   p99 446ms   max 446ms   (n=80)
    #   GET /api/folders             p50 2222ms  p99 2697ms  max 2697ms  (n=80)
    #   cold connection (TLS)        p50 415ms   p99 673ms   max 673ms   (n=40)
    #
    # /api/folders is the class that sets this floor: it is an order of magnitude slower
    # than every other call the door makes, and remarkably STABLE (max/p50 = 1.21, no
    # tail), so 5s is ~2.2x its slowest observed call and ~8x the p99 of everything else.
    # A timeout that fires on a healthy-but-slow call is a self-inflicted outage, so the
    # margin is deliberate; a caller staring at a spinner in Thunderbird nonetheless
    # waits five seconds for a dead Worker now, not fifteen.
    #
    # It bounds ONE call. A cold SELECT pages, so a mailbox load can pay this per page;
    # the breaker below is what bounds the REPEATED cost when the Worker is down.
    api_timeout: float = 5.0

    # --- Worker circuit breaker (#458) ---
    # POSTERN_API_BREAKER_*: after N consecutive TRANSPORT failures (timeouts, refused
    # or reset connections -- never an HTTP status, see breaker.py) to the Worker
    # endpoint, fail fast for a cooldown instead of paying api_timeout per call, per
    # command, from every connected client. An open breaker raises, so the door answers
    # its usual honest tagged NO; it NEVER answers an empty mailbox.
    #
    # Defaults are deliberately conservative: a mis-tuned breaker that opens on normal
    # jitter is worse than no breaker. 5 CONSECUTIVE failures with not one successful
    # call in between, each of which took a full 5s timeout or failed to connect, is not
    # jitter; it is roughly 25s of a door that cannot reach the Worker at all. A single
    # answer of any kind (200, 401, even 503) resets the count.
    breaker_enabled: bool = True
    breaker_threshold: int = 5
    breaker_cooldown: float = 30.0

    # --- reactor threadpool saturation signal (#458) ---
    # POSTERN_IMAP_POOL_LOG_SECONDS: minimum seconds between "pool saturated" log lines
    # (the lines are rate-limited, and the suppressed count is carried into the next
    # one, so an outage cannot flood the journal). 0 = log every saturated dispatch.
    # This is a LOG-RATE knob only; it never changes dispatch behavior.
    pool_log_seconds: float = 60.0

    # --- mailbox windowing + live refresh (#102 Stage 1) ---
    # POSTERN_IMAP_WINDOW: cap INBOX/Sent to the most-recent N messages at SELECT
    # time. Load-on-demand for older mail is via the unbounded All folder, or by
    # raising this value; IMAP cannot grow a folder downward mid-session, so there
    # is no in-folder scroll-back. 0 means unlimited. 500 is a measurement-informed
    # starting point, not gospel: it bounds the cold-sync cost a client pays until a
    # message-size field lands (a client that fetches RFC822.SIZE still hydrates up
    # to W bodies once; envelope/header scans stay body-free regardless).
    imap_window: int = 500
    # POSTERN_IMAP_POLL_SECONDS: while a mailbox is selected, re-poll the store
    # (summary-only, recent end only) on this interval and push untagged EXISTS so
    # new mail surfaces mid-session and IDLE is a real capability, not just an
    # advertised one. The refresh is a blocking urllib read like fetch, and like fetch it
    # runs in the reactor THREADPOOL, never on the reactor thread (#485: measurement did
    # show the stall this comment used to flag as hypothetical -- one tick froze every
    # connected client for the read's duration). The untagged EXISTS push that follows it
    # stays on the reactor, because it writes to the protocol transport.
    imap_poll_seconds: int = 30
    # POSTERN_IMAP_CREDENTIAL_CHECK_SECONDS (#1028): how often a connection that holds a revocable
    # credential (a door credential or a personal token) asks the Worker whether it still stands.
    # Independent of imap_poll_seconds, so turning the mail poll off does not turn the revoke check
    # off. 0 disables the timer; a NOOP still checks.
    imap_credential_check_seconds: int = 30
    # POSTERN_IMAP_IDLE_TIMEOUT_SECONDS (#1037 M4): a logged-in connection that sends no bytes for
    # this long is closed (and its door credential revoked). Default and floor: 1800, the RFC 3501
    # figure; a dead client then frees its slot instead of holding it for the life of the credential.
    imap_idle_timeout_seconds: int = IMAP_IDLE_TIMEOUT_FLOOR_SECONDS
    # POSTERN_IMAP_TCP_KEEPALIVE_SECONDS (#1037 M4): idle seconds before the kernel probes a silent
    # peer (then every 15 s, 4 probes). A client that vanished without a FIN (a phone leaving wifi)
    # is dropped in about this + 60 s. 0 leaves keepalive off.
    imap_tcp_keepalive_seconds: int = 60
    # POSTERN_IMAP_LIMIT_DELAY_SECONDS (#1037 S2): a login refused because the account is full is
    # answered after this delay, so a client that retries fast does not spin the Worker.
    imap_limit_delay_seconds: float = 3.0

    # POSTERN_IMAP_UIDVALIDITY: the mailbox UIDVALIDITY (RFC 3501), a positive 32-bit
    # value. Constant across reconnects so a client's cached UID->message map stays
    # valid; the OPERATOR bumps it when the server-side PROJECTION of existing messages
    # changes (their BODY[]/RFC822.SIZE flips under the same UID), which invalidates
    # client body caches per the RFC's message-immutability rule. Defaults to 1 (the
    # historical constant), so nothing changes until an operator raises it. (#210: the
    # HTML/8bit projection change is the first event that requires a bump on deploy.)
    imap_uidvalidity: int = 1

    # --- Stage-1 read-path measurement (#102 / GO-LIVE 0.6) ---
    # POSTERN_IMAP_MEASURE: when true, the proxy emits additive, structured
    # `@measure <event> {json}` lines (Twisted log -> journald) for cold-sync cost +
    # window saturation, per-request API latency, the live-refresh poll's refresh
    # duration, and lazy-body hydration. OFF by default and behaviour-
    # neutral: disabled, every hook is a no-op, so the read path is byte-for-byte the
    # un-instrumented path. No message content or token is ever emitted -- only counts,
    # sizes, and timings. See measure.py + imap/MEASUREMENT.md for the event catalogue.
    measure: bool = False

    # POSTERN_IMAP_WIRE_TRACE: diagnostic lever (#218), default OFF. When true the
    # server logs each received command line and sent response line (LOGIN/AUTH args
    # redacted at capture). OFF => zero behavior change. Operator-run in a window to
    # capture a client's exact protocol sequence; not a steady-state setting.
    imap_wire_trace: bool = False

    # --- per-account view scoping (#357) ---
    # POSTERN_IMAP_VIEWER_MODE: "estate" (default) shows the whole shared mailbox,
    # byte-identical to the historical door; "per_account" scopes every real folder to
    # the authenticated login's viewer address V (INBOX = mail delivered to V, Sent =
    # mail from V, per-recipient seen), per CONTRACT 10.9. This is a VIEW tier (a
    # deterrent that keeps honest people honest), NOT a credential boundary: the door
    # still reads the store with an estate-wide service token, so a determined login can
    # still reach other mail via the raw API. Per-user credential enforcement is the
    # later hardening (#351 / D-AUTH-2). The live flip is an operator window: env change
    # + a UIDVALIDITY bump + a stop-first roll, since folder membership changes (RFC 3501).
    viewer_mode: str = "estate"
    # POSTERN_IMAP_VIEWER_DOMAIN: the mail domain V is built on. REQUIRED when
    # viewer_mode is per_account (V = localpart(login) @ domain). None in estate mode.
    viewer_domain: Optional[str] = None
    # POSTERN_IMAP_VIEWER_MAP: optional login->address overrides for directories where
    # the login id is NOT the mail local part (e.g. "crockenhaus=conrad@example.org").
    # An override wins over the rule; a login absent from the map falls back to the rule.
    # Keys and values are lower-cased. Empty in estate mode.
    viewer_map: Mapping[str, str] = field(default_factory=dict)
    # Role-address membership for shared intake queues (#404) is NOT configured here.
    # Since #438 it is single-sourced on the Worker (POSTERN_VIEWER_ROLES) and read
    # through GET /api/imap/roles by roles.viewer_roles; the door var that used to mirror
    # it is a startup refusal below, because one fact configured twice drifts. VIEWER_MAP
    # stays 1:1 (one login, one personal address V) and membership is keyed on the VIEWER
    # ADDRESS, so the two still compose by construction: the login resolves to V first
    # (derive_viewer, override included), then roles(V) is looked up in the fetched map.
    #
    # POSTERN_IMAP_ROLES_TTL_SECONDS: how long a successfully fetched map is reused
    # before the door reads it again. It is a REVOCATION bound, not a performance knob:
    # an operator who removes a member from a queue waits at most this long for the door
    # to stop serving it. 0 disables caching entirely (one read per login).
    roles_ttl: float = 300.0

    # --- auth brute-force throttle (#105) ---
    # RATIFIED cross-door contract: identical AUTH_THROTTLE_* knobs on the SMTP
    # relay (587) and this IMAP door (993), integer seconds. Account-keyed +
    # a global spread-spray backstop. See throttle.py / docs/AUTH-CONTRACT.md.
    throttle_enabled: bool = True
    throttle_max_failures: int = 5  # per-account consecutive failures before lockout
    throttle_lockout_seconds: int = 60  # base lockout; doubles per failure past threshold
    throttle_max_lockout_seconds: int = 900  # backoff cap
    throttle_global_max_failures: int = 0  # aggregate failures/window before global cooldown (0 = off)
    throttle_global_window_seconds: int = 60  # aggregate window + cooldown

    # --- PROXY protocol on the listener edge (#155) ---
    # An L4 load balancer in front of the door rewrites the source address, so the
    # door recovers the REAL client IP from a PROXY header the LB prepends, HONORED
    # ONLY from a trusted source (anti-spoof). Config names (PROXY_PROTOCOL /
    # PROXY_PROTOCOL_TRUSTED / PROXY_PROTOCOL_TIMEOUT_SECONDS) are shared 1:1 with the
    # Go 587 door per docs/PROXY-PROTOCOL.md. Default off = the listener is not
    # wrapped at all (byte-for-byte the prior behavior). See proxyproto.py / proxywrap.py.
    proxy_protocol: proxyproto.ProxyProtocolConfig = field(
        default_factory=proxyproto.ProxyProtocolConfig
    )

    @classmethod
    def from_env(cls, env: Optional[Mapping[str, str]] = None) -> "Config":
        e = os.environ if env is None else env

        api_url = (e.get("POSTERN_API_URL") or "").strip()
        if not api_url:
            raise ConfigError("POSTERN_API_URL is required (the Postern mailbox API origin)")
        if not api_url.startswith(("http://", "https://")):
            raise ConfigError("POSTERN_API_URL must start with http:// or https://")
        api_url = api_url.rstrip("/")

        # Accept "pam" as a friendly alias for the canonical "system" mode (the Go
        # relay names it AUTH_BACKEND=system; the lead's brief said system/pam).
        auth_mode = (e.get("POSTERN_IMAP_AUTH_MODE") or "token").strip().lower()
        if auth_mode == "pam":
            auth_mode = "system"
        if auth_mode not in ALL_AUTH_MODES:
            raise ConfigError(
                "POSTERN_IMAP_AUTH_MODE must be one of: " + ", ".join(ALL_AUTH_MODES) + " (or 'pam' for system)"
            )

        fixed_username = (e.get("POSTERN_IMAP_USERNAME") or "").strip() or None
        # The token is a secret: read it, never echo it. POSTERN_API_TOKEN doubles
        # as the fixed-mode token AND the native/ldap/system service token.
        api_token = e.get("POSTERN_API_TOKEN") or None
        delete_token = (e.get("POSTERN_API_TOKEN_DELETE") or "").strip() or None
        imap_token = (e.get("POSTERN_API_TOKEN_IMAP") or "").strip() or None

        door_token = (e.get("POSTERN_API_TOKEN_DOOR") or "").strip() or None
        if door_token is not None:
            if auth_mode != "native":
                raise ConfigError(
                    "POSTERN_API_TOKEN_DOOR is only used in native auth mode (the one password login "
                    f"shared with webmail); it is set but the auth mode is {auth_mode}. Unset it."
                )
            held = [
                name
                for name, value in (
                    ("POSTERN_API_TOKEN", api_token),
                    ("POSTERN_API_TOKEN_IMAP", imap_token),
                    ("POSTERN_API_TOKEN_DELETE", delete_token),
                    ("POSTERN_TRANSPORT_TOKEN", e.get("POSTERN_TRANSPORT_TOKEN") or None),
                )
                if value
            ]
            if held:
                raise ConfigError(
                    "native auth mode with POSTERN_API_TOKEN_DOOR acts with the user's own door "
                    "credential and holds no other secret; unset " + ", ".join(held) + "."
                )
        if auth_mode in USER_TOKEN_MODES and (imap_token or delete_token):
            raise ConfigError(
                f"POSTERN_API_TOKEN_IMAP and POSTERN_API_TOKEN_DELETE are not used in {auth_mode} "
                "auth mode: the door acts with the presenting user's own token and never pairs it "
                "with a door-held service token. Unset them (they stay valid in native, ldap and system modes)."
            )
        token_identity = (e.get("POSTERN_IMAP_TOKEN_IDENTITY") or "").strip().lower() or None
        if token_identity is not None and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", token_identity):
            raise ConfigError("POSTERN_IMAP_TOKEN_IDENTITY must be a mail address")

        if auth_mode == "fixed":
            if not fixed_username or not api_token:
                raise ConfigError(
                    "fixed auth mode needs both POSTERN_IMAP_USERNAME and POSTERN_API_TOKEN"
                )

        # native/ldap/system all need the per-function service token to read the
        # store after authenticating the user.
        if auth_mode in SERVICE_TOKEN_MODES and not api_token and door_token is None:
            raise ConfigError(
                f"{auth_mode} auth mode needs POSTERN_API_TOKEN (the per-function service token the proxy reads the store with)"
            )

        smtp_auth_url = (e.get("POSTERN_SMTP_AUTH_URL") or "").strip() or None
        transport_token = e.get("POSTERN_TRANSPORT_TOKEN") or None
        if auth_mode == "native" and door_token is None:
            if not transport_token:
                raise ConfigError(
                    "native auth mode needs POSTERN_TRANSPORT_TOKEN (the transport-seam bearer for POST /api/smtp-auth)"
                )
            if not smtp_auth_url:
                # Mirror the relay default: the smtp-auth check lives on the same origin.
                smtp_auth_url = api_url + "/api/smtp-auth"
            if not smtp_auth_url.startswith(("http://", "https://")):
                raise ConfigError("POSTERN_SMTP_AUTH_URL must start with http:// or https://")

        ldap_url = (e.get("LDAP_URL") or "").strip() or None
        ldap_starttls = _bool(e, "LDAP_STARTTLS", False)
        ldap_bind_dn_template = (e.get("LDAP_BIND_DN_TEMPLATE") or "").strip() or None
        ldap_require_group = (e.get("LDAP_REQUIRE_GROUP") or "").strip() or None
        ldap_group_attr = (e.get("LDAP_GROUP_ATTR") or "memberOf").strip() or "memberOf"
        ldap_tls_ca = (e.get("LDAP_TLS_CA") or "").strip() or None
        ldap_tls_server_name = (e.get("LDAP_TLS_SERVER_NAME") or "").strip() or None
        ldap_tls_pin_sha256 = (e.get("LDAP_TLS_PIN_SHA256") or "").strip() or None
        ldap_timeout = _int(e, "LDAP_TIMEOUT", 10)
        if ldap_timeout < 0:
            raise ConfigError("LDAP_TIMEOUT must be >= 0 (0 disables the timeout)")
        if auth_mode == "ldap":
            if not ldap_url:
                raise ConfigError("ldap auth mode needs LDAP_URL")
            secure = ldap_url.lower().startswith("ldaps://") or ldap_starttls
            if not secure:
                raise ConfigError(
                    "ldap auth requires TLS: use an ldaps:// LDAP_URL or set LDAP_STARTTLS=true"
                )
            # Direct-bind is the only bind mode (parity with the Go relay, #182).
            # The retired search+bind vars fail LOUD so an operator carrying an old
            # EnvironmentFile learns at startup, not from silently-changed auth.
            retired = [
                k
                for k in (
                    "LDAP_BIND_DN",
                    "LDAP_BIND_PASSWORD",
                    "LDAP_SEARCH_BASE",
                    "LDAP_SEARCH_FILTER",
                )
                if (e.get(k) or "").strip()
            ]
            if retired:
                raise ConfigError(
                    "the LDAP search+bind path is retired (#182, docs/AUTH-CONTRACT.md 5b): unset "
                    + ", ".join(retired)
                    + " and use LDAP_BIND_DN_TEMPLATE (direct-bind + self-read)"
                )
            if not ldap_bind_dn_template:
                raise ConfigError(
                    "ldap auth needs LDAP_BIND_DN_TEMPLATE for direct-bind "
                    "(e.g. cn=%s,ou=users,dc=ldap,dc=goauthentik,dc=io)"
                )
            if ldap_tls_ca and ldap_tls_pin_sha256:
                raise ConfigError(
                    "ldap tls: set LDAP_TLS_CA or LDAP_TLS_PIN_SHA256, not both "
                    "(they are different trust models)"
                )
            if ldap_tls_pin_sha256:
                # Validate the pin shape at startup (never start with a malformed
                # pin that would reject every cert); the value itself is non-secret.
                normalize_pin_sha256(ldap_tls_pin_sha256)

        pam_service = (e.get("AUTH_SYSTEM_PAM_SERVICE") or "postern").strip() or "postern"
        system_domain = (e.get("AUTH_SYSTEM_DOMAIN") or "").strip() or None

        cert = (e.get("POSTERN_IMAP_TLS_CERT") or "").strip() or None
        key = (e.get("POSTERN_IMAP_TLS_KEY") or "").strip() or None
        if bool(cert) != bool(key):
            raise ConfigError("set both POSTERN_IMAP_TLS_CERT and POSTERN_IMAP_TLS_KEY, or neither")

        imap_window = _int(e, "POSTERN_IMAP_WINDOW", 500)
        if imap_window < 0:
            raise ConfigError("POSTERN_IMAP_WINDOW must be >= 0 (0 means unlimited)")
        imap_poll_seconds = _int(e, "POSTERN_IMAP_POLL_SECONDS", 30)
        if imap_poll_seconds < 0:
            raise ConfigError("POSTERN_IMAP_POLL_SECONDS must be >= 0 (0 disables the poll)")
        imap_credential_check_seconds = _int(e, "POSTERN_IMAP_CREDENTIAL_CHECK_SECONDS", 30)
        if imap_credential_check_seconds < 0:
            raise ConfigError("POSTERN_IMAP_CREDENTIAL_CHECK_SECONDS must be >= 0 (0 disables the timer)")
        if auth_mode == "native" and door_token is not None:
            # M3: native door login only. A tick of 0 would leave an idle connection looking unused.
            if imap_credential_check_seconds == 0:
                raise ConfigError(
                    "POSTERN_IMAP_CREDENTIAL_CHECK_SECONDS=0 is refused with native login: the check is what "
                    "tells the Worker a door credential is in use"
                )
            if imap_credential_check_seconds > DOOR_MAX_CHECK_SECONDS:
                raise ConfigError(
                    f"POSTERN_IMAP_CREDENTIAL_CHECK_SECONDS must be <= {DOOR_MAX_CHECK_SECONDS} with native login "
                    f"(the Worker's in-use window is {DOOR_IN_USE_WINDOW_SECONDS} s)"
                )
        imap_idle_timeout_seconds = _int(e, "POSTERN_IMAP_IDLE_TIMEOUT_SECONDS", IMAP_IDLE_TIMEOUT_FLOOR_SECONDS)
        if imap_idle_timeout_seconds < IMAP_IDLE_TIMEOUT_FLOOR_SECONDS or imap_idle_timeout_seconds > 86400:
            raise ConfigError(
                f"POSTERN_IMAP_IDLE_TIMEOUT_SECONDS must be {IMAP_IDLE_TIMEOUT_FLOOR_SECONDS}..86400 "
                "(RFC 3501: a server SHOULD NOT time a client out in under 30 minutes)"
            )
        imap_tcp_keepalive_seconds = _int(e, "POSTERN_IMAP_TCP_KEEPALIVE_SECONDS", 60)
        if imap_tcp_keepalive_seconds < 0:
            raise ConfigError("POSTERN_IMAP_TCP_KEEPALIVE_SECONDS must be >= 0 (0 leaves keepalive off)")
        imap_limit_delay_seconds = _float(e, "POSTERN_IMAP_LIMIT_DELAY_SECONDS", 3.0)
        if imap_limit_delay_seconds < 0 or imap_limit_delay_seconds > 60:
            raise ConfigError("POSTERN_IMAP_LIMIT_DELAY_SECONDS must be 0..60")
        imap_uidvalidity = _int(e, "POSTERN_IMAP_UIDVALIDITY", 1)
        if imap_uidvalidity < 1 or imap_uidvalidity > 0xFFFFFFFF:
            raise ConfigError(
                "POSTERN_IMAP_UIDVALIDITY must be a positive 32-bit integer (1..4294967295)"
            )
        # #458. api_timeout was read inline and NEVER validated: a POSTERN_API_TIMEOUT of
        # 0 makes every socket non-blocking (http.client passes it straight through), so
        # every call fails instantly and the door serves nothing while looking configured.
        # A negative value is the same class of nonsense. Both are now a loud startup
        # refusal, like every other numeric knob here.
        api_timeout = _float(e, "POSTERN_API_TIMEOUT", 5.0)
        if api_timeout <= 0:
            raise ConfigError("POSTERN_API_TIMEOUT must be > 0 seconds")
        breaker_enabled = _bool(e, "POSTERN_API_BREAKER_ENABLED", True)
        breaker_threshold = _int(e, "POSTERN_API_BREAKER_THRESHOLD", 5)
        if breaker_threshold < 0:
            raise ConfigError(
                "POSTERN_API_BREAKER_THRESHOLD must be >= 0 (0 disables the breaker)"
            )
        breaker_cooldown = _float(e, "POSTERN_API_BREAKER_COOLDOWN_SECONDS", 30.0)
        if breaker_cooldown < 0:
            raise ConfigError(
                "POSTERN_API_BREAKER_COOLDOWN_SECONDS must be >= 0 (0 disables the breaker)"
            )
        pool_log_seconds = _float(e, "POSTERN_IMAP_POOL_LOG_SECONDS", 60.0)
        if pool_log_seconds < 0:
            raise ConfigError("POSTERN_IMAP_POOL_LOG_SECONDS must be >= 0")
        measure = _bool(e, "POSTERN_IMAP_MEASURE", False)
        imap_wire_trace = _bool(e, "POSTERN_IMAP_WIRE_TRACE", False)

        # Per-account view scoping (#357). estate (default) = unchanged. per_account
        # scopes folders to the login's viewer address; it REQUIRES a viewer domain so
        # V is always derivable (fail loud, never a silent fall-back to the estate view).
        viewer_mode = (e.get("POSTERN_IMAP_VIEWER_MODE") or "estate").strip().lower()
        if viewer_mode not in ("estate", "per_account"):
            raise ConfigError(
                "POSTERN_IMAP_VIEWER_MODE must be 'estate' or 'per_account'"
            )
        viewer_domain = (e.get("POSTERN_IMAP_VIEWER_DOMAIN") or "").strip().lower() or None
        viewer_map = _parse_viewer_map(e.get("POSTERN_IMAP_VIEWER_MAP") or "")
        if viewer_mode == "per_account" and not viewer_domain:
            raise ConfigError(
                "POSTERN_IMAP_VIEWER_MODE=per_account requires POSTERN_IMAP_VIEWER_DOMAIN "
                "(the mail domain the viewer address is built on)"
            )
        # Role membership (#404) moved to the Worker (#438). The door var is GONE, and a
        # deployment that still sets it is a startup REFUSAL rather than a var that looks
        # applied and quietly does nothing -- which is the same reasoning that made a
        # malformed map a startup failure in the first place. The message carries the
        # migration, because a crashlooping door with no explanation is the other way to
        # lose a queue silently.
        if (e.get("POSTERN_IMAP_VIEWER_ROLES") or "").strip():
            raise ConfigError(
                "POSTERN_IMAP_VIEWER_ROLES is no longer read by this door (#438). Role "
                "membership is single-sourced on the Worker: move the SAME value to the "
                "Worker var POSTERN_VIEWER_ROLES, provision POSTERN_API_TOKEN_IMAP (the "
                "door reads the map through the imap-scoped GET /api/imap/roles), deploy "
                "the Worker, then roll this door with the var UNSET"
            )
        roles_ttl = _float(e, "POSTERN_IMAP_ROLES_TTL_SECONDS", 300.0)
        if roles_ttl < 0:
            raise ConfigError("POSTERN_IMAP_ROLES_TTL_SECONDS must be >= 0 (0 disables the cache)")

        # Auth throttle (#105). Door-agnostic AUTH_THROTTLE_* names, integer seconds,
        # shared verbatim with the relay so one vocabulary configures both doors.
        throttle_enabled = _bool(e, "AUTH_THROTTLE_ENABLED", True)
        throttle_max_failures = _int(e, "AUTH_THROTTLE_MAX_FAILURES", 5)
        throttle_lockout_seconds = _int(e, "AUTH_THROTTLE_LOCKOUT_SECONDS", 60)
        throttle_max_lockout_seconds = _int(e, "AUTH_THROTTLE_MAX_LOCKOUT_SECONDS", 900)
        throttle_global_max_failures = _int(e, "AUTH_THROTTLE_GLOBAL_MAX_FAILURES", 0)
        throttle_global_window_seconds = _int(e, "AUTH_THROTTLE_GLOBAL_WINDOW_SECONDS", 60)
        for _name, _val in (
            ("AUTH_THROTTLE_MAX_FAILURES", throttle_max_failures),
            ("AUTH_THROTTLE_LOCKOUT_SECONDS", throttle_lockout_seconds),
            ("AUTH_THROTTLE_MAX_LOCKOUT_SECONDS", throttle_max_lockout_seconds),
            ("AUTH_THROTTLE_GLOBAL_MAX_FAILURES", throttle_global_max_failures),
            ("AUTH_THROTTLE_GLOBAL_WINDOW_SECONDS", throttle_global_window_seconds),
        ):
            if _val < 0:
                raise ConfigError(f"{_name} must be >= 0")

        # PROXY protocol (#155). Parse + validate eagerly so a misconfigured edge
        # fails at startup, not on the first connection. Identical names + rules to
        # the Go door (relay/config.go): an enabled mode REQUIRES a trusted set (an
        # enabled door with no trusted source could honor no header at all), and the
        # header-read timeout is floored at 1s.
        proxy_mode = (e.get("PROXY_PROTOCOL") or proxyproto.OFF).strip().lower()
        if proxy_mode not in proxyproto.MODES:
            raise ConfigError(
                "PROXY_PROTOCOL must be one of: " + ", ".join(proxyproto.MODES)
            )
        try:
            proxy_trusted = proxyproto.parse_trusted(e.get("PROXY_PROTOCOL_TRUSTED") or "")
        except ValueError as exc:
            raise ConfigError(str(exc)) from exc
        if proxy_mode in (proxyproto.OPTIONAL, proxyproto.REQUIRE) and not proxy_trusted:
            raise ConfigError(
                f"PROXY_PROTOCOL={proxy_mode} requires PROXY_PROTOCOL_TRUSTED "
                "(>=1 CIDR of the trusted proxy source)"
            )
        proxy_timeout_secs = _int(e, "PROXY_PROTOCOL_TIMEOUT_SECONDS", 5)
        if proxy_timeout_secs < 1:
            proxy_timeout_secs = 1  # floored at 1s, matching the Go door
        proxy_protocol = proxyproto.ProxyProtocolConfig(
            mode=proxy_mode, trusted=proxy_trusted, timeout=float(proxy_timeout_secs)
        )

        listen_port = _int(e, "POSTERN_IMAP_PORT", 1143)
        if listen_port == 993 and not (cert and key):
            raise ConfigError(
                "refusing plaintext on port 993. Set POSTERN_IMAP_TLS_CERT and "
                "POSTERN_IMAP_TLS_KEY, or set POSTERN_IMAP_PORT=143 for plaintext."
            )
        max_append_bytes = _int(e, "POSTERN_IMAP_MAX_APPEND_BYTES", DEFAULT_MAX_APPEND_BYTES)
        if max_append_bytes < 1:
            raise ConfigError("POSTERN_IMAP_MAX_APPEND_BYTES must be >= 1")

        return cls(
            api_url=api_url,
            listen_host=(e.get("POSTERN_IMAP_HOST") or "127.0.0.1").strip(),
            listen_port=listen_port,
            max_append_bytes=max_append_bytes,
            tls_cert=cert,
            tls_key=key,
            auth_mode=auth_mode,
            fixed_username=fixed_username,
            fixed_token=api_token if auth_mode == "fixed" else None,
            service_token=api_token,
            service_delete_token=delete_token,
            service_imap_token=imap_token,
            token_identity=token_identity,
            smtp_auth_url=smtp_auth_url,
            transport_token=transport_token,
            door_token=door_token,
            ldap_url=ldap_url,
            ldap_starttls=ldap_starttls,
            ldap_bind_dn_template=ldap_bind_dn_template,
            ldap_require_group=ldap_require_group,
            ldap_group_attr=ldap_group_attr,
            ldap_tls_ca=ldap_tls_ca,
            ldap_tls_server_name=ldap_tls_server_name,
            ldap_tls_pin_sha256=ldap_tls_pin_sha256,
            ldap_timeout=ldap_timeout,
            pam_service=pam_service,
            system_domain=system_domain,
            api_timeout=api_timeout,
            breaker_enabled=breaker_enabled,
            breaker_threshold=breaker_threshold,
            breaker_cooldown=breaker_cooldown,
            pool_log_seconds=pool_log_seconds,
            imap_window=imap_window,
            imap_poll_seconds=imap_poll_seconds,
            imap_credential_check_seconds=imap_credential_check_seconds,
            imap_idle_timeout_seconds=imap_idle_timeout_seconds,
            imap_tcp_keepalive_seconds=imap_tcp_keepalive_seconds,
            imap_limit_delay_seconds=imap_limit_delay_seconds,
            imap_uidvalidity=imap_uidvalidity,
            measure=measure,
            imap_wire_trace=imap_wire_trace,
            viewer_mode=viewer_mode,
            viewer_domain=viewer_domain,
            viewer_map=viewer_map,
            roles_ttl=roles_ttl,
            throttle_enabled=throttle_enabled,
            throttle_max_failures=throttle_max_failures,
            throttle_lockout_seconds=throttle_lockout_seconds,
            throttle_max_lockout_seconds=throttle_max_lockout_seconds,
            throttle_global_max_failures=throttle_global_max_failures,
            throttle_global_window_seconds=throttle_global_window_seconds,
            proxy_protocol=proxy_protocol,
        )


def normalize_pin_sha256(s: str) -> bytes:
    """Parse an LDAP_TLS_PIN_SHA256 value into its 32 raw bytes (#153).

    Accepts the common fingerprint spellings -- colon-separated or bare hex, any
    case, surrounding whitespace -- so an operator can paste `openssl x509
    -fingerprint -sha256` output directly. A SHA-256 is 32 bytes / 64 hex chars;
    anything else is a loud ConfigError (we never start with a malformed pin that
    would reject every cert). Mirrors relay/auth_ldap.go normalizePinSHA256.
    """
    clean = "".join(c for c in s if c not in ": \t\r\n").lower()
    try:
        raw = bytes.fromhex(clean)
    except ValueError as exc:
        raise ConfigError("LDAP_TLS_PIN_SHA256 is not valid hex") from exc
    if len(raw) != 32:
        raise ConfigError(
            f"LDAP_TLS_PIN_SHA256 must be a 32-byte SHA-256 (64 hex chars), got {len(raw)} bytes"
        )
    return raw


def _parse_viewer_map(raw: str) -> dict:
    """Parse POSTERN_IMAP_VIEWER_MAP ("login=addr,login2=addr2") into a lower-cased
    dict. Whitespace around entries and the '=' is tolerated. A malformed entry (no
    '=', an empty side, or an address without '@') is a loud ConfigError so a typo
    never silently drops an override. Empty input -> empty map."""
    out: dict = {}
    for chunk in raw.split(","):
        entry = chunk.strip()
        if not entry:
            continue
        if "=" not in entry:
            raise ConfigError(
                "POSTERN_IMAP_VIEWER_MAP entries must be login=address (got %r)" % entry
            )
        login, _, addr = entry.partition("=")
        login = login.strip().lower()
        addr = addr.strip().lower()
        if not login or not addr or "@" not in addr:
            raise ConfigError(
                "POSTERN_IMAP_VIEWER_MAP entry %r must be login=address with a valid address"
                % entry
            )
        out[login] = addr
    return out


ROLE_FOLDER_PREFIX = "Roles"


def role_folder_name(role_address: str) -> str:
    """The IMAP folder name a role address is published under (#404).

    abuse@example.org -> Roles/abuse, under the personal namespace whose hierarchy
    delimiter is already "/". The local part alone keeps the name readable in a mail
    client; roles.parse_role_payload refuses two roles that share a local part, so for
    any map this door accepts the name maps back to exactly one address.
    """
    local = role_address.split("@", 1)[0]
    return "%s/%s" % (ROLE_FOLDER_PREFIX, local)


def _int(e: Mapping[str, str], name: str, default: int) -> int:
    raw = e.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    try:
        return int(str(raw).strip())
    except ValueError as exc:
        raise ConfigError(f"{name} must be an integer") from exc


def _float(e: Mapping[str, str], name: str, default: float) -> float:
    raw = e.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    try:
        return float(str(raw).strip())
    except ValueError as exc:
        raise ConfigError(f"{name} must be a number") from exc


def _bool(e: Mapping[str, str], name: str, default: bool) -> bool:
    raw = e.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    return str(raw).strip().lower() in ("1", "true", "yes", "on")
