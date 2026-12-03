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
from typing import Any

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


def _copy(**over):
    d: dict[str, Any] = {
        "direction": "outbound", "subject": "plan", "body": "hello all",
        "from": SENDER, "to": TO, "cc": "carol@example.org", "bcc": BCC,
        "deliveredTo": [TO, "carol@example.org", "davebcc@example.org", "frankbcc@example.org"],
    }
    d.update(over)
    return make_message("sc1", **d)


def _mailbox(login: str, mode: str = "per_account", folder: str = "INBOX", msgs=None):
    from posternimap.account import PosternAccount

    env = {"POSTERN_API_URL": "https://x", "POSTERN_IMAP_AUTH_MODE": "native", "POSTERN_API_TOKEN": "svc", "POSTERN_TRANSPORT_TOKEN": "tr"}
    if mode == "per_account":
        env.update(POSTERN_IMAP_VIEWER_MODE="per_account", POSTERN_IMAP_VIEWER_DOMAIN="example.org")
    acct = PosternAccount(Config.from_env(env), login, "tok")
    transport = FakeTransport(msgs if msgs is not None else [_copy()], expected_token="tok", page_size=50)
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

    def test_rfc822_size_equals_the_octets_served_for_the_sender_and_a_recipient(self):
        from posternimap.rfc822 import PROJECTION_VERSION

        # Seed the cached projection the way the worker does: the size of the FULL render
        # (Bcc line included). Measured from the sender's view, so the number is the real one.
        smb, _ = _mailbox("alice", folder="Sent")
        full = len(self._one(smb).open().read())
        cached = {"projectedSize": full, "projectionVersion": PROJECTION_VERSION}
        sizes = {}
        for login, folder in (("alice", "Sent"), ("conrad", "INBOX")):
            mb, _ = _mailbox(login, folder=folder, msgs=[_copy(**cached)])
            msg = self._one(mb)
            served = len(msg.open().read())
            self.assertEqual(msg.getSize(), served, login)
            sizes[login] = served
        self.assertEqual(sizes["alice"], full)
        self.assertLess(sizes["conrad"], full)  # the Bcc line is not served, so not counted

    def test_text_search_keeps_a_body_match_when_the_word_is_also_on_the_bcc_list(self):
        body_hit = _copy(**{"messageId": "sc2", "subject": "other", "body": "ping davebcc about it"})
        body_hit.pop("uid", None)
        mb, _ = _mailbox("conrad", msgs=[body_hit, _copy()])
        mb.getMessageCount()
        # sc1 matches only through its Bcc list: dropped. sc2 has the word in its body: kept.
        got = mb.search_substr("text", "davebcc", uid=False)
        self.assertEqual(len(got), 1)
        body_only = mb.search_substr("body", "davebcc", uid=False)
        self.assertEqual(got, body_only)  # TEXT = header matches (minus Bcc) + BODY

    def test_text_search_is_the_union_of_header_matches_and_body_matches(self):
        # Direction 2: a header match (Subject) that is not in the body still comes back.
        subj = _copy(**{"messageId": "sc3", "subject": "davebcc status", "body": "nothing"})
        mb, _ = _mailbox("conrad", msgs=[subj, _copy()])
        mb.getMessageCount()
        self.assertEqual(len(mb.search_substr("text", "davebcc", uid=False)), 1)
        self.assertEqual(mb.search_substr("body", "davebcc", uid=False), [])

    def test_account_wiring_sets_the_viewer_per_account_only(self):
        self.assertEqual(_mailbox("conrad")[0]._bcc_viewer, TO)
        self.assertIsNone(_mailbox("conrad", mode="estate")[0]._bcc_viewer)


if __name__ == "__main__":
    unittest.main()
