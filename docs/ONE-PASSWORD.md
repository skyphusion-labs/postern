# One password for webmail and IMAP, personal API tokens (#1008) and app passwords (#1052)

A person has ONE password. It signs in to webmail and to the IMAP door. A signed-in person can
also mint personal API tokens for scripts and agents, and app passwords for mail clients. This page is the operator and user guide.
The contract tables live in [AUTH-CONTRACT.md](AUTH-CONTRACT.md) (the door slot and the door
credential) and [CONTRACT.md](CONTRACT.md) (the token routes); this page says how to run it.

## The four credentials a person holds

| credential | prefix | made by | lives | can do |
|---|---|---|---|---|
| webmail session | cookie | sign in | 30 min idle and 12 h absolute by default (both are settings) | everything webmail does; the only credential that can manage tokens or change the password |
| door credential | `psd_` | the IMAP door, at login | 30 min idle, 24 h absolute | read, send, delete, organize on the person's OWN mailbox and the role queues the person belongs to |
| personal API token | `pst_` | the person, through the API | 90 days by default, 365 at most | the caps chosen at mint, from read, send, delete, organize; default read and send |
| app password | `psa_` | the person, in webmail Settings | until revoked | sign in at the IMAP door and the SMTP door, for the protocols chosen at mint; nothing else |

There is no webmail page for tokens yet (app passwords have one, below). Tokens are managed through the API (`/api/tokens`: list,
mint, rotate, revoke, revoke all), which needs the webmail session cookie and its CSRF token.

None of them can reach `imap` or `admin` routes, ever, and none can read another person's mail
(a person's own mailbox and the role queues they belong to are the only mail they reach).
A personal token honours the human-only thread marks (#853) the way an agent does; the cookie and
the door credential do not (a person reads their own mail).

## App passwords for mail clients (#1052)

Give each phone or mail program its own app password, so none of them holds your main password.
Lose a phone: revoke its app password. The other clients keep working.

**Mint one.** Sign in to webmail, open Settings, App passwords. Give it a label (1 to 64
characters, no control characters), choose IMAP, SMTP or both (both by default), and type your
main password again. The value (`psa_` and 32 characters) is shown ONCE. Only its sha256 is
stored. Put it in the mail client as the password. The username is your usual one. You can
hold 10 live app passwords.

**What an app password can do.** Sign in at the IMAP door and the SMTP door, and only for the
protocols named on it. It cannot sign in to webmail, it is not a Bearer token for the API, and it
cannot mint or change anything. The API routes for it (`/api/app-passwords`) need the webmail
session cookie and its CSRF token; a token is refused there.

**Throttle.** App password attempts have their own throttle key, separate from the main password.
A lock from wrong main-password guesses does not stop your clients. A wrong app password does not
lock your main password. A good app password never clears the main-password failure count.
This holds for the Worker lock only. See the throttle limits below.

**Revoke.** Settings, App passwords, Remove (one app password at a time); or the API
(`DELETE /api/app-passwords/{id}`, `DELETE /api/app-passwords`). The operator lever is
`POST /api/admin/revoke-app-passwords/{username}`. A revoke also ends the IMAP door credentials
made from that app password. Every mint and revoke is audited.

**The main password still works** on IMAP and SMTP. Nothing turns it off yet.

### Limits of app passwords (read these)

- **An IMAP-only app password still gives the door a full-cap door credential.** The door
  credential made from an app password has the same caps as any door credential: read, send,
  delete, organize (`NATIVE_SESSION_CAPS`, `inbound/src/doorlogin.ts`). The `protocols` field
  limits WHICH DOORS accept the value, not what the door credential can do. The client never
  holds the door credential; the IMAP door holds it. Treat the app password as a key to your
  mailbox through IMAP, send included, if the door host were taken.
- **An app password stays live after a password change or an operator reset.** It is not tied to
  the password value. It also survives a disable and enable of the account (a disabled account
  is refused while disabled). If a change was a response to a leak, revoke the app passwords
  by hand (Remove each one in Settings, or `DELETE /api/app-passwords` with the session to revoke
  all, or `POST /api/admin/revoke-app-passwords/{username}` as the operator). The webmail page
  has no "remove all" button.
- **A revoke stops the NEXT SMTP AUTH, not an open SMTP session.** A client that already signed
  in to the relay keeps sending until that connection ends. Open IMAP connections end at the
  next door credential check (see "How fast an open IMAP connection ends" below).
- **`protocol` is a claim, not a proof.** The relay and the IMAP door both hold the transport
  token. The Worker cannot tell which one calls `/api/smtp-auth`, so the `protocol` field there
  (`imap` or `smtp`) is a claim from trusted infrastructure. A holder of the transport token
  can claim either. The field is for honest doors; it is not a defense against a stolen
  transport token. The Worker fails closed: with `protocol` absent or unknown, no app
  password is accepted. At `/api/door/login` the protocol is always `imap`.
- **The door and relay locks use ONE account key (#1058).** The throttle above is true for the
  Worker lock only. The IMAP door (`imap/posternimap/auth.py`, about lines 650 to 681) and the
  relay (`relay/submission.go`, about lines 118 to 140) each keep an in-memory lock on one
  account key. Five wrong passwords of any kind at a door lock that account at that door, and
  app password sign-ins are refused there too until the lock ends.
- **Anyone can lock the app password key.** Five wrong `psa_` values for a username lock that
  username's app password key at the Worker. The operator password reset clears the main-password
  key only, not the app password key (#1059).
- **A main password that starts with `psa_` cannot sign in at the doors (#1060).** The prefix alone
  routes the value to the app password check (`isAppPasswordValue`, `inbound/src/apppasswords.ts`;
  used at `inbound/src/api.ts` for `/api/smtp-auth` and `inbound/src/doorlogin.ts` for
  `/api/door/login`). It is never tried as a main password, and it counts against the app password
  throttle key. Webmail sign-in is not affected. Choose a main password that does not start with `psa_`.
  No check blocks you from setting one.

## Run the IMAP door in native mode with the door slot (recommended)

Set `POSTERN_API_TOKEN_DOOR` on the Worker (`wrangler secret put POSTERN_API_TOKEN_DOOR`) and on
the door, set `POSTERN_IMAP_AUTH_MODE=native` and the same value as `POSTERN_API_TOKEN_DOOR`
(or `POSTERN_API_TOKEN_DOOR_FILE`, which the image entrypoint loads).

**Why this is the recommended native setup.**
- The door holds ONE secret, and that secret can reach no mail: the slot is valid only for
  `POST /api/door/login`. The older native setup holds a read-scoped service token, an
  imap-scoped token, a delete token and the transport token. The first three can read or change
  mail for any account; the transport token can test passwords and inject mail, but not read it.
- The Worker, not the door, decides who the user is. The IMAP username is a label. Nothing the
  client types can make the door act for another address.
- The login is the webmail login: the same throttle, the same lockout, the same password check.
  A password change, a disable, a delete or a From change ends the IMAP connection too (see the
  limits below for how fast, and when it does not).
- Drafts and APPEND need no asserted identity, so the `/api/imap/*` seam is not used.

**What the slot does NOT do: the door host is still a high-value target.** The slot removes
STANDING access to the whole estate. It does not make the door host a low-value target. The door
ends TLS, so it sees every password at login, every live door credential, and all the mail its
users read. A person who controls the door process can collect the passwords and read and change
the mail of every user who signs in while they hold it. Decide how much you trust the door host on
that basis, not on the fact that its one secret reaches no mail.

**Legacy native keeps working.** Without the slot, native mode is unchanged: it needs
`POSTERN_API_TOKEN` and `POSTERN_TRANSPORT_TOKEN` as before. It is not removed. It is the weaker
setup, and a door that holds those secrets is worth more to an attacker than one that holds the slot.

### Switching an existing native door

Do it in one change, because the door refuses to start with both:
1. Set `POSTERN_API_TOKEN_DOOR` on the Worker. Redeploy is not needed (secrets are read live).
2. On the door, set `POSTERN_API_TOKEN_DOOR` (or `POSTERN_API_TOKEN_DOOR_FILE`), and UNSET
   `POSTERN_API_TOKEN`, `POSTERN_API_TOKEN_IMAP`, `POSTERN_API_TOKEN_DELETE` and
   `POSTERN_TRANSPORT_TOKEN` (and their `_FILE` forms).
3. Restart the door. The startup line says `native_login=door`; if it says `service-token`, the
   slot did not load. Open IMAP clients reconnect and sign in again with their one password.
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
  `tokensLive`; use "revoke all" (`DELETE /api/tokens`, with the session), or
  `POST /api/admin/revoke-tokens/{username}` as the operator, if the change was a response to a leak.

## Limits

- 10 live personal tokens per person. 10 live app passwords per person. 20 live door credentials per person, **across all
  devices** (#1037). At 20, a new login evicts only a credential idle for more than 5 minutes.
  When all 20 are in use the login is refused (`NO [LIMIT]` on IMAP, `E_DOOR_LIMIT` at the
  Worker) and no open connection is touched. To free slots, close a client; if the connections are
  not yours, change your password, which ends every door credential at once. At most one
  `door.login` `refused` audit row per person per 10 minutes is written, and at most 60
  successful door logins per person per minute are accepted. The 61st answers `429` with the code
  `E_LOGIN_LIMIT`, only after the password verified (a wrong password still gets `200 {ok:false}`).
  The door answers it like the connection limit (`NO [LIMIT]`, after the same delay) and does not
  count it toward its own lockout. Any other `429` (the sign-in throttle, `E_RATE_LIMITED`) is still
  a failed login at the door. A silent connection is closed after
  30 minutes (`POSTERN_IMAP_IDLE_TIMEOUT_SECONDS`) and a vanished client is dropped by TCP
  keepalive, so a dead client frees its slot (keepalive is also on behind the PROXY wrapper, #1044; **limit:** behind an L4 load balancer the door's TCP peer is the balancer, so keepalive proves the door-to-balancer hop only, and a vanished client frees its slot only when the balancer closes its side; the 1800 s idle timer is the bound that does not depend on the balancer). A door credential also ends by itself after 30 minutes idle or 24
  hours, so every IMAP connection signs in again at least once a day.
- A holder of the door slot can test passwords (5 per account per lock cycle by default,
  `WEBMAIL_AUTH_MAX_FAILURES`), lock any account out of webmail and IMAP, and choose the client
  address the per-address throttle sees. It cannot read mail. Rotate it with
  `wrangler secret put POSTERN_API_TOKEN_DOOR`, then restart the door.
- Disabling an account is read live, not a revoke: when the account is enabled again, its unexpired personal tokens work again. Use `POST /api/admin/revoke-tokens/{username}` to end them.
- `WEBMAIL_AUTH_BACKEND` other than `native` turns this off: no door login, no personal tokens.
- **How fast an open IMAP connection ends, and when it does not.**
  - The BYE comes at the next check, not at once. The door asks the Worker about the credential
    on its own timer, started at login (`POSTERN_IMAP_CREDENTIAL_CHECK_SECONDS`, 30 by default,
    independent of the mail poll), and on every NOOP, whatever folder is selected or none. A client
    idling anywhere hears it within one interval. With the timer set to `0` a silent connection
    ends at its next command or NOOP and is served nothing before that.
  - While the door cannot reach the Worker it gets no 401, but three checks in a row that get no
    answer close the connection, so a Worker outage ends open connections within three intervals.
    Until then a revoked session can still read what the door already holds in memory.
  - The revoke when a connection closes is best effort. A missed one leaves the credential valid
    until its 30 minute idle limit.
  - Legacy native, `ldap` and `system` modes have none of this. "Unchanged" means an open IMAP
    connection in those modes is NOT ended by a password change, a disable or a delete; it lives
    until the client disconnects or the idle timeout. Only the native login with the door slot is
    bound at the Worker.

## Revocation

| event | webmail session | door credential, open IMAP connection | personal token |
|---|---|---|---|
| revoke one token | n/a | n/a | dead on its next request |
| revoke all tokens | n/a | n/a | dead |
| disable or delete the account | ended | ended; BYE on the next command or poll | dead |
| password change or operator reset | the others ended | ended; BYE | still live |
| From change | ended | ended; BYE | reads the NEW mailbox on its next request |
| connection closes | n/a | credential revoked (best effort) | n/a |
| 30 min idle or 24 h | per the session settings | credential expires; sign in again | n/a |

App passwords are not in this table's columns. In short: a revoke of an app password (one or
all, by the person or the operator) ends its door credentials like a door credential revoke, and
stops its next SMTP AUTH. A password change, an operator reset and a From change do NOT revoke
app passwords (a disabled or deleted account is refused at sign-in, because the check reads the live
account).
