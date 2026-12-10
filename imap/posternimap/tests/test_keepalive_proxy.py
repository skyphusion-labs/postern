"""Keepalive behind the PROXY wrapper (#1044, TM-PN1210 K1).

The #1037 keepalive set SO_KEEPALIVE through `self.transport.setTcpKeepAlive`. Behind the PROXY
wrapper the transport is the wrapper (plain stack) or a TLS memory-BIO protocol whose own
transport is the wrapper (TLS stack), and the wrapper had no such method: the AttributeError was
caught and keepalive stayed OFF on every proxied connection. A stub transport hid it.

These tests use a real loopback TCP listener, the wrapper on, a trusted peer and a real PROXY
header, and read SO_KEEPALIVE and the idle time off the ACCEPTED socket. The socket is taken from
the wrapper's own `transport` (the raw TCP transport), not through the code under test.
"""

from __future__ import annotations

import dataclasses
import socket
import tempfile
import unittest
from typing import Any

try:
    from twisted.internet import defer, reactor, task
    from twisted.internet.protocol import Factory
    from twisted.trial import unittest as trial_unittest

    HAVE_TWISTED = True
except ImportError:  # pragma: no cover
    HAVE_TWISTED = False

try:
    from twisted.internet import ssl as _twisted_ssl  # noqa: F401

    HAVE_TLS = True
except ImportError:  # pragma: no cover
    HAVE_TLS = False

from posternimap.proxyproto import OPTIONAL, ProxyProtocolConfig, parse_trusted
from posternimap.tests.test_door_native import _cfg

V1 = b"PROXY TCP4 198.51.100.7 203.0.113.1 4444 993\r\n"


def _idle_option():
    return getattr(socket, "TCP_KEEPIDLE", None) or getattr(socket, "TCP_KEEPALIVE")


class _Tap(Factory):
    """Wraps the IMAP factory: signals once the IMAP protocol has been made, and keeps it."""

    def __init__(self, inner, made):
        self._inner = inner
        self._made = made

    def buildProtocol(self, addr):
        proto = self._inner.buildProtocol(addr)
        orig = proto.connectionMade

        def cm():
            orig()
            if not self._made.called:
                self._made.callback(proto)

        proto.connectionMade = cm
        return proto


@unittest.skipUnless(HAVE_TWISTED, "Twisted not installed")
class KeepaliveBehindProxyTest(trial_unittest.TestCase):
    timeout = 20

    @defer.inlineCallbacks
    def _raw_socket(self, keepalive, tls):
        from posternimap.proxywrap import ProxyProtocolWrappingFactory
        from posternimap.server import PosternIMAPFactory

        cfg = dataclasses.replace(_cfg(), imap_tcp_keepalive_seconds=keepalive)
        made: defer.Deferred = defer.Deferred()
        inner: Any = _Tap(PosternIMAPFactory(cfg), made)
        if tls:
            from twisted.protocols.tls import TLSMemoryBIOFactory
            from posternimap.server import _build_tls_context_factory
            from posternimap.tests.test_tls import _gen_self_signed

            d = tempfile.TemporaryDirectory()
            self.addCleanup(d.cleanup)
            cert, key = _gen_self_signed(d.name)
            inner = TLSMemoryBIOFactory(_build_tls_context_factory(cert, key), False, inner)
        proxy = ProxyProtocolConfig(mode=OPTIONAL, trusted=parse_trusted("127.0.0.0/8"), timeout=5.0)
        wf = ProxyProtocolWrappingFactory(proxy, inner, reactor=reactor)
        wrappers: list = []
        build = wf.buildProtocol

        def keep(addr):
            p = build(addr)
            wrappers.append(p)
            return p

        wf.buildProtocol = keep  # type: ignore[method-assign]
        port: Any = reactor.listenTCP(0, wf, interface="127.0.0.1")  # type: ignore[arg-type]
        self.addCleanup(port.stopListening)
        client = socket.create_connection(("127.0.0.1", port.getHost().port))
        self.addCleanup(client.close)
        client.sendall(V1)
        proto = yield made
        self.addCleanup(proto.setTimeout, None)
        # The recovered peer proves the header was honored (this is the wrapped, trusted path).
        self.assertEqual(wrappers[0].getPeer().host, "198.51.100.7")
        defer.returnValue(wrappers[0].transport.getHandle())

    def _assert_on(self, sock):
        self.assertNotEqual(sock.getsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE), 0)
        self.assertEqual(sock.getsockopt(socket.IPPROTO_TCP, _idle_option()), 60)
        self.assertEqual(sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPINTVL), 15)
        self.assertEqual(sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPCNT), 4)

    @defer.inlineCallbacks
    def test_plain_stack_behind_the_wrapper_has_keepalive_on_the_socket(self):
        sock = yield self._raw_socket(60, tls=False)
        self._assert_on(sock)

    @defer.inlineCallbacks
    def test_tls_stack_behind_the_wrapper_has_keepalive_on_the_socket(self):
        if not HAVE_TLS:
            raise unittest.SkipTest("TLS extra not installed")
        sock = yield self._raw_socket(60, tls=True)
        self._assert_on(sock)

    @defer.inlineCallbacks
    def test_zero_keeps_keepalive_off_behind_the_wrapper(self):
        sock = yield self._raw_socket(0, tls=False)
        self.assertEqual(sock.getsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE), 0)

    @defer.inlineCallbacks
    def test_nodelay_reaches_the_socket_behind_the_wrapper(self):
        # TM S5: the same gap hid setTcpNoDelay.
        sock = yield self._raw_socket(60, tls=False)
        self.assertNotEqual(sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY), 0)

    def test_a_transport_that_cannot_set_keepalive_says_so(self):
        # TM S1: the swallowed AttributeError hid the defect from review. One log line now.
        from twisted.python import log
        from posternimap.server import PosternIMAPFactory

        proto = PosternIMAPFactory(_cfg()).buildProtocol(None)
        proto.transport = object()  # no setTcpKeepAlive
        seen: list = []
        log.addObserver(seen.append)
        self.addCleanup(log.removeObserver, seen.append)
        proto._enable_tcp_keepalive()
        self.assertTrue(any("could not enable TCP keepalive" in " ".join(map(str, e.get("message", ()))) for e in seen))
