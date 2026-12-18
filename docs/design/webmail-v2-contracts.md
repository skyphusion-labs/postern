# Webmail v2: account/session, durable state, and IMAP consistency contracts

Status: **design of record for epic #338, phase 1**. Design only; ZERO implementation
ships in this PR. This document is the contract the phase 2-6 implementation PRs read
from, so a binding, a column, or a UID rule never gets invented per-component. It is
reproducible from the doc alone (ICD discipline). Field names map to the code they will
touch (`inbound/src/api.ts`, `inbound/src/store.ts`, `inbound/schema.sql`,
`imap/posternimap/`) so the implementation diff stays traceable.

> **Written 2026-07.** An earlier draft named a retired operator estate. Those names
> are not in the contracts below. The contracts (columns, UID rules, bindings, the
> verifier seam) do not depend on a particular host.

It inherits the Fable product-gap review (`docs/reviews/fable-product-gap-review-2026-07-17.md`,
PR #340) and closes the finding class it names: D5/D6 (APPEND silent discard + Trash
hard-delete masquerading as recovery), D10 (seen-state divergence between doors), C4
(no delete scope), C2 (no idempotency), D7 (Trash staging keyed on free-text username).

Read first: `docs/CONTRACT.md` (the store + API), `docs/AUTH-CONTRACT.md` (the auth
seams), `docs/SEND-IDENTITIES.md` (per-identity send). This document EXTENDS them; where
it and they disagree on a v2 surface, this wins; on everything else they remain
authoritative.

## 0. Principles this design does not violate

Carried verbatim from the epic and the house rules, so every proposal below is checked
against them:

1. **One store, one account contract.** Webmail is a client of the one mailbox API,
   never a second store; the account model reuses the EXISTING auth seams and does NOT
   stand up a second identity store.
2. **Server is authoritative.** The bound From, the folder placement, the delete, the
   HTML sanitization all resolve server-side; the browser is never trusted.
3. **Additive migrations.** Every schema change flows through the #112 deploy gate as
   `CREATE TABLE` / `ALTER ... ADD COLUMN` only, auto-applies, no backfill UPDATE, no
   supervised window. Old rows render exactly as today.
4. **RFC 3501 is the source of truth.** The IMAP projection stays conformant; UID
   never-reuse and UIDVALIDITY discipline are non-negotiable.
5. **Vanilla stays.** This is a contract/schema document; it crosses no framework
   threshold. If phase 2-6 produces evidence the vanilla-JS/no-build-step default must
   change, that is a separate escalation to the lead, not a decision made here.
6. **Minimal deps, no secrets in tracked files, no tokens in URLs, no unsafe render.**

---

## 1. Account and session contract

### 1.1 The problem, and the one-store constraint

Today a hosted webmail user pastes an API origin, a `read` token, and an optional `send`
token into a gate; the tokens live in `sessionStorage` and ride as `Authorization:
Bearer` (`webmail/COMPOSE.md` section 1). That is a fine OPERATOR path and it is
preserved (section 1.7). It is not an acceptable NORMAL-USER path: a long-lived bearer
token in JS is exfiltratable by any XSS that ever lands, and webmail renders untrusted
HTML email, which is the single richest XSS surface in the product (epic security
requirements).

The constraint that shapes everything: **do not build a second identity store.** Postern
already has account identity in three places, and the session contract must derive from
them, not duplicate them:

| Existing seam | Where | What it proves |
|---|---|---|
| `smtp_credentials` (native backend) | worker D1, `POST /api/smtp-auth` (PBKDF2) | a local account username + secret -> a bound `from` address |
| directory (ldap / system-PAM backends) | the relay + IMAP door processes | a directory login -> a bound identity, gated on `mail-users` |
| per-identity send registry (#28) | worker secret `POSTERN_SEND_IDENTITIES` | a send token -> an authoritative bound From |

### 1.2 The model: a session is a short-lived, derived capability, not a new identity

A webmail session is **exactly a per-identity capability grant with a short lifetime, an
HttpOnly custody, and instant revocation.** It carries the SAME two things the existing
authorization model already resolves for a Bearer token:

- a **scope set** (the existing `read` / `send` / `delete` vocabulary, section 4), and
- a **bound identity** (the authoritative From, exactly as a registry token binds it).

This is the reconciliation: the worker already has `resolveToken` (`inbound/src/api.ts`)
that maps a presented Bearer to `{ scope, identity }` (static tokens -> scope, no
identity; registry tokens -> `send` + bound identity). **A session cookie resolves
through the SAME function to the SAME `{ scope, identity }` shape.** Downstream code
(`/api/send` From-binding, the scope gate) does not learn a new concept; a session is
just a third way to arrive at `{ scope, identity }`, alongside static tokens and the
registry. No parallel authorization path, no second store.

### 1.3 Credential verification: pluggable, mirrors the doors

A session is minted by verifying a credential. The verifier mirrors the door
`AUTH_BACKEND` selector so the account model is ONE model across webmail / IMAP / SMTP:

| `WEBMAIL_AUTH_BACKEND` | verifies against | phase |
|---|---|---|
| `off` | no session endpoint; BYO-token only (self-host operator posture) | always available |
| `native` (explicit opt-in; 1.10.6) | `smtp_credentials` (the same PBKDF2 the relay `POST /api/smtp-auth` uses) | **phase 2** |
| `ldap` / `system` | the directory, via a verifier the operator runs beside the Worker | **phase 2+ (gated, see 1.9)** |

`native` is the fresh-clone RECOMMENDED backend and the one this phase specifies end
to end: the SAME username+secret a user configures for SMTP submission (native mode)
logs into webmail. One credential, all doors, no new store; `smtp_credentials` becomes
the local **account** table for the native backend, its role widened, schema not forked.

**Default is `off`, not `native` (amended in implementation, #351).** The contract
first specified `native` as the default, but this repo auto-deploys to a live shared
store with real `smtp_credentials` rows on every merge to main; a `native` default
would silently convert every existing submission password into a full webmail session
the moment #351 deploys, a surprise-on-deploy we do not ship. So an UNSET
`WEBMAIL_AUTH_BACKEND` resolves to `off` (zero change to an existing deployment on
merge), and an operator turns sessions on with an explicit `WEBMAIL_AUTH_BACKEND=native`
after provisioning accounts (documented in DEPLOY). `ldap`/`system` are treated as
`off` until the D-AUTH-2 phase lands.

**Reaffirmed by 1.10.6 (#789, #791, decision D-AUTH-3).** Unset or empty stays `off`
whatever `smtp_credentials` holds; an upgrade never turns sign-in on. A new install gets
sign-in because its installer WRITES `WEBMAIL_AUTH_BACKEND = "native"`.

The `ldap`/`system` webmail login on a directory-backed deployment is designed here but
**gated to a later phase** because a Cloudflare Worker cannot bind the directory itself
(section 1.9); until then, directory deployments use BYO-token webmail, which works today.
This limitation is stated, never silently papered over.

### 1.4 Custody decision: HttpOnly same-origin session cookie (hosted) vs bearer-in-JS (BYO)

**Decision: the hosted path uses an HttpOnly, Secure, SameSite, same-origin session
cookie holding an opaque server-side session id. Bearer-in-JS is retained ONLY for the
BYO-token operator path.** Rationale:

- The dominant threat is token exfiltration via XSS through rendered HTML email. An
  HttpOnly cookie is unreadable by JS, so an XSS that lands cannot steal the session
  credential; a `sessionStorage` bearer can be read and posted out in one line.
- The cost of the cookie is CSRF exposure, which is a SOLVED problem (section 1.6):
  SameSite + a required custom header + a synchronizer token. XSS token theft against a
  JS-held bearer is not comparably containable.
- The opaque id is a handle to server-side state, so **revocation is instant** (delete
  the row), which the epic requires (sign out, revocation). A self-contained JWT would
  trade that away.

The cookie name is `__Host-postern_session` (the `__Host-` prefix forces `Secure`,
`Path=/`, no `Domain`, so it cannot be scoped up to a parent domain or set over plaintext).

### 1.5 The session endpoints

New routes on the inbound worker (`inbound/src/api.ts`). All are same-origin only; the
session cookie is never honored cross-origin (CORS never reflects credentials for these).

| Method | Route | Purpose |
|---|---|---|
| POST | `/api/session` | sign in: `{ username, password }` -> mint session, `Set-Cookie`, return identity + caps + CSRF token |
| GET | `/api/session` | whoami / restore: current `{ identity, capabilities, expiresAt }` or `401` |
| DELETE | `/api/session` | sign out: revoke this session, clear the cookie |
| POST | `/api/session/refresh` | optional explicit extend; sliding refresh also happens on any authed request (1.5.3) |

#### 1.5.1 `POST /api/session`

An unauthenticated `GET /api/session` returns `401` with `{ "ok": false,
"authBackend": "native" | "off" }` so a client can distinguish sessions-disabled
(`off` -> show the BYO-token gate) from simply-logged-out (`native` -> show the sign-in
form). This is the only unauthed discovery echo; it leaks no identity.

```
POST /api/session          (same-origin; no Authorization header)
  { "username": "conrad", "password": "..." }

200 Set-Cookie: __Host-postern_session=<opaque-32-byte-base64url>;
                HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=<idle-window>
    Set-Cookie: __Host-postern_csrf=<per-session synchronizer token>;
                Secure; SameSite=Lax; Path=/; Max-Age=<idle-window>   (NOT HttpOnly: JS reads it)
  {
    "identity":     { "from": "conrad@skyphusion.org", "displayName": "Conrad" },
    "capabilities": ["read", "send", "delete"],
    "expiresAt":    "2026-07-18T12:00:00Z",
    "csrfToken":    "<per-session synchronizer token>"
  }

401  { "ok": false, "error": "E_AUTH_FAILED" }
403  { "ok": false, "error": "E_CROSS_ORIGIN" }        (cross-site mint; #409)
413  { "ok": false, "error": "E_PAYLOAD_TOO_LARGE" }   (body over 4 KiB; #409)
429  { "ok": false, "error": "E_RATE_LIMITED", "retryAfter": <seconds> }
     Retry-After: <seconds>                            (lockout; #409)
503  { "ok": false, "error": "E_AUTH_UNAVAILABLE" }    (throttle store unreadable; #409)
500  { "ok": false, "error": "E_INTERNAL_SERVER_ERROR",
       "message": "session unavailable" }                (unexpected failure; #429)
```

- **Every session answer is an API response, including the unexpected ones (#429).** The
  session routes are dispatched BEFORE the token gate, so they used to sit outside the
  try/catch that maps errors on every gated route: an unanticipated throw (a D1 outage
  inside the session-row write, past the fail-closed throttle answer) escaped mapping
  entirely instead of answering. It is now wrapped in the same envelope. The 500 carries a
  FIXED message and the detail goes to the log: an infra failure is not the caller fault,
  so it is not a 400, and internal error text is not something a sign-in form gets told.
  The refusals above are RESPONSES rather than throws, so the wrapper cannot swallow them;
  in particular the fail-closed `503` of 1.6.1 still answers `503`.

- `SameSite=Lax` (not `Strict`) so a top-level navigation to `/webmail` still carries the
  cookie (Strict would drop it on the first cross-site link click into the app); state
  change is protected by the CSRF token + custom header regardless (1.6).
- The bound `from` and `displayName` come from the verified account (native:
  `smtp_credentials.from_addr`). The browser can finally show **Sending as ...**
  (closes the D12 / #338 known gap): `GET /api/session` echoes the identity, which a
  send token could never do (a send token gets `403` on every GET).
- **The CSRF token rides a companion cookie, not just the JSON body.** `POST /api/session`
  sets `__Host-postern_csrf` (readable, NOT HttpOnly) alongside the HttpOnly session
  cookie, and `GET /api/session` (restore) RE-SETS it. This closes the reload defect Joan
  found: the server stores only `csrf_hash` and cannot re-issue the raw token, so a
  body-only token would be lost on a tab refresh and every subsequent write would fail. The
  companion cookie survives the reload, the client reads it and echoes it in
  `X-Postern-CSRF` (double-submit), and the server checks BOTH that the header equals the
  companion cookie AND that it hashes to the session's stored `csrf_hash` (double-submit +
  session binding, belt and braces).

#### 1.5.2 The session record (server-side, D1)

```sql
-- migration 0010 (#351: the webmail_sessions table ONLY; additive CREATE TABLE,
-- auto-applies through the #112 gate). The section-2 durable-mailbox tables are a
-- SEPARATE later migration, 0011 (#352); migrations are immutable per-deploy and the
-- phases ship as separate PRs, so each phase takes its own migration number.
CREATE TABLE IF NOT EXISTS webmail_sessions (
  id_hash      TEXT PRIMARY KEY,   -- sha256hex of the opaque cookie value; RAW id never stored
  identity     TEXT NOT NULL,      -- bound From address (authoritative sender for this session)
  display_name TEXT,
  caps         TEXT NOT NULL,      -- comma-set of scopes granted: e.g. "read,send,delete"
  csrf_hash    TEXT NOT NULL,      -- sha256hex of the synchronizer token
  issued_at    TEXT NOT NULL,      -- absolute-cap anchor
  last_seen_at TEXT NOT NULL,      -- sliding-window anchor
  expires_at   TEXT NOT NULL,      -- min(last_seen + idle, issued + absolute)
  revoked      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_identity ON webmail_sessions(identity);
```

We store the **hash** of the cookie value, never the raw id (same discipline as the send
registry storing token hashes, `SEND-IDENTITIES.md` section 5): a read of the sessions
table yields no usable cookie. Resolution hashes the presented cookie and looks up
`id_hash`.

#### 1.5.3 Expiry, sliding refresh, revocation

- **Idle window** (e.g. 30 min) and an **absolute cap** (e.g. 12 h). `expires_at =
  min(last_seen_at + idle, issued_at + absolute)`.
- **Sliding refresh** on any authed request: bump `last_seen_at` / `expires_at`. To bound
  D1 write amplification (one write per request is unacceptable, ties to C8), the update
  is **throttled**: only written when `last_seen_at` is more than a threshold (e.g. 60 s)
  stale. So a burst of requests writes the row at most once a minute.
- **Revocation is instant**: `DELETE /api/session` sets `revoked = 1` (or deletes the
  row) for this session; a sign-out-everywhere (later phase) deletes all rows for the
  identity via `idx_sessions_identity`. A revoked/expired cookie resolves to `401` and
  the client is bounced to sign-in.
- Expired/revoked rows are swept by the same kind of gated maintenance the store already
  uses (a cron-triggerable prune); until swept they are inert (resolution checks
  `revoked` and `expires_at`).

### 1.6 Threat model (each briefly, per the epic)

| Threat | Mitigation |
|---|---|
| **XSS token theft** | HttpOnly cookie; JS cannot read the session credential. The rendered-email XSS surface stays sandboxed (existing srcdoc iframe + CSP), and since #409 the srcdoc carries its OWN `<meta http-equiv="Content-Security-Policy">` (`default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:`) so the `sandbox=""` attribute is not a single point of failure. The session cannot leak even if a top-frame XSS ever landed, because it is not in JS-reachable storage. |
| **CSRF** | Double-submit + session binding. (1) SameSite=Lax on the session cookie; (2) every state-changing route (POST/PUT/DELETE, send, reply, flag, move, delete, draft) REQUIRES an `X-Postern-CSRF` header; the server checks it EQUALS the readable `__Host-postern_csrf` companion cookie (double-submit: a cross-site caller can neither read the companion cookie nor set a custom header, and a custom header forces a preflight the attacker origin fails) AND that it hashes to the session's stored `csrf_hash` (session binding). Both checks must pass. Reads are cookie+SameSite protected; writes need the header too. The companion cookie is re-set on login and on `GET /api/session` restore so a reload never strands writes. |
| **Session fixation** | A fresh opaque id is minted on every successful `POST /api/session`; a client-supplied session id is never accepted or adopted. Re-auth mints a new id and revokes the old. |
| **Credential stuffing / brute force** | **SHIPPED #409** (deferred at #351 to #355, which closed without it). Per-username AND per-client-IP throttle on `POST /api/session` with exponential backoff + temporary lockout; counters are DURABLE in D1 (`webmail_auth_failures`, migration 0014), keyed server-side; a live lockout returns `429` + `Retry-After` + `{ "error": "E_RATE_LIMITED", "retryAfter" }`. See 1.6.1. |
| **Login CSRF (forced sign-in)** | **SHIPPED #409.** The mint is refused unless the browser reports same-origin: `Sec-Fetch-Site` must be `same-origin` or `none`, else (when absent) `Origin` must equal the request origin. A request with NEITHER header is a non-browser client and is allowed, so curl / the Python client / MCP keep working. `403 E_CROSS_ORIGIN`, refused before the verifier runs. |
| **Unbounded unauthenticated body** | **SHIPPED #409.** The mint reads through `readBodyCapped` at 4 KiB (`413 E_PAYLOAD_TOO_LARGE`, the shape `readJson` uses elsewhere). It was the one route that skipped the project body cap while costing a 210k-iteration PBKDF2 per request. |
| **Account enumeration** | Constant-time verify with a dummy-hash path for an unknown username (the pattern `POST /api/smtp-auth` already uses); identical error (`E_AUTH_FAILED`) and indistinguishable timing for bad-user vs bad-password. No user-not-found signal. |
| **Cookie theft in transit** | `Secure` (enforced by `__Host-` prefix); TLS-only; not set on plaintext. |
| **Clickjacking** | Served CSP keeps `frame-ancestors 'none'` (already the webmail posture, COMPOSE.md section 6). |
| **Privilege via tampered cookie** | The cookie is an opaque random handle, not a claims blob; capabilities live only in the server-side row, so there is nothing in the cookie to tamper. |

#### 1.6.1 The mint throttle as shipped (#409)

`inbound/src/auththrottle.ts`, counters in D1 (`webmail_auth_failures`, migration
0014, additive). The semantics are a deliberate PORT of the submission relay throttle
(`relay/throttle.go`, #105) so the three doors in front of ONE credential store behave
alike; the IMAP door has its own equivalent (`imap/posternimap/throttle.py`, #183).

- **Keyed layers.** `a:<lower-cased username>` (per account, case variants share one
  budget), `i:<client ip>` (from `CF-Connecting-IP`, when present), and an optional
  `g:all` global window. Defaults: 5 consecutive failures locks a key for 60s, doubling
  per further failure to a 3600s cap, with idle decay at the cap (a long-quiet key
  starts fresh). Knobs: `WEBMAIL_AUTH_THROTTLE` (`off` disables the control),
  `WEBMAIL_AUTH_MAX_FAILURES`, `WEBMAIL_AUTH_LOCKOUT_SECONDS`,
  `WEBMAIL_AUTH_MAX_LOCKOUT_SECONDS`, `WEBMAIL_AUTH_GLOBAL_MAX`,
  `WEBMAIL_AUTH_GLOBAL_WINDOW_SECONDS`.
- **Two deviations from the relay, both environmental.** (1) The per-client-IP layer
  EXISTS here: the relay omits it, because a submission door may see one source
  address for every client unless PROXY protocol is on (`docs/PROXY-PROTOCOL.md`),
  while a Worker sees the real client via `CF-Connecting-IP`. (2) The relay global
  layer is present but DEFAULT-OFF (`WEBMAIL_AUTH_GLOBAL_MAX` unset = 0): on a public
  endpoint a global cooldown is a login-denial lever any anonymous attacker can pull
  for every user, and the per-IP layer already covers spread-spraying. Operators can
  opt in where that trade is understood.
- **Enumeration posture is UNCHANGED.** An unknown username is counted and locked out
  exactly like a known one, and below the trip line every rejection is the same
  `401 E_AUTH_FAILED`, so `429` never becomes an existence oracle (it only ever says
  "this name has been failing", which the attacker already knows).
- **Only real credential rejections count.** A validation error, an oversized body, a
  cross-site refusal, a throttled attempt, and an infra error all record NOTHING, so a
  client bug or a D1 outage cannot lock anyone out. A throttled attempt does not extend
  its own lockout (the relay makes the same choice).
- **Fail-CLOSED.** If the counter store cannot be read or written, the mint is refused
  with `503 E_AUTH_UNAVAILABLE` instead of proceeding unthrottled. This costs nothing
  real: the mint needs the same D1 to write its session row.
- **Write cost.** One indexed read per attempt and NO write on a clean successful
  login; a failure writes its keyed rows, and a success deletes only the ACCOUNT row
  (never the client-IP row, else one valid credential would wipe an attacker spraying
  budget at will). `pruneAuthFailures()` is exported for a scheduled sweep.

### 1.7 BYO-token mode preserved (the operator / self-host path)

The existing connect gate (API origin + read token + optional send token, in
`sessionStorage`, header-only) stays exactly as shipped (`webmail/COMPOSE.md`). It is the
advanced/self-host path and the fallback for directory deployments before 1.9 lands. The
session path is **additive and default for the hosted account experience**; nothing about
BYO-token changes, and a deployment with `WEBMAIL_AUTH_BACKEND=off` exposes no session
endpoint at all. This honors the epic non-goal against forcing public-account
infrastructure on every self-hoster.

### 1.8 How a session authorizes an API call (the resolveToken unification)

```
request arrives
  -> has Authorization: Bearer?          --yes--> existing resolveToken (WINS)
        (static scope tokens, then per-identity registry)
  -> else has __Host-postern_session cookie?  --yes--> hash -> webmail_sessions lookup
        -> valid + not revoked + not expired?  --yes--> { scope = caps, identity }
        (state-changing method also requires matching X-Postern-CSRF)
  -> else 401
```

**An explicit `Authorization` header WINS over the ambient session cookie.** A request
that carries a Bearer is asking to act as that token (BYO-token / operator mode); honoring
the cookie instead would silently bind the wrong From and a different capability set to an
explicit-token call on the same origin. So Bearer is resolved first; the cookie is the
fallback only when no `Authorization` header is present. Pinned: **a request must not be
treated as carrying two credentials at once; when both a cookie and an `Authorization`
header are present, the explicit `Authorization` wins and the cookie is ignored for that
request** (never an AND of the two capability sets).

The cookie branch produces the identical `{ scope, identity }` the Bearer branch does, so
`/api/send` and `/api/reply` bind the From to `identity.from` for a session EXACTLY as
they do for a registry token (`SEND-IDENTITIES.md` section 4), and the scope gate treats
`caps` as it treats a token scope. One authorization model, three credential sources.

### 1.9 Directory (ldap/system) webmail login: the seam, and why it is gated

A Cloudflare Worker cannot open an LDAP or PAM bind (it has no socket to a directory).
So worker-native session mint can verify only the `native` backend. To reconcile
directory identity WITHOUT a second store, the design is a **session-verifier seam**:
`POST /api/session` with `WEBMAIL_AUTH_BACKEND=ldap|system` delegates the credential
check to a configured `WEBMAIL_SESSION_VERIFIER_URL` that the operator runs (the relay,
or a small verifier), using the SAME direct-bind + self-read + `mail-users` gate the
doors enforce (`AUTH-CONTRACT.md` section 5b). The verifier returns the bound `mail`
identity; the worker mints the session from it. This is explicitly **phase 2+ and gated
for lead/Conrad signoff** (section 5 decision D-AUTH-2); it is designed now so the
account contract is ONE contract, not invented later. Until it lands, directory
deployments use BYO-token webmail.

### 1.10 Human accounts: user management, change password, first run (#789)

Sections 1.1 to 1.9 let a human SIGN IN. This section lets an operator who is not a
developer MANAGE the people who sign in, lets a person change their own password, and
lets a fresh deploy create its first user. It adds NO second store and NO second
permission model:

- A **user** is one `smtp_credentials` row. The username is the login; `from_addr` is
  the bound identity; the row is the SAME credential the submission relay and the IMAP
  door verify. One account, all doors.
- **Managing** users is the existing `admin` scope (held only by the static `both`
  token, `routes.ts` `scopeSatisfies`). A webmail session never carries `admin`, so a
  signed-in human cannot reach these routes. A signed-in "human admin" role is NOT in
  this contract; it would be a new permission concept and needs a lead ruling first.
- A signed-in user gets exactly `NATIVE_SESSION_CAPS` (read, send, delete, organize),
  as today. Nothing here changes what a session may do.

Implementation issues: #790 (user management, CLI, change password), #791 (default
backend and first run).

#### 1.10.1 Names and passwords

**Username (NEW users only; existing rows keep working as they are).** Trimmed and
lowercased before every use. Either a bare login `L`, or the address `L@<ALLOWED_FROM_DOMAIN>`,
where `L` is 1 to 64 characters of `a-z 0-9 . _ -` with no leading or trailing dot and no
`..` (so `L` is always a safe address local part). Any other value is refused
`400 E_INVALID_USERNAME` with `field: "username"` and a `message` naming the rule.
The bound identity is `from`, not the username.

**`from` (the bound identity).** Defaults to the username when it is an address, else
to `<username>@<ALLOWED_FROM_DOMAIN>`. Must be a valid address on
`ALLOWED_FROM_DOMAIN` (`400 E_SENDER_NOT_ALLOWED`). Unset domain refuses every create
(`500 E_INTERNAL_SERVER_ERROR`, "ALLOWED_FROM_DOMAIN is not configured"), never a
borrowed domain (#615).

**`displayName`.** Optional, at most 128 characters, no control characters. Shown as
"Sending as Name <from>" and returned in the session identity.

**Password policy (NIST SP 800-63B style; no composition rules).**

- at least 12 characters, at most 256 (the upper cap bounds PBKDF2 input; the request
  body cap is 4 KiB on every route in this section)
- does not start with `psa_`, the app password prefix
- not equal to the username (case-insensitive)
- on change: not equal to the current password

Failure: `400 E_PASSWORD_POLICY` with a `message` the UI can show as it is, for
example `"password must be at least 12 characters"`. The policy check runs BEFORE any
PBKDF2, so a bad request costs no hashing.

**Generated passwords.** Where a route accepts an optional `password` and it is
omitted, the server generates 24 random bytes (base64url, 32 characters) and returns it
ONCE in that response. It is never stored or logged in plaintext.

#### 1.10.2 The stored hash: per-row parameters, upgrade on sign-in

The hash is `pbkdf2-sha512$<iterations>$<saltB64>$<hashB64>` (PBKDF2-HMAC-SHA512, 16-byte
salt, 64-byte output; #828). A row written before #828 is `pbkdf2$<iterations>$<saltB64>$<hashB64>`
(PBKDF2-HMAC-SHA256, 32-byte output) and still verifies. The KDF tag and the iteration count
live in EACH row, so the target can change without a schema change and an old row still
verifies at its own parameters. An unknown tag, or an output of the wrong length for its tag,
never verifies.

**Why SHA-512 at the same count (#828).** The count cannot rise past the cap below, and at a
fixed count PBKDF2-HMAC-SHA512 costs a GPU attacker more per guess than PBKDF2-HMAC-SHA256.
It is a strength upgrade under the same ceiling, not a fix.

**The target is 100,000 iterations, the Workers ceiling (#821, RULED by the lead).** The
deployed Cloudflare Workers runtime refuses a PBKDF2 iteration count above 100,000
("iteration counts above 100000 are not supported"). Local `wrangler dev` and Node accept
more, so only the edge shows it: the former target of 210,000 could neither create nor
verify any credential in production, and a green local suite could not see that. The cap
and its reason sit next to the constant in `smtpcreds.ts`, and the suite runs under the
edge's limit, so raising it goes red locally. A different KDF (scrypt or Argon2 in WASM)
is a separate design item, not part of this contract. Tests may set
`POSTERN_TEST_PBKDF2_ITERATIONS` to a lower count on that same path, and only
inside the vitest suite. The tagged deploy and the installer refuse if the name
appears in wrangler vars or the Worker secret list. The shipping configs do not
set it, so a deploy still hashes at 100,000.

**A row above the cap fails closed as a wrong password.** A stored hash above 100,000
iterations (it could only have been minted outside the Worker) is never derived. The
server logs a config error naming the account, and the caller gets exactly the
wrong-password answer: `401 E_AUTH_FAILED` at sign-in and change password (counted by the
throttle like any rejection, so the account is not distinguishable), `200 {ok:false}` at
`/api/smtp-auth`. It never answers a 5xx that carries the runtime message. The fix is an
operator reset (`POST /api/admin/users/{u}/password`).

**Upgrade on sign-in.** After a successful password verify (sign-in, change password),
if the row is not at the target (a legacy SHA-256 row, or an iteration count below 100,000),
the server re-hashes the same password at the target (SHA-512 at 100,000), never above it,
and writes it with a conditional update
(`WHERE username = ? AND secret_hash = <the hash just verified>`), so a concurrent reset
always wins. The upgrade never changes the answer to the caller; if the write fails,
the sign-in still succeeds and the next one retries.

Every compare is constant-time. An unknown, disabled or deleted user is verified
against a dummy hash at the target (SHA-512 at 100,000), so it costs the same work and returns
the same error as a wrong password on a current row. A row still on the legacy SHA-256 KDF costs
somewhat less to verify until its owner next signs in and it is re-hashed: the same transitional
property a lower iteration count had, closing per row on the next sign-in.

#### 1.10.3 Sessions follow the account

Migration 0015 (additive, `ALTER TABLE ... ADD COLUMN` only, no backfill):

```sql
ALTER TABLE webmail_sessions ADD COLUMN username TEXT;   -- the login that minted it
ALTER TABLE smtp_credentials ADD COLUMN display_name TEXT;
```

- A new session stores the `username` that minted it.
- **Disable, reset password, change `from`, and delete END that user's sessions**
  (delete every `webmail_sessions` row with that `username`; a row minted before 0015
  has no `username` and is matched by `identity` instead). The admin answer is sent
  only after the rows are gone.
- **Resolution re-checks the account.** A session that carries a `username` resolves
  only while that `smtp_credentials` row exists and is not disabled (one joined read,
  the same single query as today). This closes the race where a sign-in verifies just
  before a disable and writes its session just after.
- Change password (1.10.5) ends every OTHER session of the user and ROTATES the
  current one (a new opaque id and a new CSRF token), so a cookie fixed or stolen before
  the change is dead after it.

#### 1.10.4 Admin routes (scope `admin`, `Authorization: Bearer <both token>`)

All are Bearer-only (no cookie, so no CSRF). `{username}` in a path is
percent-decoded then normalized; a malformed encoding is `400 E_VALIDATION_ERROR`.
Admin routes may say a user does not exist (`404 E_NOT_FOUND`): only the estate
operator holds this token, so this is not an enumeration surface.

The user object, in every answer that has one (it NEVER carries a hash or a password):

```
{ "username": "alice@example.com", "from": "alice@example.com",
  "displayName": "Alice" | null, "disabled": false,
  "createdAt": "2026-11-10T12:00:00Z", "updatedAt": "2026-11-10T12:00:00Z" }
```

| Method | Route | Body | Success | Errors |
|---|---|---|---|---|
| GET | `/api/admin/users` | query `limit` (1 to 500, default 100), `cursor` | `200 { ok, users: [user...], nextCursor: string \| null }`, ordered by username | 400 bad limit/cursor |
| GET | `/api/admin/users/{username}` | | `200 { ok, user }` | 404 |
| POST | `/api/admin/users` | `{ username, from?, displayName?, password? }` | `201 { ok, user, password? }` (`password` only when generated) | 400 validation / policy / sender, 409 `E_CONFLICT` (exists: never overwritten) |
<!-- sessionsEnded on the admin routes counts every session of that user that was ended. -->
| PATCH | `/api/admin/users/{username}` | any of `{ disabled: bool, displayName: string \| null, from }` | `200 { ok, user, sessionsEnded: n }` | 400, 404 |
| POST | `/api/admin/users/{username}/password` | `{ password? }` | `200 { ok, user, password?, sessionsEnded: n }` | 400 policy, 404 |
| DELETE | `/api/admin/users/{username}` | | `200 { ok, deleted: "<username>", sessionsEnded: n }` | 404 |

- `PATCH` with `disabled: true` or a new `from` ends the user's sessions; enabling or a
  display-name change does not. An empty PATCH body is `400 E_FIELD_MISSING`.
- A password reset clears the user's two Worker account lockouts (`a:<username>` for the
  main password and `p:<username>` for app passwords). Client address and global limits still apply.
- Disabled is a soft state: the row stays, every door refuses it (`E_AUTH_FAILED` at
  sign-in, SMTP 535 at the relay), and enabling restores it with the same password.
- The admin routes are NOT throttled: they need the `both` token and verify no password.
  A scripted re-run cannot trip a lockout; a repeated create answers `409 E_CONFLICT`.

**Back-compat: `POST /api/admin/smtp-credentials` stays** (create OR rotate, upsert),
with three changes: (1) it reads the body field `password`, which is what the route
contract (`inbound/src/routes.ts`, `contracts/api-params.json`) has always declared,
and keeps `secret` as an alias (both present and different is `400`); (2) it reads
through the 4 KiB body cap; (3) a rotation ends the user's sessions like a reset does.
A supplied password (or `secret`) passes the same policy as every other route; only the code
differs for back-compat: shorter than 12 characters stays `400 E_VALIDATION_ERROR`, every other
failure is `400 E_PASSWORD_POLICY`, field `password`. An omitted password is generated.
New callers should use `/api/admin/users`, whose create never overwrites.
`DELETE /api/admin/smtp-credentials/{username}` is an alias of the user DELETE.

**CLI.** `postern-client admin users list | show <u> | create <u> [--from] [--name]
[--password-stdin] | disable <u> | enable <u> | reset-password <u> [--password-stdin]
| delete <u>`, using the `both` token from `POSTERN_API_TOKEN`. A password is read from
stdin, never from argv; a generated one is printed once.

#### 1.10.5 Self-service: `POST /api/session/password`

Cookie session ONLY (served before the token gate, like `/api/session`). A request
that carries an `Authorization` header is refused `403 E_SESSION_REQUIRED`: a token is
not a person and has no password to change.

```
POST /api/session/password       (same-origin; session cookie; X-Postern-CSRF)
  { "currentPassword": "...", "newPassword": "..." }

200 Set-Cookie: __Host-postern_session=<NEW id>; ...
    Set-Cookie: __Host-postern_csrf=<NEW token>; ...
  { "ok": true, "identity": {...}, "capabilities": [...], "expiresAt": "...",
    "csrfToken": "<NEW token>", "sessionsEnded": n }   (n = OTHER sessions ended; the
                                                         caller's own rotation is not counted)

400 E_VALIDATION_ERROR | E_FIELD_MISSING | E_PASSWORD_POLICY
401 E_AUTH_FAILED          (no valid session, OR currentPassword is wrong)
401 E_REAUTH_REQUIRED      (session minted before 0015: sign in again, then retry)
403 E_CSRF | E_CROSS_ORIGIN | E_SESSION_REQUIRED
413 E_PAYLOAD_TOO_LARGE
429 E_RATE_LIMITED + Retry-After
503 E_AUTH_UNAVAILABLE
```

Order of checks: session, CSRF, same-origin (the 1.6 `Sec-Fetch-Site`/`Origin` rule),
body cap, field and policy validation, THROTTLE gate, verify `currentPassword`, write.
The throttle uses the SAME keys and budget as sign-in (`a:<username>`, `i:<ip>`), so
this route is not a second guessing channel: a wrong current password counts exactly
like a failed sign-in, and a lockout here is a lockout there. A wrong current password
does NOT end the session (the caller is already signed in; ending it would give an
attacker a cheap way to sign a victim out), but it is counted.

The UI keeps the user signed in: it takes the new cookies and the new `csrfToken` from
the answer. Other devices are signed out.

#### 1.10.6 Which backend is on (reaffirms 1.3)

| `WEBMAIL_AUTH_BACKEND` | result |
|---|---|
| unset or empty | **off**, always, whatever `smtp_credentials` holds |
| `off` | off: no sign-in, no setup, session cookies ignored |
| `native` | native |
| any other value (`ldap`, `system`, a typo) | off (1.9 is still deferred) |

**An upgrade never turns sign-in on.** A release must not silently open a sign-in
surface on an existing self-hosted deploy, so rows in `smtp_credentials` change nothing.
A NEW install still gets sign-in with no hand edit: the installer writes
`WEBMAIL_AUTH_BACKEND = "native"` explicitly (DEPLOY lane). Upgrade note for the
version that carries #791: **no behaviour change on upgrade; set
`WEBMAIL_AUTH_BACKEND = "native"` to enable webmail sign-in.**

Off ignores a session cookie everywhere (`GET /api/session`, refresh, change password,
and every API call), so a session minted while `native` stops working the moment the
operator sets `off` (or unsets the var).

The unauthenticated `GET /api/session` discovery answer gains one field:

```
401 { "ok": false, "authBackend": "native" | "off", "setupRequired": true | false }
```

`setupRequired` is true only in the first-run state (1.10.7). Like `authBackend`, it
reveals nothing about any user, and it needs no auth, so an installer may poll it (for
example, to delete the setup secret once it reads false).

#### 1.10.7 First run: `POST /api/setup`

Armed only when ALL THREE hold:

1. `WEBMAIL_AUTH_BACKEND` is explicitly `native` (unset, empty and `off` disarm it),
2. the Worker secret `POSTERN_SETUP_TOKEN` is set, at least 32 characters (a shorter
   value is treated as unset and logged once as a config error), and
3. `smtp_credentials` has NO rows at all. A disabled user is still a row, so disabling
   everyone never re-opens setup.

```
POST /api/setup          (same-origin; no Authorization; no cookie needed)
  { "setupToken": "...", "username": "...", "from"?: "...",
    "displayName"?: "...", "password": "..." }

201 Set-Cookie: session + csrf (exactly as POST /api/session)
  { "ok": true, "setup": true, "user": {...}, "identity": {...},
    "capabilities": [...], "expiresAt": "...", "csrfToken": "..." }

400 E_VALIDATION_ERROR | E_FIELD_MISSING | E_INVALID_USERNAME | E_PASSWORD_POLICY
    | E_SENDER_NOT_ALLOWED
401 E_AUTH_FAILED          (wrong setupToken)
403 E_CROSS_ORIGIN
404 E_NOT_FOUND            (not armed: backend not explicitly native, or no token)
409 E_SETUP_COMPLETE       (a user already exists; closed for good)
413 E_PAYLOAD_TOO_LARGE
429 E_RATE_LIMITED + Retry-After
503 E_AUTH_UNAVAILABLE
```

- The password is REQUIRED here (the person at the screen chooses it; nothing is
  generated and shown in a browser).
- The setup token is compared in constant time over the sha256 of both values, so its
  length does not leak. A wrong token is throttled on the `i:<ip>` key and a fixed
  `s:setup` key with the 1.6.1 defaults.
- The create is ATOMIC: `INSERT ... SELECT ... WHERE NOT EXISTS (SELECT 1 FROM
  smtp_credentials)`. Two racing setups produce one user; the loser gets
  `409 E_SETUP_COMPLETE`.
- After the first user exists the token is inert. The installer SHOULD delete the
  secret once `GET /api/session` reports `setupRequired: false` (one less credential at
  rest); the server check stays as the second layer.

**Scripted installs do not need this route.** An installer that holds the `both` token
creates the first user with `POST /api/admin/users` (1.10.4) and treats
`409 E_CONFLICT` on a re-run as done. Both paths write one `smtp_credentials` row.

#### 1.10.8 Threats this section adds, and the answer to each

| Threat | Answer |
|---|---|
| Username enumeration | Sign-in, change password and setup answer `E_AUTH_FAILED` for every credential failure, with dummy-hash timing for unknown and disabled users; the throttle counts unknown names exactly like known ones (1.6.1). Only the `both`-token admin routes say "not found". |
| Brute force | Every route that verifies a password or the setup token goes through `auththrottle` (sign-in, change password, setup). The submission relay throttles `POST /api/smtp-auth` itself (#105). Admin routes verify no password. |
| CSRF | Change password needs the session-bound CSRF header AND same-origin. Setup and sign-in carry no session, so they use the same-origin rule. Admin routes are Bearer-only. |
| Session fixation | Sign-in and setup mint a fresh id; change password rotates the id and the CSRF token and ends every other session. No route adopts a client id. |
| Stale access after offboarding | Disable, reset, delete and a `from` change end sessions, and resolution re-checks the account (1.10.3). |
| Setup takeover on a live deploy | Setup needs an explicit `native` backend, a server secret AND an empty table; the create is atomic, and it is closed forever once a row exists. |
| Sign-in switched on by an upgrade | Unset stays `off` (1.10.6); only an explicit `native` opens sign-in. |
| Password in logs or argv | Never logged; the CLI reads passwords from stdin; generated passwords appear once in one response. |

#### 1.10.9 Decisions

**D-AUTH-3** (default backend), RULED by the lead: unset stays `off`; only an explicit
`native` enables sign-in; the installer writes `native` for new installs (1.10.6).

**D-AUTH-4** (a human admin role), DEFERRED: no signed-in admin this sprint. User
management stays on the `both` token through the API and the CLI. A web admin UI will
need a session-held admin capability, which is a new permission concept; that is
Conrad's call when the UI is planned.

---

## 2. Durable folders, flags, and drafts schema

### 2.1 What is a placeholder today, and what must become durable

Per the review (D5/D6/D10) and `imap/posternimap/account.py`:

- INBOX / Sent / All are real, direction-derived views over `messages` (`direction`
  column). They stay.
- Drafts / Trash / Junk / Archive are **empty placeholders** with no backing state.
  Drafts APPEND is a silent no-op (D5); Trash COPY hard-deletes and cannot recover (D6).
- Flags: only `\Seen` is durable (`messages.seen`, #seen). `\Flagged` (star),
  `\Answered`, `\Draft` are not.
- Read state is durable but webmail neither shows nor sets it (D10).

Full webmail needs durable **folder placement**, **flags beyond \Seen**, and
**server-side drafts**, all in core, projected consistently to webmail and IMAP.

### 2.2 Flags beyond \Seen (additive columns)

```sql
-- migration 0011 (#352) (additive ALTER ADD COLUMN; auto-applies, no backfill, DEFAULT carries old rows)
ALTER TABLE messages ADD COLUMN flagged  INTEGER NOT NULL DEFAULT 0;  -- \Flagged / starred
ALTER TABLE messages ADD COLUMN answered INTEGER NOT NULL DEFAULT 0;  -- \Answered
```

`\Seen` stays `messages.seen` as the row-level/estate flag; #350 layers a per-recipient
override (`message_seen_by`) beside it, so effective seen for a viewer V is
`COALESCE(override(id, V), messages.seen)` (migration 0009; see `CONTRACT.md` 10.9). The
row-level flag and the override are the SAME durable-`\Seen` model, not a second store.
`\Draft` is NOT a flag on `messages` (a draft is not a
stored message; see 2.4). `\Deleted` stays session-local until EXPUNGE (RFC 3501), it is
not a durable column. Old rows default to not-flagged/not-answered, rendering as today
(the #seen `DEFAULT` precedent). These back the webmail star/answered UI and the IMAP
`PERMANENTFLAGS` set, kept in one store so the two doors cannot diverge (retires D10 for
the new flags the same way #seen did for read state).

`POST /api/messages/flags` (new, `read`-scoped, mirroring `POST /api/messages/seen`):
body `{ ids: string[], set: { flagged?: boolean, answered?: boolean } }` -> `{ updated }`.
Flag mutation is a side effect of organizing mail, so it is `read`-scoped, consistent with
the standing decision that marking `\Seen` is `read`-scoped (`CONTRACT.md` section 4).

### 2.3 Folder placement: the mutually-exclusive system boxes

A message has ONE mutable system-box placement. INBOX/Sent are the arrival-default views;
Archive/Trash/Junk are placements a message MOVES into.

```sql
-- migration 0011 (#352) (additive)
ALTER TABLE messages ADD COLUMN mailbox    TEXT;  -- NULL | 'archive' | 'trash' | 'junk'
ALTER TABLE messages ADD COLUMN trashed_at TEXT;  -- soft-delete timestamp; drives Trash recovery window + purge
```

- `mailbox IS NULL` -> the message shows in its **direction-default** view (inbound ->
  INBOX, outbound -> Sent); this is every existing row, so old data renders exactly as
  today (additive, no backfill).
- `mailbox = 'archive' | 'junk'` -> removed from INBOX/Sent, shown in that box. `All`
  stays the union of both directions REGARDLESS of `mailbox` (archive/junk/trash still
  live in All, matching Gmail All Mail and the existing `\All` semantics).
- `mailbox = 'trash'` with `trashed_at` set -> **soft delete** (2.5). This is the D6 fix:
  Trash is a recoverable state, not a hard delete.

Move is `UPDATE messages SET mailbox = ? WHERE message_id = ?` at RUNTIME (not a
migration; the #112 gate governs migration files, not app writes). Restore = set `mailbox
= NULL`. This is a per-message single-placement model (Gmail-like), chosen over a
labels/junction table because (a) it is additive columns, no new join on every read, and
(b) user-created folders/labels are deferred for the first release (decision D-FOLDER-1),
so a many-to-many is not yet needed. The placement/UID table in 2.6 is where the
many-to-many extension point lives when user folders arrive.

**Mailbox operation routes (so the doc is reproducible without the impl).** The SQL above
is driven by these routes:

| Method | Route | Purpose | Scope |
|---|---|---|---|
| POST | `/api/messages/move` | body `{ ids: string[], mailbox: "archive"\|"trash"\|"junk"\|null }`; moves/restores placement; `null` restores to the direction-default view; a move to `trash` also stamps `trashed_at` | `read` (organize; D-DELETE-1) |
| GET | `/api/messages?...&mailbox=` | the existing list route gains a `?mailbox=` filter (`archive`\|`trash`\|`junk`, or unset = the direction-default INBOX/Sent view); `all` selects the union view | `read` |
| GET | `/api/folders` | returns `[{ id, label, count, unread, uidValidity? }]` for INBOX, Sent, All, Drafts, Trash, Junk, Archive; durable folders carry the authoritative counter-row UIDVALIDITY | `read` |
| DELETE | `/api/messages/{id}` | hard delete / empty-Trash (existing route, now `delete`-scoped, section 4) | `delete` |

`GET /api/folders` counts project the same predicates the IMAP door uses (2.3 / 3.1), so
webmail and IMAP report consistent folder membership. "Empty Trash" is a client loop over
`DELETE /api/messages/{id}` for the Trash set, or a future `DELETE /api/messages?mailbox=trash`
convenience (deferred; the per-id path is the phase-1 contract).

### 2.4 Server-side drafts (new table)

A draft is not a `messages` row: it has no Message-ID identity, no direction, no thread
resolution, and it is rewritten on every autosave. It gets its own table so a draft
churn never touches the message store, its FTS, or its Vectorize index (C-class amplifiers
stay off the mail store).

```sql
-- migration 0011 (#352) (additive: CREATE TABLE only)
CREATE TABLE IF NOT EXISTS drafts (
  id           TEXT PRIMARY KEY,   -- server-minted uuid; the draft handle
  identity     TEXT NOT NULL,      -- owning account (bound From); IDOR boundary
  to_addr      TEXT,
  cc_addr      TEXT,
  bcc_addr     TEXT,
  subject      TEXT,
  body_text    TEXT,
  body_html    TEXT,               -- stored as authored; sanitized at SEND, section 3-adjacent
  in_reply_to  TEXT,               -- set when the draft is a reply/forward
  thread_id    TEXT,               -- for reply drafts, so the composed reply threads
  uid          INTEGER NOT NULL,   -- per-folder IMAP UID from mailbox_uid_counter['drafts'];
                                   -- a NEW uid is minted on every autosave (see 2.4.1)
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drafts_identity ON drafts(identity, updated_at);
```

Draft attachments: staged bytes go to R2 under a `drafts/<id>/<n>` key with a
`draft_attachments` metadata table (same additive shape as `attachments`); deferred to the
compose-parity phase (4) with the schema reserved here. For phase 1 the contract is the
`drafts` table above.

#### 2.4.1 Draft IMAP UID semantics (RFC 3501 immutability, load-bearing)

A draft is REWRITTEN on every autosave, but RFC 3501 messages are IMMUTABLE: a UID always
names the same bytes. So an in-place mutation of a draft under a stable UID would be
non-conformant, and bumping the Drafts UIDVALIDITY on every keystroke would force a full
client resync per autosave (unusable). The Drafts folder therefore joins the
`mailbox_uid_counter` model (2.6) with its own `'drafts'` counter row and its own
UIDVALIDITY, and **each autosave revision mints a NEW `folder_uid` and EXPUNGES the old
one**: the door presents an autosave as `EXPUNGE(old uid)` + a new higher UID for the
revised draft. The draft's stable identity for the API/webmail is `drafts.id` (the uuid);
its IMAP UID is `drafts.uid`, reassigned from the counter on every `PUT`. UIDVALIDITY for
Drafts is minted ONCE (the folder had no durable state before) and never bumped on
autosave, because the expunge+new-UID dance is exactly how RFC 3501 expresses a changed
message without a validity break. `DELETE /api/drafts/{id}` presents as a plain EXPUNGE.

Draft API (new, capability = `send`, because a draft is composed outbound mail owned by
the sending identity):

| Method | Route | Purpose |
|---|---|---|
| POST | `/api/drafts` | create; body = draft fields; returns `{ id }`. Optional: a client MAY instead PUT with a client-minted id to create (see below), which kills the POST-then-PUT autosave race |
| PUT | `/api/drafts/{id}` | autosave/replace with OPTIMISTIC CONCURRENCY (see below); creates the draft if `{id}` does not exist (client-supplied id allowed) |
| GET | `/api/drafts` / `/api/drafts/{id}` | list / read own drafts (scoped to `identity`) |
| DELETE | `/api/drafts/{id}` | discard |
| POST | `/api/drafts/{id}/send` | send the draft via the one send core, then delete the row |

Send-from-draft funnels through the SAME `mailbox.send()` (CONTRACT section 3), so the
sent copy stores once and threads correctly (no double-store). Draft state is server-side,
so it **syncs across sessions and devices** by construction (epic requirement). IDOR: every
draft route filters on the session `identity`; one account cannot read/edit another draft
(the mailbox is shared per-domain, but drafts are per-composing-identity).

**Optimistic concurrency (draft sync must not silently last-write-wins).** Because a draft
syncs across devices, two tabs autosaving the same draft would silently clobber each other
under a naive upsert, contradicting "syncs across devices". So `PUT /api/drafts/{id}`
carries the `updated_at` the client last saw and the server compares it: a match applies
the write and returns the new `updated_at`; a MISMATCH returns `409` with the current row
so the client can merge/prompt rather than lose an edit. To also kill the create-race (a
`POST` then a first `PUT` before the id is known), a client MAY PUT to a
CLIENT-minted id (a uuid) to create the draft in one call; the server accepts a PUT-create
for a non-existent id owned by the session identity. `POST /api/drafts` stays for a
server-minted id.

### 2.5 Trash soft-delete and the recovery window (retires D6)

- Move-to-Trash (webmail button or IMAP COPY/MOVE to Trash): `mailbox='trash'`,
  `trashed_at=now`. The bytes stay. Nothing is destroyed.
- Restore: `mailbox=NULL` (back to its direction-default view). A real undo, because the
  message was never deleted.
- **Empty Trash / expunge**: the ONLY hard-delete path, via the existing `DELETE
  /api/messages/{id}` (Vectorize tombstone + ledger + R2 + D1, CONTRACT section 4), now
  `delete`-scoped (section 4). Webmail Empty Trash and IMAP `EXPUNGE` on Trash call it.
- **Retention purge**: a gated maintenance job hard-deletes messages with
  `trashed_at` older than `TRASH_RETENTION_DAYS` (operator-configured, default e.g. 30).
  This is app logic over the existing delete path, announced, never silent.

This makes the D6 trap impossible: an undo from Trash restores real bytes; permanent
loss happens only on an explicit Empty Trash or after the announced retention window.

### 2.6 The per-folder UID problem (RFC 3501, load-bearing)

Today every folder shares one config `UIDVALIDITY` and INBOX/Sent/All expose
`messages.id` (the global AUTOINCREMENT rowid) as the IMAP UID
(`imap/posternimap/mailbox.py`). That is conformant ONLY because those views are
**append-only at arrival**: a message membership begins when it arrives, so ordering by
`messages.id` is ordering by folder-add order, and UIDs are strictly ascending and
never-reused.

Durable Archive/Trash/Junk break that invariant. A message MOVES into Trash today whose
`messages.id` may be LOWER than a message trashed yesterday, so exposing `messages.id` as
the Trash UID would insert a lower UID AFTER a higher one, corrupting every client cached
UID -> message map. This is precisely the F9 mid-order-shift the arrival-order design
eliminated for INBOX, reintroduced for any re-populated folder.

**The RFC-correct, minimally-invasive rule:**

| Folder class | Folders | UID source | UIDVALIDITY |
|---|---|---|---|
| Append-only-at-arrival | INBOX, Sent, All | `messages.id` (unchanged) | **unchanged** (do NOT bump; bumping forces every existing client to resync) |
| Re-populated (gain messages out of arrival order) | Archive, Trash, Junk, future user folders | a **per-folder placement UID**, assigned monotonically when the message ENTERS the folder | its own value, minted once when the folder first goes durable |

Moving a message OUT of INBOX/Sent only removes it from that view (a UID gap, which
EXPUNGE already produces and RFC 3501 allows); it does NOT shift or reuse any remaining
UID, so INBOX/Sent stay conformant with `messages.id` and their existing UIDVALIDITY is
preserved. Only the folders that gain messages out of order need the placement UID.

```sql
-- migration 0011 (#352) (additive: CREATE TABLE only). Backs per-folder UID assignment for
-- the re-populated folders. INBOX/Sent/All do NOT use this (they keep messages.id).
CREATE TABLE IF NOT EXISTS mailbox_placement (
  message_id  TEXT NOT NULL,
  folder      TEXT NOT NULL,       -- 'archive' | 'trash' | 'junk' | (later) user folder id
  folder_uid  INTEGER NOT NULL,    -- per-folder monotonic, assigned on placement, NEVER reused
  added_at    TEXT NOT NULL,
  PRIMARY KEY (message_id, folder)
);
CREATE TABLE IF NOT EXISTS mailbox_uid_counter (
  folder      TEXT PRIMARY KEY,    -- one row per re-populated folder
  next_uid    INTEGER NOT NULL,    -- high-water mark; hand out then increment, never reuse
  uidvalidity INTEGER NOT NULL     -- minted once for the folder; bump only on a semantics change
);
```

Placement UID assignment is an atomic `next_uid` read-and-increment per folder (a small
`UPDATE ... RETURNING` or a transaction), so concurrent placements never collide and a UID
is never reused even after the message is moved out and back (moving back mints a NEW
`folder_uid`, correct RFC semantics: re-adding is a new UID). `mailbox` (2.3) is the fast
single-placement read for webmail; `mailbox_placement` is the per-folder UID ledger the
IMAP door reads. They are kept consistent by the same write (move = update `mailbox` +
insert/update the placement row).

### 2.7 Migration ordering and the #112 gate

Everything in section 2 ships as migration `0011` (#352), separate from the auth-shell
sessions table (migration `0010`, #351): migrations are immutable per-deploy and the
phases ship as separate PRs. Every section-2 statement is `CREATE TABLE IF NOT EXISTS`
or `ALTER TABLE ... ADD COLUMN`
with a `DEFAULT`. That is the ADDITIVE class the `d1-migration-gate.mjs` auto-applies
(section 0 principle 3). There is **no** `UPDATE`/backfill: old rows carry NULL `mailbox`
(render in their direction-default view), `0` flags, no placement rows, and behave exactly
as today. So migration `0011` needs no `postern:allow-destructive` marker and no
supervised window; it ships with the code and applies online safely, the same discipline
0006 and 0007 followed. `schema.sql` gains the same columns/tables for a fresh DB.

If the implementation later needs to seed `mailbox_placement` for INBOX/Sent to unify the
model, note that INBOX/Sent deliberately do NOT use the placement table (they keep
`messages.id`), so no seed and no backfill is required, which keeps 0011 additive.

---

## 3. IMAP consistency plan (RFC 3501 conformance)

The new durable state MUST project through the IMAP door without lying and without
breaking a standards client. The RFC is the source of truth
(`postern-rfc-compliance-source-of-truth`).

### 3.1 Folder LIST

The advertised set is unchanged (INBOX, Sent, All, Drafts, Trash, Junk, Archive, Notes),
so a client that already auto-mapped folders is undisturbed. What changes is that
Drafts/Trash/Junk/Archive **stop being empty placeholders** and become real views:

- Drafts -> the `drafts` table (2.4), projected as messages, under the per-draft
  `drafts.uid` and the folder's own UIDVALIDITY; an autosave is an EXPUNGE + new UID (2.4.1).
- Trash -> `messages WHERE mailbox='trash'`.
- Junk -> `messages WHERE mailbox='junk'`.
- Archive -> `messages WHERE mailbox='archive'`.

User-created folders are NOT advertised in the first release (decision D-FOLDER-1); LIST
stays the fixed set, so the placement table `folder` domain is closed for now.

### 3.2 APPEND: stop the silent discard (retires D5)

The current `append_noop` acknowledges an APPEND with a tagged OK and discards the
message. That is silent data loss for a genuine APPEND (drag from another account, a
non-Postern-SMTP Sent copy). New semantics per target:

| APPEND target | New behavior |
|---|---|
| Drafts | **Store a durable draft** (`POST /api/drafts` equivalent): a genuine draft APPEND now persists. Apple Mail mid-compose autosave finally survives a reconnect. |
| Sent | Run the **fallback matcher** (see below), NOT a Message-ID match. On a hit -> **no-op OK** (the copy is already in the store, put there by the submission path). On a miss -> **store it as a genuine outbound record** (an honest Sent copy of externally-sent mail), never a silent discard and never a spurious `NO`. |
| Trash / Junk / Archive | If the appended message already exists in the store (same Message-ID), set its `mailbox` placement; if it is genuinely new, store it as an inbound-class record placed in that folder (impl consideration: it must also seed `delivered_to`, see below). Either way the bytes are kept, never discarded. |
| INBOX / All | A genuine new-message APPEND into a direction-derived view has no honest home (these are not arbitrary sinks). **Refuse with a tagged `NO`** (RFC-compliant explicit refusal), NOT a silent OK. |

**Why Sent needs a fallback matcher, not a Message-ID match (traced in code, not assumed).**
The core mints its OWN Message-ID for every outbound message (`inbound/src/mailbox.ts`
`generateMessageId`, called unconditionally in `dispatchAndStore`; a client-supplied id is
never adopted on the send path). So the stored Sent copy always carries a core-generated
UUID id, while a standard MUA's post-send APPEND-to-Sent carries the MUA's OWN
Message-ID. **The two ids never match.** A naive Message-ID dedup would therefore miss on
every send and hit the tagged `NO`, so every IMAP client would show a "copy to Sent failed"
error on every message sent -- the exact UX regression the current `append_noop` exists to
prevent. The matcher instead treats an APPEND to Sent as already-stored when it finds a
recent OUTBOUND message with the same `from` + `to` + `subject` within a short window (e.g.
a few minutes); a Message-ID match is accepted too when the client happened to preserve a
recognizable id, but it is never REQUIRED. Only a genuine miss (mail sent via a non-Postern
SMTP, then copied here) falls through to storing a real outbound record. This keeps the
D5 no-silent-loss guarantee AND avoids the copy-failed regression.

**Impl consideration (not a contract change): APPEND-new into Trash/Junk/Archive and the
read-filter.** Storing an appended new message as an inbound-class record means it must
seed `delivered_to` (CONTRACT section 10) or the `COALESCE(delivered_to, ',' || to_addr ||
',')` view predicate will place it inconsistently. The implementation must set
`delivered_to`/`to_addr` coherently (e.g. from the APPEND envelope or the mailbox address)
so the placed message appears in exactly the folder it was appended to and in `All`, and
nowhere it should not. Flagged for the mailbox-operations phase.

The principle: an APPEND either PERSISTS honestly or is REFUSED loudly; it never returns
OK while dropping the message. This retires the D5 silent-loss class for real views.

**IMAP service write seam (implementation amendment).** The door's estate read token
cannot honestly satisfy identity-owned Drafts, and giving it `send` would also authorize
mail transmission. `POSTERN_API_TOKEN_IMAP` is therefore a separate comma-set `imap`
scope, accepted only by `/api/imap/drafts*` and `/api/imap/import`. The door first
authenticates the human, then asserts that bound identity on this service-only seam.
`/api/imap/import` accepts raw MIME, parses it in the Worker with the same MIME dependency
as inbound transport, stores attachments and envelope fields, and never transmits it.
This lets Sent-matcher misses and genuinely new placement APPENDs preserve bytes without
turning a read credential into send/admin authority.

### 3.3 Trash with a real recovery window (retires D6)

Per 2.5: IMAP COPY/MOVE to Trash sets `mailbox='trash'` + `trashed_at` (soft), it does NOT
hard-delete. MOVE back out of Trash restores (`mailbox=NULL`). `EXPUNGE` on Trash (or
empty) is the hard delete via the `delete`-scoped `DELETE /api/messages/{id}`. This
kills the D6 trap where moving back from Trash hit the APPEND no-op with the body already
gone. Trash staging (the D7 process-wide, username-keyed, unbounded map) is RETIRED: Trash
is now backed by durable `mailbox='trash'` state in the one store, so there is no in-memory
staging to key on a free-text username or to leak across labels; every connection reads the
same durable Trash. This also closes D7.

### 3.4 UIDVALIDITY discipline on projection changes

The load-bearing rule from 2.6, stated for the door:

- INBOX / Sent / All keep `messages.id` as the UID and their **existing UIDVALIDITY**.
  Introducing durable folders does NOT change their UID semantics, so their UIDVALIDITY
  MUST NOT bump (a bump force-resyncs every existing client for no reason).
- Archive / Trash / Junk (and Drafts, via `drafts.uid`, 2.4.1) expose a **per-folder UID**
  from the `mailbox_uid_counter` model (2.6) under a UIDVALIDITY
  minted once when the folder goes durable. Because these folders had no durable state
  before (they were empty placeholders), no client holds a cached UID for them, so
  assigning them a fresh UIDVALIDITY is free and correct.
- A future change to how a folder assigns UIDs (e.g. a re-keying) MUST bump that folder
  UIDVALIDITY (RFC 3501), signaling clients to drop their cache. The `mailbox_uid_counter`
  row carries the value so a bump is a single, deliberate, per-folder act.
- UID never-reuse holds per folder: `next_uid` is a monotonic high-water mark, never
  decremented, never reused, even across move-out-and-back (a re-add mints a new
  `folder_uid`). This mirrors the AUTOINCREMENT never-reuse guarantee `messages.id` gives
  the arrival-order folders (migration 0005 rationale).

### 3.5 Flags projection

`\Seen` (existing), `\Flagged`, `\Answered` are durable (2.2) and project to
`PERMANENTFLAGS` on the real folders; a `STORE` round-trips to `POST /api/messages/seen`
(existing) and `POST /api/messages/flags` (new). `\Deleted` stays session-local until
EXPUNGE (RFC 3501), unchanged. `\Draft` is presented on Drafts-folder messages (they are
drafts) but is not a durable flag on `messages`. Webmail displays and sets `\Seen` and
`\Flagged` (retires D10: the two doors now agree on read state AND star state because both
are the one store columns).

---

## 4. The delete scope, folded into the capability model (retires C4)

Today `RouteScope = read | send | admin`; DELETE requires `admin`, satisfied only by a
`both` token (`inbound/src/api.ts`), so the IMAP door dedicated delete token is forced to
be a full-admin `both` token, breaking least privilege exactly at the one network-facing
credential (C4).

**Add a real `delete` scope.** The vocabulary becomes: `read`, `send`, `delete`, `both`
(where `both` = read + send + delete + credential-admin, the egalitarian single-key
default, unchanged).

| Capability | Grants | Held by |
|---|---|---|
| `read` | GET messages/search/threads/attachments; AND the organize mutations that are side effects of reading: `POST /api/messages/seen`, `POST /api/messages/flags`, move-to-folder, soft-delete-to-Trash | read door, webmail read |
| `send` | `POST /api/send` / `/api/reply`; drafts CRUD (own identity) | send door, webmail compose, registry tokens |
| `delete` | hard delete / empty Trash: `DELETE /api/messages/{id}` | IMAP EXPUNGE credential, webmail Empty Trash |
| `imap` | identity-asserted Drafts and raw-MIME APPEND import only | IMAP service credential |
| `both` | all of the above + credential-admin + reindex/reconcile | operator/crew minter tier only |

Mapping to worker secrets: `POSTERN_API_TOKEN_DELETE` (the env name the IMAP door already
reads for EXPUNGE, `imap/README.md`) becomes a real `delete`-scoped worker slot instead of
being forced to hold a `both` value. `DELETE /api/messages/{id}` accepts `delete` OR
`both`. The IMAP door delete credential drops from full-admin to delete-only (the C4
fix). The static slot follows the comma-set multi-token format (#154) like the others.

**Why organize-mutations stay `read`-scoped, not a new scope:** consistency with the
standing decision that marking `\Seen` is `read`-scoped (a side effect of reading), and
because move/flag/soft-delete are recoverable (the Trash window makes soft-delete
non-destructive). Only the IRREVERSIBLE hard delete gets its own scope. This is a judgment
call flagged for signoff (decision D-DELETE-1): the alternative is a distinct `organize`
scope, at the cost of a fourth token most deployments would never split out.

The webmail session `caps` (section 1.5.2) draws from this same vocabulary: a normal
hosted account gets `read,send,delete` (delete meaning empty-its-own-Trash within the one
shared mailbox). No new authorization concept; the session reuses the scope words.

### 4.1 Idempotency note (C2, adjacent)

Not a phase-1 deliverable, but the session/draft-send path should carry it forward:
`POST /api/drafts/{id}/send` is naturally more idempotent than a raw `/api/send` (the
draft id is a natural idempotency handle: once sent, the draft row is deleted, so a
retry finds no draft and does not re-send). The general `/api/send` idempotency-key
(C2) stays tracked separately; the draft-send path SHOULD document at-least-once and use
the draft id to avoid the double-send window. Flagged as an explicit phase-2 carry.

---

## 5. Explicit decisions list (for Conrad / lead signoff)

Each has a recommendation; none is unilaterally settled in this doc.

| id | Decision | Recommendation | Rationale |
|---|---|---|---|
| **D-FOLDER-1** | User-created folders/labels in the FIRST full release? | **No, defer.** Ship durable SYSTEM folders (Archive/Trash/Junk/Drafts) first. | The placement/UID model (2.6) is designed to admit user folders later (open the `folder` domain + advertise in LIST + a `folders` table) with no migration churn or UIDVALIDITY break for existing folders. Shipping system folders first delivers the D5/D6/D10 fixes without the labels many-to-many and the per-user-folder UID bookkeeping. |
| **D-CONTACTS-1** | Contacts / autocomplete for the first release? | **Recent-recipients MVP only.** A read-only autocomplete derived by querying existing outbound `to/cc/bcc` from `messages` (most-recent, deduped). NO durable address book, no new PII store. | Meets the normal-client expectation cheaply and additively (it is a query over data we already store), and avoids standing up a contacts store (a second store) in phase 1. A full address book is a scoped later phase. |
| **D-HTML-1** | HTML compose sanitization approach? | **Server-side allowlist sanitize at SEND** (authoritative), plus the existing sandboxed-iframe render on read. Browser-side sanitization is treated as UX only, never trusted. | The worker is authoritative and must not trust browser-sanitized HTML (bypassable). Open sub-question for signoff: hand-rolled allowlist serializer (zero-dep, house-preferred) vs one vetted sanitizer dep. Recommend hand-rolled allowlist (strip scripts/styles/event-handlers/remote refs/`cid` abuse; permit a small safe tag/attr set) to hold the minimal-dep line; escalate if the safe-HTML surface proves too large to hand-roll safely. |
| **D-AUTH-1** | Session custody: HttpOnly cookie vs bearer-in-JS? | **HttpOnly same-origin session cookie for hosted; bearer-in-JS retained for BYO/operator.** (Section 1.4.) | XSS token-theft resistance + instant server-side revocation outweigh the CSRF cost, which is mitigated (1.6). BYO-token stays for self-host. |
| **D-AUTH-2** | Directory (ldap/system) webmail login now or later? | **Later, gated.** Phase 1 specifies `native` (smtp_credentials) end to end; directory login uses the verifier seam (1.9) in a later, signoff-gated phase. BYO-token covers directory deployments meanwhile. | A CF Worker cannot bind the directory; the verifier-URL seam keeps the account contract ONE contract without inventing a parallel store. Which host is allowed to verify passwords is an operator decision and needs supervision. |
| **D-DELETE-1** | Organize mutations (move / flag / soft-delete-to-Trash): `read`-scoped or a new `organize` scope? | **`read`-scoped** (only hard delete gets the new `delete` scope). | Consistent with the standing `\Seen`-is-read-scoped decision; soft-delete is recoverable (Trash window), so it is non-destructive. A separate `organize` scope adds a fourth token most deployments never split. Flagged because it is a posture call. **Accepted consequence (must be stated):** because a `read` token can move mail to Trash and the retention purge (2.5) eventually hard-deletes trashed mail, a leaked READ token is EVENTUALLY destructive (trash everything, wait out `TRASH_RETENTION_DAYS`). This is accepted for consistency + the recovery window, on the CONDITION that the retention purge is a **gated, announced maintenance job, never a silent auto-run**, and the window is operator-configured with a sane floor. A deployment that cannot tolerate this can split `organize` out later (the model admits it). |
| **D-AUTH-3** | `WEBMAIL_AUTH_BACKEND` unset: `off`, or `native` once a user exists? | **RULED: `off`, always** (1.10.6). Only explicit `native` enables sign-in; the installer writes it for new installs. | A release must never silently turn on a sign-in surface on an existing self-hosted deploy. |
| **D-AUTH-4** | A signed-in human admin role? | **DEFERRED** (1.10.9). Admin stays the `both` token via API and CLI. | It is a new permission concept; a web admin UI needs it later, and that is Conrad's call. |
| **D-SESSION-STORE-1** | Session state: server-side D1 rows vs stateless signed token? | **Server-side D1 rows** (1.5.2). | Instant revocation is an epic hard requirement; D1 write amplification is bounded by the throttled sliding-refresh (1.5.3). A stateless JWT trades away revocation. |

---

## 6. Deliberately left for phase 2+ (not in this contract)

- The login/session UI, identity display, and the a11y/responsive shell (phase 2).
- Draft attachment staging bytes/table (schema reserved in 2.4; wired in the
  compose-parity phase 4).
- Rich/HTML compose editor and the sanitizer implementation (the CONTRACT is D-HTML-1;
  the code is phase 4).
- The `WEBMAIL_SESSION_VERIFIER_URL` directory-login seam implementation (1.9, D-AUTH-2).
- Full address book beyond recent-recipients (D-CONTACTS-1 later phase).
- General `/api/send` idempotency-key (C2) beyond the draft-send natural idempotency (4.1).
- Signatures, scheduled send, sign-out-everywhere UI (later phases per the epic).
- The IMAP hydration/SIZE cost-cliff fixes (D1/D2) are a SEPARATE review-blocker track
  (top-10 item 3), not part of this webmail-state contract; noted so they are not lost.

---

## 7. What this contract does NOT do (guardrails restated)

- No second store: sessions, drafts, folders, flags all live in the one core store; the
  account model derives from the existing auth seams.
- No non-additive migration: 0010 is `CREATE`/`ALTER ADD` only, gate-clean, no marker.
- No UIDVALIDITY bump on INBOX/Sent/All: existing clients are not force-resynced.
- No framework/build-step decision: this is contract + schema; vanilla stays until a
  separate, evidence-backed escalation to the lead says otherwise.
- No secrets in tracked files, no tokens in URLs, no trust of browser-sanitized HTML.
