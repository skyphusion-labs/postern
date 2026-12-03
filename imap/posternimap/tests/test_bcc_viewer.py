"""A viewer-scoped door shows a sent copy's Bcc list only to its sender.

A same-domain send is stored once, as an outbound row, and every delivered recipient reads
that row as their own copy. The door reads with its own service token, so the worker sees an
estate reader and returns the Bcc list; the door is the one place that knows which login is
asking. What it can know: the derived viewer address in per_account mode. What it cannot
know: who a login is in estate mode (one shared token, no viewer), where the operator sees
rows as stored, as before.
"""

from __future__ import annotations

import unittest

from posternimap.client import PosternClient
from posternimap.config import Config
from posternimap.tests.fakes import FakeTransport, make_message

try:
    from twisted.mail import imap4  # noqa: F401

    HAVE_TWISTED = True
except ImportError:
    HAVE_TWISTED = False

SENDER = "alice@example.org"
TO = "conrad@example.org"
BCC = "davebcc@example.org, frankbcc@example.org"


def _copy():
    return make_message(
        "sc1",
        direction="outbound",
        subject="plan",
        body="hello all",
        **{"from": SENDER, "to": TO, "cc": "carol@example.org", "bcc": BCC,
           "deliveredTo": [TO, "carol@example.org", "davebcc@example.org", "frankbcc@example.org"]},
    )


def _mailbox(login: str, mode: str = "per_account", folder: str = "INBOX"):
    from posternimap.account import PosternAccount

    env = {"POSTERN_API_URL": "https://x"}
    if mode == "per_account":
        env.update(POSTERN_IMAP_VIEWER_MODE="per_account", POSTERN_IMAP_VIEWER_DOMAIN="example.org")
    acct = PosternAccount(Config.from_env(env), login, "tok")
    transport = FakeTransport([_copy()], expected_token="tok", page_size=50)
    acct._client = lambda: PosternClient("https://x", "tok", transport=transport)  # type: ignore[method-assign]
    return acct.select(folder), acct


def _wire(msg) -> str:
    return msg.open().read().decode("utf-8", "replace")


@unittest.skipUnless(HAVE_TWISTED, "Twisted not installed")
class BccViewerTest(unittest.TestCase):
    def _one(self, mb):
        from twisted.mail.imap4 import MessageSet

        (_, msg), = list(mb.fetch(MessageSet(1, 1), uid=False))
        return msg

    def test_control_the_sender_sees_the_bcc_list(self):
        mb, _ = _mailbox("alice", folder="Sent")
        wire = _wire(self._one(mb))
        self.assertIn("davebcc@example.org", wire)
        self.assertIn("Bcc:", wire)

    def test_control_estate_mode_shows_the_row_as_stored(self):
        mb, _ = _mailbox("conrad", mode="estate", folder="All")
        self.assertIsNone(mb._bcc_viewer)
        self.assertIn("Bcc:", _wire(self._one(mb)))

    def test_a_recipient_gets_no_bcc_header_in_the_full_message(self):
        mb, _ = _mailbox("conrad")
        wire = _wire(self._one(mb))
        self.assertNotIn("Bcc:", wire)
        self.assertNotIn("davebcc", wire)
        self.assertNotIn("frankbcc", wire)
        self.assertIn("Cc: carol@example.org", wire)  # To/Cc stay

    def test_a_recipient_gets_no_bcc_in_header_fetches_or_envelope(self):
        from twisted.mail.imap4 import getEnvelope

        mb, _ = _mailbox("conrad")
        msg = self._one(mb)
        self.assertNotIn("bcc", {k.lower() for k in msg.getHeaders(False, "bcc")})
        self.assertIsNone(getEnvelope(msg)[7])  # ENVELOPE bcc NIL
        self.assertNotIn("bcc", {k.lower() for k in self._one(_mailbox("conrad")[0]).getHeaders(True)})

    def test_a_recipient_text_search_on_a_bcc_only_string_gets_no_hit(self):
        mb, _ = _mailbox("conrad")
        mb.getMessageCount()
        for probe in ("davebcc", "frankbcc@exa", "dave"):
            self.assertEqual(mb.search_substr("text", probe, uid=True), [], probe)

    def test_control_text_search_on_a_shared_string_still_hits_and_the_sender_can_probe_bcc(self):
        mb, _ = _mailbox("conrad")
        mb.getMessageCount()
        self.assertNotEqual(mb.search_substr("text", "hello", uid=True), [])
        smb, _ = _mailbox("alice", folder="Sent")
        smb.getMessageCount()
        self.assertNotEqual(smb.search_substr("text", "davebcc", uid=True), [])

    def test_account_wiring_sets_the_viewer_per_account_only(self):
        self.assertEqual(_mailbox("conrad")[0]._bcc_viewer, TO)
        self.assertIsNone(_mailbox("conrad", mode="estate")[0]._bcc_viewer)


if __name__ == "__main__":
    unittest.main()
