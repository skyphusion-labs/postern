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


if __name__ == "__main__":
    unittest.main()
