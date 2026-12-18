# Changelog

Notable changes per release. SemVer-style: **v1.0.0** is the first production-ready
Core v1.0 mailbox (M1 contract). Newest first. This tracks the inbound Worker +
`postern-client` release train (the `v*` tags).

`@skyphusion/postern-mcp` (`mcp/`) rides its own `postern-mcp-v*` tag track and is
deliberately **release-less**: those tags get no section here and cut no GitHub
Release, because the npm registry is that train's ledger and duplicating it in two
places is how ledgers drift. Its tag-to-`mcp/package.json` version lockstep is
enforced by the shared tag preflight (`.github/scripts/tag-preflight.sh`), so a
mismatched MCP tag fails before it publishes.

## Unreleased

## v1.25.1

PATCH (2026-12-18). Login throttling and password policy fixes for app passwords (#1058, #1059, #1060, #1071), and a Vite audit fix in the test toolchain.

**Separate lock counters at the mail doors (#1058).** In native mode the IMAP door and the SMTP relay now keep separate account lock counters for the main password and for app passwords (`psa_`), as the Worker already did. Wrong main passwords no longer lock out mail clients that use an app password, and wrong app passwords no longer lock the main password at a door. The optional door-wide cooldown still counts both. The relay's send idempotency key is unchanged (#1070). PR #1069.

**An operator password reset clears both account locks (#1059).** `POST /api/admin/users/{username}/password` now clears the main password lock and the app password lock, in the same D1 batch as the reset. Client address limits and global limits keep their state. PR #1068.

**The `psa_` prefix is reserved for app passwords (#1060).** Postern refuses a new main password that starts with `psa_` on every route that sets one, and a generated password never starts with it. The doors send any `psa_` value to the app password check, so a main password with that prefix could not sign in there. If an older main password starts with `psa_`, change it in webmail or ask the operator to reset it. PR #1067.

**The legacy credential route uses the shared password policy (#1071).** `POST /api/admin/smtp-credentials` now applies the same password rules as every other route, so it also refuses a password equal to the username and one longer than 256 characters. A too-short value still answers `400 E_VALIDATION_ERROR`; every other policy failure answers `400 E_PASSWORD_POLICY`. PR #1073.

**Test toolchain: Vite 8.3.7 (GHSA-p4f5-76q4-ffq7).** The inbound and MCP Vite overrides move from 8.3.5 to 8.3.7, which restores the dependency audit gate. Vite is a development dependency only; the deployed Worker does not include it. PR #1066. Dependency bumps: `@types/node` (#1063, #1064) and `@playwright/test` 1.66.0 (#1065).

## v1.25.0

MINOR (2026-12-10). App passwords for IMAP and SMTP clients (#1052), IMAP door keepalive behind the PROXY wrapper (#1044), and a relay dependency and toolchain raise past GO-2026-7052 (#1055).

**App passwords for IMAP and SMTP clients (#1052, D-ID-4).** A signed-in person mints `psa_` app passwords in webmail Settings, one for each mail client, limited to IMAP, SMTP or both. An app password signs in at the two mail doors only; it is not a webmail password and not a Bearer. Routes: `POST`, `GET` and `DELETE /api/app-passwords[/{id}]` (cookie and CSRF only; mint re-checks the password) and the operator lever `POST /api/admin/revoke-app-passwords/{username}`. `POST /api/smtp-auth` takes a new `protocol` field (`imap` or `smtp`); absent or unknown, no app password is accepted. App password attempts have their own throttle key. At most 10 live per person. Limits, stated in `docs/ONE-PASSWORD.md`: an app password stays live after a password change or an operator reset; a revoke stops the next SMTP AUTH, not an open session; an IMAP-only app password still gives the door a full-cap door credential; `protocol` is a claim, not proof; a main password that starts with `psa_` cannot sign in at the doors.

**IMAP door: keepalive behind the PROXY wrapper, and the login limit is not a wrong password (#1044).** The PROXY wrapper now passes `setTcpKeepAlive` and `setTcpNoDelay` to the real socket, and the keepalive timers are set on the TCP socket under the TLS stack too, so a vanished client on a proxied connection no longer waits for the 1800 s idle timer alone. The door logs one line when it cannot set keepalive. The Worker answers the per-minute login limit with `429` and the new code `E_LOGIN_LIMIT` (only after the password verified); the door does not count that answer toward its lockout, and still counts every other `429`. An old door or an old Worker keeps the old behavior.

**Relay: x/net and the Go toolchain raised past GO-2026-7052 (#1055).** The relay moves to `golang.org/x/net` v0.64.0 and the Go toolchain go1.27.5 (the Dockerfile builds on `golang:1.27.5-bookworm`), so `govulncheck` is clean again. PR #1056.

## v1.24.0

MINOR (2026-12-04). The search debug route expires on its own (#1038), a full account refuses a door login instead of churning credentials (#1037), deploy log hygiene and fixed error text in the deploy preflights (#1042), and four pinned behaviours (#1035).

**Search debug route: armed by a window, not a flag (#1038).** `SEARCH_DEBUG=1` alone no longer arms `GET /api/admin/search-debug`. The route also needs `SEARCH_DEBUG_UNTIL`, a strict UTC time (`YYYY-MM-DDTHH:MM:SSZ`) that is in the future and at most 2 hours ahead on the Worker clock. It is read on every request, so the window ends by itself, with no restart. A missing, malformed, expired or too-distant expiry keeps the route off (404). A tagged deploy warns, by name, when either variable is in the config vars or the Worker secret list.

**IMAP and SMTP door: a full account refuses instead of churning (#1037).** An account holds at most 20 live door credentials. At the cap, a login evicts only an idle credential (not used in the last 5 minutes, least recently used first); when every credential is in use the login is refused with `NO [LIMIT]` (RFC 5530) and the existing connections are not touched. The refusal is answered only after the password verified, never counts toward the account lockout, and writes at most one audit row per account per 10 minutes. Logins are bounded to 60 per minute per account. The IMAP door closes a connection silent for 30 minutes (`POSTERN_IMAP_IDLE_TIMEOUT_SECONDS`, the RFC 3501 floor) and, outside the PROXY wrapper, enables TCP keepalive (`POSTERN_IMAP_TCP_KEEPALIVE_SECONDS`); behind the PROXY wrapper the bound for a vanished client is the idle timer. The credential check ticks of different connections are spread out, and a check tick is bounded to 80 seconds.

**Deploy log hygiene (#1042).** The deploy preflights print fixed error text, never the parser message or an upstream body. The wrangler deploy output goes to a file only; the log shows `deploy ok` and `version_id=<id>`, built by `deploy-log.mjs`. The debug drivers stop at the first 404 and print the count of calls answered 200. Docs and comments that said `SEARCH_DEBUG=1` alone arms the route are corrected.

**Tests (#1035).** Four behaviours that mutations had left green are pinned.

## v1.23.0

MINOR (2026-12-03). SMTP door idempotency key (#993), revocation in one batch and door liveness (#1028), high-precision semantic scoring and keyword hits for not-yet-indexed mail (#963).

**SMTP door: an idempotency key per accepted DATA transaction (#993).** A resend of the same
message after an unanswered attempt is the recorded outcome, never a second dispatch. **Requires
Worker v1.19.0 or later** (send records, #986): roll the Worker before the relay. A Worker 409 is now
mapped by its error code (in progress 451; outcome unknown 554 with text saying the mail may have
been sent; other 409 554), with fixed reply text.

**Security hardening (pn1203c follow-ups, #1028).**

- The account write and the end of that user's browser sessions and door credentials are now one
  database batch, for the operator reset, the From change, the disable, the delete, the legacy
  rotate and delete, and the user's own password change. A teardown that cannot be written rolls the
  write back. The decision to tear down is made in SQL inside the batch, not from an earlier read.
  The replacement session of a password change is written only while the new password is still the
  stored one, so a reset landing in the gap leaves no session.
- The IMAP door checks a bound credential on its own timer (`POSTERN_IMAP_CREDENTIAL_CHECK_SECONDS`,
  30 by default, independent of the mail poll) that starts at login, and on every NOOP, in
  every folder and with no folder selected; checks in flight are shared; a broken tick loop closes the connection; and closes with `* BYE` when the Worker refuses it or
  cannot be asked three checks in a row. The check is one `GET /api/whoami`; a young positive
  answer (5 s) is reused. An idle connection still keeps its credential's `last_used_at` fresh.
- The operator check on the admin-only debug routes admits the static `both` token by name.
- New post-deploy check `inbound/scripts/check-d1-changes.mjs` (see `docs/OPERATIONS.md` section 4.5).

- Semantic and hybrid search query Vectorize with high-precision scoring (`returnValues: true`),
  so approximate scoring no longer drops a vector whose exact cosine ranks in the top 50 (#963, the
  `ann-miss` verdict). Costs query latency and about 150 KB of returned vectors per query
  (768 dimensions x 50 x 4 bytes).

- `mode=semantic` also returns keyword matches for mail the vector index has not processed yet
  (Vectorize applies an upsert 2 to 4 minutes late), flagged `indexPending: true` with no score,
  under the same viewer scope as the vector hits. The index's processing point is never exposed.
  Migration `0030` adds an index on `vector_ledger(upserted_ms)` (additive). Default `fts` and
  `hybrid` are unchanged (#963).

## v1.22.0

MINOR (2026-12-03). One password for webmail and the IMAP door, personal API tokens, and the
`door` slot for the IMAP door (#1008). See `docs/ONE-PASSWORD.md` for the guide.

**Upgrade.**

- **Migrations 0028 and 0029 are new.** `deploy.yml` applies them before the new Worker runs. If you
  update the Worker by hand, run them first.
- The IMAP door image changes: roll it on this tag.
- `POSTERN_API_TOKEN_DOOR` is optional. Unset, door login answers 401 to everyone and the older
  native setup keeps working unchanged. Set it, with the four older native secrets unset, to run the
  door on the one password login.
- **Breaking change:** in `token` and `fixed` door modes the door refuses a door-held service token
  (`POSTERN_API_TOKEN_IMAP`, `POSTERN_API_TOKEN_DELETE`): setting either is now a startup error. The
  door acts with the presenting user's own token and takes the identity from the Worker. A token
  with no bound identity gets no Drafts or APPEND unless `POSTERN_IMAP_TOKEN_IDENTITY` names one
  address. They stay valid in legacy native, ldap and system modes.
- **Personal API tokens** (`pst_`): a signed-in user can mint, list, rotate and revoke their own
  tokens through the API (`/api/tokens`). There is no webmail page for them yet. A password change
  does not revoke them; the response carries `tokensLive`.
- Security fixes in sign-in, session and IMAP door identity handling; advisories follow.

## v1.21.0

MINOR (2026-12-03). An imported message is a private copy of the importer's own history: it is
visible to its importer only, and it never joins, moves or claims a row it did not create (#1001).

**Upgrade.**

- **Apply migration 0027 before the new Worker runs.** `deploy.yml` does this for you. If you
  update the Worker by hand, run the migration first; without the `imported_by` column the new
  code cannot read the store.
- The IMAP door image changes (`imap/posternimap/mailbox.py`): roll it on this tag.
- **Behavior change:** the To, Cc and Bcc addresses of an imported message no longer see it. A
  real SMTP reply to an imported message starts a new thread for the importer.
- **Imports made before this release are not changed.** They keep the delivered set they were
  stored with. Postern cannot tell every old import from real mail, and narrowing an old row can
  remove a real message from a reader, so there is no automatic backfill.

- **An imported message is visible to its importer only** (postern#1001). `POST /api/imap/import`
  and the IMAP door APPEND store a copy of the caller's own history, so the row is delivered to
  the importer and to nobody else, in every folder and for a bare or display-name From. The To,
  Cc and Bcc addresses on an import do not read it, get an unread mark, or find it in list,
  search, thread or folder counts. The Sent copy keeps its outbound direction and its headers for
  the importer's own view.
- **An import never changes a row it did not create.** When the Message-ID is already held by a
  message the importer does not own, the import is stored as its own row under a derived id
  instead of joining it; the folder placement is scoped to the importer; the thread lookup of an
  import reads only what the importer may read. A real delivery never joins an imported row and
  gets a row built from the delivered bytes, and a whole-store thread lookup skips imported rows.
  The same import twice by the same importer is still one row.
- **An import is always stored under its own derived id**, with the Message-ID it carried kept
  as the claimed id, so an importer chooses no stored id and a real delivery always gets the
  Message-ID it arrived with. The importer's own conversation still threads, and the IMAP door
  and the message read find an import by that Message-ID for its importer only. A repeat of an
  import is still one row with the same id.
- **Migration 0027** adds the `imported_by` column and index (additive, no marker). No binding,
  var or secret. Imported rows made before this change keep their stored delivered set. A self-hoster who
  updates the Worker by hand must apply migration 0027 first.

## v1.20.1

PATCH (2026-12-03). A sender whose From carries a display name reads their own imported Sent
copy and its Bcc list (#996), and import accepts only a strictly shaped From that is the caller's
own address.

**Upgrade.**

- No migration, binding, var or secret. The IMAP door is unchanged.
- **Sent import is stricter.** A From that is not a bare address, or one display name plus one
  `<address>`, gets 400 E_VALIDATION_ERROR (comments, groups, trailing text, control characters,
  several addresses). A well-formed From that is not the caller's still gets 403
  E_IDENTITY_MISMATCH. Archive, trash and junk imports with such a From are kept as the caller's
  own untrusted copy and are not delivered to the listed recipients.

- **A sender reads their own imported Sent copy whatever shape From has (postern#996).** The owner check and the Sent and inbox lenses compared the whole From header with the sender's address, so `Alice <alice@example.com>` gave 404 on get and was missing from the Sent list. They now compare the parsed address, case-insensitively. A different address is still out of reach. A From that is not exactly one mailbox (two addresses, a second bracket pair, a NUL byte) reads as no address. The Sent import accepts only a strictly shaped From that is the caller's own address: a bare `local@domain`, or an optional display name (plain atoms, or one quoted string with no angle bracket inside) and exactly one `<local@domain>`, nothing after it, no comment, group, semicolon, route or control character. Any other shape is 400; a strictly shaped From that is not the caller's is 403.

## v1.20.0

MINOR (2026-12-03). A recipient's view of a sent copy now shows only what that recipient was
sent, on the API and on the IMAP door. Postern gains an inbound MX canary and a tested restore
path (#987).

**Upgrade.**

- No migration. No new binding, var or secret on the inbound Worker.
- **The IMAP door image changes** (`imap/posternimap/mailbox.py`): a per_account door roll picks
  up the recipient view. Door images roll on this tag.
- **API views change for non-senders.** A To or Cc recipient (or a bound read token) reading a
  sent copy gets no `bcc` field, no other Bcc address in `deliveredTo`, and a `projectedSize`
  without the Bcc line. The sender and estate readers see the row as stored.
- **The canary is opt-in.** It needs the sender Worker deployed once and five secrets in a
  main-only `inbound-canary` Environment (OPERATIONS.md section 4.3.1). With no secrets it is red
  on the home repository only.
- **Restores:** use the generated backup list and the chunked loader (OPERATIONS.md). A plain
  `d1 export` of a mailbox with large messages cannot be re-imported as is.

- **Recipient view of a sent copy (postern#994).** A recipient of a same-domain sent copy reads it as the mail they were sent: no `bcc` field, no other Bcc address in `deliveredTo`, and `to=` and `q=` match what that view shows, on list, search (fts, substr, semantic and hybrid), get and thread. The size follows the view: `projectedSize` and IMAP `RFC822.SIZE` equal the octets served, so a view without the Bcc line is smaller by that line. IMAP `SEARCH TEXT` is the header matches (Bcc excluded) plus a BODY search, so a body match is never dropped.
- **Inbound MX canary (#987).** A scheduled `inbound-canary` workflow has the `inbound/canary-sender` Worker send one probe (its `send_email` binding is locked to the canary address and one sender on a separate zone, and CI holds no Cloudflare token; the MX crossing is shown by the injection control, not assumed) and fails unless a row with the exact per-run nonce subject arrives, inbound, with a server `receivedAt` after the run start. The reader must be a read-only identity bound to one address, checked by `GET /api/whoami` before anything is sent. A missing secret is red. See OPERATIONS.md 4.3.1.
- **Log hygiene (#987).** `inbound/smoke.mjs` `fail()` prints status and counts only, never response fields, into the public Actions log.
- **Smoke-debris sweep** also matches the canary's `postern-canary <32 hex>` subjects (#987).
- **Restore drill and backup coverage (#987).** The documented D1 export named 10 of the 20 tables; it is now generated from `inbound/scripts/backup-tables.mjs` and a CI test fails when `schema.sql` gains an unclassified table. The restore steps clear the seeded `principals` rows, restore the AUTOINCREMENT high-water marks (a `--table` export does not carry `sqlite_sequence`; measured: a restore reused a deleted message's IMAP UID) and require a UIDVALIDITY bump. `inbound/scripts/restore-drill.mjs` proves a restore on throwaway `drill` resources. `inbound/scripts/restore-load.mjs` rewrites export rows over D1's 100 KB statement limit into chunked statements (a real export has them, and loading it directly failed with SQLITE_TOOBIG on the live drill). OPERATIONS.md gains what a restore revives (revoked credentials, old passwords), fresh-install vs upgraded agent read access, and the shared human login.

## v1.19.0

MINOR (2026-12-03). A caller can now recover the outcome of a send (#986), and an agent
identity can be held to its own address on an estate-read deploy (#987).

**Upgrade.**

- **One migration: `0026_send_records.sql`, additive.** It creates the `send_records` table.
  The #112 deploy gate applies it with the release. No backfill.
- No new binding, var or secret.
- **Send responses change.** `POST /api/send`, reply and draft send gain `sendId`, `state`,
  `sentCopy` and `replayed`. A send the provider accepted whose Sent-copy save then failed now
  answers **200 with `sentCopy: false` and `threadId: null`** (it answered a retryable 5xx before,
  which made clients send again). A client that reads `threadId` must accept `null`.
- **Mint is stricter.** `POST /api/admin/identities` answers 400 on any body field it does not
  list. The python client, the docs examples and the installer send only listed fields.

### Added

- **Durable send record (#986).** An optional `idempotencyKey` on send, reply and draft send.
  The record is written before dispatch; concurrent submissions and retries with one key
  reconcile to one record and never dispatch twice. States are `pending`, `accepted`, `failed`
  and `unknown`; only a certain refusal (relay 400, 401, 413) is `failed`, and `unknown` never
  re-dispatches. `GET /api/sends/{sendId}` reads a record, only for the credential that made the
  send; any other id is the same 404. The record holds no address, subject or body and is kept 14
  days. The python client gains `idempotency_key` and `get_send`. Cloudflare's `send_email`
  binding offers no provider idempotency, so the dedupe is in D1.
- **Per-identity own-address read (#987).** A runtime agent identity minted with `ownRead: true`, or a registry entry carrying `"ownRead": true`, reads only its own address (plus its role queues) even under an unset or `estate` `AGENT_READ_SCOPE`. Additive: the default and the operator flag are unchanged; it fails closed on an unknown registry value. Used by the inbound canary reader. Stored as one extra string in the existing `scopes` column (no migration); a worker older than this change ignores it. Mint now answers 400 on any field it does not list, and a registry key that reads as `ownRead` ignoring case and punctuation is the flag, so a misspelling cannot leave a credential estate-wide.

### Security

- **Security (deps).** `inbound` forces `ws` to `^8.23.0` with an npm override (GHSA-37g9-w4hg-h9qr; miniflare pins 8.21.0). `mcp` moves `cross-spawn` to 7.1.2 (GHSA-ghv9-86vm-4v8m). Both were dev-toolchain only (#984).

## v1.18.0

MINOR (2026-11-13). Semantic search misses could not tell a message the index had not processed
yet from a lost one (#963). The ledger now records each upsert's Vectorize mutation and when it
returned, the operator debug route says `not-yet-queryable`, and two eval drivers measure the live
gap and probe named messages.

**Upgrade.**

- **One migration: `0025_vector_mutation.sql`, additive.** It adds two nullable columns to
  `vector_ledger` (`mutation_id`, `upserted_ms`). The #112 deploy gate applies it with the
  release; existing rows stay NULL in both. No backfill.
- No new binding, var or secret: `inbound/wrangler.jsonc` is unchanged since v1.17.0.
- `SEARCH_DEBUG` stays unset except for a measurement window (OPERATIONS.md section 7). Nothing
  changes when it is unset.
- `GET /api/admin/search-debug` gains response fields (`index`, `serverNowMs`, `gold.upsertedMs`,
  `gold.pending`, `gold.mutationIsLatest`) and a verdict value (`not-yet-queryable`). A client that
  reads the route should accept them.

### Added

- **The vector ledger records when a vector becomes queryable (#963).** Each upsert's
  `mutationId` and the Worker time it returned go into `vector_ledger` (migration 0025).
  `describe()` gives the index's processing point; a number (seconds or ms) or an ISO date string
  is read.
- **search-debug: verdict `not-yet-queryable` (#963).** The gold's upsert is later than the index's
  processing point, so it is not served yet. It is read after `in-raw` and `not-indexed`, before
  the rest, so a fresh message is not reported as lost. A ledger row from before 0025 concludes
  nothing from the clock.
- **eval: `fresh963.mjs` (#963).** A passive window driver (no mail sent): it follows each new
  inbound message until semantic search finds it, and reports seconds from the upsert to
  "processed" and to FOUND, on the Worker's clock, with the decision row fixed on #963.
- **eval: `debug950.mjs --gold-file` (#963).** Probes named messages from an operator-private file
  of Message-IDs (owner-only, read through one file descriptor), each by its own subject, with one
  more call, semantic search with `collapse=0`. Eval only.

## v1.17.0

MINOR (2026-11-13). The operator debug route judges a lost message on the exact scale (#950).
Vectorize scores approximately, so the route now gives every raw match its exact cosine and
compares exact with exact. The eval driver `debug950.mjs` measures the live ranking with it.

**Upgrade.**

- No migration, and no new binding, var or secret: `inbound/migrations` and `inbound/wrangler.jsonc`
  are unchanged since v1.16.1.
- `SEARCH_DEBUG` stays unset except for a measurement window (OPERATIONS.md section 7). Nothing
  changes when it is unset.
- `GET /api/admin/search-debug` gains response fields (`raw[].exact`, `floorExact`, `scoring`,
  `approxError`, `gold.exactRankInRaw`) and a verdict value (`unscored`). A client that reads the
  route should accept them.

### Added

- **eval: `debug950.mjs`, the live #950 measurement driver.** It reads the operator debug route (#952)
  for the "PR run failed" probes and 3 controls, and sorts each miss by the decision table fixed on
  #950. It prints counts, ranks, cosines and verdicts only. Eval only: no change to the Worker.
- **search-debug: every raw match carries its exact cosine (#950).** New fields `raw[].exact`,
  `floorExact`, `scoring`, `approxError` and `gold.exactRankInRaw`, and a new verdict `unscored`.

### Fixed

- **search-debug judged `ann-miss` and `outranked` on mixed scales (#950).** The gold's exact
  cosine was compared with `floorScore`, an APPROXIMATE Vectorize score (the search queries
  without `returnValues`). Window 1 measured a gap of 0.10 to 0.11 between the two. The verdict
  now compares exact with exact (`floorExact`).
- **eval: `debug950.mjs` after window 1 (#950).** The class is found by a literal CONTAINS
  match over the FTS list, at any age (real GitHub subjects start `[owner/repo] `, so the prefix
  match found none). Controls need in-raw plus found on the exact scale, not raw rank 1. The
  duplicate semantic limit=50 call is gone (semantic always reads the topK 50 pool). Without
  the exact scale, nothing is read.

## v1.16.1

PATCH. Inbound trust is hardened (#954): it also requires Cloudflare's own Received header.

**Upgrade.**

- No migration, and no new binding, var or secret: `inbound/migrations` and `inbound/wrangler.jsonc`
  are unchanged since v1.16.0.
- After the deploy, check that the share of inbound mail stored `trusted` is what it was before, and
  that the Worker log shows `inbound_trust_guard {"ok":true}` on mail Cloudflare delivered. If
  `ok:false` appears on ordinary mail, the message did not match the expected Cloudflare header
  block; the message is still stored, but untrusted.

### Changed

- Inbound trust also requires Cloudflare's own Received header. The in-Worker driver now reads
  the Authentication-Results verdict only when the raw message starts with Cloudflare's trace
  block (its `Received ... by cloudflare-email.com` first, the first `Authentication-Results`
  inside the block). Any other shape stores the message with no verdict, so it is not
  `trusted`. Each inbound message logs one `inbound_trust_guard` line (outcome and reason, no
  address) so an operator can count refusals.

## v1.16.0

MINOR. The operator can read the live Vectorize ranking behind a semantic or hybrid search (#950),
the measurement the offline recall eval cannot make. The python client can call it.

**Upgrade.**

- No migration, and no new binding or secret: `inbound/migrations` and `inbound/wrangler.jsonc` are
  unchanged since v1.15.0.
- One new optional var, `SEARCH_DEBUG`. It is OFF when unset, and the new route answers 404 until
  it is exactly `1` or `true`. Leave it unset except for a measurement window (OPERATIONS.md
  section 7). Nothing else changes when it is unset.

### Added

- **The operator can read the raw Vectorize ranking for one query (#950).**
  `GET /api/admin/search-debug` returns:
  - the Vectorize matches (rank, vector id, score, chunk, message id) before the collapse to
    messages, scope, the family tiebreak or the hybrid blend;
  - the page `/api/search` returns for the same query, built from the same Vectorize call;
  - for an optional `gold` Message-ID, its own vectors with exact cosine and raw rank, plus a
    verdict (`in-raw`, `ann-miss`, `outranked`, ...).

  The eval ranks with exact kNN and Vectorize is approximate, so this is the only way to see
  where a live query loses a message. Guards:
  - the `both` token only: the admin-only slot is refused (403 `E_FORBIDDEN`, audited) because it
    cannot read mail;
  - off unless `SEARCH_DEBUG` is set;
  - ids and scores only, never mail content;
  - one `search.debug` audit row per call, with the query length and never the query.
- **python client: `search_debug` (#950).** `Client.search_debug(q, mode=, limit=, gold=)` calls the
  route, so every parameter the worker honors stays reachable from a client.

### Changed

- **docs(identity):** the IDENTITY.md status line now lists what of #854 has shipped (M2 in
  v1.12.0, the read-only part of M3a in v1.15.0) and what is not built (app passwords and human
  API tokens, parked; M3b, gated on parity). It used to say M2 and M3 were not built (#951).

## v1.15.0

MINOR. Hybrid search keeps the family members its cap leaves off reachable as `similar` (#940);
the operator can read the principal layer (#854 M3a); a reply to mail sent through Cloudflare Email
Sending threads to the sent copy.

**Upgrade.**

- No migration, and no new binding, var or secret: `inbound/migrations` and
  `inbound/wrangler.jsonc` are unchanged since v1.14.0.
- Additive for agents and clients: in hybrid (the MCP default mode), a family's best kept hit can
  now carry `similar: { count, ids }` for the members the family cap left off. The rows, their order
  and the cap are unchanged. A client that ignores `similar` sees exactly what v1.14.0 returned.

### Added

- **Hybrid surfaces the members its family cap leaves off (#940).** Hybrid no longer drops the
  family members its cap leaves off. They ride on the family's best kept hit as
  `similar: { count, ids }`, the same shape and meaning as in semantic. The rows are unchanged, so
  hybrid still never folds, and a known item that is a family's third member is now one expand
  away instead of missing.
- **The operator can read the principal layer (#854 M3a).** `GET /api/admin/principals` lists
  principals (humans, agents and the service slots), filtered by `kind`, enabled only unless
  `includeDisabled=1`. `GET /api/admin/principals/{id}` shows one with its credentials and
  addresses. Both are operator only, read only and audited. No response carries a credential's
  lookup or secret.
- **MCP Registry metadata (feat(mcp)).** `@skyphusion/postern-mcp` carries the metadata the official
  MCP Registry needs: `mcpName` (`io.github.skyphusion-labs/postern-mcp`) in `mcp/package.json`,
  and `mcp/server.json` (validated against the 2025-12-11 schema). `mcp/test/server-json.test.ts`
  keeps both in step with `package.json`. Nothing is published until the next `postern-mcp-v*`
  release.

### Changed

- **`inbound/eval/replay813.mjs` reports FOUND first (#940).** FOUND is its primary known-item
  metric (the gold is a top-10 row, or folded into a top-10 hit's `similar`), with STRICT beside it,
  and it splits known-item probes by whether their template family repeats. With collapse on, a
  strict miss on a repeated family is usually a sibling standing for the group.
- **docs(readme):** the README opens with the problem Postern solves, then a 5-minute path on the
  public demo, running it yourself (locally with no Cloudflare account, then the one-command
  installer), and honest limits. The apex line is corrected: posternonline.com is the project site,
  not a redirect to the demo.
- **docs(release):** the release procedure gains step 3, move postern-demo and postern-site to the
  new tag (#934). Both drifted unseen: the demo served v1.8.0 and the site linked v1.9.0 while
  v1.14.0 was current.

### Fixed

- **The principal parity check no longer reads as a pass when it compared nothing (#854).**
  `GET /api/admin/principals/parity` now answers a `gate`: `fail` on any disagreement, `unmeasured`
  when no runtime agent identity and no native login exists (so there was nothing to compare), else
  `pass`, plus which kinds were compared. It also names what it cannot see: the env-registry agents
  and the webmail auth backend. Production read zero rows of both kinds while it had registry
  agents, which the old report showed as all zeros, the same as a clean pass.
- **A reply to mail sent through Cloudflare Email Sending threads to the sent copy.** Cloudflare
  replaces postern's Message-ID with its own, so the recipient sees only the provider's id, and
  their reply quotes it in In-Reply-To and References. The sent copy was stored under postern's id
  only, so the reply started a new thread. The sent copy now records the provider id as its
  `claimed_id`, which thread resolution already matches, so the reply joins the conversation.
- **A session from before the principals migration can read mail again in webmail.** Since #853,
  the page loads the human-only list on its own right after sign-in. Such a session gets
  `E_REAUTH_REQUIRED` for that list, and the page signed it out at once, before the person asked to
  manage anything. Now that background load just leaves the human-only mark off. Opening Settings
  to manage agent access still sends the person to sign in again, with the reason. A session that
  is gone still signs out. The webmail-e2e case that raced on this, and turned main red at the
  v1.14.0 release commit, now waits for the answer and checks that no sign-out was sent.
- **`inbound/reindex.mjs` survives a failed page.** It tries a failed page (a network error,
  including mid-body, or HTTP 5xx) up to 6 times (5 retries, waits 2 s to 32 s), prints each page's
  cursor, and resumes from `--cursor`. A long `--stale-only` run (#813) no longer restarts at page 0
  after one connection reset.
- **fix(inbound):** the landing page names its write-up "identity-bound credentials (since
  v1.4.1)". The old "Postern v1.4.1 identity-bound credentials" sat on a page every instance
  serves, so it read as the running version (#934).

## v1.14.0

MINOR. Semantic search embeds the subject and folds template families and threads, and
hybrid search caps each notification family (#813, #926, #930); sign-in tests hash at a
lower PBKDF2 count, which a deploy refuses to ship (#909).

**Upgrade.**

- Migration `0024` (`vector_ledger.embed_version`, #813) is additive and is applied by the
  deploy. New mail embeds with the subject from the deploy on.
- After the deploy, re-embed existing mail. With `POSTERN_API_BASE` and a `both`-scoped
  `POSTERN_API_TOKEN` set, run `node inbound/reindex.mjs --stale-only --dry-run` first for
  the count, then `node inbound/reindex.mjs --stale-only`. It is resumable, and search keeps working meanwhile. Cost: one bge-base embedding per chunk at
  $0.067 per million input tokens (about 61k chunks on a large estate, at most about
  $1.40). Vectorize storage is unchanged (same ids, same count).
- New deploy refusal (#909): the tagged deploy and the self-host installer refuse when
  `POSTERN_TEST_PBKDF2_ITERATIONS` is in the wrangler vars being shipped or in the Worker
  secret list. Shipping configs do not set it; if yours does, remove it before you tag.
- Behaviour change for agents: semantic search now collapses template families and folds
  threads by default (`collapse=0`, `collapseThreads=0` for one row per message), and
  hybrid, the MCP default mode, shows at most 2 hits per family by default (`familyCap=0`
  lists them all).

### Added

- **Semantic search folds a thread into one hit (#926).** `collapseThreads` (semantic only, on by
  default) keeps a thread's best hit and lists its other visible hits as `threadHits: {count,
  ids}`; `collapseThreads=0` lists them all. Re-judged on the larger #930 eval corpus: diversity
  coverage at 10 rose 67% to 71% and MRR rose, with no recall family worse (on the smaller #813
  corpus it moved no recall family, and it was briefly off). Refused outside `mode=semantic`;
  hybrid never folds threads. MCP `mailbox_search` and the Python client take it.
- **Semantic search embeds the subject and ranks template families (#813).** Chunk 0 now
  carries `Subject: <subject>` (an empty-body message gets a subject chunk), recorded as
  `vector_ledger.embed_version` 2. Near-identical notifications from one sender are ranked by
  the query's exact tokens (a commit hash, an order number), then newest first.
  `POST /api/admin/reindex` takes `staleOnly`, and reconcile reports `staleEmbedMessages`.
  The MCP `mailbox_search` tool and the Python client take `collapse`. The recall eval behind
  the defaults is in `inbound/eval/` (see its README).

### Changed

- **Hybrid search caps each notification family at 2 hits by default (#930).** Hybrid (the MCP
  default mode) shows at most `familyCap` hits per family of near-identical notifications from
  one sender; `familyCap=0` lists them all. A page the cap shortened says `complete: false` and
  names how many rows it left off. Chosen by the eval: diversity coverage at 10 rose 53% to 64%
  and MRR rose, with no recall family worse; folding families in hybrid, or a cap of 1, made
  `latest` worse. The 44% to 39% drop #930 was opened for did not reproduce on 15 diversity
  queries (51% before #813, 53% after).
- **Semantic search collapses template families by default (#813).** A family of
  near-identical notifications is one hit carrying `similar: {count, ids}` (its other
  visible members). Pass `collapse=0` for one row per message. `collapse=1` outside
  `mode=semantic` is refused (400); hybrid never collapses. The default follows the eval:
  family coverage at 10 rose from 39% to 69% with no query family worse.
- **Semantic search always retrieves to the ceiling (#813).** The family ranking acts after
  retrieval, so an unfiltered semantic query now asks for `topK` 50 (it asked for `3 x limit`):
  `retrievalCap` reads 50.

### Fixed

- **Sign-in tests no longer derive PBKDF2 at the production count (#909).**
  A loaded runner was exceeding vitest's 5 second default because each password
  check ran PBKDF2-SHA512 at 100,000 iterations. `POSTERN_TEST_PBKDF2_ITERATIONS`
  selects a lower count through the same Worker env path, and only while the
  vitest setup marker is present: outside that environment hashing ignores it
  and logs the variable name (never the value). The tagged deploy and the
  installer refuse if the name appears in the wrangler vars being shipped or
  in the Worker secret list. Shipping configs do not set it, so a production
  build still hashes at 100,000.

## v1.13.0

MINOR. A human can mark a conversation human-only, so agents cannot reach it through
that person's address (#853, API and webmail), and the htmlToText running-time tests
no longer depend on machine load (#923).

**Upgrade.**

- Migration `0023` (the `delegation_exclusions` table, #853) is additive and is applied
  by the deploy. Nothing changes until a human marks a thread.
- Behaviour change on estate deploys (`AGENT_READ_SCOPE=estate`, or unset): an owner's
  human-only mark applies there too. An agent that reaches a marked thread only through
  that owner's address no longer reads it. With no mark on the deploy, agent reads are
  unchanged.

### Added

- **A human can mark a thread human-only (#853).** From a webmail session:
  `GET`/`POST /api/delegations/mine/exclusions` (list my marks; mark one
  thread `{threadId}`, 201 on create, 200 on a repeat) and `DELETE
  /api/delegations/mine/exclusions/{id}`. No agent then reads, quotes,
  organizes or replies into mail in that thread THROUGH the owner's address,
  whatever its grants: list, count, search (every mode), folders, get,
  attachments, thread, seen/flags/move, reply, forward, drafts and the thread
  parent of a send all treat it as absent, with the same 404. A copy that
  also reached someone else stays visible to an agent acting through that
  person's grant, and the agent's own mail is never hidden. Human sessions
  and static tokens are not affected; with no mark on the deploy, agent
  queries are unchanged too. Marks are
  audited (`delegation.exclude` / `delegation.unexclude`, actor human) and
  show in `GET /api/audit/mine`. See `docs/DELEGATION.md` section 4.8.
- **Webmail: mark a conversation human-only (#853).** Signed in with a
  session, a person marks a whole conversation human-only from the
  message view, so no agent can read, organize, quote or reply to it
  through that person's address, whatever access it has. Other recipients
  decide for their own copies. Settings lists those conversations and undoes a
  mark in two clicks; the activity list shows each mark and unmark.

### Changed

- **Estate deploys: a human-only mark also binds an estate agent (#853).**
  Under `AGENT_READ_SCOPE=estate` (or unset) an agent still reads the whole
  estate, except mail in a thread a human marked human-only that it reaches
  only through that human's address. Before #853 no such mark existed, so
  nothing changes until one is made.

### Fixed

- **The htmlToText running-time tests count work instead of timing it
  (#923).** They bound how many characters the converter's scans examine,
  which is the same on every run, so a loaded machine no longer fails them.
  A quadratic control is counted the same way and still fails the bound.

## v1.12.0

MINOR. Delegation the address owner manages from webmail, and sending as the owner
(#740 S4 and S5); the principal layer (#854 M1 and M2); an admin-only token slot (#904);
and fixes across webmail, the IMAP and submission doors, the MCP server and the Python
client.

**Upgrade.**

- Migrations `0019` (the principal tables and six service-principal seeds), `0020`
  (`webmail_sessions.principal_id`), `0021` (the `svc_admin` seed) and `0022` (the
  principal read-miss counter) are additive and are applied by the deploy.
- The principals backfill runs after each deploy. The release workflow calls
  `POST /api/admin/principals/backfill` once the new version answers (#901), and the
  self-host installer calls it after any run that deployed a Worker version or created
  the first admin. A manual run is safe: it is idempotent.
- New Worker secret `POSTERN_API_TOKEN_ADMIN`: the admin-only token (#904). It reaches the
  admin routes and nothing else. Set it with `wrangler secret put POSTERN_API_TOKEN_ADMIN`.
  Unset changes nothing for a deploy that does not use the release workflow.
- New deploy secret `POSTERN_DEPLOY_ADMIN_TOKEN`, in the GitHub environment `production`:
  the bearer the release workflow uses for the backfill. It must hold the same value as
  the Worker's `POSTERN_API_TOKEN_ADMIN`, never `POSTERN_API_TOKEN`. Set both before you
  tag: without them the release fails at the backfill step, by name.
- A webmail session that started before `0020` is asked to sign in again before it can
  use the new Settings sections.
- Behaviour changes:
  - The global auth cooldown in the IMAP and submission doors is now off unless
    `AUTH_THROTTLE_GLOBAL_MAX_FAILURES` is set.
  - IMAP port 993 refuses plaintext: set a certificate, or use port 143.
  - The MCP server and the Python client require an https API URL, except on localhost.

### Added

- **A human manages delegation on their own address (#740 S5).** From a
  webmail session: `GET /api/delegations/mine/grantees` (the live agents a
  human may grant to), `GET`/`POST /api/delegations/mine`, `DELETE
  /api/delegations/mine/{id}`, and `GET /api/audit/mine` (the audit rows
  about the human's own address). Session only: a token is refused. Grants
  are audited with the human as actor. See `docs/DELEGATION.md` section 4.6.
- **Sign-ins compare the principal tables with the old ones (#854 M2).**
  Agent tokens and password checks also read the new `credentials` table,
  always act on the old table's answer, and count any disagreement (one
  write, only on a miss). `GET /api/admin/principals/parity` reports the
  counts. A failure on the new side never blocks a sign-in.
- **An admin-only token slot (#904).** `POSTERN_API_TOKEN_ADMIN` reaches the
  admin routes and nothing else: it cannot read, send, delete or organize
  mail. Its audit rows name the `svc_admin` service principal. Set and rotate
  it with `wrangler secret put POSTERN_API_TOKEN_ADMIN`; unset changes
  nothing.
- **The principal tables are dual-written (#854 M2).** Every user and agent
  identity write updates the principal, credential and address tables in
  the same batch. `GET /api/admin/principals/parity` reports any row where
  the two disagree. Reads are unchanged.
- **The principal layer, phase M1 (#854).** The `principals`, `credentials` and
  `principal_addresses` tables, the six static token slots as service
  principals, and `POST /api/admin/principals/backfill`, which copies agent
  identities (keeping their `idn_` ids) and human users in. Idempotent and
  convergent. Store only: every credential resolves exactly as before. See
  `docs/IDENTITY.md` section 6.
- **Webmail sessions name their human principal (#854 M2).** Each sign-in
  records the principal behind it (created at sign-in if the backfill has
  not reached that login), and a grant or audit row can name a human
  principal as grantor and actor. Nothing new authorizes from it yet; it is
  what #740 S5 builds on.
- **The `send_as` power (#740 S4).** An agent holding a `send_as` grant
  sends as the human by naming the address as `from`: From is the human
  with the human display name, `Sender:` is the agent, Reply-To is the
  human, and the response reports `from` and `sender`. Each send writes a
  `delegation.send_as` audit row before dispatch, fail closed. It needs a
  transport that can set `Sender:`: on the default Cloudflare transport
  the send is refused with `422 E_SEND_AS_UNSUPPORTED`, never sent
  without one (Cloudflare feature request: #896). The relay `/dispatch`
  body gains an optional `sender`. See `docs/DELEGATION.md` section 4.5.
- **Webmail: agent access to your mail, and activity on it (#740 S5).**
  Signed in with a session, a person sees in Settings which agents may act
  on their own address and what each may do, gives or removes that access,
  and reads the audit rows about their address. Not offered in token
  mode; hidden on a server without the routes.

### Changed

- **An organize audit row names whose mail it touched (#740 S5).** Its
  `detail` carries `address` (the granted human) instead of `granted` (every
  granted address); a message two granted humans both receive gets a row
  for each.
- **Deploy runs the principals backfill (#901).** `.github/workflows/deploy.yml` calls it after
  the deployed artifact is verified, waits until `/health` reports the tag, and fails the release
  on a missing `POSTERN_DEPLOY_ADMIN_TOKEN`, a non-200 or a malformed report. Address conflicts
  are warnings that name principal ids, never addresses (Actions logs are public).
  `deploy/postern.mjs install` and `upgrade` make the same call with the install's own token.
- **The operator is named in the audit log (#854 M1).** Rows the admin
  routes write now carry actor `service` / `svc_both` instead of
  `operator` with no id. Older rows are unchanged.
- **CI refuses CHANGELOG lines added to a released section.** A new
  `release-gate` step fails when a change adds a line inside an
  already-released `## vX.Y.Z` section of `CHANGELOG.md`; entries belong
  under `## Unreleased`. A clean merge after a release can put an entry
  there with no conflict, which is what this catches. A deliberate edit to
  released notes passes with the commit trailer
  `Changelog-History-Edit: <reason>`.
- **The webmail page allows its script by hash, not `'unsafe-inline'`.**
  The served CSP lists the sha256 of the page's one inline script, which
  `npm run sync-webmail` computes, so a script that is not the page's
  own does not run. `style-src 'unsafe-inline'` is unchanged.

### Fixed

- **MCP bounds the API URL, path ids, and returned bodies.** The API URL must
  be https, or http on localhost. An id that is empty, `.`, or `..` is
  refused. A long message body is cut and marked truncated, and the startup
  line shows only the API origin.
- **A sign-in survives a failure on the principal side (#854).** If the
  principal lookup at sign-in fails, the session is minted without one
  (the self-service routes then ask for a fresh sign-in) instead of the
  sign-in failing with a 500.
- **A refused address names the field.** An invalid to, cc, bcc, from, or
  reply-to value is reported by field name. A reply whose stored address
  cannot be used names the header it came from.
- **Door session edges.** The IMAP wire trace redacts every received line of a
  LOGIN or AUTHENTICATE until the tagged response. Plaintext is refused on
  port 993; set a certificate, or use port 143. Submission backend errors log
  the username length, not the username. An APPEND places a stored row only
  when `delivered_to` includes the session viewer. An old row that omits
  `deliveredTo` still uses its `to` address. The global auth cooldown is off
  unless `AUTH_THROTTLE_GLOBAL_MAX_FAILURES` is set.
- **Python client requests.** Authorization is not sent on a cross-origin
  redirect. Returned `bodyText` and `bodyHtml` are capped (default 64 KiB,
  `POSTERN_MAX_BODY_CHARS`) and flagged with `bodyTruncated`. An id that is
  empty, `.`, or `..` is refused before a path is built. A base URL must be
  https except on localhost, must not carry userinfo, and its query is not
  kept.
- **MCP results mark every sender-written field as untrusted.** Search, list,
  get, thread, and attachment results name those fields and say they were
  written by the sender.
- **Attachment download.** `postern attachment` without `-o` writes only the
  final path segment of the remote name, refuses an empty or hidden name, and
  does not replace a file that already exists. `-o` still writes the path you
  name.
- **Submission deadlines.** The submission listener has a read timeout and a
  write timeout (default 5 minutes each). The read timeout is an idle limit,
  refreshed on each read. Open connections are capped globally
  (`SUBMISSION_MAX_CONNECTIONS`, default 200) and per source address
  (`SUBMISSION_MAX_CONNECTIONS_PER_IP`, default 20). Zero means no cap. The
  per-source cap uses the address from a trusted PROXY header when one is
  present. After that header is read, the door puts back the read deadline
  the protocol had set.
- **IMAP APPEND size.** A literal larger than `POSTERN_IMAP_MAX_APPEND_BYTES`
  (default 22 MiB, the same ceiling as the worker import) is refused before
  the bytes are read. The tagged reply starts `NO [TOOBIG]`. `CAPABILITY`
  advertises `APPENDLIMIT`.
- **Door throttle key.** The throttle key is canonicalized like the Worker's:
  the ECMAScript trim set, then lower-case. In system (PAM) mode the key is
  the local part before `@`. native and ldap keep the whole trimmed name.
- **Webmail shows attachment names with hidden characters made visible.**
  Control and invisible format characters in an attachment filename are
  shown as `[U+XXXX]`, the name is isolated left to right, and the
  download name replaces each such character with `_`.
- **The webmail remote-content notice counts every remote reference.**
  SVG image, use and feImage links, CSS url() written with escapes,
  @import of a plain string and image-set() strings are counted and
  removed from the reading frame; a URL inside a CSS comment is not
  counted.
- **Webmail: the agent-access checkboxes sit beside their text.** In
  Settings, each "It may" checkbox showed above and to the left of its
  label, because the general input height applied to it.
- **The relay builds with Go 1.27.4.** `relay/go.mod` (`toolchain`) and
  `relay/Dockerfile` (`FROM golang:1.27.4-bookworm`) move together; the
  standard library in 1.27.4 clears GO-2026-6859 in `net/http`.

## v1.11.0

MINOR. Delegation grants are enforced: an agent can read, organize and quote a human's
mail under an explicit, audited grant (#740 S2 and S3).

**Upgrade.** Unset `AGENT_READ_SCOPE` means `estate`: an upgraded deploy keeps the
estate-wide agent read until the operator sets `AGENT_READ_SCOPE = "granted"`. The
installer writes `granted` for a new install and does not add it on upgrade.

### Added

- **Delegation grants enforce `read` and `organize` (#740 S2, #860).** The
  `AGENT_READ_SCOPE` flag (`estate` or `granted`; an unknown value fails
  closed to `granted`). Under `granted`, an agent reads its own address
  plus the addresses it holds a grant on. An `organize` grant widens mark
  read, flags and move to the granted address's mail, and every such
  write is audited in the same batch. `GET /api/whoami` reports
  `delegations`. See `docs/DELEGATION.md` section 4.
- **The `quote` power (#740 S3, #892).** A `quote` grant lets an agent reply
  to, quote and forward the granted address's mail, under either
  `AGENT_READ_SCOPE` value. Each such quote writes a `delegation.quote`
  audit row before it is sent, and nothing is sent if that row cannot be
  written. See `docs/DELEGATION.md` section 4.4.

## v1.10.1

PATCH. Fixes across inbound, the installer and CI. Upgrade to pick them up; no config change
is needed.

**Upgrade.** Migration `0018` (adds `messages.claimed_id`) is additive and is applied by the
deploy. A self-hosted install picks up the installer changes the next time it runs
`node deploy/postern.mjs`.

### Fixed

- **The reply and forward quote follows the caller's read scope.** A
  static token that cannot read (`POSTERN_API_TOKEN_SEND`) no longer
  quotes or forwards a stored message: the source is not found, as on the
  read routes. `both` and `read` tokens and bound identities are
  unchanged.

- **The send-only token can reply again, to the thread's existing
  parties.** `POSTERN_API_TOKEN_SEND` replies to a stored message as
  documented: recipients come from the stored message, and a caller `cc`,
  `bcc` or `quoteOriginal` is refused with `400`. Forwarding a stored
  message with that token stays not found.

- **The legacy `EmailService` RPC entrypoint is send-only, as documented.**
  It exposes `send` and `reply` only (no `get`, `thread`, `list` or
  `search`) and follows the same rule as the send-only token: a reply
  goes to the thread's existing parties, and nothing is quoted or
  forwarded. `MailboxService` is unchanged.

- **HTML-to-text conversion runs in one pass.** Mail with only an HTML
  body is converted to its stored text body by a single linear scan, and
  the converter reads at most the first 512,000 characters, the same bound
  as the stored HTML. Output on ordinary HTML is unchanged.
- **Sign-in attempts are counted atomically.** Webmail sign-in, change
  password and first-run setup now reserve each attempt before the
  password check, so attempts made at the same time are each counted
  toward the lockout.
- **`/api/smtp-auth` is throttled at the Worker** on the canonical
  username (AUTH-CONTRACT.md section 5d), sharing the account budget with
  webmail sign-in. A locked account answers `200 {ok: false, error:
  "E_AUTH_THROTTLED"}`.

- **A Date header that does not parse falls back to the receive time.**
  Mail whose Date header is not a valid date is stored with the time it
  was received as its date. The IMAP APPEND import uses the same rule.

- **Thread resolution looks up its candidates in one query.** A message's
  thread is resolved from its In-Reply-To and its 20 most recent
  References (`MAX_THREAD_REFERENCES`), deduplicated, in a single D1
  query. The parent is chosen in the same order as before.

- **"Authored by" means sent by postern.** Read access, the account
  view, the Sent lens and the Sent folder count treat a message as
  authored by V only when postern sent it as V (direction `outbound`).
  An inbound message whose From header names V is reachable by V only
  when it was delivered to V. Semantic and hybrid search apply the same
  rule as the SQL paths.

- **Thread resolution prefers a trusted message for a shared
  Message-ID.** A different message that arrives with a Message-ID already
  held by another is still stored under its derived id, and now records
  the id it arrived with (`claimed_id`, migration `0018`, additive,
  applied by the deploy). For that id, threading picks the holder when it
  is trusted, else a trusted claimant, else the holder. A read by id still
  returns the first message stored under it: `docs/CONTRACT.md` states
  this, and the MCP `mailbox_get` description tells agents to check
  `trusted`.

- **A member's send threads only through mail that member can read.**
  When a bound identity or session sends with In-Reply-To or
  References, the parent is looked up among messages it can read; any
  other id starts a new thread, as an unknown id does.

### Changed

- **Installer inputs are checked strictly (#873).** `--hostname` must be a plain hostname
  under the domain, a second run waits on a per-install lock, an interrupted run leaves no
  secrets file behind, and the documented token no longer asks for Email Routing Addresses.
- **Uninstall removes the `_dmarc` record that install created (#863)**, and only if it is
  unchanged since; an existing DMARC record is never touched.
- **CI:** every GitHub Action is pinned to a full commit sha (#868); the production deploy
  job runs in the `production` environment (#885); the one-off unscoped-package deprecation
  workflow is removed (#883).

## v1.10.0

MINOR. Runtime agent identities and delegation grants (the first two slices of #740), an
uninstall command and an Email Routing report for the installer, PBKDF2-SHA512 for native
credentials, and write-scope and redirect fixes.

**Upgrade.** Migrations `0016` (agent identities, audit log) and `0017` (delegation grants) are
additive and are applied by the deploy. Apart from the write-scope fix below (an existing
`POSTERN_SEND_IDENTITIES` entry that holds `organize` without `read` is now held to its own
address), nothing changes for an existing deploy until an operator mints an identity or a grant.
Existing SHA-256 password hashes keep verifying and are upgraded to
SHA-512 on the next successful sign-in. The MCP changes below ship on the separate
`postern-mcp-v*` track, not with this tag.

### Added

- **Runtime agent identities (#846, #801).** `POST`, `GET` and `DELETE /api/admin/identities`
  mint, list and revoke agent credentials without a redeploy. The token is returned once and
  only its hash is stored. A revoke takes effect on the next request, and every mint, list and
  revoke is written to the new `audit_log` (`GET /api/admin/audit`). The Python client gains
  `mint_identity`, `list_identities`, `revoke_identity` and `list_audit`.
- **Delegation grants (#852, #740 S1).** `POST`, `GET` and `DELETE /api/admin/delegations` record
  which agent may act on which address, with the powers `read`, `organize`, `quote` and
  `send_as` (every grant includes `read`). The grantee must be a live identity. Grants are
  stored and audited; enforcement arrives in a later release. Python client:
  `grant_delegation`, `list_delegations`, `revoke_delegation`.
- **Send results report the From used (#847, #804).** Send, reply, forward, draft send and the
  `/send` alias return `from`, the address actually used (a bound identity overrides the
  caller's).
- **`postern uninstall` (#849, #831).** Removes a self-hosted install. It never disables Email
  Routing (that would delete the zone's MX, SPF and DKIM); it disables only a catch-all that
  points at its own Worker. Mail is kept by default; `--delete-data --confirm-delete <domain>`
  exports D1 to a mode-600 file first. Every printed line and error is redacted.
- **`postern routing` (#848, #802).** A read-only report naming every Email Routing address
  that does not reach the Worker, with a weekly workflow when `ROUTING_REPORT_DOMAIN` is set.
- **MCP `mailbox_recipients_recent` (#845, #805)**, on the `postern-mcp-v*` track.
- **Identity design (#861, #854).** `docs/IDENTITY.md`: one principal layer for humans and
  agents. Design only; the rulings are recorded on #854.

### Changed

- **Native credentials hash with PBKDF2-SHA512 (#851, #828)** at the 100,000-iteration Workers
  cap; legacy SHA-256 rows verify and are re-hashed on the next successful sign-in.
- **Installer re-run keeps the recorded hostname and admin (#862, #855)** unless they are
  passed explicitly.
- **Live docs no longer describe retired infrastructure (#850, #806).**

### Fixed

- **Write scope binds to the bound identity (#857).** An identity's write scope (flags, move,
  seen) now binds to its bound address whatever its other caps; previously a token without
  `read` could organize outside its own address. Applies to runtime agent identities and
  `POSTERN_SEND_IDENTITIES` entries alike. Static tokens and webmail sessions are unchanged.
- **The posternonline.com apex redirect keeps the demo host for every request path (#859).**
- **The installer's routing checks name the permission they need (#848):** Zone Settings, not
  Email Routing Rules.

## v1.9.0

MINOR. Native webmail sign-in and human user management, a one-command
self-host installer, and the webmail redesign.

**Upgrade.** Unset `WEBMAIL_AUTH_BACKEND` stays `off` (D-AUTH-3, #815).
A deploy that already has logins does not turn webmail sign-in on by
itself. Set `WEBMAIL_AUTH_BACKEND = "native"` to enable it. The installer
writes that for a new install and does not add it on upgrade.

### Added

- **Human user management (#810).** `GET`/`POST /api/admin/users`,
  `GET`/`PATCH`/`DELETE /api/admin/users/{u}`,
  `POST /api/admin/users/{u}/password` (the `both` token), and
  `postern admin users` in the Python CLI. Self-service
  `POST /api/session/password`. Disable, a password reset, a `from`
  change, and delete end that user's webmail sessions. The legacy
  `POST /api/admin/smtp-credentials` reads the `password` field the route
  table declares (`secret` stays an alias) and is body-capped. Migration
  `0015` (additive) adds `webmail_sessions.username` and
  `smtp_credentials.display_name`.
- **First-run setup (#791, #815).** `POST /api/setup` creates the first user
  from the browser. It is armed only when `WEBMAIL_AUTH_BACKEND` is
  explicitly `native`, the `POSTERN_SETUP_TOKEN` secret is at least 32
  characters, and `smtp_credentials` has zero rows. `GET /api/session`
  reports `setupRequired`. While the backend is `off`, a session cookie
  is ignored on `GET /api/session`, refresh, and change password.
- **Webmail sign-in (#818, #822).** Sign-in, the token gate, and the
  first-run screens (#818). Change password in Settings (#822).
- **Webmail redesign (#799, #808, #811, #812).** Design tokens with
  system, light, and dark themes (#799). Responsive layout, type scale,
  and button hierarchy (#808). Calmer list, reading header, compose, and
  empty and loading states (#811). Accessibility pass: landmarks, focus,
  and list keyboard navigation (#812).
- **One-command self-host installer (#807).**
  `node deploy/postern.mjs install`, `upgrade`, and `rollback` stand
  Postern up in the operator's own Cloudflare account. Preflight is
  read-only and collects every refusal before any write. Each apply step
  is an ensure against live state, so a second run writes nothing and a
  stopped run resumes. Upgrade records a D1 Time Travel bookmark and the
  replaced Worker version; rollback uses them (D1 restore only with
  `--restore-db`). The first admin is created through
  `POST /api/admin/users`. Secrets go to a mode-600 file; output prints
  the path, never the values.

### Changed

- **New usernames (#823, #824).** A new username must be a 1 to 64 character
  login of `a-z`, `0-9`, `.`, `_`, and `-`, with no leading, trailing, or
  double dot, optionally followed by `@<ALLOWED_FROM_DOMAIN>`. `+` is no
  longer accepted. Anything else answers `400 E_INVALID_USERNAME`.
  Existing rows are not re-validated. A bare login binds to
  `login@<ALLOWED_FROM_DOMAIN>`.
- **Relay dependency (#839).** `github.com/emersion/go-smtp` moves from
  0.25.0 to 0.25.1.
- **Inbound types (#840).** `@cloudflare/workers-types` moves from
  5.20261106.1 to 5.20261107.1.
- **MCP test toolchain (#841).** The resolved `vitest` in `mcp/` moves
  from 5.0.5 to 5.1.0 (`mcp/package.json` still allows `^5.0.5`).
  `mcp/package.json` `version` stays 1.7.0; MCP still releases on
  `postern-mcp-v*`.
- **Webmail end-to-end toolchain (#842).** `@playwright/test` moves from
  1.64.1 to 1.65.0.
- **Inbound test toolchain (#843).** Resolved `vitest` moves from 5.0.5
  to 5.1.0. `@vitest/coverage-istanbul` moves from `^5.0.5` to `^5.1.0`.

### Fixed

- **Native credentials on Cloudflare (#821, #825).** The deployed Workers
  runtime refuses PBKDF2 above 100,000 iterations. The hash target was
  210,000, so on the edge no login could be created (502) or verified.
  The target is now PBKDF2-SHA256 at 100,000. A stored hash above the cap
  (it could only have been made outside the Worker) answers exactly like
  a wrong password, at the same cost, and logs a config error naming the
  account. An operator password reset fixes it. A row hashed below
  100,000 is re-hashed at 100,000 on the next successful sign-in.
- **`sessionsEnded` on change password counts only the other sessions
  (#826, #827).**
- **`/api/smtp-auth` body (#829, #830).** The route contract declares
  `username` and `secret`, matching the handler and both real callers.
- **Search cursor on semantic and hybrid (#814).** Those modes are
  score-ranked and never read `cursor`, so a cursor taken from an `fts`
  page was accepted and then dropped, and the caller was told the page
  continued. The HTTP edge now returns `400 E_VALIDATION_ERROR`, and
  `store.search` throws the same refusal for the RPC door. `fts` and
  `substr` still page on that cursor, and so does a search that omits
  `mode` (that default is `fts`).
- **IMAP LIST patterns (#816).** Matching is a linear-time glob.
  `*` and `%` keep their RFC 3501 meaning, and `%` does not cross the
  hierarchy delimiter.
- **Sign-in card styles (#833).** They no longer leak onto the
  Authentication disclosure.
- **IMAP LDAP wire tests (#788).** Each test removes its tempdir.

### Docs

- Human account contract: user management, change password, and first run
  (#793).
- `DEPLOY.md` rewritten around the one-command installer (#809).
- First-run setup and creating the first user (#836). Section 1: the
  installer creates the first admin through `POST /api/admin/users` and
  neither needs nor sets the setup secret. Section 4: logins come from
  `POST /api/admin/users` or `postern admin users create`. New "First run
  in the browser" and Appendix A2b, "Create the first user".
- Webmail README screenshots and feature list after the redesign (#834).
- Passkeys (WebAuthn) sign-in is a design note only. It is not shipped
  (#817).

## v1.8.0

MINOR, because a default changes (see BREAKING below).

### LDAP: the directory certificate is verified by default

**BREAKING for self-hosters using `AUTH_BACKEND=ldap` with no TLS trust knob.** With neither `LDAP_TLS_CA` nor `LDAP_TLS_PIN_SHA256` set, the IMAP door (Python) used to encrypt the directory channel without checking the certificate, and logged a startup warning. It now verifies the directory certificate against the system roots and the `LDAP_URL` host, on both `ldaps://` and StartTLS, and refuses the login before the bind if the certificate does not verify. **A directory on a private or self-signed CA now fails closed: set `LDAP_TLS_CA` (pin the CA) or `LDAP_TLS_PIN_SHA256` (pin the leaf) to restore it.** The warning is gone with the state it described.

The SMTP relay (Go) already verified `ldaps://` by default, but its no-knob StartTLS path set no TLS ServerName, so it refused every handshake and could not connect at all. It now sends the `LDAP_URL` host and verifies against the system roots.

Both doors are covered by real-handshake tests (`relay/auth_ldap_default_tls_wire_test.go`, `imap/posternimap/tests/test_ldap_tls_wire.py`): an untrusted or wrong-host certificate never receives the bind password, a trusted one does, and both pins still work. CI now installs the IMAP `[ldap]` extra so these run on every PR.

Also: the relay's leaf pin (`LDAP_TLS_PIN_SHA256`) runs in `VerifyConnection`, which also covers resumed TLS sessions (#785).

## v1.7.1

PATCH. Two security fixes; both are behaviour changes for self-hosters, so read them.

### Inbound `trusted` now requires an aligned DMARC or DKIM pass (GHSA-2m2g-5f3x-822j)

Before, mail was marked `trusted=1` when its header From domain was on `TRUSTED_SENDER_DOMAINS` and SPF or DKIM passed for ANY domain, or when no authentication data was present. The DMARC verdict was not consulted. Mail spoofing an allowlisted domain could be stored as trusted and shown as trusted to agents.

Now `trusted=1` needs exactly one From address, on the allowlist, AND either DMARC pass with `header.from` equal to the From domain, or a first DKIM verdict of pass with an aligned `d=`. The receiving server's `Authentication-Results` are parsed strictly and fail closed. **An allowlisted domain that publishes no DMARC record and does not sign with an aligned DKIM key is no longer trusted, even when SPF passes**; publish DMARC or sign with DKIM to restore it. Mail arriving through the relay's SMTP intake carries no verdicts and is now always untrusted. See `inbound/README.md`.

### Caller header names are validated on every transport (GHSA-v565-q4qw-mv89)

Before, a send request's custom header NAMES were passed verbatim on the relay transport, so a caller holding a valid send token could add a second `From:` or a `Sender:` header. The Cloudflare transport was not affected.

Now header names must be RFC 5322 field names (printable ASCII without a colon) of at most 76 characters, and the reserved set (address, routing, MIME and authentication headers, including `From`, `Sender`, `Reply-To`, `Message-ID`, `Content-*`, `Authentication-Results`, `ARC-*`, `DKIM-Signature`) is refused with HTTP 400 on every transport, in both the Worker and the Go relay. **A request that previously had a reserved header silently dropped is now refused.**

Also: the From quote scan is linear, and From values over 2048 characters are untrusted.

## v1.7.0

MINOR, and **one entry is a change to a DEFAULT that widens what an agent credential can
read.** Read that first; everything else is additive.

### An agent credential now reads the mail addressed to the humans on the deployment (#718)

**This is on by default and there is no key that turns it off.** If you give an agent a
per-identity registry entry in `POSTERN_SEND_IDENTITIES` whose `scopes` include `read`,
that credential can read mail addressed to every address on the deployment, not only its
own. A self-hoster inherits this on first run.

It is deliberate. Postern is email for agents AND humans, and an agent that cannot read the
humans' mail does not deliver the product; an agent asked to find last month's invoice has
to be able to find it in the mailbox it was delivered to. The capability is documented in
README's agent section and in DEPLOY.md rather than buried here.

**One boundary did NOT move, and one is narrower than it looks:**

- **The widening follows the CREDENTIAL, not the person, and this is the trap.** It keys on a
  registry Bearer and never on a session cookie, which is correct, but **cookie sessions
  exist only when you set `WEBMAIL_AUTH_BACKEND = "native"`, and unset is the DEFAULT.**
  Default webmail is BYO-token and sends `Authorization: Bearer`. So a human who pastes a
  read-capable registry token into webmail reads the estate: the worker sees a registry
  Bearer and cannot tell there is a browser on the other end. Being a person in a browser is
  not what scopes you. To scope someone to their own mail, give them a cookie session, or a
  token whose `scopes` omits `read`.
- **The widening is READ only.** Marking read, flagging, filing, and what a reply or forward
  may quote all stay bound to the agent's own address. So an agent can read a message it
  cannot act on. That asymmetry is intentional for now; delegated read AND send with an
  audit trail is tracked separately and is where the write side belongs.

**UPGRADING FROM 1.6.0: check `POSTERN_SEND_IDENTITIES` BEFORE you deploy.** Any existing
entry whose `scopes` already include `read` widens the moment this version goes live. You add
nothing for this to take effect and nothing prompts you.

**If that reach is wider than you want:** an entry whose `scopes` omits `read` is refused on
every read route, and that is the supported way to run an agent that can send and cannot
read. Every read response carries `identityScope`, so
`curl -sH "authorization: Bearer <token>" "$BASE/api/whoami"` tells you what a credential
actually reaches rather than leaving you to infer it.

### Every read-scoped route now states the scope it was answered under (#717)

`identityScope` was on `GET /api/messages` and `GET /api/search` since v1.5.0. It is now on
**every** read-scoped route, including the misses: `GET /api/messages/{id}` and its 404,
both attachment 404s, `GET /api/threads/{id}`, `GET /api/folders`, and
`GET /api/recipients/recent`. A scoped read previously returned `count: 0`, `messages: []`
or a 404 and said nothing about having been narrowed, so "not your mail" was
indistinguishable from "no such mail".

**The 404 is still ONE answer.** The refusal body is byte-identical whether an id is absent
or withheld, and both attachment refusals share one body. Nothing says "this message exists
but is not yours", because that would leak existence. The field rides on hits as well as
misses for the same reason: present only on a miss, its presence would itself be the oracle.

**`cursor: null` on a thread read is a claim about what YOU may read, not about the thread.**
Under `kind: "estate"` it means the whole thread; under `member` or `role` it means every
message you are allowed to see, with the rest omitted and not counted. That was true for any
bound member since role queues arrived in **v1.2.0** (#425) and only now says so.

**The npm MCP package does not relay this yet.** `@skyphusion/postern-mcp` is published at
1.4.1 and carries no `identityScope` at all. The in-tree client that relays it rides its own
`postern-mcp-v*` tag and has not been cut, so an MCP caller cannot see the field even against
a 1.7.0 worker.

### `postern-client` relays it, and gains two envelope methods (#730)

- **New:** `get_message_envelope()` and `get_folders_envelope()` return
  `{message, identity_scope}` and `{folders, identity_scope}`. `get_thread_page()` gains
  `identity_scope` in its existing dict.
- **Unchanged on purpose:** `get_message()` and `get_folders()` return exactly what they
  returned in 1.6.0, and now delegate to the envelope methods. A `None` from `get_message()`
  still does not prove absence under a scoped read, which is what the envelope is for.
- **CLI:** `postern get` and `postern folders` emit the same stdout as 1.6.0. `--envelope` on
  either emits the envelope instead. `postern get` no longer prints a bare
  "message not found": it states the scope the miss came out of, and when the server reports
  no scope it says so rather than picking a side.

### Fixed

- The organize **regression guard** in `inbound/smoke.mjs` could not fire, because the secret
  it reads was never set, so a worker that had lost the `organize` scope wall would have
  passed the live smoke. It is now wired, and it runs **wherever the guard token is
  configured**: either `POSTERN_SMOKE_NO_ORGANIZE_TOKEN`, or the repo variable
  `POSTERN_SMOKE_API_TOKEN_IS_READ_ONLY = "true"` declaring your API token read-only. With
  neither set it reports its declared GAP rather than asserting anything, so a self-hoster who
  configures nothing gets the GAP and not a false pass (#692).
- `inbound/smoke.mjs` published its coverage ledger only on a green exit, so one failed probe
  erased the coverage statement for everything behind it and an absent GAP line meant either
  "covered" or "never reached". Coverage is now a three-state ledger reconciled from an exit
  handler, and an unreached property prints NOT REACHED (#720).
- The MCP organize-gate control deep-equalled a frozen tool list, so it broke on every new
  read tool while staying silent on the one thing a read-scope leak looks like. It now asserts
  the property, and a separate case fails if an organize tool carries `scope: "read"` (#714).
- Five more IMAP end-to-end test classes settle the server side before the reactor check,
  removing a `DirtyReactorAggregateError` flake (#716).

### Docs

- The retired fleet topology (a bastion, a private VLAN, a directory host) is gone from the
  release, proxy and design docs, and from 10 files across four languages including a
  Dockerfile and `imap/.env.example`. Two of those lines were not merely stale but **wrong**:
  they asserted that per-IP throttling is blind, which is false wherever PROXY protocol is
  configured (#723, #737).
- `docs/CONTRACT.md` records that surveying a thread through
  `GET /api/messages?thread=<id>` is **not** the same read as `GET /api/threads/{id}`, in four
  ways, two of which no response announces (#734).
- The IMAP proxy's MIT licence is stated in NOTICE and README, and `imap/LICENSE` ships (#722).
- The public demo mailbox is disclosed in the privacy and legal docs (#721).

## v1.6.0

MINOR: **one** new endpoint (`GET /api/whoami`), two new request parameters, the
`organize` token slot, and the Go side of the relay moving onto a toolchain that
still returns a verdict.

**A thread read is now paginated, and that lands differently on the two interfaces
(#706, #649).** Read both before upgrading.

**1. A SIGNATURE break, service bindings only.** `MailboxService.thread()` returns
`Promise<Page<StoredMessage>>` where it returned `Promise<StoredMessage[]>`.
`Page<T>` is `{ items: T[]; cursor?: string | null }` (`inbound/src/store.ts`), so a
Workers caller that iterated the result must now read `.items`. That RPC is one of
the three documented ways to consume postern (README, `docs/CONTRACT.md`,
`docs/INTEGRATION.md`), so this is a real break, not an internal detail, and it is the
change most likely to fail your build. It is not quite the only one: `MailboxService.search()`
returns `Promise<Page<SearchHit>>`, so the `snippet` removal noted under Fixed can also fail a
TypeScript caller that referenced `hit.snippet` through the RPC. That field never had a producer
and always evaluated to `undefined`, so such a caller was reading dead code, but it will still
stop compiling.

**2. A BEHAVIOUR change over HTTP, additive in shape.** `GET /api/threads/{id}`
keeps `messages` with the same name, position and array type and adds `cursor`, so
nothing deserialises differently. **But the default is now bounded at 20 messages**
(`THREAD_DEFAULT_LIMIT`), where the route previously returned the entire thread with
no limit. An HTTP caller that ignores `cursor` therefore gets a silently truncated
conversation on any thread longer than 20. To read a whole long thread, follow the
cursor or pass an explicit `limit`. Our own webmail is such a caller and had to be
taught this in the same release: it now prints "first page" beside the count rather
than implying the page length is the thread length.

The Python client is unchanged for existing callers: `get_thread()` still returns a
list, with `get_thread_page()` added alongside. No other interface in this release
changes incompatibly.

No `PROJECTION_VERSION` or `POSTERN_IMAP_UIDVALIDITY` bump: the wire format and the
door projection are unchanged. One declared-but-producerless field is removed, noted
below.

### Operator action: none for a deployment; one for a service-binding caller

- **`POSTERN_API_TOKEN_ORGANIZE` is a new, OPTIONAL worker secret slot (#692, #694).**
  It issues the `organize` scope on its own: `POST /api/messages/seen`, `/flags` and
  `/move`, and nothing else. It cannot read, send, hard-delete, reach admin, or write
  through the `imap` seam, and it does NOT cover `GET /api/folders`, which is a read.
  **With the slot unset nothing changes**, which is the state every existing
  deployment is in: an `imap` token still satisfies `organize`, and a `read` token is
  still refused on those three routes. Set it only if you want a bearer that can
  manage read state, flags and placement without holding `imap`. See `DEPLOY.md` and
  `docs/AUTH-CONTRACT.md`.

### Added

- **`GET /api/whoami` (#701).** A Bearer caller can ask what its own scope is instead
  of discovering it from a 403. Correctly `read`-scoped: a caller with no read
  capability gets the estate-level answer rather than a member view.
- **`countOnly` on `GET /api/messages` (#702).** Returns the match count under the
  rows' own predicate, so a count and a page agree by construction rather than by a
  caller reimplementing the filter.
- **`seen`, `flags` and `move` as organize-scoped MCP tools (#645, #700).** They
  register only when an organize-capable bearer is configured, and they are mutating
  and opt-in. Shipped on the `postern-mcp-v*` train, which keeps its own ledger.

### Fixed

- **A thread read is bounded, and the truncation is visible (#706).** An unbounded
  thread fetch could return an arbitrarily large body; it is now capped and says when
  it dropped something, rather than silently returning less than was asked for.
  **This is the change described at the top of this section**, on both interfaces: the
  RPC signature becomes `Page<StoredMessage>` so the bound and the cursor are
  expressible at all, and over HTTP the shape is unchanged while the default becomes
  bounded.
- **`snippet` removed from the wire type (#699).** It was declared and no producer
  ever set it, so every consumer reading it got `undefined`. A field that cannot be
  populated is worse than an absent one, because it reads as empty rather than missing.
- **The IMAP seam presents the imap-scoped token on the organize routes (#686, #703).**
  It was sending a token that those routes refuse, so door-side organize failed on
  scope rather than on anything the caller did.
- **`field` outside `substr` mode is refused instead of echoed (#651, #698).** The MCP
  search accepted `field` in modes that ignore it and reflected it back in the
  response, which read as "applied".
- **The live smoke probe is pinned to one deployed version (#692, #695).** It could
  otherwise probe a mixed state during a rollout and report a failure that belonged to
  neither version.

### Relay and CI

- **Go toolchain pinned to `go1.26.9` and `golang.org/x/net` raised to v0.60.0
  (#707, #713).** v0.60.0 is the only release that clears the outstanding advisories.
  The `go` directive moved to 1.26.0 with it, which retired `GOTOOLCHAIN=go1.25.13` as
  a negative control; `relay/README.md` records `go1.26.0` as the lowest toolchain that
  still returns a verdict, and that a lower one exits 1 rather than going red.
- **CI asserts the scanned Go equals the shipped Go (#704, #711).** The vulnerability
  scan and the Dockerfile could previously disagree, so a clean scan said nothing about
  the binary that ships.
- **`mypy` now type-checks the server and threaded bodies, with
  `check_untyped_defs` on for clients and imap (#680, #696, #697, #708).**
- **`tag-preflight` asserts `inbound/src/version.ts` and counts its pins truthfully
  (#693).** `/health` reports that constant, so a release could previously ship a
  version string that disagreed with its own tag.
- **The IMAP test waits for the server side to close before the reactor check (#715).**
  Test-only; it was a race in the harness, not in the door.

## v1.5.0

MINOR: `organize` becomes its own token scope. Breaking in two narrow
configurations, both fail-closed and loud, each with a one-step operator action
below. No `PROJECTION_VERSION` or `POSTERN_IMAP_UIDVALIDITY` bump: the wire format
and the door projection are unchanged.

- **inbound: `organize` is now its own token scope (#685). BREAKING for two
  configurations, both fail-closed and loud.** `POST /api/messages/seen`, `/flags`
  and `/move` change stored state: read state, flags, and which folder a message
  sits in. They were declared `read`-scoped, on the argument that managing your own
  read state is a side effect of reading. That argument does not cover flags or
  placement, so the vocabulary had no term for "may change organize state".

  These three routes now demand `organize`. It is held by `both`, by an `imap`
  token, by a webmail session, and by a `POSTERN_SEND_IDENTITIES` entry that lists
  `organize` in its `scopes`. A `read` token does not hold it, so a token issued to
  read a mailbox cannot change what the mailbox looks like.

  `send` and `delete` were deliberately not reused: one scope name should mean one
  power, and overloading either would hide the distinction again.

  What this does NOT change: whose mail a caller reaches. The viewer predicate is
  independent of the scope wall, so a registry entry granted `organize` still
  touches only its own mail, and a static token with no bound identity stays
  estate-wide exactly as before.

  **Action for operators, three cases.**

  1. An **IMAP door** whose primary token is `read`-scoped loses `\Seen`
     persistence and soft-move to Trash/Junk/Archive. Set `POSTERN_API_TOKEN_IMAP`
     to an `imap`-scoped worker token. Without it the worker answers
     `403 requires organize scope`. The door's own token selection for these three
     calls is tracked separately in #686.
  2. **Webmail sessions minted before this change** lack the `organize` capability,
     because capabilities are snapshotted into the session row at mint. Those
     sessions get 403 on mark-read, flag and move until the user logs in again. No
     action beyond a re-login.

  3. **A `POSTERN_SEND_IDENTITIES` registry entry**, and any **static `read` token**,
     used for these three routes. A registry entry grants `organize` only when its
     `scopes` array lists the string; `read` does not imply it, deliberately, so
     upgrading cannot silently widen an existing entry. Add `"organize"` to the
     `scopes` of any entry that files mail. A static `read` token cannot be granted
     it at all, by design: use `POSTERN_API_TOKEN_IMAP` (`imap`) or
     `POSTERN_API_TOKEN` (`both`) for a machine that files mail.

     This case was missing from the first draft of these notes, and it is the one
     that bit first: `inbound/smoke.mjs` calls these routes with its read-scoped
     `POSTERN_API_TOKEN`, so the v1.5.0 tag's live smoke probe went red while the
     deploy and the artifact read-back both passed. The script now takes an optional
     `POSTERN_ORGANIZE_TOKEN`, and when that is unset it asserts the 403 instead of
     skipping.

  A **read token** issued for sharing (the public demo token is one) now refuses all
  three routes. `README.md` previously said only that send, reply and delete were
  refused; it now states what a read token can and cannot do.

## v1.4.5

PATCH: relay stdlib CVE pin + inbound/mcp dep bumps. No
`PROJECTION_VERSION` or `POSTERN_IMAP_UIDVALIDITY` bump -- wire format and
door projection are unchanged; door image rolls from this tag are a Go
1.25.13 rebuild.

- **relay: bump Go toolchain to 1.25.13 (#585).** govulncheck (audit #107)
  flagged stdlib CVEs in `crypto/tls`, `net/http`, and `encoding/asn1`
  against `go1.25.12` (fixed in 1.25.13). Door image pin restored to
  lockstep with `go.mod` (`golang:1.25.13-bookworm`).
- **deps:** inbound Cloudflare toolchain (#582), postal-mime 2.7.6 (#584),
  mcp `@types/node` 26.2.0 (#583).

## v1.4.4

PATCH: SEO route host-gate, stable sitemap lastmod, `/health` version, CI fix.
No `PROJECTION_VERSION` or `POSTERN_IMAP_UIDVALIDITY` bump -- wire format and
door projection are unchanged (`/health` only gains a new field, additive);
door image rolls from this tag are image refresh only.

- **inbound: host-gate `/robots.txt` and `/sitemap.xml` to the
  posternonline.com demo zone (#579).** Both hardcoded the demo's canonical
  URLs and were served on every host, so a self-hoster following DEPLOY.md on
  their own mail domain served a robots.txt/sitemap.xml advertising OUR demo.
  Now 404 off the posternonline.com zone (apex or any subdomain), restoring
  exactly what production served before the SEO routes existed.
- **inbound: stable sitemap `<lastmod>` (#579).** `serveSitemap` computed
  `new Date()` at request time, so every crawl saw "modified today" forever
  and crawlers discount that. Replaced with a content-derived constant that
  only moves when the listed pages actually change.
- **inbound: `version` on `GET /health` (#579).** The wire could not answer
  "confirm the live Worker version" after a deploy (repo doctrine: verify the
  artifact, not the pipeline). Single-sourced in `inbound/src/version.ts`,
  guarded by a test against `inbound/package.json` (same pattern as the MCP
  advertised-version fix, mcp/#573).
- **ci: fixed `codeql.yml`'s `javascript-typescript` leg, and widened the
  matrix to actions/javascript-typescript/go/python (#579).** The
  `javascript-typescript` leg failed every run in `actions/setup-node`
  ("Dependencies lock file is not found") because the repo has no root
  lockfile (they live at `inbound/`, `mcp/`, `webmail/e2e/`); dropped the
  unneeded setup-node/install steps (both legs ran `build-mode: none`, so
  neither ever needed `node_modules`). Separately, main's STORED code-scanning
  results for `go` and `python` had gone stale (last default-setup upload to
  `refs/heads/main` 2026-08-06) because this workflow's push-to-main trigger
  displaced default setup's own publication for languages it never declared.
  Widened the matrix to all four languages the repo actually contains; `go`
  uses `autobuild` (it does not support `build-mode: none`) with
  `actions/setup-go` tracking `relay/go.mod`, `python` uses `build-mode: none`
  like the other two. Verified live: the workflow's own run now produces four
  `Analyze (...)` legs, all passing.
- **deps (dev-only): bumped transitive `nanoid` to 3.3.18 in `inbound/` and
  `mcp/` (GHSA-2v37-7h3g-55p8, #579).** A newly-disclosed high-severity
  advisory (`nanoid` custom generators can loop indefinitely when size is
  zero) started failing the required `npm audit --audit-level=high` CI gate
  on both packages; the same advisory affects `main` unchanged. `nanoid`
  arrives via `vitest -> vite -> postcss`, a dev-only chain that never reaches
  the deployed Worker or the published `postern-mcp` package. `npm audit fix`
  in each package touched only `nanoid`'s lockfile entry; neither
  `package.json` changed (`mcp/package.json`'s own version stays untouched --
  this is not the MCP republish).

## v1.4.3

PATCH: HEAD parity on `/` and `/health`. No `PROJECTION_VERSION` or
`POSTERN_IMAP_UIDVALIDITY` bump -- wire format and door projection are unchanged;
door image rolls from this tag are image refresh only.

- **inbound: HEAD 200 on `/` and `/health` (#566).** Probes that issue `HEAD`
  (not only `GET`) no longer 404 on the product landing or the health JSON door.
- **deps:** minor/patch bumps on main since v1.4.2 (Playwright e2e group, golang).

## v1.4.2

PATCH: public HTML landing at `GET /`. No `PROJECTION_VERSION` or
`POSTERN_IMAP_UIDVALIDITY` bump -- wire format and door projection are unchanged;
door image rolls from this tag are image refresh only.

- **inbound: product landing at `GET /` (#564).** Root no longer returns the JSON
  health body (browsers and crawlers hit a dead door). Serves a small HTML page
  with title, description, and link to `/webmail`. Uptime probes stay on
  `GET /health` only (`{"ok":true,"service":"postern"}`).
- **docs:** OPERATIONS + README point probes at `/health` and the demo root at the
  landing / webmail.

## v1.4.1

PATCH: webmail compose attachment race. No `PROJECTION_VERSION` or
`POSTERN_IMAP_UIDVALIDITY` bump -- wire format and door projection are unchanged;
door image rolls from this tag are image refresh only.

- **webmail: wait for attachment uploads before send (#560).** Compose serialized
  staged-file uploads and awaited the chain before `POST /api/drafts/{id}/send`.
  A quick Send after picking a file could race the upload POST, so the server
  dispatched with zero staged parts and the late upload 404'd after the draft
  was deleted. Send is disabled (label "Uploading...") while uploads are pending.
- **webmail: dual-cap token UX.** Empty send field falls back to the read token
  (v1.4.0 identity scopes with read+send on one secret). Pure read tokens still
  fail the send-capability probe and keep compose off.

## v1.4.0

MINOR: multi-person agent credentials and operator completeness for projection windows.
No `PROJECTION_VERSION` bump and no `POSTERN_IMAP_UIDVALIDITY` bump for this cut --
projection wire format is unchanged; door rolls are image refresh only.

- **inbound: identity-bound registry read (#544).** `POSTERN_SEND_IDENTITIES` entries
  accept optional `scopes: ["read"]` and/or `["send"]` (default `["send"]`). A
  read-capable registry token forces list/search/get/flags/move to that identity
  (+ role queues), same policy as a webmail session. Callers cannot widen via
  `to=`. Static estate `POSTERN_API_TOKEN` / `_READ` stay estate-wide by design.
  Registry never grants delete/admin. MCP: prefer per-person registry tokens in
  `POSTERN_API_TOKEN`; dual-cap tokens use `POSTERN_MCP_SEND=1`.
- **inbound: projection-version census (#520).** `POST /api/admin/reproject` with
  `{ "countOnly": true }` returns `{ total, atCurrent, notCurrent, projectionVersion }`.
  `reproject-sweep.mjs` takes the census after every run and FATALs a write run if
  `notCurrent > 0`.
- **imap: BODYSTRUCTURE Content-Type `name` unescapes residual backslash escapes
  (#534)** (sibling of #531 disposition filename).
- **relay: door image Go pin matches go.mod toolchain (#541)** (`golang:1.25.12-bookworm`).
- **ci: door image artifact smoke before production roll (#543)** (import/greeting
  before `dispatch-roll`). Topology scrub gate for fleet hostnames + RFC1918 (#527).
- **test: retire hand-copied dual-engine size goldens (#537)** in favor of the
  cross-engine byte harness.
- **docs:** SEND-IDENTITIES / AUTH-CONTRACT / MCP / OPERATIONS / DEPLOY aligned with
  the above (PR #557).

## v1.3.9

PATCH: clear inbound/mcp `npm audit --audit-level=high` gate (undici/postcss overrides; fast-uri/hono overrides) and dependency bumps already on main (e.g. mcp ip-address). Ship with tag-gated Worker deploy after CI is green.

## v1.3.8

**Incident patch. v1.3.7's door image could not start.** `imap/posternimap/rfc822.py`
carried a docstring example using the escape sequence `\udcc3\udca9`, meant to show
two backslash escapes as visible text. The docstring is a normal (non-raw) string, so
that sequence compiled to two REAL, unpaired UTF-16 surrogate code points in the
constant. CPython 3.13+ refuses to compile a module containing one; the door image is
`FROM python:3.14-slim`. The `imap` CI job, and separately `imap-image.yml`'s own
pre-build gate job, both pinned Python 3.12, which still tolerated it, so 686 passing
trial tests and a clean mypy run said nothing about the interpreter the image actually
ships. Two of three production doors went to 0/1 and the third flapped; service was
restored by rolling back to the v1.3.6 image (`9f7a768`) while this was fixed.

- **imap: the docstring escape no longer materializes as a live constant.** One line:
  the backslashes are doubled, so the example still shows the escape sequence as text
  without compiling it into one. The documented compat32 behavior is unchanged and the
  example itself was kept -- it is real, load-bearing documentation of what
  `header_text` relies on.
- **Both gates that missed it are now pinned to Python 3.14**, matching
  `imap/Dockerfile`'s `FROM` line: `ci.yml`'s `imap` job, and `imap-image.yml`'s own
  pre-build `gate` job, which is the literal step that stood between source and the
  `build` step that produced the broken image. A green suite on a different
  interpreter than production is not evidence about production.
- **New guard** (`imap/posternimap/tests/test_no_lone_surrogates.py`): walks every
  `.py` file's AST and asserts no string constant contains a lone surrogate code point
  (U+D800-U+DFFF), so this class cannot return silently.

**No UIDVALIDITY bump, no reproject sweep for this release.** Nothing about the
projection or the store changes -- v1.3.8 only fixes whether the door process can
start. Do not repeat v1.3.7's supervised-deploy steps here.

## v1.3.7

**Supervised deploy.** #529 changes the announced `RFC822.SIZE` for every existing UID
dated on days 1-9 of any month once the reproject sweep runs. The served `BODY[]`
bytes do NOT change -- the door's render was always correct and this release moves the
worker's projection onto it -- but RFC 3501 section 2.3.1.1 names the RFC-2822 size
among the data that must never change for a given mailbox + UIDVALIDITY + UID, so a
`POSTERN_IMAP_UIDVALIDITY` bump is a MUST, not a precaution. The practical reason is
the stronger one: clients cached the WRONG size for those UIDs, and the bump forces a
clean resync, which is the only reliable way to clear that cached bad state. Order and
steps are the same as #507: worker deploy, then the reproject sweep, then the door
image roll. Every intermediate point is safe on its own (a version-mismatched row
falls back to a live hydrate-and-measure, per `PosternIMAPMessage.getSize`), so the
ordering is about correctness of the final state, not about avoiding a crash
mid-rollout. Do not ship this without the window.

- **imap: an out-of-range `BODY[n]` no longer drops the connection** (#530). Twisted's
  `spew_body` has no error path for a bad section number: once `IMAP4Server` has
  written the untagged `* n FETCH (` prefix, any exception from a render accessor is
  unrecoverable, and `__ebSpewMessage` logs it and tears down the TCP connection. The
  door's own FETCH warm pass (#457) already ran every accessor read in a threadpool
  step wired to a clean tagged-BAD errback; it was swallowing the bad-index case along
  with genuine backend failures. Two raise sites needed covering, and the first pass
  only caught one: an out-of-range index (`getSubPart` on the root message and on a
  nested part), and a too-deep index into a part that is not itself multipart (raises
  `TypeError`, not `IndexError`, in Twisted's own walk -- found and closed in review
  before the gap could reach a live client). Gated end to end against a real Twisted
  `IMAP4Server` + `IMAP4Client`: a bad FETCH answers a tagged BAD, then a second, valid
  FETCH on the SAME connection answers with real content.
- **imap: `BODYSTRUCTURE` filename parameters no longer carry an extra layer of
  quoting** (#531). Twisted's own Content-Disposition parser
  (`_MessageStructure._disposition`) is a documented "poorly tested parser" that never
  strips the RFC 2822 quoted-string wrapper it is handed, unlike its Content-Type
  parameter handling, which does. `("filename" "repro-4096.bin")` was going out as
  `("filename" "\"repro-4096.bin\"")`. Fixed at the one place `BODYSTRUCTURE` is
  written to the wire, reversing the quoting with the exact inverse of the renderer's
  own escaping (so a filename containing a real quote character round-trips exactly,
  not merely "every quote character deleted"). The Content-Type `name=` parameter has
  an adjacent, smaller version of this gap (tracked separately as #534, not in this
  release): `unquote()` strips the wrapper but never undoes backslash-escaping.
- **inbound + imap: the Date header day-of-month is zero-padded on both sides**
  (#529). The worker emitted it unpadded ("1 Aug"); the door has always emitted it
  zero-padded ("01 Aug") via Python's `email.utils.format_datetime`. `projectRfc822Size`
  is just the worker render's byte length, so the cached `projected_size` was one byte
  short of the door's actual `BODY[]` for every message dated on days 1-9 of the month,
  roughly 30% of the mailbox at any given time. **PROJECTION_VERSION 3 -> 4**, in
  lockstep across both projectors. Gated by a real cross-engine harness
  (`imap/posternimap/tests/test_projection_cross_engine.py` + new
  `inbound/scripts/render-golden.mjs`) that runs BOTH renderers on the SAME input in
  ONE test and asserts byte equality directly, rather than two suites separately
  matching a hand-copied number -- which is how this shipped with both green in the
  first place. That pattern (each engine's suite comparing its own output to a
  hand-copied number in the other file, which looks like a cross-engine contract but
  is not one) is tracked separately for the other shared-golden tests.
- **imap: RFC 6855 `UTF8=ACCEPT`** (#504), behind a per-connection `ENABLE` gate.
  Twisted's `imap4` has no ENABLE support at all; the command, the capability, and the
  per-connection state are the door's own.
- **imap: one canonical string per stored header, and 8-bit APPEND refused on
  purpose** (#517). A stored `In-Reply-To` carrying raw 8-bit bytes had been served as
  THREE different strings by the same door, decided by whether anything else in the
  same FETCH had already forced hydration -- a summary-path fold per character
  disagreeing with a hydrated-path fold per byte, because Python's stdlib hands back a
  lossy `str()` of the underlying `email.header.Header` on one path and the Header
  object itself on the other. `rfc822.header_text()` is now the one canonicaliser both
  seams route through. Landed together with an explicit, named 8-bit-in-header APPEND
  refusal (tagged NO, never BAD; scoped to headers only, an 8-bit BODY is ordinary
  8BITMIME mail and still accepted): fixing the string bug would otherwise have turned
  an ACCIDENTAL refusal (an `AttributeError` swallowed into a useless "APPEND failed"
  message) into an accidental ACCEPT, opening a window before #504's ENABLE-gated
  refusal existed. Follow-up review (docs + tests only, no behavior change): a header
  carrying both an RFC 2047 encoded-word and raw 8-bit bytes never has that
  encoded-word decoded either, the same guarantee a pure-ASCII header already had, and
  that claim is now a pinned test with a control, not a docstring assertion.
- **inbound: `reproject-sweep.mjs` no longer FATALs on its own success path.** Its
  completion guard demanded exact equality between rows-examined and a live store
  total; on a mailbox that keeps receiving mail while the sweep runs, the total moves
  and a run that converted every row it needed to could still exit 1. Hit for real
  during the #507 rollout window: 216 pages, every row converted, exit 1 for nothing.
- **inbound: smoke leg 9 (drafts DELETE) now proves the row is actually gone**, not
  just that the server answered 200 -- brought to the same standard leg 10 already
  held (delete, then GET and require 404).
- Routine dependency bumps (GitHub Actions, `@modelcontextprotocol/sdk`, `@types/node`,
  the Cloudflare toolchain group) and a repo-hygiene fix (genericizing a leaked
  internal hostname in `imap/bench/README.md`).

No route change, no D1 migration.

## v1.3.6

**Supervised deploy.** This release changes `RFC822.SIZE` and the `BODY[]` bytes for
every existing UID, so it REQUIRES a `POSTERN_IMAP_UIDVALIDITY` bump on the same roll
and a `projected_size` backfill. RFC 3501 section 2.3.1.1 names the RFC-2822 size and
the message texts among the data that "must never change" for a given mailbox +
UIDVALIDITY + UID, so the bump is a MUST, not a precaution. Do not ship this without
the window. Order and steps are in the PR for #507.

- **imap: RFC822.SIZE now byte-matches the BODY[] literal it labels** (#507). The door
  implemented twisted `IMessagePart` but not `IMessageFile`, so `spew_body` fell back to
  `imap4.MessageProducer`, which re-serializes a message from the PARSED tree instead of
  sending the rendered projection: it re-joined the headers with CRLF, copied the body
  through verbatim, and wrote its own multipart boundary lines. BODY[] was a second
  serialization that the projected size had never described, so the announced number was
  short for every message. Measured on a raw socket: plain announced 226 and served
  {235}, html 518 against {540}, attachment 550 against {573}. The gap was
  `header_lines + 1` on single-part mail, constant in body length, NOT one byte per line
  as first diagnosed. The door now implements `IMessageFile.open()`, which both
  `spew_body` and `spew_rfc822` prefer, so there is ONE serializer and the two agree by
  construction. Gated at the wire, on all four projection shapes, in
  `imap/posternimap/tests/test_size_literal_e2e.py`.
- **imap: the served body is CRLF, as RFC 5322 requires** (#507). Separate from the size
  bug and not in the original report: the projection emitted bare LF, so every
  single-part message went out with bare-LF body lines (the header block only looked
  right because twisted re-joined it). RFC 5322 section 2.1 is explicit that CR and LF
  "MUST NOT appear independently". Both projectors now terminate with CRLF from a single
  constant (`_NL` in `imap/posternimap/rfc822.py`, `NL` in
  `inbound/src/rfc822Project.ts`) and normalize stored body text idempotently, so a body
  already carrying CRLF never gains a second CR. `_NL` had been dead code since it was
  introduced: it was defined and never referenced, and every newline was a hard-coded
  literal.
- **PROJECTION_VERSION 2 -> 3**, in lockstep across both projectors, with the shared
  golden byte constants moved together on both sides.
- **inbound: `POST /api/admin/reproject` and `scripts/reproject-sweep.mjs`, the
  projected_size backfill** (#507). A version bump invalidates every cached size at once
  and nothing refilled them, because `refreshProjectedSize` only ever ran at store time.
  Without the sweep every pre-existing row (10634 at the last live count) is a permanent
  cache miss and each `RFC822.SIZE` on old mail costs a full message hydration, which is
  the cost the #342 cache exists to remove. One keyset page per call, admin-scoped,
  idempotent, dry-run by default; every row recomputed through `store.projectedSizeFor`,
  the same entry point live ingest uses, and every write read back and reported as
  `failed` if it did not land.

## v1.3.5

Patch release. The code change is CI-only, but the deploy is the point: it is what
carries the role-queue configuration to the live Worker, since `vars` take effect only
on a full `wrangler deploy` and never on a merge.

- **Role queues are switched on** for `abuse@`, `postmaster@` and `alerts@`
  (`POSTERN_VIEWER_ROLES`). The feature has been built, tested and shipped since
  #425/#438, but the var was absent from the live Worker entirely, so no role queue had
  ever been served. Membership is set in the operator's own config, not here; the
  public template keeps its empty default. The value was validated against the real
  parser (`parseViewerRoles`) before shipping rather than eyeballed, because that parser
  fails CLOSED on the ENTIRE map: one malformed entry serves no role queue at all, which
  is indistinguishable from "that person is not on the queue". Two negative controls
  (duplicate role, role-as-own-member) were run alongside it so a green parse could not
  be vacuous.
- **ci: the drafts lifecycle now actually runs against a live instance** (PR #510).
  `inbound/smoke.mjs` leg 9 has three blocks, and the third -- create, read back,
  stale-PUT `409 E_CONFLICT`, PUT with the current `updatedAt`, DELETE -- had SKIPped on
  every run since it was written, because neither workflow supplied
  `POSTERN_IDENTITY_TOKEN`. The only `/api/drafts` behavior CI had ever proven live was
  the two refusals. Both `deploy.yml` and `smoke-staging.yml` now supply it and share one
  secret contract, so they stay at parity. The credential was pre-existing and escrowed;
  nothing was minted and nothing was rotated. The leg deletes the draft it creates, so it
  cannot leave debris. This was the last SKIP in the smoke.
- **docs: two stale claims corrected** in the `smoke-debris-sweep.mjs` header (PR #510).
  It stated that neither workflow wires `POSTERN_DELETE_TOKEN` (#496 changed that) and
  that the `draft` subject forms can never come from a CI run (the change above makes
  them possible). Both were true when written. The historical reason the 64-message
  backlog existed is preserved.

No schema change, no route change, no migration, no `PROJECTION_VERSION` or
`UIDVALIDITY` bump.

## v1.3.4

Patch release: two IMAP door correctness fixes and the structured-identifier
compliance fix. No schema change, no route change, no migration -- and no
`PROJECTION_VERSION` or `UIDVALIDITY` bump, because a production count found zero
affected rows (10634 rows, 0 non-ASCII `message_id`, 0 non-ASCII `in_reply_to`,
detector controls verified live so the zeros are trustworthy).

- **imap: the mailbox no longer reports itself empty mid-refresh** (#492, PR #503).
  `_refresh` ended by re-sorting the live snapshot. That sort reordered nothing (the
  list is uid-ascending by construction), but CPython DETACHES the backing array for
  the whole duration of a keyed sort, so a synchronous accessor on the reactor thread
  (`getMessageCount` after an APPEND, `getUID` after a STORE) could read it mid-sort
  and see an EMPTY list. The door then pushed `* 0 EXISTS` for a folder that has mail,
  and a client wipes its view of the folder on that. Reproduced at roughly a 10%
  window across 500 rows, now covered by two regression gates.
- **imap: one mailbox operation at a time, ordered** (#492, PR #505). Twisted does not
  serialize commands per connection (`blocked` is set only inside `__cbFetch`), so two
  commands against the same mailbox could be in the threadpool at once, each having
  resolved sequence numbers against a snapshot the other was mutating. RFC 3501 /
  RFC 9051 section 5.5 puts that obligation on the server, and mutt (pipeline depth 15)
  and mbsync (unlimited) pipeline by default. Every worker-touching operation now takes
  a turn in a per-mailbox FIFO queue whose waiters are Deferreds on the reactor thread,
  so a waiter costs no pool thread and the pool stays free for other mailboxes (a mutex
  would have reintroduced the #416 starvation one level down). COPY/MOVE resolves its
  source rows and moves them in ONE crossing, since two queue entries are two turns by
  definition. The `_refresh_lock` is retired.
  - **Behavior change:** a COPY/MOVE whose SOURCE read fails with a `MailboxException`
    (an unreachable worker on a cold snapshot) now answers a tagged `NO` where it
    answered `BAD`. `BAD` means the server could not parse the command; a worker the
    door cannot reach is not a protocol error, and the identical failure one call later
    already answered `NO` (RFC 3501 section 7.1).
- **inbound + imap: a message identifier is emitted, not RFC 2047 encoded** (#500,
  PR #506). `Message-ID` and `In-Reply-To` are structured fields, and RFC 2047 section 5
  is an explicit MUST NOT for encoded-words there. Measured against Mutt 2.2.12: the
  encoded-word was echoed back VERBATIM in `In-Reply-To`, so the reply forked its thread.
  Both projectors are changed in lockstep, with the same byte constants asserted on both
  sides so one cannot move without the other. `_to_wire` is hardened to accept whatever
  the stdlib parser returns: under compat32 a non-ASCII header line comes back as an
  `email.header.Header`, not a `str`, which raised in both `spew_envelope` and
  `spew_body` and hung the FETCH.
- **inbound: an identifier the door cannot serve is collapsed, and matched in both
  forms** (#500, PR #508). Extends the existing rule -- verbatim unless the id cannot be
  represented (#486, #494) -- to the third way that happens: a non-ASCII id, which
  RFC 6532 makes LEGAL but which our door cannot carry until it implements RFC 6855
  `UTF8=ACCEPT` (#504). Thread resolution applies the IDENTICAL transform to
  `in_reply_to` / `references` before matching, trying the raw form FIRST, so a sender
  quoting its own raw id still finds the collapsed parent and no lookup that succeeded
  before can start failing. Verified live: the reply now inherits the thread where it
  previously forked, with a never-stored control still forking.

## v1.3.3

Patch release: a stated decoded-size bound on the IMAP import seam, Message-ID
round-trip integrity for ids carrying line breaks, and a CI smoke that cleans up
after itself. No schema change, no route change, no migration.

- **inbound: IMAP import decoded size is capped at 22 MiB** (#493, PR #498).
  `rawMime` on `POST /api/imap/import` is checked BEFORE the MIME is parsed; past
  the cap the answer is `413 E_PAYLOAD_TOO_LARGE` (the door maps it to a tagged
  IMAP `NO`, never a 5xx). The number is derived from the 30 MiB JSON body cap and
  base64's 4/3 inflation, so it refuses nothing a real client can send today;
  raising the APPEND ceiling means moving both caps together (documented in
  CONTRACT.md).
- **inbound: a Message-ID carrying CR/LF is stored as its sha256** (#494, PR #499),
  the same collapse the byte budget already applies, because a raw line break
  cannot survive the RFC822 projection and forked the thread on reply. One rule:
  verbatim unless the id cannot be represented. Placement preserves the pre-#486
  legacy-row merge.
- **smoke: runs clean up after themselves** (#496, PRs #497 + this release). New
  `inbound/scripts/smoke-debris-sweep.mjs` (dry-run by default) removes probe
  messages a smoke run left behind; leg-10 cleanup now also deletes the reply-leg
  copy it created; and the deploy + staging workflows pass
  `POSTERN_DELETE_TOKEN` (new `POSTERN_SMOKE_DELETE_TOKEN` secret, a dedicated
  delete-scoped member), so CI smoke runs stop accumulating debris in the target
  mailbox.

## v1.3.2

Patch release: message identity kept verbatim, the IMAP door's last blocking read off
the reactor thread, and a quiet-by-default gate. No schema change, no route change, no
migration; the imap door changes ride the door image this tag builds.

- **inbound: Message-IDs are stored VERBATIM** (#486, PRs #489 + #491). The 64-char
  sha256 collapse at ingest is gone; its stated Vectorize rationale was stale (vector
  ids are hash-derived at any length, the raw id rides only in metadata). The id is now
  the header the sender sent, `<>`-stripped and trimmed, up to 255 UTF-8 bytes -- the
  budget guards the R2 attachment key and is counted the way R2 counts it. This
  preserves the structured GitHub id (`owner/repo/{issues,pull}/N@github.com`) that the
  old collapse destroyed at an invisible length cliff, and it FIXES THREADING for long
  ids: `in_reply_to` is stored raw and never matched a hashed parent, so replies forked.
  One normalizer is shared by both ingest paths (inbound seam and IMAP APPEND import).
  Rows stored under the pre-fix hash still merge on redelivery via a legacy lookup keyed
  exactly as the old code keyed it (untrimmed); no backfill, deliberately -- the raw
  header was never persisted, so there is nothing to backfill from.
- **imap: the live poll no longer blocks the reactor** (#485, PR #490). The last #416
  part 2 call site: the store refresh (NOOP and the timed tick) now runs in the reactor
  threadpool, while the untagged EXISTS push stays on the reactor thread because it
  writes to the protocol transport. `do_NOOP` chains refresh, then notify, then the
  tagged OK, so a client still learns about new mail within the NOOP that asked; ticks
  return their Deferred so a slow refresh delays the next tick instead of stacking; a
  refresh-vs-refresh lock stops two overlapping reads from double-appending the same
  arrivals. Both halves are asserted by thread identity over a real socket, with
  mutation controls.
- **imap: the door is gated QUIET by default** (#467, PR #488). A real-socket e2e test
  drives a normal session with both diagnostic levers at their production default and
  asserts stdout/stderr stay byte-empty and no twisted log event fires from door code --
  the gate that would have caught the v1.2.0 stray-diagnostics regression (#456). Proved
  red against that exact seam before it was trusted.
- **imap: the driven surface is asserted, not assumed** (#468, PR #487). Every IMAP
  command the door implements is driven through the recording transport with a per-drive
  control that the worker routes were actually reached, killing vacuous passes.
- **ci: deploy smoke leg 9 split into its two refusals** (#483, PR #484). The
  read-scoped token now asserts the scope gate (403) and a separate send-scoped token
  asserts the identity gate (`E_IDENTITY_REQUIRED`), with a loud SKIP when the optional
  `POSTERN_SMOKE_SEND_TOKEN` secret is not configured.

## v1.3.1

Patch release: the sprint-5 fix pair plus an honest deploy gate. No schema change, no
contract change; the folders response is byte-identical. This is also the tag whose
deploy produces the LIVE re-measure of `GET /api/folders` (#477 stays open until that
number confirms the predicted band).

- **inbound: `GET /api/folders` is ONE D1 statement** (#477, PR #481). The route used to
  issue fifteen statements for a bare viewer (plus two per role queue), awaited in
  series; against D1 every statement is a network round trip, which is what the measured
  ~2.2s p50 actually was (the aggregation itself costs ~39ms at 50k rows). Counts are now
  conditional aggregates over one pass, the per-recipient read override is a join on the
  `message_seen_by` primary key, role queues are extra columns, and the drafts count plus
  the durable-folder UIDVALIDITY values ride the same statement as scalar subqueries. The
  lazy UID-counter mint now runs only for a folder with no counter row (once per estate),
  so the steady-state read path writes nothing. The answer is proven unchanged against
  the pre-#477 per-folder SQL as an in-suite oracle, and the one-statement cost is
  asserted through the real handler, not described.
- **inbound: the ingest path survives an omitted `TRUSTED_SENDER_DOMAINS`** (#473,
  PR #480). `isTrusted()` now guards the read the way every sibling comma-list var
  already does, so a clean-install operator who prunes the var gets an empty allowlist
  (nothing trusted, message still stored) instead of a TypeError on EVERY inbound
  message that surfaced as a transient infrastructure fault (CF redelivery retries
  in-Worker; SMTP 451 retry-forever through the relay). `Env` still declares the var
  required, matching the family convention (required declaration, guarded read), and the
  convention is now documented on both sides so neither drifts.
- **ci: the deploy smoke probe polls the sent-copy read-back** (#478). Attachments
  persist via `ctx.waitUntil` AFTER the send answers -- deliberate, so sends stay fast --
  which made an immediate read-back structurally racy: v1.2.0, v1.2.1, and v1.3.0 all
  show a red probe step against deploys that were verified healthy (v1.2.x red was also
  the real #470 defect, fixed in v1.3.0; the v1.3.0 red was purely this race, #479 has
  the full cross-reference). The probe now polls on a bounded 10s deadline with the
  assertions unchanged. This tag is the first whose gate can be believed.

## v1.3.0

The single-source-roles release. One BREAKING change with a short operator migration
(below), plus the first intake wave the v1.2.1 live smoke and the #416 follow-ups
surfaced: the sent copy now stores its attachments, the two remaining pre-gate routes
answer a fixed envelope, and the door gets a measured timeout, a worker circuit
breaker, and a pool-saturation signal.

- **BREAKING (imap door + inbound): role membership is configured ONCE, on the Worker**
  (#438). `POSTERN_IMAP_VIEWER_ROLES` is RETIRED: the door reads the parsed map from the
  new `GET /api/imap/roles` (`imap` scope, the least-privilege door token) instead of
  parsing a verbatim mirror of `POSTERN_VIEWER_ROLES`. Two configurations of one fact
  could disagree, and the broader side showed a queue to someone the other did not, which
  is the divergence #425 exists to close.
  **Operator migration, in order:** move the same value to the Worker var
  `POSTERN_VIEWER_ROLES`; provision `POSTERN_API_TOKEN_IMAP` if unset (role queues now
  require it); deploy the WORKER; then roll the door with `POSTERN_IMAP_VIEWER_ROLES`
  UNSET. A door that still sets it REFUSES TO START, naming those steps -- a var that
  looks applied and does nothing is how a queue goes dark. A door rolled ahead of the
  Worker serves no role queue (404 -> fail closed, loud) and mail is unaffected.
  Membership is read per session on the first LIST/SELECT, inside the thread pool, and
  cached process-wide for `POSTERN_IMAP_ROLES_TTL_SECONDS` (default 300, `0` disables).
  That TTL is a REVOCATION bound: an expired map is DROPPED, never served as a fallback,
  so a member removed from a queue loses it within the TTL even if the Worker is
  unreachable. There is no on-disk last-known-good, deliberately (the door is a stateless
  container, and a cache outliving the process would outlive a revocation).
  The refusal set did not move: the Worker parser still drops the WHOLE map on any
  malformed or ambiguous entry, and the door inherits that by construction, adding only
  the structural checks the Worker cannot own (a response it will not build folders from,
  two roles colliding on one folder name), also whole-map.
- **inbound (#470):** the stored SENT copy now carries its attachments. `dispatchAndStore`
  always handed the parts to the transport (the recipient got them) but the sent-copy
  `store.put` carried none, so your own sent attachments were unreadable from your own
  mailbox (webmail Sent, IMAP Sent, `GET /api/messages/{id}/attachments/{i}`) -- true
  since outbound attachments shipped in #70, found by the v1.2.1 deploy's first full
  live-smoke run. The sent copy now stores metadata rows + R2 bytes through the SAME
  path inbound uses, decoded after dispatch so a maximum-size send never holds two
  decoded copies at once. The smoke's own first assertion on that leg read a
  list-summary-only field off the single-message shape (structurally red forever);
  corrected to read `attachments[]` (#471).
- **inbound (#442):** `/api/smtp-auth` and `/ingest` -- the two remaining PRE-GATE
  routes -- now answer an unexpected throw with the same fixed
  `500 E_INTERNAL_SERVER_ERROR` envelope the session path got in #441: no message echo,
  detail to the worker log. The 5xx is load-bearing on the mail seams: both relay
  callers branch on status alone, so `/ingest` stays SMTP 451 (the MTA retries) and an
  smtp-auth outage stays an INFRA error -- never a `200 {ok:false}` that would read as
  "wrong password" and strike the #105 throttle until every account locked out.
  Verified against the real relay binary (#472).
- **imap door (#458):** `POSTERN_API_TIMEOUT` drops 15s -> 5s on MEASUREMENT (680 live
  calls; every door call class sits at 0.3-0.6s p99 except `GET /api/folders` at a
  stable ~2.2s, which sets the floor), and zero/negative is now a loud startup refusal
  (a 0 made every socket non-blocking: a door that looked configured and served
  nothing). New worker CIRCUIT BREAKER (`POSTERN_API_BREAKER_*`, default 5 consecutive
  TRANSPORT failures -> 30s cooldown): only timeouts/refused/reset count, any HTTP
  answer resets it, and an OPEN circuit answers the same tagged `NO [UNAVAILABLE]` an
  unreachable Worker already gets -- never an empty mailbox, pinned over the wire. Pool
  exhaustion is now a rate-limited log line (`POSTERN_IMAP_POOL_LOG_SECONDS`) with the
  suppressed-dispatch count carried forward, instead of a fact inferred from latency
  (#474).

## v1.2.1

Door patch: the v1.2.0 image shipped two defects in the FETCH hot path, both fixed here.
No schema change; no worker API surface change. The door image roll off this tag is the
real payload.

- **imap door (#457):** per-message FETCH body hydration ran ON the reactor thread (the
  one residual #416 part 2 pinned honestly). Measured: a `FETCH 1:10` against a 200ms
  worker froze every OTHER connected client for 2405ms of a 2399ms command, in ten
  separate stalls, each able to run to the full `api_timeout` against a dead worker.
  `do_FETCH` now PRE-RUNS the accessor reads the render is about to make in the
  threadpool (`fetchwarm.fetch_reads` + `prehydrate`), so the render reads memory:
  flat zero stalls, with lazy hydration proven preserved (a header scan still fetches
  no body, `BODY[i]` still pulls one attachment). Bench + method: `imap/bench/` (#463).
- **imap door (#456 residual):** leftover debug instrumentation (`DEBUG in_pool enter`
  printed unconditionally to stderr on EVERY worker call, ignoring the opt-in
  diagnostic levers) is removed (#463).
- **mcp (own tag, noted here for the record):** `mailbox_search`/`mailbox_list` gained
  `seenFor`, the last declared worker param the client could not send (#453, #462);
  ships on the next `postern-mcp-v*` tag.
- **operator note (no code):** the v1.2.0 deploy's live-smoke leg failed 401 because the
  smoke read credential had been orphaned by an out-of-band worker-secret re-set the day
  before (crew-secrets#231); production itself was healthy and verified by API read-back.
  The credential is re-minted with real escrow, the read set now has a custody roster +
  re-set procedure, and the smoke leg is expected green on this tag.

## v1.2.0

The 2026-07-26 intake sprint: all 12 issues filed by the v1.1.0 evaluation (#413-#420, #422,
#425, #427, #429) plus the #436 audit-scripts arc. MINOR because real capability shipped:
webmail role queues, honored session `to=`, the generated route contract, and a door that no
longer freezes whole-mailbox under a slow call. No schema change; no migration ships with
this tag. First tag through the shared preflight (#418), which itself ships here.

- **release safety (#418):** ONE shared preflight (`tag-preflight.yml` ->
  `tag-preflight.sh`) gates every tag workflow via `needs:`, asserting the tag equals all
  four version pins, `CHANGELOG.md` has a non-empty section, and the tag is on
  `origin/main`; `postern-mcp-v*` tags get the same gate against `mcp/package.json`.
  After `wrangler deploy` the workflow verifies the ARTIFACT: it reads the live deployment
  back and asserts production serves the uploaded version, then runs the live smoke when
  the `POSTERN_SMOKE_*` secrets are configured (#434).
- **route contract (#417):** `inbound/src/routes.ts` is the single source of the API
  surface; the live scope gate DERIVES from it (the api.ts if-chain is gone), and
  `npm run routes:emit` projects it to `contracts/api-routes.json` +
  `contracts/api-params.json`. Four suites keep it honest, including one contract suite
  per client (mcp, python, imap door) asserting each emits only what the contract
  declares (#449, #452, #455, #459).
- **webmail roles (#425):** new worker var `POSTERN_VIEWER_ROLES` (mirrors the door's
  `POSTERN_IMAP_VIEWER_ROLES` verbatim); role addresses appear as their OWN folders with
  per-member seen state; `GET /api/roles` (admin scope) is the operator drift-diff
  surface (#437). Optional var; absent means no role folders.
- **inbound (#422):** a session's `to=` is HONORED as a recipient filter inside the
  account boundary instead of being silently swallowed (#444).
- **inbound (#429):** the pre-gate session dispatch gets the route error envelope;
  unknown errors answer a fixed 500 and never echo internals onto the sign-in
  surface (#441).
- **imap door (#416):** worker calls run in the reactor threadpool with per-thread
  connections, so one slow call no longer freezes the whole door (measured 15s ->
  gone); NO responses surface the worker's reason instead of a bare status (#446,
  #456). Residual: per-message FETCH body hydration, tracked as #457.
- **imap door (#427):** LIST/LSUB patterns match the WHOLE mailbox name (RFC 3501
  6.3.8), with non-wildcard metacharacters escaped (#443).
- **relay (#414):** a worker 403 now answers SMTP 451 (queue-and-retry) instead of a
  permanent bounce; MIME part cap aligned with the worker's attachment cap (20); loud
  deprecation warning on the legacy re-send path (#433).
- **clients:** python client closes the worker parity gap (attachments, filters,
  folders, drafts) (#413, #440); mcp wire types and search/list params synced to the
  worker, including the auth block (#415, #445).
- **ci (#419, #420):** `npm audit --audit-level=high` gates the npm surfaces, coverage
  floors enforced, corpus-notify repo-guarded (#435); audit actions SHA-pinned and the
  fleet pin single-sourced (#439).
- **ci (#436):** the adversarial-audit workflow checks its scripts out of the PUBLIC
  `skyphusion-labs/security-audit` repo (pinned at v0.2.0); the fleet deploy key and
  read token are gone from this repo's workflows (#451).

## v1.1.0

The 2026-07-25/26 evaluation sprint: a full up-to-par audit of the repo (docs, security,
components, CI/release) plus the fixes it demanded. MINOR because real capability shipped:
named viewer lenses, role-address folders, per-reader seen rendering, and webmail login
hardening. Migration `0014` ships with this tag (additive, auto-applied).

- **inbound:** `direction` now filters the STORED wire fact exactly, on both read endpoints and
  in every search mode; the viewer-relative views are NAMED lenses instead (`lens=inbox|sent`,
  needs a viewer, not combinable with `direction`) (#403, the read-back defects). Before this, a
  caller asking "did anything arrive for X" could get X's own sent copy back under
  `direction=inbound`. The #350 INBOX view is unchanged, it just has its name now.
- **inbound:** `fts` search joins tokens with AND, so ABSENCE is representable: a marker string
  that exists nowhere returns an empty set instead of every message sharing one of its words
  (#403). `/api/messages` also now REFUSES an invalid `direction` instead of silently ignoring it.
- **inbound:** `seenFor=` on `GET /api/messages` + `/api/search` renders a chosen reader's
  per-recipient seen state independent of the row predicate (#404's enabling half). A bound
  session may only name itself; absent, byte-identical to before.
- **imap:** role addresses get their OWN folders (#404): `POSTERN_IMAP_VIEWER_ROLES` maps
  `role@dom=member@dom+member@dom`; members see `Roles/<localpart>` under a `\Noselect` parent,
  INBOX stays personal, read state stays per member (never "the queue is handled"), every
  non-read write refuses honestly. per_account mode only; estate default byte-identical.
  Fail-closed on malformed config, non-members, and underivable viewers.
- **inbound (webmail sessions):** the durable brute-force lockout deferred from #351 finally
  shipped (#409): per-account + per-client-IP counters in D1 (migration `0014`), backoff with
  `429` + `Retry-After`, fail-closed `503` when the counter store is unreachable, enumeration
  posture preserved. Plus: the mint path now enforces the repo body cap (`413`) and refuses
  cross-site mints (login CSRF). All still dark unless `WEBMAIL_AUTH_BACKEND=native`.
- **inbound (webmail):** marking a message read in a session no longer flips row-level seen
  estate-wide or clobbers other recipients' read state (#410): the session identity is bound as
  the seen viewer, a mismatched `for` is refused, and the message-access gate applies. Bearer
  token callers (the IMAP door) are byte-identical. The message iframe also carries its own CSP
  now, so the sandbox attribute is not a single point of failure.
- **mcp (own tag, noted here for the record):** `mailbox_reply` finally carries `attachments`,
  `mode` (`reply`/`replyAll`) and `quote_original` (the worker accepted all three since #363; the
  tool schema said otherwise); `mailbox_list`/`mailbox_search` gained `lens`, and search echoes
  `mode`/`viewer`/`lens`. Published as **postern-mcp 1.3.0** (`postern-mcp-v1.3.0`).
- **python:** `postern-client` gains `lens` on list (`--lens` in the CLI); version 1.1.0
  (lockstep with this tag), and `__version__` is synced (it had drifted to 1.0.4 while 1.0.6
  published; the publish gate now asserts it too).
- **deps:** postcss bumped past GHSA-r28c-9q8g-f849 in `mcp/` (#431; Dependabot alert 19).
- **docs:** the evaluation's 22-finding docs sweep (#412): DEPLOY/README no longer claim
  merge-deploys (tag-gated is the truth), the quickstart's seed step no longer hard-errors on a
  fresh install, OPERATIONS backup covers ALL tables (it silently lost drafts, placement,
  per-recipient seen, and UID counters), IMAP-APPLE-MAIL reflects durable Drafts/Trash, and the
  scoped-token slots are documented in DEPLOY. `docs/AUTH-CONTRACT.md` is rewritten as the
  PORTABLE one-login contract (#424); the operator-specific record moved to the operators'
  private infrastructure repository, same route as the deploy runbooks.
- **evaluation intake (filed, not fixed here):** #413-#420 track the remaining findings --
  python-client API parity, relay 403 bounce mapping, MCP surface rot, IMAP door error
  passthrough + reactor blocking, cross-seam contract tests, tag-workflow preflight, npm audit
  gates + coverage floors, adversarial-audit hardening. #422, #425, #427, #429 are adjacent
  findings from the sprint's own lanes.

## v1.0.6

Role-address filing correctness, and the release pins v1.0.5 shipped without.

- **inbound:** `FILE_ALSO_UNDER` no longer depends on delivery ORDER (#407). Cloudflare invokes the
  worker once per envelope recipient and that order is not ours; the merge path appended only the
  envelope recipient, so mail addressed to a role address AND anything else was filed under the
  owner only when the role address happened to arrive first. Every address beyond the envelope
  recipient is now appended with an idempotent, delimiter-safe statement; the concurrency-critical
  insert-or-merge (#178) is untouched. Proven against real SQLite in both orders, with idempotence
  and substring-address controls.
- **inbound:** the store FAKE learned the same statement, so an order-dependent bug can no longer
  pass the fake-based suite green (it did, once).
- **python:** `postern-client` version synced to 1.0.6 for the PyPI publish gate.
- **operator note (no code):** the deployed operator config carries `d1_databases[0].database_name`
  `skyphusion-mail` (the escrow value), not the public template placeholder. The `database_id` was
  always correct, so nothing pointed at another database. Escrowed in `crew-secrets`.

## v1.0.5

Worker deploy only -- **corrected 2026-07-26: run-level evidence shows both door images ALSO
built and dispatch-rolled on this tag** (imap-image run 30162386466, relay-image run
30162386461), so what shipped was the worker plus both door images; no GitHub Release and no
PyPI artifact. The inbound Worker shipped; the PyPI and GitHub-release legs did NOT run,
because the tag was cut without bumping `clients/python/pyproject.toml` or adding a CHANGELOG
section (both are version-lockstep gates). Recorded rather than quietly re-tagged; v1.0.6 carries
the pins.

- **inbound:** `FILE_ALSO_UNDER` (#402) -- a `recipient=alsoFileUnder` map applied at ingest, so mail
  to a shared role address is ALSO recorded as delivered to a named owner and appears in that
  mailbox view of the SAME stored message. Filing, not transport: nothing is copied, forwarded, or
  re-transmitted. Empty or unset changes nothing. Exists because per-account mailbox views leave an
  unowned role address (an abuse intake, say) stored but visible to nobody.
- **docs:** `CLAUDE.md` corrected -- the deploy is TAG-GATED and a merge to `main` ships nothing
  (#405). The file had claimed the opposite, which is how merged code came to be treated as live.

## v1.0.4

Security dependency overrides for Dependabot advisories (#394, #395).

- **mcp:** npm overrides pin transitive deps through `@modelcontextprotocol/sdk`:
  `fast-uri@3.1.4` (GHSA-4c8g-83qw-93j6 and backslash-host GHSA), `@hono/node-server@2.0.11`
  (GHSA-frvp-7c67-39w9). Postern MCP uses stdio transport only; overrides clear the advisory
  surface without waiting on upstream SDK pins (#394, #395).
- **inbound:** npm override `sharp@0.35.3` for the wrangler/miniflare dev dependency chain (#395).
- **python:** `postern-client` version synced to 1.0.4 for PyPI publish on release tag.

## v1.0.3

Release sync bump (2026-07-21). No functional changes in this tag.

## v1.0.2

Reply routing fixes for outbound sent mail and staging smoke.

- **inbound:** replying to a stored outbound send targets the original `To`
  recipients instead of `From` (the sender), fixing `reply has no recipient
  after excluding sender` on sent-mail replies (#386).
- **smoke-staging:** skip the reply leg with an explicit ok when
  `POSTERN_TO` equals `POSTERN_FROM` (self-addressed staging send) (#387).

## v1.0.1 -- 2026-07-16

Production catch-up release. Marks the current deployed tip (`inbound` Worker +
IMAP/relay images on GHCR `latest`) after post-v1.0.0 main landings (docs, IMAP
image policy, Dependabot, operator notes). No intentional Core contract break.

## v1.0.0

**Postern Core v1.0 -- email for humans and agents.** First tagged release of the
complete self-hostable mailbox on Cloudflare Email.

**Store and API (`inbound/`)**

- One Worker: ingest (CF Email Routing + `POST /ingest`), D1 + FTS5 + R2 attachments,
  optional Vectorize hybrid search, mailbox API (`/api/messages`, `/api/search`, `/api/send`,
  `/api/reply`, `/api/threads`), same-account `MailboxService` RPC.
- Envelope fidelity v2 (#189): multi-recipient merge on duplicate Message-ID,
  IMAP ENVELOPE projection, seen state.
- Per-identity send registry (#85), scoped read/send tokens, MTA-STS testing/enforce,
  mobileconfig for iOS/macOS mail setup.
- Legacy send-only `worker/` folded into `inbound/` (#190).

**Transport (`relay/`)**

- Loopback ingest SMTP, submission 587/465 with pluggable auth (native / ldap / system),
  outbound `/dispatch` BYO-SMTP bridge with attachments (#92), PROXY protocol on the edge.

**Client doors**

- `mcp/`: MCP tools; search defaults to hybrid; opt-in per-identity send.
- `webmail/`: read-only UI at `/webmail`; search defaults to hybrid.
- `imap/`: read-only IMAP proxy with SEARCH pushdown and wire e2e tests.
- `clients/python/`: stdlib HTTP client.

**Ops and docs**

- Architecture map with mermaid diagrams (`docs/architecture.md`).
- Nightly staging smoke workflow (`inbound/smoke.mjs`, issue #25).
- Vectorize v2 index rebuild and orphan reconcile runbook (`docs/reconcile-orphan-vectors.md`).

See [DEPLOY.md](DEPLOY.md) for clean-install from a fresh clone.