# Operating Postern: backup, restore, and monitoring

Running a mailbox means owning its durability. This guide is for a **self-hoster
on their own Cloudflare account**: how to back the mailbox up, restore it into a
fresh store, and watch that it stays alive. It assumes the clean install in
[DEPLOY.md](../DEPLOY.md) is done. Every command here is generic; substitute your
own database name, bucket, hostname, and token. Examples use `example.com`
(RFC 2606) and `mail.example.com`.

## 1. What is durable, and what is derived

Back up the durable state; the derived state you can always rebuild.

| State | Where | Durable? | If lost |
|---|---|---|---|
| Messages (headers, bodies, flags, threads) | D1 `postern`, table `messages` (+ `attachments`, `smtp_credentials`, `vector_ledger`) | **DURABLE** | Gone unless backed up |
| Per-recipient read state, drafts, folder placement, UID counters | D1 `postern`, tables `message_seen_by`, `drafts`, `draft_attachments`, `mailbox_placement`, `mailbox_uid_counter` | **DURABLE** | Same-domain unread state, in-progress drafts, and Archive/Trash/Junk placement are gone; losing `mailbox_uid_counter` is a UIDVALIDITY-class event (RFC 3501) since a restore without it reissues folder UIDs from scratch, so an IMAP client must be told (bump UIDVALIDITY) to discard its cache instead of trusting stale UIDs |
| Attachment bytes | R2 bucket `postern-attachments` | **DURABLE** | Gone unless backed up; `attachments.r2_key` rows would dangle |
| Full-text search index | D1 virtual table `messages_fts` | Derived | Rebuilt from `messages` by the FTS triggers (see restore) |
| Vectorize embeddings | Vectorize index | Derived | Rebuilt from D1 via `POST /api/admin/reindex` |
| Worker config + bindings | `inbound/wrangler.jsonc` (+ the operator `wrangler.ci.json`) | **DURABLE** | Keep it in your own git / secret store |
| Worker secrets (`POSTERN_API_TOKEN`, scoped tokens) | `wrangler secret` / CF secret store | **DURABLE** | Not exportable; keep your own copy |
| Per-identity registry (`POSTERN_SEND_IDENTITIES`) | Worker **var** (hashes only; in deploy config) | **DURABLE** | Readable + mergeable; keep in your git / deploy config (#335) |
| Delegation grants (#740 S1) | D1 `postern`, table `delegation_grants` | **DURABLE** | Every grant is gone; once S2 to S4 enforce them, every delegated agent loses its delegated reach until re-granted |
| Runtime agent identities + audit log (#801) | D1 `postern`, tables `agent_identities` (token hashes only), `audit_log` | **DURABLE** | Every runtime-minted agent token stops resolving (401) and must be re-minted; the record of who minted, listed and revoked what is gone |

The FTS index and the Vectorize embeddings are the only things you never back up:
both are a function of the message rows, and both are rebuilt on restore.

## 2. Backup

### 2.1 D1 message store

`wrangler d1 export` does not support databases that contain virtual tables, and
Postern's store has one (`messages_fts`, an FTS5 index). The official guidance is
to exclude the virtual table and recreate it afterward
(https://developers.cloudflare.com/d1/best-practices/import-export-data/). So
export the base tables only, as **data** (the schema lives in the repo, in
`inbound/schema.sql`):

```bash
cd inbound
# The table list is generated, not typed: scripts/backup-tables.mjs holds it, and a CI test
# (backup-tables.test.ts) fails when schema.sql gains a table that is in neither list.
npx wrangler d1 export postern --remote \
  --no-schema \
  $(node scripts/backup-tables.mjs) \
  --output postern-data-$(date +%Y%m%d-%H%M).sql

# AUTOINCREMENT high-water marks. The export above does NOT carry them (measured; see 3.2).
npx wrangler d1 execute postern --remote --json \
  --command "SELECT name, seq FROM sqlite_sequence" > postern-sequence-$(date +%Y%m%d-%H%M).json
```

Store the `.sql` file off Cloudflare (your own encrypted backup location). Run it
on a schedule that matches how much mail you can afford to re-receive (daily is a
sane default for a personal mailbox). A running export **blocks other database
requests**, so prefer a low-traffic window.

`vector_ledger` is included because it is cheap and lets a restore skip a full
reindex; it is still derivable, so dropping it from the list is harmless.

**Tables the export leaves out, and why** (the list is `EXCLUDE` in `scripts/backup-tables.mjs`):

| Table | Why it is not exported |
|---|---|
| `messages_fts` | Virtual FTS5 index; `wrangler d1 export` cannot dump it. The `messages` triggers rebuild it on load. |
| `webmail_sessions` | Live session grants. A restore would revive sessions ended since the backup. Users sign in again. (Older versions of this guide exported it; a backup file is a store of session credentials, so it no longer does.) |
| `webmail_auth_failures` | Transient sign-in throttle counters. Stale lockouts would deny real users. |
| `principal_read_misses` | Daily parity counters, no mail, no identifiers. |

Everything else in `schema.sql` is exported, including `agent_identities`, `audit_log`,
`delegation_grants`, `delegation_exclusions` (the human-only thread marks),
`principals`, `credentials`, `principal_addresses` and `send_records` (the send idempotency
ledger: without it a client retry that reuses an Idempotency-Key after a restore would send
the mail again; it holds no address, subject or body). Older versions of this guide
named 10 of the tables and a restore from that list dropped all of these.

### 2.2 Time Travel (point-in-time, in place)

D1 Time Travel is **always on**; you do not enable it. It restores the *same*
database to any minute within the retention window: **30 days on Workers Paid, 7
days on the Free plan**
(https://developers.cloudflare.com/d1/reference/time-travel/).

```bash
npx wrangler d1 time-travel info postern                       # current bookmark
npx wrangler d1 time-travel restore postern --timestamp=UNIX   # or --bookmark=ID
```

Time Travel is the fast fix for a bad write or an accidental delete. It is **not**
a substitute for the export in 2.1: it lives inside the same D1 database and the
same account, so it does not protect against account loss, a deleted database, or
a need to move providers. Keep both.

### 2.3 R2 attachment bytes

Attachment bytes are the one thing that is **not** rebuildable; if the bucket is
lost, the `attachments` rows in D1 point at objects that no longer exist. The
`wrangler r2 object` commands act on a single object at a time, so back up the
whole bucket with an S3-compatible client against the R2 S3 API (for example
`rclone sync` or `aws s3 sync` pointed at your account's R2 endpoint). Set a
retention/expiry policy with lifecycle rules:

```bash
npx wrangler r2 bucket lifecycle list postern-attachments
npx wrangler r2 bucket lifecycle add postern-attachments   # follow the prompts
```

### 2.4 Config and secrets

`inbound/wrangler.jsonc` (and, if you deploy with the operator secret, the
materialized `wrangler.ci.json`) is durable config: keep it in your own version
control. Worker **secrets cannot be exported**; keep your own copy of
`POSTERN_API_TOKEN` and any send-registry tokens in an encrypted store, because a
restored worker needs them re-set with `wrangler secret put`.

## 3. Restore (disaster-recovery drill)

Restoring into a **fresh, empty** D1 (do not restore over a store that still has
the tables; the CREATE statements collide). Order matters:

```bash
cd inbound

# 1. New store, and paste the printed database_id into wrangler.jsonc.
npx wrangler d1 create postern
npx wrangler r2 bucket create postern-attachments

# 2. Build the full schema FIRST. This creates messages_fts and the FTS sync
#    triggers, so the data load in step 3 repopulates search automatically.
npx wrangler d1 execute postern --remote --file=schema.sql

# 3a. schema.sql seeds the static-slot rows of `principals`, and the backup carries
#     them too, so clear the table first or the load fails on a duplicate key.
npx wrangler d1 execute postern --remote --command "DELETE FROM principals;"

# 3b. Rewrite oversized rows, then load. D1 refuses any single statement over 100 KB
#     (SQLITE_TOOBIG, "statement too long"), and `wrangler d1 export` writes one INSERT
#     per row however large, so loading the export file directly FAILS on a real mailbox
#     (measured on a live restore drill, 2026-12-03: 14 of 54,724 `messages` INSERTs were
#     over 100 KB, the largest 522,490 bytes). The loader rewrites each such row as an
#     INSERT with the first chunk of each big column plus `UPDATE ... SET col = col || chunk`
#     statements, every statement at most 90,000 bytes; smaller statements pass through
#     unchanged. Each UPDATE re-indexes the row, so messages_fts ends matching the full text.
node scripts/restore-load.mjs postern-data-YYYYMMDD-HHMM.sql postern-data.restore.sql \
  --manifest postern-oversized.json
npx wrangler d1 execute postern --remote --file=postern-data.restore.sql

# 3c. Restore the AUTOINCREMENT high-water marks (section 3.2). Without this, new mail
#     reuses the ids (IMAP UIDs) of mail that was deleted before the backup.
#     Run once per row of postern-sequence-*.json (name, seq); never lower a value.
npx wrangler d1 execute postern --remote --command \
  "INSERT INTO sqlite_sequence(name, seq) SELECT 'messages', <seq> WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='messages'); UPDATE sqlite_sequence SET seq = MAX(seq, <seq>) WHERE name='messages';"

# 4. Baseline-seed d1_migrations so CI sees the schema as already applied and does
#    not re-run migrations (the same step as a schema.sql install; see DEPLOY.md
#    "CI deploy and D1 migrations").
```

Then finish the store and the worker:

- **Attachments:** restore the R2 bucket from your S3-side backup (`rclone sync`
  the other direction) so every `attachments.r2_key` resolves again.
- **Secrets + deploy:** `npx wrangler secret put POSTERN_API_TOKEN` (and any send
  tokens), then `npm run deploy`.
- **Vectorize (optional):** if you use semantic search, rebuild the index with
  `POST /api/admin/reindex` (admin-scoped token).
- **After an embed recipe change** (for example #813, `EMBED_VERSION` 2): `POST
  /api/admin/reconcile` reports `staleEmbedMessages`; re-embed only those with
  `node inbound/reindex.mjs --stale-only` (dry-run first for the vector count). Search
  keeps working during the re-embed: an older vector is still a valid body embedding.
- **Verify:** run `inbound/smoke.mjs` (DEPLOY.md section 2). A green run means the
  store reads, sends, threads, and searches again.

A scoped `--no-schema` export converted by the loader and loaded into a fresh `schema.sql` store returns every
message, and a full-text query matches, because the triggers repopulate `messages_fts`
as the rows are inserted. The restore drill (3.3) measures all of this and the UID
behavior below.

### 3.1 What a restore brings back (read this before you restore)

A restore returns the database to the backup's moment, **including everything that was
revoked or changed after it**:

- **Revoked credentials come back.** A runtime agent identity revoked after the backup is
  active again. A delegation grant revoked after the backup is active again. A user
  disabled after the backup is enabled again.
- **Old passwords come back.** A password reset or change after the backup is undone.
- **The audit log that would show the gap is in the same database**, so it is rewound too.
  Keep an outside record of every revoke and password change with its date.

After every restore, before any client or agent is pointed at it: re-apply each revoke,
disable and password change made since the backup time, and **rotate the static tokens**
(the worker secrets, which a restore does not touch but which anyone holding a backup
may know) if you cannot say exactly what changed. Worker secrets are write-only, so a
rotation is a fresh `wrangler secret put` for each.

### 3.2 IMAP UIDs after a restore (measured)

INBOX, Sent and All use `messages.id` as the IMAP UID, and the door's UIDVALIDITY is
door config (`POSTERN_IMAP_UIDVALIDITY`), not D1. `messages.id` is AUTOINCREMENT, so its
high-water mark lives in `sqlite_sequence`.

**Measured (2026-12-03, local D1 rehearsal of `scripts/restore-drill.mjs`):** a
`wrangler d1 export --no-schema --table ...` does NOT carry `sqlite_sequence`. After a
restore from such an export, the next message got id 3 where the production store had
issued id 3 to a message that was deleted before the backup: **the UID was reused**. With
the high-water mark restored (step 3c) the next id was 4. The remote drill repeats this
against a real D1 and records the result on #987.

So a restore does two things, both mandatory:

1. Restore the high-water mark (step 3c).
2. **Bump `POSTERN_IMAP_UIDVALIDITY` (strictly greater than the last value) before any
   door serves the restored store.** Mail that arrived after the backup is gone, so a client
   may hold a UID for a message the restored store never had, or will issue again to a
   different message. A UIDVALIDITY bump makes every client drop its cache and resync, which
   is the only safe answer (RFC 3501 section 2.3.1.1). `mailbox_uid_counter` (the durable
   folders: Drafts, Trash, Junk, Archive) is restored with the data and has the same
   rule: bump its `uidvalidity` too, or bump the door constant and treat the durable
   folders as new.

### 3.3 The restore drill (`inbound/scripts/restore-drill.mjs`)

Run it to prove a backup restores, without touching production. It uses the same Cloudflare
account under names that contain `drill`, never the production names.

```bash
cd inbound
D=$HOME/scratch/postern-drill-1            # mode 700, outside any clone
node scripts/restore-drill.mjs export --dir $D --prod-db postern --prod-worker <worker> \
  --prod-bucket postern-attachments --prod-config <your wrangler config> --attachments 25   # READ-ONLY on production
node scripts/restore-drill.mjs up     --dir $D --prod-db postern --prod-db-id <production database id>
node scripts/restore-drill.mjs load   --dir $D --prod-config <your wrangler config>
node scripts/restore-drill.mjs verify --dir $D
node scripts/restore-drill.mjs down   --dir $D
```

What it enforces (each has a test in `restore-drill.test.ts`): it refuses to run when the
drill database id equals the production id; the drill config has no `EMAIL` binding, no
route and no custom domain (the smoke sends real mail); every command carries `--config`
for the drill; Time Travel is never run; `webmail_sessions` is wiped after the load; fresh random values
are set for every production secret NAME and go to `wrangler secret put` on stdin only; the
transcript is searched for each value at the end and must hold none; and `down` deletes the
worker, database, bucket and local files, then reads each back as absent.

The load step runs the loader above, so the drill covers oversized rows. `verify` compares
the drill counts to the counts read from the export FILE, which is the snapshot that was
loaded; production can grow while an export runs, so a live count taken before or after
describes another moment. The growth during the export is reported separately and never
excuses a mismatch against the snapshot. Every row restored in chunks is also checked by
length, first 64 and last 64 characters against the export text.

What it reports (the only thing to publish): row counts per table, whether the sampled
attachment hashes match, HTTP status codes, the UID measurement, and booleans. No
subject, address, message id, account id or database id.

`--local` rehearses the database steps against wrangler's local store with no Cloudflare
resource. It does not exercise the deploy, the secrets or the worker, and says so in the
evidence (`notMeasured`).

The drill checks the restore, not the restore of your Email Routing rule, DNS, worker secrets
you keep elsewhere or the production worker config: those are yours to re-create.

## 4. Monitoring

Postern exposes an un-gated health endpoint and structured Worker logs. Watch it
from outside (an uptime checker) and from inside (logs + capacity).

### 4.1 Uptime probe (outside-in)

`GET /health` is **not** token-gated and returns
`{"ok":true,"service":"postern","version":"1.4.5"}`. `version` mirrors
`inbound/package.json` (single-sourced in `inbound/src/version.ts`, guarded by a
test against drift), so "confirm the live Worker version" after a release is a
`curl` away instead of trusting a green pipeline. Point any uptime checker at
`/health`. `GET /` is a public HTML landing (links to `/webmail`); do not use
the root path as a JSON probe.

```bash
curl -fsS https://mail.example.com/health
```

### 4.2 Store-and-auth liveness

An authed read proves the store and the token gate are both healthy:

```bash
curl -fsS https://mail.example.com/api/messages?limit=1 \
  -H "Authorization: Bearer $POSTERN_API_TOKEN"     # 200 + items[]; 401 if the token is wrong
```

### 4.3 End-to-end send-and-expect

The strongest signal is a real round trip, exactly what `inbound/smoke.mjs`
asserts: `POST /api/send` a marker message, then poll
`GET /api/messages?direction=outbound` until the marker appears. Run the smoke on
a schedule (its outbound leg needs no real inbound mail) and alert if it fails or
times out. The smoke's `--expect-inbound` leg is a manual aid, not a canary: it matches a
word in the subject, so old mail can satisfy it. Use the scheduled canary below.

#### 4.3.1 Inbound MX canary (`inbound-canary.yml`, `inbound/scripts/canary.mjs`)

It answers one question: does mail sent by the repo's **canary-sender Worker** (Cloudflare Email
Sending, from a separate zone, to the canary address only) still reach the worker and get stored?
Whether the probe really crosses public MX into Email Routing is not assumed; only the injection
control (the steps are on #987) shows it. It never calls `/api/send`, so
an outbound fault does not turn it red and a broken MX or Email Routing rule cannot hide
behind a working send.

Each run (every 30 minutes):

1. Asks `GET /api/whoami` with the reader token and goes **red before sending** unless the
   identity reads exactly one address (the canary address), holds exactly `["read"]`, and
   holds no delegation. A read identity under `AGENT_READ_SCOPE` unset or `estate` reads the
   whole estate, so mint the canary identity with `"ownRead": true` (SEND-IDENTITIES.md section 10),
   which pins it to its own address whatever `AGENT_READ_SCOPE` says.
   Setup must check that the MINT RESPONSE carries `"ownRead": true` before the token goes into
   the Environment: a worker older than the flag answers 201 and drops it. This check runs on every
   run, so a later rollback of the worker is a red canary, never a quietly estate-wide token.
2. Takes the run start from the worker's own `Date` header (no runner clock skew).
3. Asks the canary-sender Worker (`inbound/canary-sender`, see below; no postern code in the
   path) to send one probe with subject `postern-canary <32 hex chars from 16 random bytes>`.
4. Polls `GET /api/messages?direction=inbound` for up to 4 minutes for a row whose subject
   equals that exact string, whose direction is `inbound`, and whose server `receivedAt` is
   later than the run start. Old mail, a partial match or an outbound row never passes.

Setup (a GitHub **Environment** named `inbound-canary`, branch policy `main`; repository
secrets are the wrong place):

| Name | Value |
|---|---|
| `POSTERN_CANARY_BASE_URL` | the worker origin |
| `POSTERN_CANARY_TO` | a dedicated address on your domain that Email Routing delivers to the worker |
| `POSTERN_CANARY_READ_TOKEN` | a runtime identity bound to that address, minted with `scopes:["read"]` and `ownRead:true` ([SEND-IDENTITIES.md](SEND-IDENTITIES.md) section 10) |
| `POSTERN_CANARY_SENDER_URL`, `POSTERN_CANARY_SENDER_SECRET` | the canary-sender Worker's `POST /send` URL and its bearer secret. There is no Cloudflare token in CI |

The canary sender (`inbound/canary-sender/`) is a tiny Worker deployed by hand, once. Why a Worker
and not the Email Sending API: that API permission is account-wide, so a token for it could send as
every zone enabled for sending, and such a secret in CI would be a spoofing credential. The Worker's
`send_email` binding is locked (`destination_address` is the canary address, `allowed_sender_addresses`
is one address on `posterntesting.com`), so a stolen `POSTERN_CANARY_SENDER_SECRET` can only mail the
canary. Its one route takes only the run nonce (32 lowercase hex), builds the whole message itself, and
answers a status and a boolean, never an echo. Deploy:

```
cd inbound/canary-sender
# 1. in a LOCAL edit of wrangler.jsonc, replace the placeholder canary address in BOTH
#    destination_address and vars.CANARY_TO (they must be the same single address)
# 2. Email Sending must be enabled on posterntesting.com (npx wrangler email sending list)
CLOUDFLARE_ACCOUNT_ID=<account> npx wrangler deploy
printf %s "$SECRET" | CLOUDFLARE_ACCOUNT_ID=<account> npx wrangler secret put CANARY_SENDER_SECRET
# 3. put the Worker URL (https://postern-canary-sender.<subdomain>.workers.dev/send) and the same
#    secret in the inbound-canary Environment as POSTERN_CANARY_SENDER_URL / _SECRET.
#    The URL must END in /send: the bare origin answers 404 and the canary reads RED.
```

The committed `wrangler.jsonc` is a template: the operator's deployed copy differs from it in exactly
two fields, the canary address in `destination_address` and in `vars.CANARY_TO`. Keep your deployed
copy (with the real address) out of the repository, in your own escrow.

Properties and limits, stated plainly:

- **A missing secret is red**, not a skip, on the home repository.
- **No Cloudflare token, no delete token, no Email Routing token in CI.** Probe rows pile up in the canary mailbox; remove
  them with `node inbound/scripts/smoke-debris-sweep.mjs --delete --yes` (a delete-scoped
  token, run by you). It matches only `postern-canary ` plus 32 lowercase hex characters.
- **The log prints status codes, counts and the first 8 characters of the nonce.** No address,
  subject, body or token.
- **An Email Routing change takes up to about a minute to apply.** Measured on 2026-12-03 (#987):
  runs sent within seconds of a rule change still saw the old rule; every run sent more than a
  minute later saw the new one. Do not judge the canary within 2 minutes of a routing change, and
  confirm a single red run before you page on it.
- **It does not alarm if it stops running.** GitHub disables scheduled workflows on a
  repository with no activity for 60 days, and an Actions outage skips runs. A dead canary
  reads like a green one. Look at the run history, or add an outside dead-man check.
- **Trusted writers.** A holder of `POSTERN_TRANSPORT_TOKEN` or an imap-scoped token can write
  `direction=inbound` rows directly (`POST /ingest`, `/api/imap/import`). They are trusted
  parties and the canary accepts that. An outsider can make it green only by delivering real
  mail through MX, which is a true reading.
- **One provider, stated.** The probe shares no Postern code with outbound, but a Cloudflare
  Email Sending outage reads as a false RED, never a false GREEN. Whether the probe crosses public
  MX into Email Routing is not assumed: break only the canary address's routing and the canary
  must go red, then restore it (the injection control on #987).

### 4.4 Logs and capacity (inside)

Observability is enabled in `inbound/wrangler.jsonc`
(`"observability": { "enabled": true }`), so requests and `console` output are
retained and searchable in the dashboard. Tail them live:

```bash
npx wrangler tail postern            # use your real deployed script name
npx wrangler d1 info postern         # database size + state, to watch quota headroom
```

### 4.5 After a deploy: does D1 report `changes()` as the code assumes? (#1028)

The conditional session and credential inserts, the compare-and-set password write and the
teardown deletes all decide from the number of rows a statement changed. The test suite runs on
in-process SQLite, not D1, so run this once after a deploy that touches them (it uses one probe
table that it creates and drops, and prints counts only):

```
cd inbound
node scripts/check-d1-changes.mjs --db <database name> --config <your wrangler config> --remote
```

`PASS` means every conditional insert, compare-and-set and guarded delete reported the count the
code assumes, both as the write's `meta.changes` and as `SELECT changes()`. Any `FAIL`, or a
statement that reports no count at all, is a defect to fix before relying on those guards.
`--local` rehearses it against wrangler's local store, which reports `changes()` only.

**Limit.** This measures `wrangler d1 execute` (the D1 HTTP API), not `DB.batch` from the Worker
binding, which is where the code reads `meta.changes` inside a batch. The two share the engine
and the statement semantics, but the check does not run through the binding. The teardown guards
themselves are state conditions (the row holds the new hash, the stored From differs) and do not
depend on the count.

## 5. Projection version after a renderer bump

When `PROJECTION_VERSION` in the worker changes, every cached `projected_size` is
stale until backfilled. The IMAP door ignores a cached size whose stored version
does not match its renderer, so pre-existing rows become live hydrates until the
sweep finishes. Full contract: [CONTRACT.md](CONTRACT.md) section 10.3.

```bash
# Authoritative census: how many rows are still not at the live version (#520).
# Needs an admin/both token. No writes.
curl -fsS -X POST https://mail.example.com/api/admin/reproject \
  -H "Authorization: Bearer $POSTERN_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"countOnly":true}'
# -> { ok, countOnly, total, atCurrent, notCurrent, projectionVersion }

# Dry-run sweep (default), then write:
cd inbound
node scripts/reproject-sweep.mjs              # reports would-update
node scripts/reproject-sweep.mjs --yes        # writes; FATALs if census still notCurrent
```

Trust `notCurrent` from `countOnly` over the runner's paging start/end totals when
closing a projection window. A green walk with residual `notCurrent` is not done.

## 6. Failure modes worth watching

- **Email Routing disabled or misrouted.** Inbound delivery just stops; the send
  probe stays green while no new mail arrives. Watch the inbound arrival rate and
  keep an inbound canary (4.3). Confirm the routing rule still points every
  address at the worker (the installer does this; by hand, DEPLOY.md Appendix A3).
- **Quota exhaustion.** D1 storage/rows, R2 storage, and Workers request limits
  are all finite; outbound send needs the Workers Paid plan. Watch
  `wrangler d1 info` and the dashboard analytics; a store that stops accepting
  writes looks like dropped mail.
- **Token revocation or rotation.** Rotating `POSTERN_API_TOKEN` makes every
  client (webmail, IMAP proxy, relay, MCP, the smoke) `401` until each is updated.
  Rotate deliberately and update every consumer in the same change.
- **Backups that block.** A running `d1 export` blocks other database requests;
  schedule it off-peak so a backup never looks like an outage.

## 7. Measuring the live semantic ranking (#950)

The offline recall eval (`inbound/eval/`) ranks with exact cosine kNN. Vectorize is an
approximate index, so the eval cannot see where a live query loses a message.
`GET /api/admin/search-debug` reads the live ranking for one query. It is OFF by default:
the route answers 404 until the deploy sets BOTH `SEARCH_DEBUG=1` and `SEARCH_DEBUG_UNTIL`. A
query plus the ids that match it is a content oracle over the whole mailbox, so the window
ends by itself (#1038):

- `SEARCH_DEBUG_UNTIL` is a UTC time written exactly `YYYY-MM-DDTHH:MM:SSZ` (no fraction, no
  offset, no spaces). Anything else is OFF.
- The Worker judges it on its own clock at every request. The route is armed only while the
  time is in the future and no more than 2 hours ahead. A longer window is OFF, not clipped.
- Both are vars, never secrets. A flag with no expiry, or an expiry with no flag, arms nothing.
- The expiry does not replace the disarm. After it passes, both names still sit in the live
  config. Redeploy from the unchanged config (without them), then confirm the route answers
  404 and that neither name is in the live vars or the Worker secret list.
- Each answered call writes one `search.debug` audit row carrying the expiry; a 404 writes none.
  So the number of `ok` rows equals the calls answered 200. There is no `index=1` read.
- A tagged deploy that still carries `SEARCH_DEBUG` in the vars about to ship prints a warning
  (`.github/scripts/search-debug-preflight.mjs`); the expiry bounds what such a deploy arms.

```bash
# Needs the operator (both) token. The admin-only slot is refused (403): it cannot read mail.
curl -fsS -G https://mail.example.com/api/admin/search-debug \
  -H "Authorization: Bearer $POSTERN_API_TOKEN" \
  --data-urlencode "q=<the probe query>" \
  --data-urlencode "gold=<the Message-ID the probe should find>" \
  --data-urlencode "mode=semantic" --data-urlencode "limit=10"
```

Read `gold.verdict` first:

- `in-raw`: Vectorize returned the gold. Any miss happened after it: compare
  `gold.chunks[].rawRank` with `gold.fusedRank` (null = scope, the family tiebreak or the
  collapse dropped or folded it; check `fused[].similarCount`).
- `ann-miss`: the gold's exact cosine is above `floorExact`, the lowest EXACT score among
  the vectors Vectorize returned, yet Vectorize left it out. The approximate index lost a
  true neighbour.
- `outranked`: the gold's exact cosine is at or below `floorExact`. Every returned vector
  beats it on the exact scale: the embedding ranks it too low, or the crowd is too big.
- `not-in-short-result`, `not-indexed`, `vectors-missing`: fewer than topK came back, no
  ledger rows exist, or the ledger names vectors the index no longer holds. `unscored`: a full
  list, but no returned vector could be scored exactly.
- `not-yet-queryable` (#963): Vectorize has not processed the gold's upsert yet. Vectorize
  mutations are asynchronous: the ledger records the upsert's `mutationId` and when it
  returned (`upserted_ms`, migration 0025), and `describe()` says how far the index has
  processed (`processedUpToDatetime`). It is read after `in-raw` and `not-indexed` and before
  the others, so a fresh message is never reported as lost. A ledger row from before 0025, or a
  binding with no processing point, concludes nothing from the clock (`gold.pending` is null).

Every answer also carries `index` (`processedUpToMs`, `processedUpToMutation`, `vectorCount`)
and `serverNowMs` (the Worker's clock, the one `upsertedMs` was read with).

**The two scales.** The search queries Vectorize without `returnValues`, so Vectorize scores
APPROXIMATELY ([query vectors](https://developers.cloudflare.com/vectorize/best-practices/query-vectors/),
read 2026-11-13). On 2026-11-13 the production gap was 0.10 to 0.11. So every `raw` row
carries `score` (Vectorize, approximate) and `exact` (recomputed from its stored vector), and
every verdict compares exact with exact. `floorScore` is the approximate K-th score, for
reference only. `approxError` (`n`, `max`, `median`) and `scoreCheck` (rank 1) report the gap.
They are measurements, not a trust gate. `gold.exactRankInRaw` is where exact scores would
place the gold among the returned messages. The `fused` page comes from the same Vectorize
call as `raw`, not a second query.

Semantic search always asks Vectorize for the ceiling (topK 50), and slices to `limit` only
after the family tiebreak and the collapse (`hasPostRetrievalFilter`, the #813 clause). So
`limit` changes the `fused` page, not the `raw` pool.

For #950 the operator runs the probe set, not single calls:
`POSTERN_URL=... POSTERN_TOKEN=<both token> node inbound/eval/debug950.mjs --json`. It picks the
probes, makes every call, and prints counts, ranks, cosines and verdicts only. It needs a
deploy whose route gives `floorExact`; against an older route it says INSTRUMENT NOT TRUSTED.

To probe named messages (#963), put their Message-IDs in a file only you can read, and pass it:

```bash
printf '%s' '["<the first Message-ID>", "<the second>"]' > gold.json && chmod 600 gold.json
POSTERN_URL=... POSTERN_TOKEN=<both token> node inbound/eval/debug950.mjs --gold-file gold.json --json
```

The driver refuses a gold file that group or others can read. Each gold's own subject is its
query. The output adds `found0`/`strict0` (semantic search with `collapse=0`). Never commit the
file: a Message-ID names a real message.

To measure how long fresh mail takes to become findable in semantic search (#963), run the
passive driver for the window. It sends no mail; it follows each message that arrives after it
starts until semantic search finds it:

```bash
POSTERN_URL=... POSTERN_TOKEN=<both token> node inbound/eval/fresh963.mjs --minutes 30 --json
```

It prints counts and seconds only, on the Worker's clock: `processedS` (upsert to the index
processing past it) and `foundS` (upsert to FOUND), with p50, p95, max and the decision row
fixed in the #963 design (at least 10 messages).

Count the audit rows of a window (D1, the store database). The time column is `at`, an ISO
8601 UTC string:

```sql
SELECT outcome, COUNT(*) FROM audit_log
WHERE action = 'search.debug' AND at >= '<arm time, e.g. 2026-11-13T12:30:00Z>'
GROUP BY outcome;
```

`ok` counts the calls the route answered. `refused` counts admin-slot calls (403). A 404
(unarmed) writes no row.

## 6. Who can read what: agents, humans and shared logins

### 6.1 Agent read access: a fresh install and an upgrade differ

`AGENT_READ_SCOPE` decides what a credential with the `read` capability (a registry token or
a runtime agent identity) reads. The default is the wider value.

| Deploy | `AGENT_READ_SCOPE` | An agent with `read` reads |
|---|---|---|
| **New install** (the installer writes it) | `granted` | its own address, the role queues it is on, and addresses it holds an active grant on |
| **Upgraded** deploy (the installer never adds it; `--adopt` carries the live value) | unset, same as `estate` | **the whole deployment** (every human's mail) |
| any other value | | treated as `granted` (fails closed) and logged as a config error |

Check what a credential really reaches, rather than assuming:

```bash
curl -sH "authorization: Bearer <token>" "$BASE/api/whoami"
# identityScope.kind: "estate" (wide) or "member" (own address); capabilities: what it may do
```

Changing an upgraded deploy to `granted` narrows every existing read-capable agent at
once. List them first (`GET /api/admin/identities`) and grant what each needs
([DELEGATION.md](DELEGATION.md)). Details: DELEGATION.md section 4.1.

### 6.2 Setting up one shared human login

Use this when several people read one mailbox (for example `support@`).

1. Create ONE user whose `from` is the shared address:
   `POST /api/admin/users` with `{"username":"support","from":"support@example.com"}` (an
   admin or `both` token; a generated password is returned once), or
   `postern admin users create`. Turn on sign-in with `WEBMAIL_AUTH_BACKEND` = `native`.
2. Give the people that username and password. They sign in to webmail and get a session
   scoped to that address (and its role queues), not the estate.
3. **Never share a token instead.** Do not hand out `POSTERN_API_TOKEN`, a `both` token or
   any static slot token as the shared login: a static read token reads every address, cannot
   be revoked for one person, and `both` also sends, deletes and administers.
4. Know the costs. One password serves webmail, SMTP submission and IMAP, so a leak from one
   phone leaks all three and rotating it breaks every client at once. The audit log names the
   login, not the person. If you need per-person revocation, give each person their own
   login and put them on a role queue (`POSTERN_VIEWER_ROLES`) for the shared address.
5. To remove one person's access from a shared login, change its password
   (`POST /api/admin/users/{username}/password`; it ends the user's sessions). A restore can
   undo that: see 3.1.
