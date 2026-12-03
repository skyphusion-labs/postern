# One password for webmail and IMAP, and personal API tokens (#1008)

A person has ONE password. It signs in to webmail and to the IMAP door. A signed-in person can
also mint personal API tokens for scripts and agents. This page is the operator and user guide.
The contract tables live in [AUTH-CONTRACT.md](AUTH-CONTRACT.md); this page says how to run it.

## The three credentials a person holds

| credential | prefix | made by | lives | can do |
|---|---|---|---|---|
| webmail session | cookie | sign in | sliding, 24 h absolute | everything webmail does; the only credential that can manage tokens or change the password |
| door credential | `psd_` | the IMAP door, at login | 30 min idle, 24 h absolute | read, send, delete, organize on the person's OWN mailbox |
| personal API token | `pst_` | the person, in webmail | 90 days by default, 365 at most | the caps chosen at mint, from read, send, delete, organize; default read and send |

None of them can reach `imap` or `admin` routes, ever, and none can read another person's mail.
A personal token honours the human-only thread marks (#853) the way an agent does; the cookie and
the door credential do not (a person reads their own mail).

## Run the IMAP door in native mode with the door slot (recommended)

Set `POSTERN_API_TOKEN_DOOR` on the Worker (`wrangler secret put POSTERN_API_TOKEN_DOOR`) and on
the door, set `POSTERN_IMAP_AUTH_MODE=native` and the same value as `POSTERN_API_TOKEN_DOOR`.

**Why this is the recommended native setup.**
- The door holds ONE secret, and that secret can reach no mail: the slot is valid only for
  `POST /api/door/login`. The older native setup holds a read-scoped service token, an
  imap-scoped token, a delete token and the transport token, and every one of them can read or
  change mail for any account.
- The Worker, not the door, decides who the user is. The IMAP username is a label. Nothing the
  client types can make the door act for another address.
- The login is the webmail login: the same throttle, the same lockout, the same password check.
  A password change, a disable, a delete or a From change ends the IMAP connection too.
- Drafts and APPEND need no asserted identity, so the `/api/imap/*` seam is not used.

**Legacy native keeps working.** Without the slot, native mode is unchanged: it needs
`POSTERN_API_TOKEN` and `POSTERN_TRANSPORT_TOKEN` as before. It is not removed. It is the weaker
setup, and a door that holds those secrets is worth more to an attacker than one that holds the slot.

### Switching an existing native door

Do it in one change, because the door refuses to start with both:
1. Set `POSTERN_API_TOKEN_DOOR` on the Worker. Redeploy is not needed (secrets are read live).
2. On the door, set `POSTERN_API_TOKEN_DOOR`, and UNSET `POSTERN_API_TOKEN`,
   `POSTERN_API_TOKEN_IMAP`, `POSTERN_API_TOKEN_DELETE` and `POSTERN_TRANSPORT_TOKEN`.
3. Restart the door. Open IMAP clients reconnect and sign in again with their one password.
4. Once nothing else uses them, revoke the old service tokens at the Worker.

To roll back, restore the four secrets and unset the slot.

## Upgrade notes (breaking changes)

- **`token` and `fixed` door modes refuse a door-held service token.** Setting
  `POSTERN_API_TOKEN_IMAP` or `POSTERN_API_TOKEN_DELETE` in those modes is now a startup error.
  In those modes the door acts with the presenting user's own token and never pairs it with a
  door-held one. Unset them. They stay valid in legacy native, ldap and system modes.
- **`token` and `fixed` modes take the identity from the Worker** (`/api/whoami` for the presented
  token), never from the IMAP username. A token with no bound identity (a static estate token)
  gets no Drafts or APPEND unless `POSTERN_IMAP_TOKEN_IDENTITY` names one address.
- **Role queues** in `token` / `fixed` mode come from a personal token's own whoami; a static
  token gets none.
- `POSTERN_API_TOKEN_DOOR` is a new slot. Unset, door login answers 401 to everyone.
- A password change leaves personal tokens live, by design. The change-password response carries
  `tokensLive`; use "revoke all" in webmail, or `POST /api/admin/revoke-tokens/{username}` as the
  operator, if the change was a response to a leak.

## Limits

- 10 live personal tokens per person. 20 live door credentials per person: the 21st login
  revokes the oldest, so a user with more than 20 open IMAP connections across devices sees the
  oldest drop and reconnect.
- A holder of the door slot can test passwords (5 per account per lock cycle), lock any account
  out of webmail and IMAP, and choose the client address the per-address throttle sees. It cannot
  read mail. Rotate it with `wrangler secret put POSTERN_API_TOKEN_DOOR`, then restart the door.
- Disabling an account is read live, not a revoke: when the account is enabled again, its unexpired personal tokens work again. Use `POST /api/admin/revoke-tokens/{username}` to end them.
- `WEBMAIL_AUTH_BACKEND` other than `native` turns this off: no door login, no personal tokens.
- `ldap` and `system` door modes are unchanged; only the native login is bound at the Worker.

## Revocation

| event | webmail session | door credential, open IMAP connection | personal token |
|---|---|---|---|
| revoke one token | n/a | n/a | dead on its next request |
| disable or delete the account | ended | ended; BYE on the next command or poll | dead |
| password change or operator reset | the others ended | ended; BYE | still live |
| From change | ended | ended; BYE | reads the NEW mailbox on its next request |
| connection closes | n/a | credential revoked | n/a |
