"""Auth mapping: IMAP login -> a Postern API token (#32, expanded for #77).

A normal mail client uses ONE username+password for BOTH doors (IMAP receive +
SMTP send). The SMTP relay (relay/auth.go) already authenticates that credential
three ways via a pluggable AuthProvider; this module is the Python MIRROR so the
IMAP door authenticates the SAME credential the SAME ways. One credential, both
doors.

Five modes:

  token (default)
    The IMAP *password* IS the Postern API token. The username is a free label
    (use the mailbox address, e.g. agent@skyphusion.org) for display / logging.
    The token is validated live against the API at login (client.ping). The
    proxy stores no secret; every session carries the user's own token.

  fixed
    A single configured (username, token) pair. The operator puts the API token
    in the proxy's env (POSTERN_API_TOKEN) and picks a login password; a normal
    mail client then connects with username + password. Comparisons are
    constant-time.

  native / ldap / system   (the #77 parity modes)
    The proxy authenticates the USER -- against the worker POST /api/smtp-auth
    (native, the SAME endpoint the Go relay uses), an LDAP bind over TLS (ldap),
    or local Unix PAM (system) -- and then reads the store with a per-function
    SERVICE token it holds (POSTERN_API_TOKEN). The two steps are deliberately
    separate: authenticate-the-user is one collaborator (an injected callable),
    map-to-the-service-token is the other. A successful auth maps to
    Identity(username, service_token); a bad credential raises AuthError.

The credential decision is a pure function (`resolve_token`) so it is testable
without Twisted and without a live network: native/ldap/system verification is an
INJECTED callable (username, password) -> bool. The Twisted cred plumbing
(IRealm + ICredentialsChecker) wraps it and is only imported when the server runs;
the production verifiers (NativeVerifier / LDAPBinder / PAMAuthenticator) are
constructed lazily by build_portal so importing this module pulls in no optional
dependency (ldap3 / python-pam) and no network.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

from .client import PosternAuthError, PosternClient, PosternError, _HttpTransport
from .config import SERVICE_TOKEN_MODES, USER_TOKEN_MODES, Config, ConfigError, normalize_pin_sha256

# An authenticator validates a (username, password) login for the service-token
# modes. True = authenticated, False = bad credential. It MAY raise
# AuthBackendError for an infra fault (the backend is misconfigured or
# unreachable), which the caller treats as a failed login but logs distinctly.
Authenticator = Callable[[str, str], bool]


@dataclass(frozen=True)
class DoorLogin:
    """A successful POST /api/door/login: the address and the credential the Worker minted."""

    identity: str
    credential: str = field(repr=False)


@dataclass(frozen=True)
class Identity:
    """The result of a successful login: who, and the API token to act with."""

    username: str
    token: str = field(repr=False)
    # The address the Worker binds the presented token to (token / fixed modes), or the
    # operator-set POSTERN_IMAP_TOKEN_IDENTITY for an unbound token, else None. The door
    # acts for THIS and never for the IMAP username, which is free text.
    identity: Optional[str] = None


class AuthError(Exception):
    """Login was rejected (bad credentials)."""


class AuthBackendError(Exception):
    """The auth backend faulted (misconfig / unreachable), NOT a bad credential.

    Kept distinct from AuthError so the operator sees a real fault in the log
    rather than it masquerading as a wrong password. The IMAP checker still fails
    the login (never leaks whether a username exists), but logs this one.
    """


class DoorLimitError(Exception):
    """The password was right but the account already holds its maximum of live door
    credentials, every one in use (#1037). Not a bad credential: it never counts toward the
    lockout, and the IMAP answer is `NO [LIMIT]` (RFC 5530), not a plain login failure."""


def _const_eq(a: str, b: str) -> bool:
    return hmac.compare_digest(a.encode("utf-8"), b.encode("utf-8"))


def _bound_identity(
    cfg: Config, token: str, whoami: Optional[Callable[[str], Optional[str]]]
) -> Optional[str]:
    """The identity the door acts for in token / fixed mode (never the IMAP username).

    The Worker's answer for the presented token. A token with no bound identity (a
    static estate token) gets the operator-set POSTERN_IMAP_TOKEN_IDENTITY, else none.
    A 401 here is a bad credential; any other failure is a backend fault, so the login
    fails closed either way rather than falling back to the label.
    """
    if whoami is None:
        return cfg.token_identity
    try:
        bound = whoami(token)
    except PosternAuthError as exc:
        raise AuthError("Postern API rejected the token") from exc
    except PosternError as exc:
        raise AuthBackendError(f"whoami unreachable: {exc}") from exc
    bound = (bound or "").strip().lower() or None
    return bound if bound is not None else cfg.token_identity


def resolve_token(
    cfg: Config,
    username: str,
    password: str,
    *,
    verify: Optional["TokenVerifier"] = None,
    authenticate: Optional[Authenticator] = None,
    whoami: Optional[Callable[[str], Optional[str]]] = None,
    client_ip: Optional[str] = None,
    door_login: Optional[Callable[[str, str, Optional[str]], Optional["DoorLogin"]]] = None,
) -> Identity:
    """Map an IMAP (username, password) to a Postern Identity, or raise AuthError.

    token / fixed modes: `verify` is an injected callable (token -> bool) so this
    is testable without a live API; in production it is a PosternClient.ping bound
    to the token. In token mode the token's validity IS the auth check; in fixed
    mode the username + password are checked constant-time first.

    native / ldap / system modes: `authenticate` is an injected callable
    (username, password) -> bool that verifies the USER against the relevant
    backend. On success the proxy reads the store with its per-function service
    token (cfg.service_token), so the result is Identity(username, service_token).
    The authenticate step and the service-token step stay cleanly separated.
    """
    if not username:
        raise AuthError("username required")

    if cfg.auth_mode == "fixed":
        assert cfg.fixed_username is not None and cfg.fixed_token is not None
        if not password:
            raise AuthError("password required")
        ok_user = _const_eq(username, cfg.fixed_username)
        ok_pass = _const_eq(password, cfg.fixed_token)
        # Compare both, then AND, so timing does not reveal which one failed.
        if not (ok_user and ok_pass):
            raise AuthError("invalid username or password")
        token = cfg.fixed_token
        if verify is not None and not verify(token):
            raise AuthError("Postern API rejected the token")
        return Identity(username=username, token=token, identity=_bound_identity(cfg, token, whoami))

    if cfg.door_login:
        # #1008: the SAME password login webmail uses, bound at the Worker. The door holds
        # only the door slot; the Worker throttles, verifies and mints a short-lived
        # credential, and the door acts with THAT credential and the address the Worker
        # returned. No door-held service token is read in this mode.
        if not password:
            raise AuthError("password required")
        if door_login is None:
            raise ConfigError("native door login requires a login callable (none supplied)")
        login = door_login(username, password, client_ip)
        if login is None:
            raise AuthError("authentication failed")
        return Identity(username=username, token=login.credential, identity=login.identity)

    if cfg.auth_mode in SERVICE_TOKEN_MODES:
        # Step 1: authenticate the USER against the backend.
        if not password:
            raise AuthError("password required")
        if cfg.service_token is None:
            raise ConfigError(
                f"{cfg.auth_mode} auth mode requires a service token (POSTERN_API_TOKEN)"
            )
        if authenticate is None:
            raise ConfigError(
                f"{cfg.auth_mode} auth mode requires an authenticator (none supplied)"
            )
        if not authenticate(username, password):
            raise AuthError("authentication failed")
        # Step 2 (separate): act on the store with the per-function service token.
        return Identity(username=username, token=cfg.service_token)

    # token mode: the password is the API token.
    if not password:
        raise AuthError("password (Postern API token) required")
    token = password
    if verify is not None and not verify(token):
        raise AuthError("Postern API rejected the token")
    return Identity(username=username, token=token, identity=_bound_identity(cfg, token, whoami))


class TokenVerifier:
    """Validates a candidate token against the live Postern API (client.ping).

    Kept as a small class so the network dependency is injectable and the proxy
    can be unit-tested with a fake verifier. Never logs the token.
    """

    def __init__(self, cfg: Config) -> None:
        self._cfg = cfg

    def __call__(self, token: str) -> bool:
        client = PosternClient(self._cfg.api_url, token, timeout=self._cfg.api_timeout)
        return client.ping()


# --- native: validate against the worker POST /api/smtp-auth (#77) ------------
#
# The SAME endpoint the Go relay's native backend hits (relay/submit_client.go).
# Gated by the TRANSPORT token, not the API token: an API-token leak cannot forge
# the auth check and vice versa. Request {username, secret}; success is the worker
# returning {ok:true}. The transport is injectable so this is unit-testable with
# no network (mirrors client.PosternClient).


class NativeVerifier:
    """Authenticate a login via POST /api/smtp-auth (transport-token gated)."""

    def __init__(self, cfg: Config, transport: Any = None) -> None:
        if not cfg.smtp_auth_url or not cfg.transport_token:
            raise ConfigError("native auth needs POSTERN_SMTP_AUTH_URL and POSTERN_TRANSPORT_TOKEN")
        self._url = cfg.smtp_auth_url
        self._token = cfg.transport_token
        self._transport = transport or _HttpTransport(cfg.api_timeout)

    def __call__(self, username: str, password: str) -> bool:
        if not username or not password:
            return False
        # #1052: the door names its protocol; the Worker accepts an IMAP app password only with it.
        body = json.dumps({"username": username, "secret": password, "protocol": "imap"}).encode("utf-8")
        req = urllib.request.Request(self._url, data=body, method="POST")
        req.add_header("Authorization", f"Bearer {self._token}")
        req.add_header("Content-Type", "application/json")
        req.add_header("Accept", "application/json")
        # urllib's default User-Agent trips Cloudflare error 1010; identify.
        req.add_header("User-Agent", "postern-imap")
        try:
            status, raw = self._transport(req)
        except PosternError as exc:  # network/transport failure reaching the worker
            raise AuthBackendError(f"smtp-auth unreachable: {exc}") from exc
        # 401 means OUR transport token is wrong (a proxy misconfig), not the
        # user's fault: surface it as a backend fault so it is logged, not a 535.
        if status == 401:
            raise AuthBackendError("smtp-auth rejected the transport token (proxy misconfig)")
        if status // 100 != 2:
            raise AuthBackendError(f"smtp-auth returned HTTP {status}")
        try:
            data = json.loads(raw.decode("utf-8")) if raw else {}
        except (ValueError, UnicodeDecodeError) as exc:
            raise AuthBackendError(f"invalid JSON from smtp-auth: {exc}") from exc
        # Worker returns 200 {ok:false} on a bad credential (so the relay maps it
        # to SMTP 535); that is a clean auth failure here, not a backend fault.
        return bool(data.get("ok"))


class NativeDoorVerifier:
    """Exchange a password for a door credential via POST /api/door/login (#1008).

    Gated by the door slot token. The password and the credential are never logged. A bad
    login (200 {ok:false}) and a lockout (429) are both a plain failed login here: the door
    never tells a client which, and the Worker's own throttle holds the lock. A 401 on OUR
    slot token, a 403 (door login disabled on the Worker), a 5xx or an unreachable Worker is
    a backend fault: logged, never counted toward the user's lockout.
    """

    def __init__(self, cfg: Config, transport: Any = None) -> None:
        if not cfg.door_token:
            raise ConfigError("native door login needs POSTERN_API_TOKEN_DOOR")
        self._url = cfg.api_url + "/api/door/login"
        self._logout_url = cfg.api_url + "/api/door/logout"
        self._token = cfg.door_token
        self._transport = transport or _HttpTransport(cfg.api_timeout)

    def __call__(self, username: str, password: str, client_ip: Optional[str]) -> Optional[DoorLogin]:
        if not username or not password:
            return None
        payload = {"username": username, "password": password}
        if client_ip:
            payload["clientIp"] = client_ip
        req = urllib.request.Request(self._url, data=json.dumps(payload).encode("utf-8"), method="POST")
        req.add_header("Authorization", f"Bearer {self._token}")
        req.add_header("Content-Type", "application/json")
        req.add_header("Accept", "application/json")
        req.add_header("User-Agent", "postern-imap")
        try:
            status, raw = self._transport(req)
        except PosternError as exc:
            raise AuthBackendError(f"door login unreachable: {exc}") from exc
        if status == 429:
            # #1044 L2: the Worker's per-minute LOGIN limit has its own code and is sent only after
            # the password verified, so it is not a guess: no lockout count. Every other 429 (the
            # sign-in throttle, E_RATE_LIMITED; no body; a body that does not parse; a code we do
            # not know) stays a failed login, which keeps both version-skew directions safe.
            try:
                limited = json.loads(raw.decode("utf-8")).get("error") == "E_LOGIN_LIMIT" if raw else False
            except (ValueError, UnicodeDecodeError, AttributeError):
                limited = False
            if limited:
                raise DoorLimitError("account at its per-minute login limit")
            return None
        if status == 401:
            raise AuthBackendError("door login rejected the door slot token (door misconfig)")
        if status == 403:
            raise AuthBackendError("door login refused by the Worker (native auth is off there)")
        if status // 100 != 2:
            raise AuthBackendError(f"door login returned HTTP {status}")
        try:
            data = json.loads(raw.decode("utf-8")) if raw else {}
        except (ValueError, UnicodeDecodeError) as exc:
            raise AuthBackendError(f"invalid JSON from door login: {exc}") from exc
        if not data.get("ok"):
            if data.get("error") == "E_DOOR_LIMIT":
                raise DoorLimitError("account at its door credential limit")
            return None
        ident = data.get("identity")
        address = ident.get("from") if isinstance(ident, dict) else None
        credential = data.get("credential")
        if not isinstance(address, str) or not address or not isinstance(credential, str) or not credential:
            raise AuthBackendError("door login answered ok without an identity and a credential")
        return DoorLogin(identity=address.strip().lower(), credential=credential)

    def logout(self, credential: str) -> None:
        """Revoke one door credential (best effort; the idle expiry covers a miss)."""
        req = urllib.request.Request(self._logout_url, data=b"{}", method="POST")
        req.add_header("Authorization", f"Bearer {credential}")
        req.add_header("Content-Type", "application/json")
        req.add_header("Accept", "application/json")
        req.add_header("User-Agent", "postern-imap")
        try:
            self._transport(req)
        except PosternError:
            pass


# --- ldap: direct-bind + self-read against the directory over TLS (#77/#182) --
#
# Byte-symmetric with relay/auth_ldap.go (the model of record, docs/AUTH-CONTRACT.md
# section 5b): the door binds DIRECTLY as the templated user DN (auth success ==
# bind success) and, when LDAP_REQUIRE_GROUP is set, self-reads the bound user's
# OWN entry (base scope, their own DN) for LDAP_GROUP_ATTR and enforces the group
# gate FAIL-CLOSED. The search+bind path (privileged service account) is RETIRED
# on both doors. TLS is mandatory (a bind carries the password in the clear) and
# its trust is pinned via LDAP_TLS_CA (full verification against a pinned root) or
# LDAP_TLS_PIN_SHA256 (exact leaf, SAN-independent, checked BEFORE the bind sends
# a credential) -- #153. ldap3 is a pure-Python client (no libldap/C build step),
# so it is the dependency-light choice and is imported lazily so token/fixed/
# native need it never.


class LDAPBinder:
    """Authenticate a login by binding to the directory (ldap3, lazy import)."""

    def __init__(self, cfg: Config) -> None:
        if not cfg.ldap_url:
            raise ConfigError("ldap auth needs LDAP_URL")
        if not cfg.ldap_bind_dn_template:
            raise ConfigError(
                "ldap auth needs LDAP_BIND_DN_TEMPLATE for direct-bind "
                "(the search+bind path is retired, #182)"
            )
        if cfg.ldap_tls_ca and cfg.ldap_tls_pin_sha256:
            raise ConfigError(
                "ldap tls: set LDAP_TLS_CA or LDAP_TLS_PIN_SHA256, not both "
                "(they are different trust models)"
            )
        self._cfg = cfg
        # Parsed once at construction: a malformed pin is a startup error, never a
        # per-login surprise (mirrors newLDAPAuth).
        self._pin: Optional[bytes] = (
            normalize_pin_sha256(cfg.ldap_tls_pin_sha256) if cfg.ldap_tls_pin_sha256 else None
        )

    def __call__(self, username: str, password: str) -> bool:
        # An empty password must never bind: many directories treat it as an
        # anonymous bind that SUCCEEDS, which would be an auth bypass.
        if not username.strip() or not password:
            return False

        try:
            import ldap3
            from ldap3.core.exceptions import LDAPException
            from ldap3.utils.dn import escape_rdn
        except ImportError as exc:  # pragma: no cover - exercised only without the extra
            raise AuthBackendError(
                "ldap auth mode needs the ldap3 package: pip install 'posternimap[ldap]'"
            ) from exc

        cfg = self._cfg
        use_ssl = cfg.ldap_url.lower().startswith("ldaps://")  # type: ignore[union-attr]
        try:
            # LDAP_TIMEOUT bounds connect (here) AND every bind/search (receive_timeout
            # on the Connection below), mirroring the Go relay's DialWithDialer +
            # SetTimeout. 0 -> None == no timeout (matches Go's zero-duration default).
            timeout = cfg.ldap_timeout or None
            server = ldap3.Server(
                cfg.ldap_url,
                use_ssl=use_ssl,
                get_info=ldap3.NONE,
                connect_timeout=timeout,
                tls=self._build_tls(ldap3),
            )
            dn = cfg.ldap_bind_dn_template % escape_rdn(username)
            conn = ldap3.Connection(server, user=dn, password=password, receive_timeout=timeout)
            self._secure_channel(conn)
            if not conn.bind():
                return False
            if not cfg.ldap_require_group:
                return True
            return self._group_gate(ldap3, conn, dn)
        except LDAPException as exc:
            raise AuthBackendError(f"ldap error: {exc}") from exc

    def _build_tls(self, ldap3: Any) -> Any:
        """The ldap3 Tls used for BOTH ldaps:// and the ldap:// StartTLS upgrade.

        Mirrors relay buildLDAPTLSConfig: CA-pin -> full verification with the PEM
        as the ONLY trust anchor; fingerprint-pin -> channel-only here (CERT_NONE)
        with the exact-leaf check enforced in _secure_channel BEFORE any credential
        flows; neither -> full verification against the SYSTEM roots. Verified
        modes check the certificate against the LDAP_URL host, plus
        LDAP_TLS_SERVER_NAME as an accepted cert name when the URL dials an IP.
        Every path floors the protocol at TLS 1.2, matching the relay's MinVersion
        doctrine (#186).
        """
        import ssl

        floor = [ssl.OP_NO_SSLv3, ssl.OP_NO_TLSv1, ssl.OP_NO_TLSv1_1]
        cfg = self._cfg
        if self._pin is not None:
            # Pin mode runs the channel at CERT_NONE; _secure_channel then
            # authenticates the peer by its exact leaf hash BEFORE the bind
            # (stricter than a CA, mirroring the Go door's InsecureSkipVerify +
            # VerifyConnection pattern). This is the ONLY CERT_NONE path.
            return ldap3.Tls(validate=ssl.CERT_NONE, ssl_options=floor)
        # CA-pin (LDAP_TLS_CA as the ONLY trust anchor) or, with no trust knob, the
        # system roots. ldap3 checks the cert against the LDAP_URL host itself.
        kwargs: dict[str, Any] = {"validate": ssl.CERT_REQUIRED, "ssl_options": floor}
        if cfg.ldap_tls_ca:
            kwargs["ca_certs_file"] = cfg.ldap_tls_ca
        if cfg.ldap_tls_server_name:
            kwargs["valid_names"] = [cfg.ldap_tls_server_name]
        return ldap3.Tls(**kwargs)

    def _secure_channel(self, conn: Any) -> None:
        """Establish and AUTHENTICATE the TLS channel before any credential flows.

        StartTLS upgrade for an ldap:// connection (as before); an explicit open
        for ldaps:// when a pin must be checked (TLS is established at open); then
        the exact-leaf SHA-256 pin check (#153): the DER certificate the peer
        presented must hash to LDAP_TLS_PIN_SHA256 or the login is refused as a
        backend fault BEFORE the bind would send the password. Constant-time
        compare, mirroring the relay's VerifyPeerCertificate callback.
        """
        cfg = self._cfg
        if cfg.ldap_starttls and cfg.ldap_url and cfg.ldap_url.lower().startswith("ldap://"):
            conn.open()
            if not conn.start_tls():
                raise AuthBackendError("ldap starttls failed")
        elif self._pin is not None:
            conn.open()
        if self._pin is None:
            return
        sock = getattr(conn, "socket", None)
        getpeercert = getattr(sock, "getpeercert", None)
        der = getpeercert(True) if getpeercert is not None else None
        if not der:
            raise AuthBackendError(
                "ldap tls: peer presented no certificate to check against LDAP_TLS_PIN_SHA256"
            )
        if not hmac.compare_digest(hashlib.sha256(der).digest(), self._pin):
            raise AuthBackendError(
                "ldap tls: leaf certificate SHA-256 does not match LDAP_TLS_PIN_SHA256"
            )

    def _group_gate(self, ldap3: Any, conn: Any, dn: str) -> bool:
        """The FAIL-CLOSED mail-users authz gate (LDAP_REQUIRE_GROUP, #182).

        Self-reads the bound user's OWN entry (base scope, their own DN -- a
        non-superuser bind is permitted to read its own entry, so no privileged
        account is needed) for LDAP_GROUP_ATTR and requires LDAP_REQUIRE_GROUP
        among its values. A failed/empty/ambiguous self-read or an entry without
        the group DENIES the login (never authenticate an account we cannot
        positively authorize); an LDAP fault raises through the caller's
        LDAPException handler as a backend fault (logged loud, never counted as
        a bad password). Mirrors relay selfRead.
        """
        cfg = self._cfg
        ok = conn.search(
            dn,
            "(objectClass=*)",
            search_scope=ldap3.BASE,
            attributes=[cfg.ldap_group_attr],
        )
        entries = conn.entries
        if not ok or len(entries) != 1:
            return False
        values = entries[0].entry_attributes_as_dict.get(cfg.ldap_group_attr) or []
        want = _normalize_dn(cfg.ldap_require_group or "")
        return any(_normalize_dn(v) == want for v in values)


def _normalize_dn(dn: str) -> str:
    """Lower-case a DN and trim whitespace around each RDN so two spellings of the
    same DN compare equal (mirrors relay normalizeDN: a membership check, not full
    RFC 4514 normalization, sufficient for the fixed mail-users gate DN)."""
    return ",".join(part.strip() for part in dn.split(",")).lower()


# --- system: authenticate against local Unix accounts via PAM (#77) -----------
#
# Mirrors relay/auth_system_pam.go: the PAM service name is configurable
# (AUTH_SYSTEM_PAM_SERVICE, default "postern"); "user" or "user@domain" both
# authenticate the local part. python-pam talks to libpam via ctypes (no C build
# step) and is imported lazily.


class PAMAuthenticator:
    """Authenticate a login against local Unix accounts via PAM (lazy import)."""

    def __init__(self, cfg: Config) -> None:
        self._service = cfg.pam_service

    def __call__(self, username: str, password: str) -> bool:
        if not username.strip() or not password:
            return False
        # Allow "user" or "user@domain"; PAM authenticates the local part.
        local = username.split("@", 1)[0]
        try:
            import pam
        except ImportError as exc:  # pragma: no cover - exercised only without the extra
            raise AuthBackendError(
                "system auth mode needs the python-pam package: pip install 'posternimap[pam]'"
            ) from exc
        authenticator = pam.pam()
        return bool(authenticator.authenticate(local, password, service=self._service))


def build_authenticator(cfg: Config) -> Authenticator:
    """Construct the production authenticator for a service-token auth mode.

    Imported lazily by build_portal so token/fixed never touch a verifier and the
    optional ldap3 / python-pam deps load only when their mode is selected.
    """
    if cfg.auth_mode == "native":
        return NativeVerifier(cfg)
    if cfg.auth_mode == "ldap":
        return LDAPBinder(cfg)
    if cfg.auth_mode == "system":
        return PAMAuthenticator(cfg)
    raise ConfigError(f"no authenticator for auth mode {cfg.auth_mode!r}")


# --- Twisted cred plumbing (imported lazily by the server) -------------------
#
# Implemented in build_portal so importing this module does not require Twisted;
# only running the server (or the integration test) pulls it in.


def _whoami_for(cfg: Config) -> Callable[[str], Optional[str]]:
    """Production whoami: ask the Worker what the presented token is bound to."""

    def ask(token: str) -> Optional[str]:
        data = PosternClient(cfg.api_url, token, timeout=cfg.api_timeout).whoami()
        ident = data.get("identity")
        return ident if isinstance(ident, str) else None

    return ask


def build_portal(
    cfg: Config,
    verify: Optional[TokenVerifier] = None,
    authenticate: Optional[Authenticator] = None,
    throttle=None,
    whoami: Optional[Callable[[str], Optional[str]]] = None,
    door_login: Optional[Callable[[str, str, Optional[str]], Optional[DoorLogin]]] = None,
):
    """Build a twisted.cred Portal whose login() yields an IMAP IAccount.

    The checker turns IUsernamePassword into an Identity via resolve_token; the
    realm turns the Identity into a PosternAccount (the IMAP IAccount). Returns a
    twisted.cred.portal.Portal.

    `throttle` is the brute-force throttle (#105); None builds one from cfg. It is
    per-portal (== per-process), matching the relay's per-process model.
    """
    from twisted.cred import checkers, credentials, error, portal
    from twisted.internet import defer, reactor, task
    from twisted.mail import imap4
    from twisted.python import log
    from zope.interface import implementer

    from .account import PosternAccount
    from .threaded import ThreadedAccount, in_pool
    from .throttle import build_throttle, throttle_account

    # Production (no injected verifier) asks the Worker what the presented token is bound
    # to; a test that injects `verify` supplies its own `whoami` or none.
    if whoami is None and verify is None and cfg.auth_mode in USER_TOKEN_MODES:
        whoami = _whoami_for(cfg)
    door_verifier: Optional[NativeDoorVerifier] = None
    if cfg.door_login:
        door_verifier = NativeDoorVerifier(cfg)
        if door_login is None:
            door_login = door_verifier
    elif cfg.auth_mode in SERVICE_TOKEN_MODES:
        if authenticate is None:
            authenticate = build_authenticator(cfg)
    elif verify is None:
        verify = TokenVerifier(cfg)

    if cfg.auth_mode == "ldap" and not cfg.ldap_tls_ca and not cfg.ldap_tls_pin_sha256:
        # No trust knob: the directory certificate is verified against the system
        # roots and the LDAP_URL host. Say so once, because a directory on a
        # private CA now fails closed until LDAP_TLS_CA or LDAP_TLS_PIN_SHA256 is set.
        log.msg(
            "LDAP TLS: verifying the directory certificate against the system roots "
            "(no LDAP_TLS_CA or LDAP_TLS_PIN_SHA256 set). A directory on a private CA "
            "needs one of them."
        )

    if throttle is None:
        throttle = build_throttle(cfg)

    @implementer(checkers.ICredentialsChecker)
    class _Checker:
        credentialInterfaces = (credentials.IUsernamePassword,)

        def requestAvatarId(self, creds):
            username = creds.username.decode() if isinstance(creds.username, bytes) else creds.username
            password = creds.password.decode() if isinstance(creds.password, bytes) else creds.password
            # #183: in token/fixed mode the username is attacker-chosen free text,
            # so the key is the connection's source address (the PROXY-recovered
            # client IP, attached by PosternIMAP4Server.authenticateLogin), not the
            # username. Directory modes keep the per-account key.
            account = throttle_account(cfg.auth_mode, username, getattr(creds, "peer_host", None))
            if cfg.auth_mode == "native":
                # Match the Worker credential classes. Prefix both keys so a
                # presented username cannot overlap the other class's key.
                account = ("p:" if password.startswith("psa_") else "a:") + account
            # Locked out (per-account or global cooldown): return the SAME generic
            # failure as a wrong password and do NOT touch the backend (invariant 2:
            # a throttled response is byte-identical to a normal auth failure).
            if not throttle.allow(account):
                return defer.fail(error.UnauthorizedLogin("bad credentials"))
            # #416: resolve_token BLOCKS -- native mode calls the worker, LDAP/PAM call
            # the directory -- and Twisted invokes requestAvatarId through a Deferred
            # seam, so the blocking half runs in the reactor threadpool. One slow or
            # hung directory used to freeze every already-connected client mid-command.
            #
            # ONLY the backend call moves. The throttle stays on the reactor thread, in
            # the callbacks below: its counters are the #105 lockout state, they are
            # plain dicts with no lock, and deferToThread delivers callbacks via
            # callFromThread, so keeping them here preserves the single-threaded
            # semantics the lockout invariants were written against.
            d = in_pool(
                resolve_token, cfg, username, password,
                verify=verify, authenticate=authenticate, whoami=whoami,
                client_ip=getattr(creds, "peer_host", None), door_login=door_login,
            )

            def _ok(identity):
                # Correct credential: clear any accumulated failure state, then carry
                # the resolved identity to the realm.
                throttle.success(account)
                return identity

            def _bad(failure):
                if failure.check(AuthError):
                    # A genuine bad credential: this counts toward the lockout.
                    throttle.fail(account)
                    return failure_login()
                if failure.check(DoorLimitError):
                    # The password verified at the Worker: not a guess, so no throttle.fail().
                    # The NO waits a few seconds (S2) so a fast-retrying client cannot spin it.
                    return task.deferLater(reactor, cfg.imap_limit_delay_seconds, _limited)
                if failure.check(AuthBackendError):
                    # A real backend fault (misconfig / unreachable): log it so the
                    # operator sees it, but still fail the login as plain bad creds so
                    # we never leak whether a username exists. Invariant 1: this is an
                    # infra error, so it must NOT count toward the lockout (no fail()).
                    log.err(failure.value, "postern-imap auth backend fault")
                    return failure_login()
                return failure

            return d.addCallbacks(_ok, _bad)

    def failure_login():
        raise error.UnauthorizedLogin("bad credentials")

    def _limited():
        from .limit import LoginLimited

        raise LoginLimited("account at its connection limit")

    @implementer(portal.IRealm)
    class _Realm:
        def requestAvatar(self, avatar_id, mind, *interfaces):
            if imap4.IAccount not in interfaces:
                raise NotImplementedError("postern-imap only serves IMAP accounts")
            account = PosternAccount(
                cfg, avatar_id.username, avatar_id.token, identity=avatar_id.identity
            )
            logout = lambda: None  # noqa: E731
            if door_verifier is not None:
                credential = avatar_id.token

                def logout() -> None:
                    # The connection closed: revoke its door credential. Off the reactor
                    # thread (a blocking HTTP call), fire and forget; the idle expiry
                    # covers a logout that never lands.
                    in_pool(door_verifier.logout, credential).addErrback(
                        lambda f: log.msg("postern-imap: door logout failed: " + f.getErrorMessage())
                    )
            # #416: this is the ONE place the threaded shell is installed. The account
            # and its mailboxes stay plain synchronous objects everywhere else (their
            # own suites drive them directly); production gets the shell that runs the
            # blocking worker calls in the reactor threadpool.
            # (interface, avatar, logout-callable)
            return imap4.IAccount, ThreadedAccount(account), logout

    p = portal.Portal(_Realm())  # type: ignore[arg-type]
    p.registerChecker(_Checker())  # type: ignore[arg-type]
    return p
