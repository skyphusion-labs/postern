"""Tests for env-driven Config parsing (no Twisted)."""

from __future__ import annotations

import unittest

from posternimap.config import Config, ConfigError


class ConfigTest(unittest.TestCase):
    def test_minimal_token_mode(self):
        cfg = Config.from_env({"POSTERN_API_URL": "https://postern.example/"})
        self.assertEqual(cfg.api_url, "https://postern.example")  # trailing slash stripped
        self.assertEqual(cfg.auth_mode, "token")
        self.assertEqual(cfg.listen_host, "127.0.0.1")
        self.assertEqual(cfg.listen_port, 1143)

    def test_missing_url_errors(self):
        with self.assertRaises(ConfigError):
            Config.from_env({})

    def test_bad_url_scheme_errors(self):
        with self.assertRaises(ConfigError):
            Config.from_env({"POSTERN_API_URL": "postern.example"})

    def test_fixed_mode_requires_username_and_token(self):
        with self.assertRaises(ConfigError):
            Config.from_env({"POSTERN_API_URL": "https://x", "POSTERN_IMAP_AUTH_MODE": "fixed"})

    def test_fixed_mode_ok(self):
        cfg = Config.from_env(
            {
                "POSTERN_API_URL": "https://x",
                "POSTERN_IMAP_AUTH_MODE": "fixed",
                "POSTERN_IMAP_USERNAME": "conrad",
                "POSTERN_API_TOKEN": "secret",
            }
        )
        self.assertEqual(cfg.auth_mode, "fixed")
        self.assertEqual(cfg.fixed_username, "conrad")
        self.assertEqual(cfg.fixed_token, "secret")

    def test_bad_auth_mode_errors(self):
        with self.assertRaises(ConfigError):
            Config.from_env({"POSTERN_API_URL": "https://x", "POSTERN_IMAP_AUTH_MODE": "weird"})

    def test_uidvalidity_defaults_to_one(self):
        cfg = Config.from_env({"POSTERN_API_URL": "https://x"})
        self.assertEqual(cfg.imap_uidvalidity, 1)

    def test_uidvalidity_parses_env(self):
        cfg = Config.from_env({"POSTERN_API_URL": "https://x", "POSTERN_IMAP_UIDVALIDITY": "7"})
        self.assertEqual(cfg.imap_uidvalidity, 7)

    def test_uidvalidity_rejects_zero_and_negative(self):
        for bad in ("0", "-1"):
            with self.assertRaises(ConfigError):
                Config.from_env({"POSTERN_API_URL": "https://x", "POSTERN_IMAP_UIDVALIDITY": bad})

    def test_uidvalidity_rejects_above_32bit(self):
        with self.assertRaises(ConfigError):
            Config.from_env(
                {"POSTERN_API_URL": "https://x", "POSTERN_IMAP_UIDVALIDITY": str(0x100000000)}
            )

    def test_imap_token_defaults_none(self):
        cfg = Config.from_env({"POSTERN_API_URL": "https://x"})
        self.assertIsNone(cfg.service_imap_token)

    def test_imap_token_parses_env(self):
        cfg = Config.from_env(
            {"POSTERN_API_URL": "https://x", "POSTERN_API_TOKEN_IMAP": "imap-secret", "POSTERN_IMAP_AUTH_MODE": "native", "POSTERN_API_TOKEN": "svc", "POSTERN_TRANSPORT_TOKEN": "tr",}
        )
        self.assertEqual(cfg.service_imap_token, "imap-secret")

    def test_partial_tls_errors(self):
        with self.assertRaises(ConfigError):
            Config.from_env({"POSTERN_API_URL": "https://x", "POSTERN_IMAP_TLS_CERT": "/c.pem"})

    def test_ldap_timeout_default_and_custom(self):
        cfg = Config.from_env({"POSTERN_API_URL": "https://x"})
        self.assertEqual(cfg.ldap_timeout, 10)  # shared default, matches the Go relay
        cfg = Config.from_env({"POSTERN_API_URL": "https://x", "LDAP_TIMEOUT": "25"})
        self.assertEqual(cfg.ldap_timeout, 25)

    def test_ldap_timeout_negative_rejected(self):
        with self.assertRaises(ConfigError):
            Config.from_env({"POSTERN_API_URL": "https://x", "LDAP_TIMEOUT": "-1"})

    def test_ldap_timeout_must_be_int(self):
        with self.assertRaises(ConfigError):
            Config.from_env({"POSTERN_API_URL": "https://x", "LDAP_TIMEOUT": "soon"})

    def test_throttle_defaults(self):
        cfg = Config.from_env({"POSTERN_API_URL": "https://x"})
        self.assertTrue(cfg.throttle_enabled)
        self.assertEqual(cfg.throttle_max_failures, 5)
        self.assertEqual(cfg.throttle_lockout_seconds, 60)
        self.assertEqual(cfg.throttle_max_lockout_seconds, 900)
        self.assertEqual(cfg.throttle_global_max_failures, 0)
        self.assertEqual(cfg.throttle_global_window_seconds, 60)

    def test_throttle_custom_and_disable(self):
        cfg = Config.from_env({
            "POSTERN_API_URL": "https://x",
            "AUTH_THROTTLE_ENABLED": "false",
            "AUTH_THROTTLE_MAX_FAILURES": "3",
            "AUTH_THROTTLE_LOCKOUT_SECONDS": "30",
        })
        self.assertFalse(cfg.throttle_enabled)
        self.assertEqual(cfg.throttle_max_failures, 3)
        self.assertEqual(cfg.throttle_lockout_seconds, 30)

    def test_throttle_negative_rejected(self):
        with self.assertRaises(ConfigError):
            Config.from_env({"POSTERN_API_URL": "https://x", "AUTH_THROTTLE_MAX_FAILURES": "-1"})

    def test_port_must_be_int(self):
        with self.assertRaises(ConfigError):
            Config.from_env({"POSTERN_API_URL": "https://x", "POSTERN_IMAP_PORT": "abc"})

    def test_custom_listener(self):
        cfg = Config.from_env(
            {"POSTERN_API_URL": "https://x", "POSTERN_IMAP_HOST": "0.0.0.0", "POSTERN_IMAP_PORT": "143"}
        )
        self.assertEqual(cfg.listen_host, "0.0.0.0")
        self.assertEqual(cfg.listen_port, 143)


class NativeModeConfigTest(unittest.TestCase):
    def _base(self, **over):
        e = {
            "POSTERN_API_URL": "https://postern.example",
            "POSTERN_IMAP_AUTH_MODE": "native",
            "POSTERN_API_TOKEN": "svc-token",
            "POSTERN_TRANSPORT_TOKEN": "transport-secret",
        }
        e.update(over)
        return e

    def test_native_ok_defaults_smtp_auth_url(self):
        cfg = Config.from_env(self._base())
        self.assertEqual(cfg.auth_mode, "native")
        self.assertEqual(cfg.service_token, "svc-token")
        self.assertEqual(cfg.transport_token, "transport-secret")
        # Defaults to the api_url origin + /api/smtp-auth (mirrors the relay).
        self.assertEqual(cfg.smtp_auth_url, "https://postern.example/api/smtp-auth")
        # fixed_token stays None: POSTERN_API_TOKEN is the SERVICE token here.
        self.assertIsNone(cfg.fixed_token)

    def test_native_explicit_smtp_auth_url(self):
        cfg = Config.from_env(self._base(POSTERN_SMTP_AUTH_URL="https://auth.example/api/smtp-auth"))
        self.assertEqual(cfg.smtp_auth_url, "https://auth.example/api/smtp-auth")

    def test_native_needs_transport_token(self):
        e = self._base()
        del e["POSTERN_TRANSPORT_TOKEN"]
        with self.assertRaises(ConfigError):
            Config.from_env(e)

    def test_native_needs_service_token(self):
        e = self._base()
        del e["POSTERN_API_TOKEN"]
        with self.assertRaises(ConfigError):
            Config.from_env(e)

    def test_native_bad_smtp_auth_url_scheme(self):
        with self.assertRaises(ConfigError):
            Config.from_env(self._base(POSTERN_SMTP_AUTH_URL="auth.example"))


class LdapModeConfigTest(unittest.TestCase):
    def _base(self, **over):
        e = {
            "POSTERN_API_URL": "https://x",
            "POSTERN_IMAP_AUTH_MODE": "ldap",
            "POSTERN_API_TOKEN": "svc-token",
            "LDAP_URL": "ldaps://dir.example:636",
            "LDAP_BIND_DN_TEMPLATE": "uid=%s,ou=people,dc=example,dc=com",
        }
        e.update(over)
        return e

    def test_ldap_direct_bind_ok(self):
        cfg = Config.from_env(self._base())
        self.assertEqual(cfg.auth_mode, "ldap")
        self.assertEqual(cfg.ldap_url, "ldaps://dir.example:636")
        self.assertEqual(cfg.ldap_bind_dn_template, "uid=%s,ou=people,dc=example,dc=com")
        self.assertIsNone(cfg.ldap_require_group)  # no gate by default
        self.assertEqual(cfg.ldap_group_attr, "memberOf")  # default
        self.assertEqual(cfg.service_token, "svc-token")

    def test_ldap_search_bind_is_retired(self):
        # #182: the retired search+bind vars fail LOUD at startup, never get
        # silently ignored (an operator carrying an old EnvironmentFile must know).
        for var, value in (
            ("LDAP_BIND_DN", "cn=svc,dc=example,dc=com"),
            ("LDAP_BIND_PASSWORD", "svcpw"),
            ("LDAP_SEARCH_BASE", "ou=people,dc=example,dc=com"),
            ("LDAP_SEARCH_FILTER", "(uid=%s)"),
        ):
            with self.subTest(var=var):
                with self.assertRaises(ConfigError):
                    Config.from_env(self._base(**{var: value}))

    def test_ldap_group_gate_knobs(self):
        cfg = Config.from_env(
            self._base(
                LDAP_REQUIRE_GROUP="cn=mail-users,ou=groups,dc=example,dc=com",
                LDAP_GROUP_ATTR="groupMembership",
            )
        )
        self.assertEqual(cfg.ldap_require_group, "cn=mail-users,ou=groups,dc=example,dc=com")
        self.assertEqual(cfg.ldap_group_attr, "groupMembership")

    def test_ldap_tls_knobs(self):
        cfg = Config.from_env(
            self._base(LDAP_TLS_CA="/etc/ca.pem", LDAP_TLS_SERVER_NAME="dir.internal")
        )
        self.assertEqual(cfg.ldap_tls_ca, "/etc/ca.pem")
        self.assertEqual(cfg.ldap_tls_server_name, "dir.internal")
        self.assertIsNone(cfg.ldap_tls_pin_sha256)

    def test_ldap_tls_ca_and_pin_mutually_exclusive(self):
        with self.assertRaises(ConfigError):
            Config.from_env(
                self._base(LDAP_TLS_CA="/etc/ca.pem", LDAP_TLS_PIN_SHA256="ab" * 32)
            )

    def test_ldap_tls_pin_validated_at_startup(self):
        # A malformed pin must refuse to start (it would reject every cert).
        for bad in ("not-hex", "abcd", "ab" * 31):
            with self.subTest(pin=bad):
                with self.assertRaises(ConfigError):
                    Config.from_env(self._base(LDAP_TLS_PIN_SHA256=bad))
        # The openssl fingerprint spelling (colons, upper case) is accepted.
        colons = ":".join(["AB"] * 32)
        cfg = Config.from_env(self._base(LDAP_TLS_PIN_SHA256=colons))
        self.assertEqual(cfg.ldap_tls_pin_sha256, colons)

    def test_ldap_needs_url(self):
        e = self._base()
        del e["LDAP_URL"]
        with self.assertRaises(ConfigError):
            Config.from_env(e)

    def test_ldap_requires_tls(self):
        with self.assertRaises(ConfigError):
            Config.from_env(self._base(LDAP_URL="ldap://dir.example:389"))

    def test_ldap_starttls_satisfies_tls(self):
        cfg = Config.from_env(self._base(LDAP_URL="ldap://dir.example:389", LDAP_STARTTLS="true"))
        self.assertTrue(cfg.ldap_starttls)

    def test_ldap_needs_the_bind_dn_template(self):
        # Direct-bind is the only bind mode (#182); no template = no ldap mode.
        e = self._base()
        del e["LDAP_BIND_DN_TEMPLATE"]
        with self.assertRaises(ConfigError):
            Config.from_env(e)


class SystemModeConfigTest(unittest.TestCase):
    def _base(self, **over):
        e = {
            "POSTERN_API_URL": "https://x",
            "POSTERN_IMAP_AUTH_MODE": "system",
            "POSTERN_API_TOKEN": "svc-token",
        }
        e.update(over)
        return e

    def test_system_ok_default_pam_service(self):
        cfg = Config.from_env(self._base())
        self.assertEqual(cfg.auth_mode, "system")
        self.assertEqual(cfg.pam_service, "postern")  # default
        self.assertEqual(cfg.service_token, "svc-token")

    def test_pam_alias_normalizes_to_system(self):
        cfg = Config.from_env(self._base(POSTERN_IMAP_AUTH_MODE="pam"))
        self.assertEqual(cfg.auth_mode, "system")

    def test_system_custom_pam_service(self):
        cfg = Config.from_env(self._base(AUTH_SYSTEM_PAM_SERVICE="imap"))
        self.assertEqual(cfg.pam_service, "imap")

    def test_system_needs_service_token(self):
        e = self._base()
        del e["POSTERN_API_TOKEN"]
        with self.assertRaises(ConfigError):
            Config.from_env(e)


class ProxyProtocolConfigTest(unittest.TestCase):
    """PROXY protocol env plumbing (#155): names + validation match the Go door."""

    def _cfg(self, **over):
        env = {"POSTERN_API_URL": "https://x"}
        env.update(over)
        return Config.from_env(env)

    def test_default_off(self):
        cfg = self._cfg()
        self.assertEqual(cfg.proxy_protocol.mode, "off")
        self.assertFalse(cfg.proxy_protocol.enabled())
        self.assertEqual(cfg.proxy_protocol.trusted, ())

    def test_require_needs_trusted(self):
        with self.assertRaises(ConfigError):
            self._cfg(PROXY_PROTOCOL="require")

    def test_optional_needs_trusted(self):
        with self.assertRaises(ConfigError):
            self._cfg(PROXY_PROTOCOL="optional")

    def test_require_with_trusted_ok(self):
        cfg = self._cfg(PROXY_PROTOCOL="require", PROXY_PROTOCOL_TRUSTED="192.0.2.0/24")
        self.assertEqual(cfg.proxy_protocol.mode, "require")
        self.assertTrue(cfg.proxy_protocol.enabled())
        self.assertTrue(cfg.proxy_protocol.trusts("192.0.2.3"))
        self.assertFalse(cfg.proxy_protocol.trusts("8.8.8.8"))

    def test_unknown_mode_errors(self):
        with self.assertRaises(ConfigError):
            self._cfg(PROXY_PROTOCOL="sometimes", PROXY_PROTOCOL_TRUSTED="192.0.2.0/24")

    def test_bad_cidr_errors(self):
        with self.assertRaises(ConfigError):
            self._cfg(PROXY_PROTOCOL="require", PROXY_PROTOCOL_TRUSTED="not-a-cidr")

    def test_timeout_floored_at_one_second(self):
        cfg = self._cfg(
            PROXY_PROTOCOL="require",
            PROXY_PROTOCOL_TRUSTED="192.0.2.0/24",
            PROXY_PROTOCOL_TIMEOUT_SECONDS="0",
        )
        self.assertEqual(cfg.proxy_protocol.timeout, 1.0)

    def test_timeout_custom(self):
        cfg = self._cfg(
            PROXY_PROTOCOL="optional",
            PROXY_PROTOCOL_TRUSTED="192.0.2.0/24",
            PROXY_PROTOCOL_TIMEOUT_SECONDS="8",
        )
        self.assertEqual(cfg.proxy_protocol.timeout, 8.0)

    def test_mode_is_case_insensitive(self):
        cfg = self._cfg(PROXY_PROTOCOL="REQUIRE", PROXY_PROTOCOL_TRUSTED="192.0.2.0/24")
        self.assertEqual(cfg.proxy_protocol.mode, "require")


class ApiTimeoutTest(unittest.TestCase):
    """#458: the per-call timeout, lowered on measurement and now VALIDATED."""

    def test_default_is_the_measured_five_seconds(self):
        cfg = Config.from_env({"POSTERN_API_URL": "https://x"})
        self.assertEqual(cfg.api_timeout, 5.0)

    def test_env_overrides(self):
        cfg = Config.from_env({"POSTERN_API_URL": "https://x", "POSTERN_API_TIMEOUT": "2.5"})
        self.assertEqual(cfg.api_timeout, 2.5)

    def test_zero_or_negative_is_refused(self):
        # A timeout of 0 makes every socket non-blocking, so the door would fail every
        # call instantly while looking correctly configured. It used to be accepted.
        for bad in ("0", "-1", "-0.5"):
            with self.assertRaises(ConfigError):
                Config.from_env({"POSTERN_API_URL": "https://x", "POSTERN_API_TIMEOUT": bad})

    def test_non_numeric_is_refused(self):
        with self.assertRaises(ConfigError):
            Config.from_env({"POSTERN_API_URL": "https://x", "POSTERN_API_TIMEOUT": "soon"})


class BreakerConfigTest(unittest.TestCase):
    """#458 circuit-breaker knobs."""

    def test_defaults(self):
        cfg = Config.from_env({"POSTERN_API_URL": "https://x"})
        self.assertTrue(cfg.breaker_enabled)
        self.assertEqual(cfg.breaker_threshold, 5)
        self.assertEqual(cfg.breaker_cooldown, 30.0)

    def test_env_overrides(self):
        cfg = Config.from_env(
            {
                "POSTERN_API_URL": "https://x",
                "POSTERN_API_BREAKER_ENABLED": "false",
                "POSTERN_API_BREAKER_THRESHOLD": "9",
                "POSTERN_API_BREAKER_COOLDOWN_SECONDS": "45",
            }
        )
        self.assertFalse(cfg.breaker_enabled)
        self.assertEqual(cfg.breaker_threshold, 9)
        self.assertEqual(cfg.breaker_cooldown, 45.0)

    def test_negative_values_are_refused(self):
        for name, bad in (
            ("POSTERN_API_BREAKER_THRESHOLD", "-1"),
            ("POSTERN_API_BREAKER_COOLDOWN_SECONDS", "-1"),
        ):
            with self.assertRaises(ConfigError):
                Config.from_env({"POSTERN_API_URL": "https://x", name: bad})

    def test_zero_threshold_is_accepted_as_the_off_switch(self):
        cfg = Config.from_env(
            {"POSTERN_API_URL": "https://x", "POSTERN_API_BREAKER_THRESHOLD": "0"}
        )
        self.assertEqual(cfg.breaker_threshold, 0)


class PoolLogConfigTest(unittest.TestCase):
    """#458 pool-saturation log rate."""

    def test_default_and_override(self):
        cfg = Config.from_env({"POSTERN_API_URL": "https://x"})
        self.assertEqual(cfg.pool_log_seconds, 60.0)
        cfg = Config.from_env(
            {"POSTERN_API_URL": "https://x", "POSTERN_IMAP_POOL_LOG_SECONDS": "10"}
        )
        self.assertEqual(cfg.pool_log_seconds, 10.0)

    def test_negative_is_refused(self):
        with self.assertRaises(ConfigError):
            Config.from_env(
                {"POSTERN_API_URL": "https://x", "POSTERN_IMAP_POOL_LOG_SECONDS": "-1"}
            )


if __name__ == "__main__":
    unittest.main()
