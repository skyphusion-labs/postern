"""The login refusal the IMAP door answers as `NO [LIMIT]` (RFC 5530, #1037).

Its own module so auth.py stays free of a Twisted import at load time (the pure layers test
without Twisted); build_portal and the server import it lazily.
"""

from __future__ import annotations

from twisted.cred.error import UnauthorizedLogin


class LoginLimited(UnauthorizedLogin):
    """The password was right but the account holds its maximum number of live connections."""
