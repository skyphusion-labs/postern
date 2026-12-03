"""IMAP door: bind identity to the presented token (token and fixed modes).

In token and fixed mode the IMAP password IS the user's own Postern token, so the door
must act as that token and no wider. Four properties, each tested where the door decides:

  * the identity the door acts for comes from the Worker's answer for the PRESENTED
    token (GET /api/whoami), never from the IMAP username, which is free text;
  * a token with no bound identity asserts none, unless the operator set one explicitly
    (POSTERN_IMAP_TOKEN_IDENTITY);
  * the door never pairs the user's token with a door-held service token: the imap and
    delete clients are the user's own, or absent;
  * a door configured with such service tokens in these modes refuses to start, so the
    pairing cannot be configured back in.
"""

from __future__ import annotations

import dataclasses
import unittest

from posternimap.auth import AuthBackendError, AuthError, resolve_token
from posternimap.client import PosternAuthError, PosternError
from posternimap.config import Config, ConfigError

try:
    from posternimap.account import PosternAccount

    HAVE_TWISTED = True
except ImportError:
    HAVE_TWISTED = False

USER_TOKEN = "user-token-A"
LABEL = "b@example.com"  # the IMAP username: somebody else's address
OWN = "a@example.com"  # what the Worker says the token is bound to


def _cfg(**over) -> Config:
    env = {"POSTERN_API_URL": "https://x"}
    env.update(over)
    return Config.from_env(env)


def _whoami(identity):
    calls = []

    def fn(token):
        calls.append(token)
        return identity

    fn.calls = calls  # type: ignore[attr-defined]
    return fn


class ConfigRefusalTest(unittest.TestCase):
    def test_token_mode_refuses_door_held_imap_token(self):
        with self.assertRaises(ConfigError):
            _cfg(POSTERN_API_TOKEN_IMAP="svc-imap")

    def test_token_mode_refuses_door_held_delete_token(self):
        with self.assertRaises(ConfigError):
            _cfg(POSTERN_API_TOKEN_DELETE="svc-del")

    def test_fixed_mode_refuses_them_too(self):
        base = dict(POSTERN_IMAP_AUTH_MODE="fixed", POSTERN_IMAP_USERNAME="u", POSTERN_API_TOKEN="t")
        with self.assertRaises(ConfigError):
            _cfg(POSTERN_API_TOKEN_IMAP="svc-imap", **base)
        with self.assertRaises(ConfigError):
            _cfg(POSTERN_API_TOKEN_DELETE="svc-del", **base)

    def test_control_service_modes_still_take_them(self):
        cfg = _cfg(
            POSTERN_IMAP_AUTH_MODE="native",
            POSTERN_API_TOKEN="svc",
            POSTERN_TRANSPORT_TOKEN="tr",
            POSTERN_API_TOKEN_IMAP="svc-imap",
            POSTERN_API_TOKEN_DELETE="svc-del",
        )
        self.assertEqual(cfg.service_imap_token, "svc-imap")

    def test_token_mode_without_them_is_fine(self):
        self.assertIsNone(_cfg().service_imap_token)

    def test_token_identity_must_be_an_address(self):
        with self.assertRaises(ConfigError):
            _cfg(POSTERN_IMAP_TOKEN_IDENTITY="not an address")
        self.assertEqual(_cfg(POSTERN_IMAP_TOKEN_IDENTITY="Ops@Example.com").token_identity, "ops@example.com")


class ResolveIdentityTest(unittest.TestCase):
    def test_identity_is_the_workers_answer_not_the_label(self):
        who = _whoami(OWN)
        ident = resolve_token(_cfg(), LABEL, USER_TOKEN, whoami=who)
        self.assertEqual(ident.identity, OWN)
        self.assertNotEqual(ident.identity, LABEL)
        self.assertEqual(who.calls, [USER_TOKEN])  # asked about the PRESENTED token

    def test_fixed_mode_asks_about_the_fixed_token(self):
        cfg = _cfg(POSTERN_IMAP_AUTH_MODE="fixed", POSTERN_IMAP_USERNAME="door", POSTERN_API_TOKEN="fixed-tok")
        who = _whoami(OWN)
        ident = resolve_token(cfg, "door", "fixed-tok", whoami=who)
        self.assertEqual((ident.identity, who.calls), (OWN, ["fixed-tok"]))

    def test_unbound_token_asserts_nothing(self):
        ident = resolve_token(_cfg(), LABEL, USER_TOKEN, whoami=_whoami(None))
        self.assertIsNone(ident.identity)

    def test_unbound_token_takes_the_operator_set_identity_only(self):
        cfg = _cfg(POSTERN_IMAP_TOKEN_IDENTITY="ops@example.com")
        ident = resolve_token(cfg, LABEL, USER_TOKEN, whoami=_whoami(None))
        self.assertEqual(ident.identity, "ops@example.com")

    def test_a_bound_token_ignores_the_operator_set_identity(self):
        cfg = _cfg(POSTERN_IMAP_TOKEN_IDENTITY="ops@example.com")
        ident = resolve_token(cfg, LABEL, USER_TOKEN, whoami=_whoami(OWN))
        self.assertEqual(ident.identity, OWN)

    def test_whoami_401_is_a_bad_credential_and_infra_is_a_backend_fault(self):
        def deny(token):
            raise PosternAuthError("no", 401)

        def down(token):
            raise PosternError("unreachable")

        with self.assertRaises(AuthError):
            resolve_token(_cfg(), LABEL, USER_TOKEN, whoami=deny)
        with self.assertRaises(AuthBackendError):
            resolve_token(_cfg(), LABEL, USER_TOKEN, whoami=down)


@unittest.skipUnless(HAVE_TWISTED, "twisted not installed")
class AccountBindingTest(unittest.TestCase):
    def _paired_cfg(self, **over):
        # Built directly, bypassing the startup refusal, to prove the account itself never
        # pairs the user's token with a door-held one even if a Config like this exists.
        return dataclasses.replace(
            _cfg(**over), service_imap_token="door-held-imap", service_delete_token="door-held-delete"
        )

    def test_asserted_identity_is_the_bound_one_not_the_label(self):
        acct = PosternAccount(self._paired_cfg(), LABEL, USER_TOKEN, identity=OWN)
        self.assertEqual(acct._imap_identity(), OWN)

    def test_an_address_shaped_label_is_never_an_identity(self):
        acct = PosternAccount(self._paired_cfg(), LABEL, USER_TOKEN, identity=None)
        self.assertIsNone(acct._imap_identity())

    def test_imap_and_delete_clients_never_carry_a_door_held_token(self):
        acct = PosternAccount(self._paired_cfg(), LABEL, USER_TOKEN, identity=OWN)
        imap = acct._imap_client()
        if imap is not None:
            self.assertEqual(imap._token, USER_TOKEN)
        delete = acct._delete_client()
        if delete is not None:
            self.assertEqual(delete._token, USER_TOKEN)

    def test_per_account_viewer_is_the_bound_identity_not_the_label(self):
        cfg = self._paired_cfg(POSTERN_IMAP_VIEWER_MODE="per_account", POSTERN_IMAP_VIEWER_DOMAIN="example.com")
        acct = PosternAccount(cfg, "b", USER_TOKEN, identity=OWN)
        self.assertEqual(acct._viewer, OWN)

    def test_control_service_modes_keep_their_service_clients(self):
        cfg = dataclasses.replace(
            _cfg(
                POSTERN_IMAP_AUTH_MODE="native",
                POSTERN_API_TOKEN="svc",
                POSTERN_TRANSPORT_TOKEN="tr",
            ),
            service_imap_token="door-held-imap",
            service_delete_token="door-held-delete",
        )
        acct = PosternAccount(cfg, LABEL, "svc")
        imap, delete = acct._imap_client(), acct._delete_client()
        assert imap is not None and delete is not None
        self.assertEqual(imap._token, "door-held-imap")
        self.assertEqual(delete._token, "door-held-delete")


# --- production wiring: a login through build_portal, no injected verifier or whoami ---------

import http.server
import json
import threading

try:
    from twisted.cred.credentials import UsernamePassword
    from twisted.mail import imap4
    from twisted.trial import unittest as trial_unittest

    HAVE_TRIAL = True
except ImportError:  # pragma: no cover
    HAVE_TRIAL = False


class _StubWorker:
    """A tiny Worker: GET /api/whoami answers per presented token; everything else is empty.

    Records every request as (path, bearer) so a test can prove WHICH token went WHERE.
    """

    def __init__(self, identities):
        self.identities = identities  # token -> identity string or None
        self.seen: list[tuple[str, str]] = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):  # quiet
                pass

            def do_GET(self):
                bearer = (self.headers.get("authorization") or "").removeprefix("Bearer ")
                outer.seen.append((self.path.split("?")[0], bearer))
                path = self.path.split("?")[0]
                if bearer not in outer.identities:
                    self.send_response(401)
                    self.end_headers()
                    return
                if path == "/api/whoami":
                    body = {"ok": True, "identity": outer.identities[bearer]}
                elif path == "/api/imap/roles":
                    body = {"ok": True, "roles": {"support@example.com": [OWN]}}
                else:
                    body = {"ok": True, "items": [], "messages": []}
                data = json.dumps(body).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = "http://127.0.0.1:%d" % self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(5)


@unittest.skipUnless(HAVE_TWISTED and HAVE_TRIAL, "twisted not installed")
class PortalWiringTest(trial_unittest.TestCase):
    """The production path: build_portal(cfg) with NO injected verify or whoami, driven by a
    real login, against a stub Worker. The decision functions above are tested with an injected
    whoami; this proves the wiring that ships actually asks the Worker and carries the answer."""

    def setUp(self):
        self.worker = _StubWorker({USER_TOKEN: OWN, "unbound-token": None})
        self.addCleanup(self.worker.stop)

    def _login(self, cfg, username, password):
        from posternimap.auth import build_portal

        portal = build_portal(cfg)
        return portal.login(UsernamePassword(username.encode(), password.encode()), None, imap4.IAccount)

    def _cfg(self, mode, **over):
        env = {"POSTERN_API_URL": self.worker.url, "POSTERN_IMAP_AUTH_MODE": mode}
        if mode == "fixed":
            env.update(POSTERN_IMAP_USERNAME="door", POSTERN_API_TOKEN=USER_TOKEN)
        env.update(over)
        return Config.from_env(env)

    def _check(self, mode, username, password, expect, **over):
        d = self._login(self._cfg(mode, **over), username, password)

        def done(result):
            _iface, avatar, _logout = result
            # (a) the Worker was asked about the PRESENTED token
            whoami_calls = [b for (p, b) in self.worker.seen if p == "/api/whoami"]
            self.assertEqual(whoami_calls, [password])
            # (b) the account the realm returned asserts the Worker's answer, never the label
            self.assertEqual(avatar._imap_identity(), expect)
            self.assertNotEqual(avatar._imap_identity(), username)

        return d.addCallback(done)

    def test_token_mode_login_asserts_the_workers_identity(self):
        return self._check("token", LABEL, USER_TOKEN, OWN)

    def test_fixed_mode_login_asserts_the_workers_identity(self):
        return self._check("fixed", "door", USER_TOKEN, OWN)

    def test_a_bound_token_keeps_its_own_identity_when_the_operator_sets_one(self):
        d = self._check("token", LABEL, USER_TOKEN, OWN, POSTERN_IMAP_TOKEN_IDENTITY="ops@example.com")
        return d

    def test_an_unbound_token_takes_the_operator_set_identity_only(self):
        return self._check("token", LABEL, "unbound-token", "ops@example.com", POSTERN_IMAP_TOKEN_IDENTITY="ops@example.com")

    def test_an_unbound_token_without_an_operator_identity_asserts_none(self):
        return self._check("token", LABEL, "unbound-token", None)

    def test_an_unknown_token_does_not_log_in(self):
        d = self._login(self._cfg("token"), LABEL, "not-a-token")
        return self.assertFailure(d, Exception)

    def test_role_queues_are_never_fetched_in_user_token_mode(self):
        d = self._login(self._cfg("token", POSTERN_IMAP_VIEWER_MODE="per_account", POSTERN_IMAP_VIEWER_DOMAIN="example.com"), LABEL, USER_TOKEN)

        def done(result):
            _iface, avatar, _logout = result
            inner = object.__getattribute__(avatar, "_account")
            self.assertEqual(inner._ensure_role_folders(), {})
            self.assertEqual(inner._role_folders, {})
            self.assertEqual([p for (p, _b) in self.worker.seen if p == "/api/imap/roles"], [])

        return d.addCallback(done)


@unittest.skipUnless(HAVE_TWISTED, "twisted not installed")
class UnboundPerAccountTest(unittest.TestCase):
    def test_per_account_with_no_bound_identity_has_no_viewer_and_never_uses_the_label(self):
        cfg = _cfg(POSTERN_IMAP_VIEWER_MODE="per_account", POSTERN_IMAP_VIEWER_DOMAIN="example.com")
        for label in (LABEL, "b", "someone@example.com"):
            acct = PosternAccount(cfg, label, USER_TOKEN, identity=None)
            self.assertIsNone(acct._viewer, label)

    def test_per_account_with_a_bound_identity_views_as_that_identity(self):
        cfg = _cfg(POSTERN_IMAP_VIEWER_MODE="per_account", POSTERN_IMAP_VIEWER_DOMAIN="example.com")
        self.assertEqual(PosternAccount(cfg, LABEL, USER_TOKEN, identity=OWN)._viewer, OWN)

    def test_control_native_mode_still_derives_the_viewer_from_the_login(self):
        cfg = _cfg(
            POSTERN_IMAP_AUTH_MODE="native", POSTERN_API_TOKEN="svc", POSTERN_TRANSPORT_TOKEN="tr",
            POSTERN_IMAP_VIEWER_MODE="per_account", POSTERN_IMAP_VIEWER_DOMAIN="example.com",
        )
        self.assertEqual(PosternAccount(cfg, "alice", "svc")._viewer, "alice@example.com")


if __name__ == "__main__":
    unittest.main()
