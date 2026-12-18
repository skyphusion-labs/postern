"""IMAP door, native mode with the door slot (#1008 part 4).

The IMAP login is the SAME password login webmail uses. The door holds one secret, the
`door` slot (POSTERN_API_TOKEN_DOOR), and exchanges (username, password, client address) at
POST /api/door/login for a short-lived door credential. From then on it acts with that
credential and nothing else:

  * config: the slot is native-only and excludes every other door-held secret;
  * auth: a bad login, a lockout (429) and an infra fault are told apart; the identity and the
    credential come from the Worker, never from the IMAP username;
  * wiring: a real login through build_portal against a stub Worker, and a real logout;
  * account: drafts and import use the bound routes and assert no identity; no service token is
    ever presented; role queues are the Worker's answer for the credential;
  * T8: a 401 from the Worker ends the connection with a BYE.
"""

from __future__ import annotations

import json
import threading
import http.server
import unittest
from typing import Any
import urllib.request

from posternimap.auth import AuthBackendError, AuthError, DoorLogin, NativeDoorVerifier, resolve_token
from posternimap.client import PosternAuthError, PosternClient
from posternimap.config import Config, ConfigError

try:
    from twisted.cred.credentials import UsernamePassword
    from twisted.cred.error import UnauthorizedLogin
    from twisted.internet import defer, task, threads
    from twisted.mail import imap4
    from twisted.test.proto_helpers import StringTransport
    from twisted.trial import unittest as trial_unittest

    from posternimap.account import PosternAccount
    from posternimap.server import PosternIMAP4Server
    from posternimap.limit import LoginLimited

    HAVE_TWISTED = True
except ImportError:  # pragma: no cover
    HAVE_TWISTED = False

SLOT = "slot-door-secret"
OWN = "a@example.com"
LABEL = "someone-else@example.com"  # the IMAP username: free text, never an identity
CRED = "psd_" + "c" * 40
HUMAN = "pst_" + "h" * 40  # a personal token minted by a signed-in human
ESTATE = "estate-token-x"  # a static estate token: no bound identity
PASSWORD = "correct horse battery"
SERVICE_NAMES = ("POSTERN_API_TOKEN", "POSTERN_API_TOKEN_IMAP", "POSTERN_API_TOKEN_DELETE", "POSTERN_TRANSPORT_TOKEN")


def _cfg(**over) -> Config:
    env = {"POSTERN_API_URL": "https://x", "POSTERN_IMAP_AUTH_MODE": "native", "POSTERN_API_TOKEN_DOOR": SLOT}
    env.update(over)
    return Config.from_env({k: v for k, v in env.items() if v is not None})


class ConfigTest(unittest.TestCase):
    def test_the_door_slot_alone_is_a_complete_native_config(self):
        cfg = _cfg()
        self.assertTrue(cfg.door_login)
        self.assertEqual(cfg.door_token, SLOT)

    def test_every_other_door_held_secret_is_refused_beside_it(self):
        for name in SERVICE_NAMES:
            with self.subTest(name=name):
                with self.assertRaises(ConfigError) as ctx:
                    _cfg(**{name: "x"})
                self.assertIn(name, str(ctx.exception))

    def test_the_slot_is_native_only(self):
        for mode in ("token", "ldap", "system"):
            with self.subTest(mode=mode):
                with self.assertRaises(ConfigError):
                    _cfg(POSTERN_IMAP_AUTH_MODE=mode)

    def test_control_native_without_the_slot_is_unchanged(self):
        cfg = _cfg(POSTERN_API_TOKEN_DOOR=None, POSTERN_API_TOKEN="svc", POSTERN_TRANSPORT_TOKEN="tr")
        self.assertFalse(cfg.door_login)
        with self.assertRaises(ConfigError):  # still demands its own secrets
            _cfg(POSTERN_API_TOKEN_DOOR=None)


class ResolveTest(unittest.TestCase):
    def _login(self, result, seen=None):
        def fn(username, password, client_ip):
            if seen is not None:
                seen.append((username, password, client_ip))
            return result

        return fn

    def test_identity_and_credential_are_the_workers_not_the_label(self):
        seen: list = []
        ident = resolve_token(
            _cfg(), LABEL, PASSWORD, client_ip="203.0.113.9", door_login=self._login(DoorLogin(OWN, CRED), seen)
        )
        self.assertEqual((ident.identity, ident.token), (OWN, CRED))
        self.assertNotEqual(ident.identity, LABEL)
        self.assertEqual(seen, [(LABEL, PASSWORD, "203.0.113.9")])

    def test_a_bad_login_is_an_auth_error_and_an_empty_password_never_reaches_the_worker(self):
        with self.assertRaises(AuthError):
            resolve_token(_cfg(), LABEL, PASSWORD, door_login=self._login(None))
        seen: list = []
        with self.assertRaises(AuthError):
            resolve_token(_cfg(), LABEL, "", door_login=self._login(DoorLogin(OWN, CRED), seen))
        self.assertEqual(seen, [])


class _FakeTransport:
    def __init__(self, status, body):
        self.status, self.body, self.requests = status, body, []

    def __call__(self, req):
        self.requests.append(req)
        raw = self.body if isinstance(self.body, bytes) else json.dumps(self.body).encode()
        return self.status, raw


OK_BODY = {"ok": True, "credential": CRED, "identity": {"from": "A@Example.com"}, "expiresIn": 1800}


class VerifierTest(unittest.TestCase):
    def _v(self, status, body):
        t = _FakeTransport(status, body)
        return NativeDoorVerifier(_cfg(), transport=t), t

    def test_a_good_login_returns_the_normalised_address_and_the_credential(self):
        v, t = self._v(200, OK_BODY)
        self.assertEqual(v(LABEL, PASSWORD, "203.0.113.9"), DoorLogin(OWN, CRED))
        req = t.requests[0]
        self.assertEqual(req.full_url, "https://x/api/door/login")
        self.assertEqual(req.get_header("Authorization"), f"Bearer {SLOT}")
        self.assertEqual(json.loads(req.data), {"username": LABEL, "password": PASSWORD, "clientIp": "203.0.113.9"})

    def test_no_client_ip_means_the_field_is_absent(self):
        v, t = self._v(200, OK_BODY)
        v(LABEL, PASSWORD, None)
        self.assertNotIn("clientIp", json.loads(t.requests[0].data))

    def test_bad_login_and_lockout_are_both_a_plain_failure(self):
        self.assertIsNone(self._v(200, {"ok": False})[0](LABEL, PASSWORD, None))
        self.assertIsNone(self._v(429, {"ok": False})[0](LABEL, PASSWORD, None))

    def test_infra_faults_are_backend_faults_not_failed_logins(self):
        for status in (401, 403, 500, 503):
            with self.subTest(status=status):
                with self.assertRaises(AuthBackendError):
                    self._v(status, {})[0](LABEL, PASSWORD, None)
        with self.assertRaises(AuthBackendError):
            self._v(200, b"not json")[0](LABEL, PASSWORD, None)

    def test_an_ok_answer_without_a_credential_or_address_is_refused(self):
        for body in ({"ok": True}, {"ok": True, "credential": CRED}, {"ok": True, "identity": {"from": OWN}}):
            with self.subTest(body=body):
                with self.assertRaises(AuthBackendError):
                    self._v(200, body)[0](LABEL, PASSWORD, None)

    def test_empty_credentials_never_leave_the_process(self):
        v, t = self._v(200, OK_BODY)
        self.assertIsNone(v("", PASSWORD, None))
        self.assertIsNone(v(LABEL, "", None))
        self.assertEqual(t.requests, [])

    def test_logout_presents_the_credential_and_nothing_else(self):
        v, t = self._v(200, {"ok": True})
        v.logout(CRED)
        req = t.requests[0]
        self.assertEqual((req.full_url, req.get_header("Authorization")), ("https://x/api/door/logout", f"Bearer {CRED}"))


class ClientTest(unittest.TestCase):
    def _client(self, status, bound=True, hook=None):
        t = _FakeTransport(status, {"ok": True, "drafts": [], "draft": {"id": "d1", "uid": 1, "identity": OWN, "to": "", "subject": "s"}})
        return PosternClient("https://x", CRED, transport=t, bound=bound, on_unauthorized=hook), t

    def test_bound_routes_assert_no_identity(self):
        c, t = self._client(200)
        c.list_imap_drafts(OWN)
        c.get_imap_draft(OWN, "d1")
        c.create_imap_draft(OWN, {"subject": "s"})
        c.update_imap_draft(OWN, "d1", {"subject": "s"}, updated_at="2030-01-01T00:00:00Z")
        c.delete_imap_draft(OWN, "d1")
        c.import_message(OWN, "archive", b"From: a@b\r\n\r\nx")
        seen = [(r.get_method(), r.full_url.replace("https://x", "")) for r in t.requests]
        self.assertEqual(
            seen,
            [
                ("GET", "/api/drafts"),
                ("GET", "/api/drafts/d1"),
                ("POST", "/api/drafts"),
                ("PUT", "/api/drafts/d1"),
                ("DELETE", "/api/drafts/d1"),
                ("POST", "/api/import"),
            ],
        )
        for r in t.requests:
            self.assertNotIn("identity", r.full_url)
            self.assertNotIn("identity", (r.data or b"").decode())

    def test_control_an_unbound_client_still_asserts_the_identity_on_the_imap_seam(self):
        c, t = self._client(200, bound=False)
        c.list_imap_drafts(OWN)
        c.create_imap_draft(OWN, {"subject": "s"})
        c.import_message(OWN, "archive", b"x")
        self.assertIn("/api/imap/drafts?identity=", t.requests[0].full_url)
        self.assertIn(b"identity", t.requests[1].data)
        self.assertEqual(t.requests[2].full_url, "https://x/api/imap/import")

    def test_a_401_calls_the_hook_once_per_answer_and_other_statuses_never(self):
        calls: list = []
        c, _ = self._client(401, hook=lambda: calls.append(1))
        with self.assertRaises(PosternAuthError):
            c.list_imap_drafts(OWN)
        self.assertEqual(calls, [1])
        ok_calls: list = []
        c2, _ = self._client(200, hook=lambda: ok_calls.append(1))
        c2.list_imap_drafts(OWN)
        self.assertEqual(ok_calls, [])

    def test_a_broken_hook_never_changes_what_the_caller_sees(self):
        def boom():
            raise RuntimeError("hook")

        c, _ = self._client(401, hook=boom)
        with self.assertRaises(PosternAuthError):
            c.list_imap_drafts(OWN)


# --- a stub Worker for the wiring tests --------------------------------------------------------


class _StubWorker:
    def __init__(self, role_queues=("support@example.com",)):
        self.passwords = {LABEL: PASSWORD}
        self.live = {CRED, HUMAN, ESTATE}
        self.door_limit = False  # when set, a correct door login answers E_DOOR_LIMIT (#1037)
        self.login_limit = False  # when set, a CORRECT password answers 429 E_LOGIN_LIMIT (#1044 L1)
        self.rate_limited = False  # when set, EVERY login answers 429 E_RATE_LIMITED, password unchecked
        self.whoami_status = None  # when set, /api/whoami answers this status (a Worker blip)
        self.role_queues = list(role_queues)
        self.seen: list[tuple[str, str, str, dict]] = []  # method, path, bearer, body
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _body(self):
                n = int(self.headers.get("content-length") or 0)
                return json.loads(self.rfile.read(n) or b"{}") if n else {}

            def _answer(self, status, body):
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _handle(self, method):
                bearer = (self.headers.get("authorization") or "").removeprefix("Bearer ")
                path = self.path.split("?")[0]
                body = self._body()
                outer.seen.append((method, path, bearer, body))
                if path == "/api/door/login":
                    if bearer != SLOT:
                        return self._answer(401, {"ok": False})
                    if outer.rate_limited:
                        return self._answer(429, {"ok": False, "error": "E_RATE_LIMITED", "retryAfter": 60})
                    if outer.passwords.get(body.get("username")) != body.get("password"):
                        return self._answer(200, {"ok": False})
                    if outer.login_limit:
                        return self._answer(429, {"ok": False, "error": "E_LOGIN_LIMIT", "retryAfter": 60})
                    if outer.door_limit:
                        return self._answer(200, {"ok": False, "error": "E_DOOR_LIMIT"})
                    return self._answer(200, {"ok": True, "credential": CRED, "identity": {"from": OWN}, "expiresIn": 1800})
                if bearer not in outer.live:
                    return self._answer(401, {"ok": False})
                if path == "/api/door/logout":
                    outer.live.discard(bearer)
                    return self._answer(200, {"ok": True})
                if path == "/api/whoami":
                    if outer.whoami_status is not None:
                        return self._answer(outer.whoami_status, {"ok": False})
                    return self._answer(200, {"ok": True, "identity": None if bearer == ESTATE else OWN, "roleQueues": outer.role_queues})
                if path.startswith("/api/drafts"):
                    return self._answer(201 if method == "POST" else 200, {"ok": True, "drafts": [], "id": "d1", "draft": {"id": "d1", "uid": 1, "identity": OWN, "to": "", "subject": "s", "updatedAt": "t"}})
                if path == "/api/import":
                    return self._answer(201, {"ok": True})
                return self._answer(200, {"ok": True, "items": [], "messages": [], "folders": []})

            def do_GET(self):
                self._handle("GET")

            def do_POST(self):
                self._handle("POST")

            def do_PUT(self):
                self._handle("PUT")

            def do_DELETE(self):
                self._handle("DELETE")

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = "http://127.0.0.1:%d" % self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(5)

    def bearers(self) -> set:
        return {b for (_m, _p, b, _body) in self.seen}


@unittest.skipUnless(HAVE_TWISTED, "twisted not installed")
class PortalWiringTest(trial_unittest.TestCase):
    """The production path: build_portal(cfg) with NO injected callable, a real login against a
    stub Worker, then a real logout."""

    def setUp(self):
        self.worker = _StubWorker()
        self.addCleanup(self.worker.stop)
        self.cfg = _cfg(POSTERN_API_URL=self.worker.url, POSTERN_IMAP_VIEWER_MODE="per_account", POSTERN_IMAP_VIEWER_DOMAIN="example.com")

    def _login(self, username, password, peer="203.0.113.9"):
        from posternimap.auth import build_portal

        creds = UsernamePassword(username.encode(), password.encode())
        creds.peer_host = peer  # type: ignore[attr-defined]
        return build_portal(self.cfg).login(creds, None, imap4.IAccount)

    def test_a_good_login_acts_as_the_workers_identity_with_the_credential(self):
        d = self._login(LABEL, PASSWORD)

        def done(result):
            _iface, avatar, _logout = result
            acct = avatar.account
            self.assertEqual(acct._imap_identity(), OWN)
            self.assertEqual(acct._viewer, OWN)
            self.assertNotEqual(acct._viewer, LABEL)
            self.assertEqual(acct._client()._token, CRED)
            login = [x for x in self.worker.seen if x[1] == "/api/door/login"]
            self.assertEqual(len(login), 1)
            self.assertEqual(login[0][2], SLOT)
            self.assertEqual(login[0][3], {"username": LABEL, "password": PASSWORD, "clientIp": "203.0.113.9"})

        return d.addCallback(done)

    def test_a_wrong_password_does_not_log_in(self):
        return self.assertFailure(self._login(LABEL, "wrong"), UnauthorizedLogin)

    def test_a_wrong_slot_is_a_backend_fault_that_does_not_log_in(self):
        self.cfg = _cfg(POSTERN_API_URL=self.worker.url, POSTERN_API_TOKEN_DOOR="not-the-slot")
        d = self.assertFailure(self._login(LABEL, PASSWORD), UnauthorizedLogin)
        return d.addCallback(lambda _r: self.flushLoggedErrors(AuthBackendError))

    def test_logout_revokes_the_credential_at_the_worker(self):
        d = self._login(LABEL, PASSWORD)

        def done(result):
            _iface, _avatar, logout = result
            logout()
            from twisted.internet import reactor

            return task.deferLater(reactor, 0.3, lambda: None)

        def check(_):
            self.assertNotIn(CRED, self.worker.live)
            self.assertIn(("POST", "/api/door/logout", CRED, {}), self.worker.seen)

        return d.addCallback(done).addCallback(check)

    def test_no_service_token_is_ever_presented(self):
        """Everything the door sends is either the slot (login only) or the credential."""
        d = self._login(LABEL, PASSWORD)

        def done(result):
            acct = result[1].account
            acct._client().list_imap_drafts(OWN)
            acct._imap_client().create_imap_draft(OWN, {"subject": "s"})
            acct._imap_client().import_message(OWN, "archive", b"x")
            acct._delete_client().delete_imap_draft(OWN, "d1")
            acct._ensure_role_folders()
            for method, path, bearer, _body in self.worker.seen:
                self.assertIn(bearer, (SLOT, CRED), (method, path))
                if path != "/api/door/login":
                    self.assertEqual(bearer, CRED, path)
                self.assertFalse(path.startswith("/api/imap/"), path)

        return d.addCallback(done)

    def test_role_queues_are_the_workers_answer_for_the_credential(self):
        d = self._login(LABEL, PASSWORD)

        def done(result):
            acct = result[1].account
            folders = acct._ensure_role_folders()
            self.assertEqual([f.role for f in folders.values()], ["support@example.com"])
            self.assertIn(("GET", "/api/whoami", CRED, {}), self.worker.seen)

        return d.addCallback(done)

    def test_no_queues_when_the_worker_lists_none(self):
        self.worker.role_queues = []
        d = self._login(LABEL, PASSWORD)
        return d.addCallback(lambda r: self.assertEqual(r[1].account._ensure_role_folders(), {}))

    def test_organize_and_delete_are_available_and_use_the_credential(self):
        d = self._login(LABEL, PASSWORD)

        def done(result):
            acct = result[1].account
            self.assertIsNone(acct._organize_refusal())
            self.assertEqual(acct._delete_client()._token, CRED)
            self.assertEqual(acct._imap_client()._token, CRED)

        return d.addCallback(done)


@unittest.skipUnless(HAVE_TWISTED, "twisted not installed")
class EndedCredentialTest(trial_unittest.TestCase):
    """T8: the Worker saying 401 ends the connection, from whichever call found out."""

    def setUp(self):
        self.worker = _StubWorker()
        self.addCleanup(self.worker.stop)
        self.cfg = _cfg(POSTERN_API_URL=self.worker.url, POSTERN_IMAP_VIEWER_MODE="per_account", POSTERN_IMAP_VIEWER_DOMAIN="example.com")

    def _connected(self):
        from posternimap.auth import build_portal

        server = PosternIMAP4Server()
        server.portal = build_portal(self.cfg)
        transport = StringTransport()
        server.makeConnection(transport)
        self.addCleanup(server.setTimeout, None)  # the idle timer is a pending call
        creds = UsernamePassword(LABEL.encode(), PASSWORD.encode())
        creds.peer_host = "203.0.113.9"  # type: ignore[attr-defined]
        assert server.portal is not None
        d = server.portal.login(creds, None, imap4.IAccount)
        d.addCallback(server._watch_credential)
        return server, transport, d

    def _pause(self):
        from twisted.internet import reactor

        return task.deferLater(reactor, 0.3, lambda: None)

    def test_a_revoked_credential_gets_a_bye_and_a_close_from_a_command_path(self):
        server, transport, d = self._connected()

        def revoke_then_call(result):
            acct = result[1].account
            self.worker.live.discard(CRED)  # a password change or a disable, at the Worker
            with self.assertRaises(PosternAuthError):
                acct._client().list_imap_drafts(OWN)
            return self._pause()

        def check(_):
            self.assertIn(b"* BYE credential no longer valid", transport.value())
            self.assertTrue(transport.disconnecting)

        return d.addCallback(revoke_then_call).addCallback(check)

    def test_the_role_queue_read_also_ends_it(self):
        server, transport, d = self._connected()

        def go(result):
            self.worker.live.discard(CRED)
            with self.assertRaises(PosternAuthError):
                result[1].account._ensure_role_folders()
            return self._pause()

        return d.addCallback(go).addCallback(lambda _: self.assertTrue(transport.disconnecting))

    def test_a_live_credential_is_left_alone_and_the_bye_is_sent_once(self):
        server, transport, d = self._connected()

        def go(result):
            result[1].account._client().list_imap_drafts(OWN)
            return self._pause()

        def check(_):
            self.assertNotIn(b"BYE", transport.value())
            self.assertFalse(transport.disconnecting)
            server._bye_credential_ended()
            server._bye_credential_ended()
            self.assertEqual(transport.value().count(b"BYE"), 1)

        return d.addCallback(go).addCallback(check)


@unittest.skipUnless(HAVE_TWISTED, "twisted not installed")
class TokenModesWithPersonalTokenTest(trial_unittest.TestCase):
    """#1008 part 5: in token and fixed mode a personal (pst_) token takes the human routes."""

    def setUp(self):
        self.worker = _StubWorker()
        self.addCleanup(self.worker.stop)

    def _login(self, mode, password):
        from posternimap.auth import build_portal

        env = {"POSTERN_API_URL": self.worker.url, "POSTERN_IMAP_AUTH_MODE": mode}
        if mode == "fixed":
            env.update(POSTERN_IMAP_USERNAME="door", POSTERN_API_TOKEN=password)
        cfg = Config.from_env(env)
        creds = UsernamePassword(b"door" if mode == "fixed" else LABEL.encode(), password.encode())
        creds.peer_host = "203.0.113.9"  # type: ignore[attr-defined]
        return build_portal(cfg).login(creds, None, imap4.IAccount)

    def _exercise(self, acct):
        acct._client().list_imap_drafts(OWN)
        acct._imap_client().create_imap_draft(OWN, {"subject": "s"})
        acct._imap_client().import_message(OWN, "archive", b"x")
        acct._delete_client().delete_imap_draft(OWN, "d1")
        acct._ensure_role_folders()

    def _check_human(self, mode):
        d = self._login(mode, HUMAN)

        def done(result):
            acct = result[1].account
            self.assertEqual(acct._imap_identity(), OWN)
            self.assertIsNotNone(acct._delete_client())  # EXPUNGE is available to a human token
            self.assertIsNone(acct._organize_refusal())
            self.assertEqual([f.role for f in acct._ensure_role_folders().values()], ["support@example.com"])
            self._exercise(acct)
            for method, path, bearer, _body in self.worker.seen:
                self.assertEqual(bearer, HUMAN, (method, path))
                self.assertFalse(path.startswith("/api/imap/"), path)
            self.assertIn(("POST", "/api/import", HUMAN, {"folder": "archive", "rawMime": "eA=="}), self.worker.seen)

        return d.addCallback(done)

    def test_token_mode_personal_token_uses_the_human_routes(self):
        return self._check_human("token")

    def test_fixed_mode_personal_token_uses_the_human_routes(self):
        return self._check_human("fixed")

    def test_control_a_static_token_keeps_the_part_3_behaviour(self):
        d = self._login("token", ESTATE)

        def done(result):
            acct = result[1].account
            self.assertIsNone(acct._imap_identity())  # no bound identity: nothing asserted
            self.assertIsNone(acct._delete_client())  # EXPUNGE stays off for an estate token
            self.assertEqual(acct._ensure_role_folders(), {})  # and no role fetch
            self.assertFalse(acct._imap_client()._bound)
            self.assertEqual({b for (_m, _p, b, _x) in self.worker.seen}, {ESTATE})

        return d.addCallback(done)

    def test_a_personal_token_the_worker_refuses_does_not_log_in(self):
        self.worker.live.discard(HUMAN)
        return self.assertFailure(self._login("token", HUMAN), UnauthorizedLogin)

    def test_a_personal_token_ended_at_the_worker_ends_the_connection(self):
        d = self._login("token", HUMAN)

        def done(result):
            ended: list = []
            acct = result[1].account
            acct.on_credential_lost = lambda: ended.append(1)
            self.worker.live.discard(HUMAN)
            with self.assertRaises(PosternAuthError):
                acct._client().list_imap_drafts(OWN)
            self.assertEqual(ended, [1])

        return d.addCallback(done)


@unittest.skipUnless(HAVE_TWISTED, "twisted not installed")
class ExpungeRefusalTextTest(unittest.TestCase):
    def test_the_refusal_names_no_variable_a_token_mode_door_cannot_set(self):
        """A personal token without the delete scope is refused by the Worker (403); the text
        the client sees must not tell a token-mode operator to set a variable that mode refuses."""
        import inspect

        from posternimap import mailbox

        src = inspect.getsource(mailbox.PosternMailbox.expunge)
        self.assertIn("this credential cannot delete", src)


@unittest.skipUnless(HAVE_TWISTED, "twisted not installed")
class RealLoginWiringTest(trial_unittest.TestCase):
    """T8 through the REAL login entry point (PosternIMAP4Server.authenticateLogin), not a
    hand-attached watch: deleting the watch callback from authenticateLogin must turn these red."""

    def setUp(self):
        self.worker = _StubWorker()
        self.addCleanup(self.worker.stop)
        self.cfg = _cfg(POSTERN_API_URL=self.worker.url, POSTERN_IMAP_VIEWER_MODE="per_account", POSTERN_IMAP_VIEWER_DOMAIN="example.com")
        # #1037 S4 jitters the first timed tick by a random fraction of the interval. These tests
        # count the checks they drive by hand, so a random early tick would be a stray extra miss
        # (it failed CI once at about 1 in 60). Fix the draw to the full interval; the jitter itself
        # is pinned in DoorLimitTest.
        self.addCleanup(setattr, PosternIMAP4Server, "_door_jitter", PosternIMAP4Server.__dict__["_door_jitter"])
        setattr(PosternIMAP4Server, "_door_jitter", staticmethod(lambda: 1.0))

    def _server(self):
        from posternimap.auth import build_portal

        server = PosternIMAP4Server()
        server.portal = build_portal(self.cfg)
        transport = StringTransport()
        server.makeConnection(transport)
        self.addCleanup(server.setTimeout, None)
        return server, transport

    def _pause(self, t=0.4):
        from twisted.internet import reactor

        return task.deferLater(reactor, t, lambda: None)

    @staticmethod
    def _swallow(fn):
        try:
            fn()
        except Exception:
            pass

    @defer.inlineCallbacks
    def test_login_then_a_command_that_gets_401_ends_the_connection(self):
        server, transport = self._server()
        result = yield server.authenticateLogin(LABEL.encode(), PASSWORD.encode())
        self.assertIn(("POST", "/api/door/login"), [(m, p) for (m, p, _b, _body) in self.worker.seen])
        self.worker.live.discard(CRED)
        acct = result[1].account
        yield threads.deferToThread(lambda: self._swallow(acct._client().whoami))
        yield self._pause()
        self.assertIn(b"* BYE", transport.value())
        self.assertTrue(transport.disconnecting)

    @defer.inlineCallbacks
    def test_login_then_a_noop_refresh_that_gets_401_ends_the_connection(self):
        server, transport = self._server()
        result = yield server.authenticateLogin(LABEL.encode(), PASSWORD.encode())
        mbox = yield defer.maybeDeferred(result[1].select, "INBOX")
        self.assertIsNotNone(mbox)
        server.mbox = mbox
        server.state = "select"
        self.worker.live.discard(CRED)
        before = len(self.worker.seen)
        yield defer.maybeDeferred(server.do_NOOP, b"a1")
        yield self._pause()
        self.flushLoggedErrors()
        self.assertGreater(len(self.worker.seen), before, "NOOP made no Worker call")
        self.assertIn(b"* BYE", transport.value())
        self.assertTrue(transport.disconnecting)

    @defer.inlineCallbacks
    def test_login_then_a_timed_poll_tick_that_gets_401_ends_the_connection(self):
        server, transport = self._server()
        result = yield server.authenticateLogin(LABEL.encode(), PASSWORD.encode())
        mbox = yield defer.maybeDeferred(result[1].select, "INBOX")
        inner = mbox
        for name in ("mailbox", "_mailbox", "_inner"):
            try:
                inner = object.__getattribute__(mbox, name)
                break
            except AttributeError:
                continue
        inner.addListener(server)
        self.addCleanup(inner._stop_poll)
        self.worker.live.discard(CRED)
        before = len(self.worker.seen)
        yield defer.maybeDeferred(inner._poll_tick)
        yield self._pause()
        self.flushLoggedErrors()
        self.assertGreater(len(self.worker.seen), before, "the tick made no Worker call")
        self.assertIn(b"* BYE", transport.value())
        self.assertTrue(transport.disconnecting)


    # #1028: a revoked credential must be heard whatever folder the client sits in, and with
    # no folder selected at all. The Drafts refresh makes no Worker call of its own, and a
    # connection that never SELECTs has no poll, so neither heard of a revoke until its next
    # real command.

    @defer.inlineCallbacks
    def _revoked_after_login(self):
        server, transport = self._server()
        result = yield server.authenticateLogin(LABEL.encode(), PASSWORD.encode())
        self.addCleanup(lambda: server._stop_door_poll())
        self.worker.live.discard(CRED)
        self.flushLoggedErrors()
        defer.returnValue((server, transport, result))

    @defer.inlineCallbacks
    def _assert_heard(self, transport, before):
        yield self._pause()
        self.flushLoggedErrors()
        self.assertGreater(len(self.worker.seen), before, "no Worker call was made")
        self.assertIn(b"* BYE", transport.value())
        self.assertTrue(transport.disconnecting)

    @defer.inlineCallbacks
    def test_a_tick_starts_at_login_and_ends_a_revoked_connection_with_no_folder_selected(self):
        server, transport = self._server()
        result = yield server.authenticateLogin(LABEL.encode(), PASSWORD.encode())
        self.addCleanup(lambda: server._stop_door_poll())
        self.assertTrue(server._door_poll is not None and server._door_poll.running, "no tick started at login")
        self.worker.live.discard(CRED)
        before = len(self.worker.seen)
        yield defer.maybeDeferred(server._door_tick)
        yield self._assert_heard(transport, before)

    @defer.inlineCallbacks
    def test_a_noop_with_no_folder_selected_ends_a_revoked_connection(self):
        server, transport, _result = yield self._revoked_after_login()
        server.state = "auth"
        before = len(self.worker.seen)
        yield defer.maybeDeferred(server.do_NOOP, b"a1")
        yield self._assert_heard(transport, before)

    @defer.inlineCallbacks
    def test_a_noop_in_the_drafts_folder_ends_a_revoked_connection(self):
        server, transport = self._server()
        result = yield server.authenticateLogin(LABEL.encode(), PASSWORD.encode())
        self.addCleanup(lambda: server._stop_door_poll())
        mbox = yield defer.maybeDeferred(result[1].select, "Drafts")
        self.assertIsNotNone(mbox)
        server.mbox = mbox
        server.state = "select"
        self.worker.live.discard(CRED)
        before = len(self.worker.seen)
        yield defer.maybeDeferred(server.do_NOOP, b"a1")
        yield self._assert_heard(transport, before)

    @defer.inlineCallbacks
    def test_control_a_live_credential_is_not_ended_by_the_tick_or_a_noop(self):
        server, transport, _result = yield self._revoked_after_login()
        self.worker.live.add(CRED)
        server.state = "auth"
        yield defer.maybeDeferred(server._door_tick)
        yield defer.maybeDeferred(server.do_NOOP, b"a1")
        yield self._pause()
        self.flushLoggedErrors()
        self.assertNotIn(b"* BYE", transport.value())
        self.assertFalse(transport.disconnecting)

    @defer.inlineCallbacks
    def test_a_service_token_login_starts_no_tick(self):
        """Only a connection that holds a revocable credential is watched."""
        from posternimap.auth import build_portal

        cfg = Config.from_env({"POSTERN_API_URL": self.worker.url, "POSTERN_IMAP_AUTH_MODE": "token"})
        server = PosternIMAP4Server()
        server.portal = build_portal(cfg)
        server.makeConnection(StringTransport())
        self.addCleanup(server.setTimeout, None)
        self.worker.live.add(ESTATE)
        yield server.authenticateLogin(LABEL.encode(), ESTATE.encode())
        self.assertIsNone(getattr(server, "_door_poll", None))


    def _whoami_calls(self):
        return len([x for x in self.worker.seen if x[1] == "/api/whoami" and x[2] == CRED])

    @defer.inlineCallbacks
    def test_unanswered_checks_close_the_connection_after_a_bound_not_before(self):
        server, transport, _result = yield self._revoked_after_login()
        self.worker.live.add(CRED)  # not revoked: the Worker is merely failing
        self.worker.whoami_status = 503
        for i in range(server._DOOR_MAX_MISSES - 1):
            yield defer.maybeDeferred(server._door_tick)
            yield self._pause(0.05)
            self.assertNotIn(b"* BYE", transport.value(), "closed too early (miss %d)" % (i + 1))
        yield defer.maybeDeferred(server._door_tick)
        yield self._pause()
        self.flushLoggedErrors()
        self.assertIn(b"* BYE", transport.value())
        self.assertTrue(transport.disconnecting)

    @defer.inlineCallbacks
    def test_a_positive_answer_resets_the_count(self):
        server, transport, _result = yield self._revoked_after_login()
        self.worker.live.add(CRED)
        server._DOOR_FRESH_SECONDS = 0  # this test is about the count, not the reuse floor
        self.worker.whoami_status = 503
        for _ in range(server._DOOR_MAX_MISSES - 1):
            yield defer.maybeDeferred(server._door_tick)
        self.worker.whoami_status = None
        yield defer.maybeDeferred(server._door_tick)
        self.worker.whoami_status = 503
        for _ in range(server._DOOR_MAX_MISSES - 1):
            yield defer.maybeDeferred(server._door_tick)
        yield self._pause()
        self.assertNotIn(b"* BYE", transport.value())

    @defer.inlineCallbacks
    def test_a_young_positive_answer_is_reused(self):
        server, _transport, _result = yield self._revoked_after_login()
        self.worker.live.add(CRED)
        before = self._whoami_calls()
        yield defer.maybeDeferred(server._door_tick)
        yield defer.maybeDeferred(server._door_tick)
        yield defer.maybeDeferred(server.do_NOOP, b"a1")
        self.assertEqual(self._whoami_calls() - before, 1, "one Worker read for three checks")

    @defer.inlineCallbacks
    def test_the_tick_dies_with_an_abrupt_disconnect(self):
        server, _transport = self._server()
        yield server.authenticateLogin(LABEL.encode(), PASSWORD.encode())
        self.assertTrue(server._door_poll is not None and server._door_poll.running)
        poll = server._door_poll
        server.connectionLost()
        self.assertIsNone(server._door_poll)
        self.assertFalse(poll.running)

    @defer.inlineCallbacks
    def test_no_worker_call_before_login(self):
        """A NOOP from a connection that has not logged in must stay the stock answer."""
        server, transport = self._server()
        before = len(self.worker.seen)
        yield defer.maybeDeferred(server.do_NOOP, b"a1")
        yield self._pause(0.05)
        self.assertEqual(len(self.worker.seen), before, "a pre-login NOOP reached the Worker")
        self.assertIn(b"a1 OK", transport.value())

    @defer.inlineCallbacks
    def test_with_the_check_timer_off_a_noop_still_checks_and_no_tick_runs(self):
        from posternimap.auth import build_portal

        import dataclasses

        # from_env refuses 0 with native login now (#1037 M3), so build the off state by replacement.
        cfg = dataclasses.replace(_cfg(POSTERN_API_URL=self.worker.url, POSTERN_IMAP_VIEWER_MODE="per_account", POSTERN_IMAP_VIEWER_DOMAIN="example.com"), imap_credential_check_seconds=0)
        server = PosternIMAP4Server()
        server.portal = build_portal(cfg)
        transport = StringTransport()
        server.makeConnection(transport)
        self.addCleanup(server.setTimeout, None)
        yield server.authenticateLogin(LABEL.encode(), PASSWORD.encode())
        self.assertIsNone(server._door_poll, "a tick ran with the poll off")
        self.worker.live.discard(CRED)
        server.state = "auth"
        before = len(self.worker.seen)
        yield defer.maybeDeferred(server.do_NOOP, b"a1")
        yield self._assert_heard(transport, before)


    @defer.inlineCallbacks
    def test_the_check_timer_is_independent_of_the_mail_poll(self):
        """POSTERN_IMAP_POLL_SECONDS=0 turns the mail poll off, not the revoke check."""
        from posternimap.auth import build_portal

        cfg = _cfg(POSTERN_API_URL=self.worker.url, POSTERN_IMAP_POLL_SECONDS="0", POSTERN_IMAP_VIEWER_MODE="per_account", POSTERN_IMAP_VIEWER_DOMAIN="example.com")
        self.assertEqual((cfg.imap_poll_seconds, cfg.imap_credential_check_seconds), (0, 30))
        server = PosternIMAP4Server()
        server.portal = build_portal(cfg)
        transport = StringTransport()
        server.makeConnection(transport)
        self.addCleanup(server.setTimeout, None)
        yield server.authenticateLogin(LABEL.encode(), PASSWORD.encode())
        self.addCleanup(lambda: server._stop_door_poll())
        self.assertTrue(server._door_poll is not None and server._door_poll.running)
        self.worker.live.discard(CRED)
        before = len(self.worker.seen)
        yield defer.maybeDeferred(server._door_tick)
        yield self._assert_heard(transport, before)

    def test_a_check_interval_of_zero_is_refused_with_native_login(self):
        with self.assertRaises(ConfigError):
            _cfg(POSTERN_IMAP_CREDENTIAL_CHECK_SECONDS="0")

    def test_a_check_interval_past_what_the_in_use_window_allows_is_refused(self):
        from posternimap.config import DOOR_MAX_CHECK_SECONDS

        self.assertEqual(DOOR_MAX_CHECK_SECONDS, 80)
        self.assertEqual(_cfg(POSTERN_IMAP_CREDENTIAL_CHECK_SECONDS=str(DOOR_MAX_CHECK_SECONDS)).imap_credential_check_seconds, 80)
        with self.assertRaises(ConfigError):
            _cfg(POSTERN_IMAP_CREDENTIAL_CHECK_SECONDS=str(DOOR_MAX_CHECK_SECONDS + 1))

    def test_the_in_use_window_arithmetic_matches_the_worker_constants(self):
        """The two halves live in two languages; this reads the Worker source so they cannot drift."""
        import os
        import re
        from posternimap import config as c

        src = os.path.join(os.path.dirname(__file__), "..", "..", "..", "inbound", "src", "humancred.ts")
        if not os.path.exists(src):
            self.skipTest("the Worker source is not beside this test (image build)")
        text = open(src).read()
        win = re.search(r"DOOR_IN_USE_WINDOW_MS\s*=\s*(\d+)\s*\*\s*(\d+)\s*\*\s*1000", text)
        thr = re.search(r"USE_WRITE_THROTTLE_MS\s*=\s*(\d+)\s*\*\s*1000", text)
        assert win is not None and thr is not None
        self.assertEqual(int(win.group(1)) * int(win.group(2)), c.DOOR_IN_USE_WINDOW_SECONDS)
        self.assertEqual(int(thr.group(1)), c.DOOR_USE_WRITE_THROTTLE_SECONDS)
        self.assertLess(c.DOOR_USE_WRITE_THROTTLE_SECONDS + c.DOOR_MAX_CHECK_MISSES * c.DOOR_MAX_CHECK_SECONDS, c.DOOR_IN_USE_WINDOW_SECONDS + 1)

    def test_the_idle_timeout_defaults_to_the_rfc_floor_and_refuses_less(self):
        self.assertEqual(_cfg().imap_idle_timeout_seconds, 1800)
        for bad in ("1799", "0", "86401", "x"):
            with self.subTest(value=bad):
                with self.assertRaises(ConfigError):
                    _cfg(POSTERN_IMAP_IDLE_TIMEOUT_SECONDS=bad)
        self.assertEqual(_cfg(POSTERN_IMAP_IDLE_TIMEOUT_SECONDS="3600").imap_idle_timeout_seconds, 3600)

    def test_the_keepalive_and_delay_knobs(self):
        self.assertEqual(_cfg().imap_tcp_keepalive_seconds, 60)
        self.assertEqual(_cfg(POSTERN_IMAP_TCP_KEEPALIVE_SECONDS="0").imap_tcp_keepalive_seconds, 0)
        with self.assertRaises(ConfigError):
            _cfg(POSTERN_IMAP_TCP_KEEPALIVE_SECONDS="-1")
        self.assertEqual(_cfg().imap_limit_delay_seconds, 3.0)
        with self.assertRaises(ConfigError):
            _cfg(POSTERN_IMAP_LIMIT_DELAY_SECONDS="61")

    def test_a_negative_check_interval_is_refused(self):
        with self.assertRaises(ConfigError):
            _cfg(POSTERN_IMAP_CREDENTIAL_CHECK_SECONDS="-1")

    @defer.inlineCallbacks
    def test_pipelined_noops_share_one_check_in_flight(self):
        """Under trial no reactor runs, so in_pool answers inline and the
        first read finishes before the second NOOP starts; the 5 s reuse window then hides a
        missing share (pn1203d mutation stayed green, postern#1035). Hold each read OPEN, as a
        real threadpool does, so the NOOPs genuinely overlap, and count the real Worker reads."""
        import posternimap.server as srv

        server, _transport, _result = yield self._revoked_after_login()
        self.worker.live.add(CRED)
        held = []
        real_in_pool = srv.in_pool

        def open_read(fn, *args, **kwargs):
            answer = fn(*args, **kwargs)  # the real Worker read happens now (and is counted)
            d: defer.Deferred = defer.Deferred()
            held.append((d, answer))
            return d

        srv.in_pool = open_read
        self.addCleanup(setattr, srv, "in_pool", real_in_pool)
        before = self._whoami_calls()
        noops = [defer.maybeDeferred(server.do_NOOP, b"a%d" % i) for i in range(5)]
        self.assertEqual(len(held), 1, "five overlapping NOOPs started more than one check")
        for d, answer in held:
            d.callback(answer)
        yield defer.gatherResults(noops)
        self.assertEqual(self._whoami_calls() - before, 1, "five pipelined NOOPs made more than one Worker read")

    @defer.inlineCallbacks
    def test_a_tick_loop_that_breaks_closes_the_connection(self):
        server, transport, _result = yield self._revoked_after_login()
        self.worker.live.add(CRED)
        server._stop_door_poll()
        server._door_tick = lambda: 1 / 0  # the loop body itself raises
        from twisted.internet.task import LoopingCall

        server._door_poll = LoopingCall(server._door_tick)
        server._door_poll.start(0.01, now=False).addErrback(server._door_poll_died)
        yield self._pause(0.2)
        self.flushLoggedErrors(ZeroDivisionError)
        self.assertIn(b"* BYE", transport.value())
        self.assertTrue(transport.disconnecting)


class EntrypointDoorSlotTest(unittest.TestCase):
    """T7 (config): the slot loads from POSTERN_API_TOKEN_DOOR_FILE like the other secrets."""

    def _run(self, env_extra, secret=None):
        import os
        import subprocess
        import tempfile

        script = os.path.join(os.path.dirname(__file__), "..", "..", "docker-entrypoint.sh")
        with tempfile.TemporaryDirectory() as d:
            env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin")}
            if secret is not None:
                p = os.path.join(d, "door")
                with open(p, "w") as fh:
                    fh.write(secret)
                env["POSTERN_API_TOKEN_DOOR_FILE"] = p
            env.update(env_extra)
            return subprocess.run(["sh", script, "sh", "-c", 'printf "%s" "${POSTERN_API_TOKEN_DOOR:+SET}:${POSTERN_API_TOKEN_DOOR_FILE:+FILE}"'], env=env, capture_output=True, text=True)

    def test_the_door_slot_is_loaded_from_its_file_form(self):
        r = self._run({}, secret="door-slot-value")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout, "SET:")
        self.assertIn("POSTERN_API_TOKEN_DOOR from POSTERN_API_TOKEN_DOOR_FILE (SET)", r.stderr)
        self.assertNotIn("door-slot-value", r.stderr + r.stdout)

    def test_an_unreadable_door_file_stops_the_start(self):
        r = self._run({"POSTERN_API_TOKEN_DOOR_FILE": "/nonexistent/door"})
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("is not readable", r.stderr)


# postern#1037 (TM-PN1203E-ERNST M3, M4, S1, S4): the door side of the connection limit.
@unittest.skipUnless(HAVE_TWISTED, "twisted not installed")
class DoorLimitTest(trial_unittest.TestCase):
    def setUp(self):
        self.worker = _StubWorker()
        self.addCleanup(self.worker.stop)
        self.cfg = _cfg(POSTERN_API_URL=self.worker.url, POSTERN_IMAP_VIEWER_MODE="per_account", POSTERN_IMAP_VIEWER_DOMAIN="example.com", POSTERN_IMAP_LIMIT_DELAY_SECONDS="0")

    def _server(self, cfg=None, clock=None):
        from posternimap.server import PosternIMAPFactory

        factory = PosternIMAPFactory(cfg or self.cfg)
        server = factory.buildProtocol(None)
        if clock is not None:
            server.callLater = clock.callLater  # before makeConnection: TimeoutMixin resets an existing call
        transport = StringTransport()
        server.makeConnection(transport)
        self.addCleanup(server.setTimeout, None)
        self.addCleanup(server._stop_door_poll)
        return server, transport

    def _login_line(self, password=PASSWORD):
        return b'a1 LOGIN "' + LABEL.encode() + b'" "' + password.encode() + b'"\r\n'

    def _pause(self, t=0.4):
        from twisted.internet import reactor

        return task.deferLater(reactor, t, lambda: None)

    # --- S1: the refusal code ---
    @defer.inlineCallbacks
    def test_a_full_account_is_no_limit_and_a_wrong_password_is_a_plain_no(self):
        server, transport = self._server()
        self.worker.door_limit = True
        server.dataReceived(self._login_line())
        yield self._pause()
        self.assertIn(b"a1 NO [LIMIT]", transport.value())
        self.assertNotIn(b"LOGIN failed", transport.value())
        server2, transport2 = self._server()
        server2.dataReceived(self._login_line("not the password"))
        yield self._pause()
        self.assertIn(b"a1 NO LOGIN failed", transport2.value())
        self.assertNotIn(b"[LIMIT]", transport2.value())

    def test_the_limit_never_counts_toward_the_lockout(self):
        from posternimap.auth import DoorLimitError, NativeDoorVerifier

        v = NativeDoorVerifier(self.cfg, transport=lambda req: (200, json.dumps({"ok": False, "error": "E_DOOR_LIMIT"}).encode()))
        with self.assertRaises(DoorLimitError):
            v(LABEL, PASSWORD, None)
        # CONTROL: a plain refusal is still None (a wrong password), not the limit
        v2 = NativeDoorVerifier(self.cfg, transport=lambda req: (200, json.dumps({"ok": False}).encode()))
        self.assertIsNone(v2(LABEL, PASSWORD, None))

    @defer.inlineCallbacks
    def test_refused_logins_never_count_toward_the_door_lockout(self):
        """D1: more `[LIMIT]` answers than the lockout threshold, then a login with the limit lifted works."""
        server, _t = self._server()
        self.worker.door_limit = True
        for _ in range(self.cfg.throttle_max_failures + 3):
            yield self.assertFailure(server.authenticateLogin(LABEL.encode(), PASSWORD.encode()), LoginLimited)
        self.worker.door_limit = False
        result = yield server.authenticateLogin(LABEL.encode(), PASSWORD.encode())
        self.assertIsNotNone(result, "the account was locked out by its own refusals")
        server._stop_door_poll()

    def test_any_other_worker_error_code_is_a_plain_failed_login(self):
        """D7: only E_DOOR_LIMIT is the limit."""
        from posternimap.auth import NativeDoorVerifier

        for code in ("E_OTHER", "E_RATE_LIMITED", "", None):
            with self.subTest(code=code):
                body = {"ok": False} if code is None else {"ok": False, "error": code}
                v = NativeDoorVerifier(self.cfg, transport=lambda req, b=body: (200, json.dumps(b).encode()))
                self.assertIsNone(v(LABEL, PASSWORD, None))

    @defer.inlineCallbacks
    def test_a_first_tick_that_breaks_closes_the_connection_and_leaves_no_loop(self):
        clock = task.Clock()
        server, transport = self._server()
        server._door_jitter = staticmethod(lambda: 0.1)
        server._door_clock = clock
        server._door_tick = lambda: 1 / 0
        yield server.authenticateLogin(LABEL.encode(), PASSWORD.encode())
        for _ in range(40):
            clock.advance(1)
        self.flushLoggedErrors(ZeroDivisionError)
        self.assertIn(b"* BYE", transport.value())
        self.assertIsNone(server._door_poll)
        self.assertEqual(clock.getDelayedCalls(), [], "a re-phased loop outlived the broken one")

    # --- #1044 L2: the per-minute login limit is not a wrong password ---
    def _portal(self, throttle):
        from posternimap.auth import build_portal

        return build_portal(self.cfg, throttle=throttle)

    def _throttle(self, **over):
        from posternimap.throttle import AuthThrottle

        kw = dict(enabled=True, max_failures=3, lockout_seconds=60.0, max_lockout_seconds=600.0, global_max_failures=5, global_window_seconds=60.0)
        kw.update(over)
        return AuthThrottle(**kw)  # type: ignore[arg-type]

    def _creds(self, password=PASSWORD):
        from twisted.cred.credentials import UsernamePassword

        c = UsernamePassword(LABEL.encode(), password.encode())
        c.peer_host = "198.51.100.7"  # type: ignore[attr-defined]
        return c

    @defer.inlineCallbacks
    def test_login_limit_answers_never_count_toward_the_lockout_or_the_global_layer(self):
        t = self._throttle()
        portal = self._portal(t)
        self.worker.login_limit = True
        for _ in range(10):  # more than max_failures (3) and the global ceiling (5)
            yield self.assertFailure(portal.login(self._creds(), None, imap4.IAccount), LoginLimited)
        self.assertTrue(t.allow("a:" + LABEL), "the account was locked by its own login-limit answers")
        self.assertEqual(t._global_count, 0, "login-limit answers fed the GLOBAL layer")
        self.worker.login_limit = False
        result = yield portal.login(self._creds(), None, imap4.IAccount)
        self.assertIsNotNone(result)

    @defer.inlineCallbacks
    def test_sign_in_throttle_429s_still_lock_the_account(self):
        # Same status, the code the Worker has always used: still a failed guess (old and new Worker).
        t = self._throttle()
        portal = self._portal(t)
        self.worker.rate_limited = True
        for _ in range(3):
            yield self.assertFailure(portal.login(self._creds(), None, imap4.IAccount), UnauthorizedLogin)
        self.assertFalse(t.allow("a:" + LABEL))
        # allow() still gates the backend call: a locked account never reaches the Worker
        seen = len(self.worker.seen)
        yield self.assertFailure(portal.login(self._creds(), None, imap4.IAccount), UnauthorizedLogin)
        self.assertEqual(len(self.worker.seen), seen)

    def test_a_429_with_no_code_or_a_foreign_code_is_a_plain_failure(self):
        from posternimap.auth import NativeDoorVerifier

        for raw in (b"", b"not json", b"{}", b"[]", json.dumps({"error": "E_OTHER"}).encode(), json.dumps({"error": "E_DOOR_LIMIT"}).encode(), json.dumps({"error": 7}).encode()):
            with self.subTest(raw=raw):
                v = NativeDoorVerifier(self.cfg, transport=lambda req, r=raw: (429, r))
                self.assertIsNone(v(LABEL, PASSWORD, None))
        v = NativeDoorVerifier(self.cfg, transport=lambda req: (429, json.dumps({"ok": False, "error": "E_LOGIN_LIMIT"}).encode()))
        from posternimap.auth import DoorLimitError

        with self.assertRaises(DoorLimitError):
            v(LABEL, PASSWORD, None)

    @defer.inlineCallbacks
    def test_l3_through_imap_login_right_password_is_limit_wrong_password_is_plain_and_counts(self):
        t = self._throttle(max_failures=5)
        server, transport = self._server()
        server.portal = self._portal(t)
        self.worker.login_limit = True
        server.dataReceived(self._login_line())
        yield self._pause()
        self.assertIn(b"a1 NO [LIMIT]", transport.value())
        self.assertTrue(t.allow("a:" + LABEL))
        self.assertEqual(t._global_count, 0)
        server2, transport2 = self._server()
        server2.portal = self._portal(t)
        server2.dataReceived(self._login_line("not the password"))
        yield self._pause()
        self.assertIn(b"a1 NO LOGIN failed", transport2.value())
        self.assertNotIn(b"[LIMIT]", transport2.value())
        # and the wrong password COUNTED: one failure on the account, one on the global layer
        self.assertEqual([st.failures for st in t._accounts.values()], [1])
        self.assertEqual(t._global_count, 1)

    # --- S2: the delay ---
    @defer.inlineCallbacks
    def test_the_limit_answer_waits_for_the_configured_delay(self):
        import dataclasses

        server, transport = self._server(dataclasses.replace(self.cfg, imap_limit_delay_seconds=0.6))
        self.worker.door_limit = True
        server.dataReceived(self._login_line())
        yield self._pause(0.3)
        self.assertNotIn(b"a1 NO", transport.value(), "answered before the delay")
        yield self._pause(0.6)
        self.assertIn(b"a1 NO [LIMIT]", transport.value())

    # --- M4: the client-idle timeout ---
    @defer.inlineCallbacks
    def test_a_silent_connection_is_closed_and_a_busy_one_is_kept(self):
        clock = task.Clock()
        quiet, quiet_t = self._server(clock=clock)
        busy, busy_t = self._server(clock=clock)
        for srv in (quiet, busy):
            srv.POSTAUTH_TIMEOUT = 100
            srv.dataReceived(self._login_line())
        yield self._pause()
        for _ in range(3):
            clock.advance(60)
            busy.dataReceived(b"a2 NOOP\r\n")  # client bytes reset the idle timer
        self.assertTrue(quiet_t.disconnecting, "a connection with no client input was not closed")
        self.assertIn(b"BYE Autologout", quiet_t.value())
        self.assertFalse(busy_t.disconnecting, "a connection that sent commands was closed")
        # the close revokes the door credential (the Worker sees the logout)
        before = len([x for x in self.worker.seen if x[1] == "/api/door/logout"])
        quiet.connectionLost(None)
        yield self._pause()
        self.assertEqual(len([x for x in self.worker.seen if x[1] == "/api/door/logout"]) - before, 1)

    def test_the_factory_applies_the_configured_idle_timeout_and_keepalive(self):
        import dataclasses
        from posternimap.server import PosternIMAPFactory

        cfg = dataclasses.replace(self.cfg, imap_idle_timeout_seconds=3600, imap_tcp_keepalive_seconds=45)
        proto = PosternIMAPFactory(cfg).buildProtocol(None)
        self.assertEqual(proto.POSTAUTH_TIMEOUT, 3600)
        self.assertEqual(proto._tcp_keepalive_seconds, 45)
        self.assertEqual(PosternIMAPFactory(self.cfg).buildProtocol(None).POSTAUTH_TIMEOUT, 1800)

    # --- M4: keepalive on the real accepted socket ---
    @defer.inlineCallbacks
    def _accepted_socket(self, keepalive):
        import dataclasses
        import socket
        from twisted.internet import reactor
        from posternimap.server import PosternIMAPFactory

        cfg = dataclasses.replace(self.cfg, imap_tcp_keepalive_seconds=keepalive)
        factory = PosternIMAPFactory(cfg)
        made: defer.Deferred = defer.Deferred()
        build = factory.buildProtocol

        def build_and_signal(addr):
            proto = build(addr)
            orig = proto.connectionMade

            def cm():
                orig()
                made.callback(proto)

            proto.connectionMade = cm
            return proto

        factory.buildProtocol = build_and_signal  # type: ignore[method-assign]
        port: Any = reactor.listenTCP(0, factory, interface="127.0.0.1")  # type: ignore[arg-type]
        self.addCleanup(port.stopListening)
        client = socket.create_connection(("127.0.0.1", port.getHost().port))
        self.addCleanup(client.close)
        proto = yield made
        self.addCleanup(proto.setTimeout, None)
        sock = proto.transport.getHandle()
        defer.returnValue(sock)

    @defer.inlineCallbacks
    def test_keepalive_is_set_on_the_accepted_socket(self):
        import socket

        sock = yield self._accepted_socket(60)
        self.assertNotEqual(sock.getsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE), 0)
        idle = getattr(socket, "TCP_KEEPIDLE", None) or getattr(socket, "TCP_KEEPALIVE")
        self.assertEqual(sock.getsockopt(socket.IPPROTO_TCP, idle), 60)
        self.assertEqual(sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPINTVL), 15)
        self.assertEqual(sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPCNT), 4)

    @defer.inlineCallbacks
    def test_keepalive_zero_leaves_it_off(self):
        import socket

        sock = yield self._accepted_socket(0)
        self.assertEqual(sock.getsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE), 0)

    # --- S4: tick jitter ---
    @defer.inlineCallbacks
    def test_two_connections_that_log_in_together_do_not_tick_together(self):
        clock = task.Clock()
        ticks: dict = {}
        servers: list = []
        for name, frac in (("a", 0.1), ("b", 0.6)):
            server, _t = self._server()
            server._door_jitter = staticmethod(lambda f=frac: f)
            server._door_clock = clock
            server._door_tick = (lambda n=name: ticks.setdefault(n, []).append(clock.seconds()))
            servers.append(server)
        for server in servers:
            yield server.authenticateLogin(LABEL.encode(), PASSWORD.encode())
        for _ in range(100):  # one second at a time: Clock.advance stamps every due call with the new time
            clock.advance(1)
        # The phase follows the draw for the life of the connection, not just the first tick:
        # LoopingCall keeps multiples of the interval from its START, so restoring the interval
        # alone gives a: 3, 30, 60 and b: 18, 30, 60 (ernst, REV-PN1203E-1043 S4).
        self.assertEqual(ticks["a"][:3], [3.0, 33.0, 63.0])
        self.assertEqual(ticks["b"][:3], [18.0, 48.0, 78.0])
        self.assertFalse(set(ticks["a"]) & set(ticks["b"]), "two clients that logged in together share a tick time")
        for server in servers:
            server._stop_door_poll()
