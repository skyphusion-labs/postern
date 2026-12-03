# Per-identity credential registry (#28 / #544)

> Interface Control Document. This file is the contract: the registry var, its
> JSON shape, how a token maps to an identity and caps (`read` / `send`), and how
> an operator registers a new per-member token. Reproducible from this doc alone.
> Section 10 covers RUNTIME identities (#801): minted, listed and revoked through the
> API with no deploy, and audited.

## 1. Why

Postern's `#85` token-scope split bounds a leaked credential to a **function**
(`read` / `send` / `both`). The per-identity send registry takes the next step so a
send token also carries **who**: many send-scoped tokens, each the SAME `send` scope
but a **distinct, authoritative sender identity**. Everyone (crew today, released-product
users at the end state) sends mail as a first-class capability, but **as themselves**,
through their own per-identity token, never through one shared god-token.

The endstate this serves: openness AND accountability converge by decomposing send into
**per-identity credentials**, not by restricting who may send.

## 2. The registry var

| Name | `POSTERN_SEND_IDENTITIES` |
|---|---|
| Kind | Worker config **var** (`wrangler.jsonc` `"vars"`), NOT a secret (#335; see below) |
| Worker | `postern` (the inbound worker, `inbound/`) |
| Optional | Yes. Unset/empty = the static `both`/`read`/`send` posture only (fully back-compat). |
| Holds | Token **hashes**, never raw tokens (see section 5). |

It is mirrored in the hand-authored `Env` interface (`inbound/src/env.d.ts`); no
`worker-configuration.d.ts` is generated.

**Why a var and not a secret (#335).** The registry stores sha256 hashes and display
names only, so by construction it holds no credential: making it write-only buys no
confidentiality. A Worker secret cannot be read back, so a write-only registry cannot
be merged (adding one identity risks destroying the rest), diffed, or recovered. As a
var it is readable, mergeable, and always recoverable from the deployed worker.
Because `wrangler deploy` replaces vars (only secrets persist across deploys), the
registry lives in the wrangler config you deploy with; adding an identity is a config
edit plus a redeploy.

**Migrating a pre-#335 deployment** (registry currently held as a Worker secret):
copy your registry JSON into the `"vars"` block of your deploy config, then
`wrangler secret delete POSTERN_SEND_IDENTITIES` and `wrangler deploy`. Delete the
secret FIRST: a config var cannot deploy over an existing secret of the same name.
Between the delete and the deploy, registry tokens 401 (deny-only, no escalation;
static tokens are unaffected), so do both steps back to back.

## 3. JSON shape

A single JSON **object** mapping the lowercase **sha256 hex** of a token to its bound
identity (and which functions that token may use):

```json
{
  "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08": {
    "from": "rollins@skyphusion.org",
    "displayName": "Rollins",
    "scopes": ["read", "send"]
  },
  "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae": {
    "from": "strummer@skyphusion.org"
  },
  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": {
    "from": "ada@skyphusion.org",
    "scopes": ["read"]
  }
}
```

| Field | Type | Rule |
|---|---|---|
| key | string | lowercase sha256 hex of the raw Bearer token (exactly 64 hex chars) |
| `from` | string | the AUTHORITATIVE address. MUST be a valid address on `ALLOWED_FROM_DOMAIN` (required, no default: unset denies every registry token, #615), enforced at resolve time (section 4). |
| `displayName` | string? | optional. Becomes the From display name (`Name <addr>`) on send. |
| `scopes` | string[]? | optional (#544). Each entry is `"read"` and/or `"send"`. **Omitted or empty defaults to `["send"]`** so every pre-#544 entry stays send-only. Never grants delete/admin (those stay on static `POSTERN_API_TOKEN` / `both`). |

(The hashes shown above are illustrative, not real tokens.)

**MCP / multi-person use (#544, read reach changed by #718).** Give each person a
registry token with at least `"scopes": ["read"]` (or `["read","send"]`). Put that token
in the MCP client's `POSTERN_API_TOKEN`.

**Since #718 a read-capable registry token reads the WHOLE deployment**, not just its
bound address: Conrad ruled estate-wide agent read on by default, with no opt-in key,
because the product is email for agents and humans and an agent that cannot read the
humans' mail does not deliver it. So `to=` is now an ordinary filter on these tokens
rather than a clamp.

What the bound identity still does, and it is most of why the registry exists: it fixes
the **From** on every send, and it bounds every **write** (mark read, flags, move, and the
message a reply or forward may quote). So per-person registry tokens remain the right
shape for multi-person MCP -- each person still sends as themselves and still cannot
touch anyone else's mail -- but do not hand one out expecting it to HIDE mail. If you need
a credential that cannot read the mailbox at all, omit `read` from its `scopes`.

A static `POSTERN_API_TOKEN` / `_READ` is estate-wide too, and differs in carrying no
bound identity at all: it has no forced From and its writes are estate-wide.

## 4. Resolution and identity-binding (the runtime contract)

On every `/api` request the worker resolves the presented `Authorization: Bearer <token>`
in two ordered stages (`inbound/src/api.ts` -> `resolveToken`, `inbound/src/sendidentity.ts`):

1. **Static scope tokens first**, constant-time compared: `POSTERN_API_TOKEN`
   (`both`), `POSTERN_API_TOKEN_READ` (`read`), `POSTERN_API_TOKEN_SEND` (`send`), etc.
   A static match wins and carries **no** bound identity (back-compat; **estate-wide**
   for read when the scope allows it).
2. **Only if no static token matched**, the registry: the worker computes
   `sha256hex(token)` and looks it up in `POSTERN_SEND_IDENTITIES`. A hit grants the
   entry's **caps** (`read` and/or `send`) **plus** the bound identity. A miss is an
   unknown token -> `401`.

When a request to `POST /api/send`, `POST /send`, `POST /api/reply`, or
`POST /api/drafts/{id}/send` (including a forward) is authorized by a registry
token with the `send` cap, the worker **overrides** the outbound `From` to the bound
identity, discarding any caller-supplied `from`. A token cannot send as anyone else.

The success body reports that address as `from`
(`{ ok, messageId, threadId, from, providerMessageId? }`). The stored outbound row's
From is the same address. A caller that passed `from: someone-else@` reads its own
bound address back, so the substitution is in the response and in the sent copy,
not only in this document (#804). An unbound token reports the address it actually
used as well (the caller `from` it honored, or `DEFAULT_FROM`).

When a **read** is authorized by a registry token with the `read` cap (#544), the worker
forces the viewer to the bound identity (and that identity's role queues), the same way
a webmail session does. A caller cannot pass `to=` another address to widen the store.
Static estate tokens are unchanged: they may still pass `to=` as a filter.

The bound address then flows through the SAME validation as any From (shape,
`ALLOWED_FROM_DOMAIN`, CRLF safety), so a misconfigured registry From fails **loud**
(`403 E_SENDER_NOT_ALLOWED`, nothing sent), never a silent send from a bad address.

**Domain policy is authoritative over the registry.** When the worker parses the
registry it ALSO enforces `ALLOWED_FROM_DOMAIN`: an entry whose `from` is outside the
allowed domain is dropped at resolve time (its token resolves to nothing -> `401`) and
logged. The per-identity From is authoritative over the CALLER, but a registry entry
can never WIDEN the sender domain, so a fat-fingered or tampered entry cannot make the
worker send as an arbitrary external domain. `resolveFrom`'s own domain check stays as
a second layer behind this.

DKIM signing, threading, the In-Reply-To/References chain, and the outbound sent-copy
store-back are all unchanged: only the `From` is now authoritatively bound.

```mermaid
flowchart TD
  A[Bearer token] --> B{matches a static<br/>both/read/send secret?}
  B -- yes --> C[scope = that scope<br/>no bound identity<br/>read = estate-wide]
  B -- no --> D[hash = sha256hex token]
  D --> E{hash in<br/>POSTERN_SEND_IDENTITIES?}
  E -- yes --> F[caps = entry.scopes<br/>default send<br/>identity = registry entry]
  E -- no --> G[401 unknown token]
  F --> H{request needs send?}
  H -- yes --> I[/api/send or /api/reply:<br/>From := identity.from AUTHORITATIVE/]
  H -- read --> R[list/search/get:<br/>viewer := identity.from + roles]
  I --> J{from on<br/>ALLOWED_FROM_DOMAIN?}
  J -- yes --> K[send + DKIM + thread + store]
  J -- no --> L[403 E_SENDER_NOT_ALLOWED<br/>nothing sent]
```

## 5. Why hashes, not raw tokens

The registry stores `sha256(token)`, so the **var** never holds a plaintext credential:
reading the deployed config or the live vars does not yield usable tokens. Resolution
hashes the presented Bearer and indexes the map by that hash. The Map lookup is not
constant-time, but it indexes a hash of a high-entropy secret (not the secret), so it
does not leak the token. The static-token path keeps the existing constant-time compare.

## 6. Deny-by-default (failure modes)

The registry can only DENY, never escalate, and never breaks the static tokens:

| Condition | Result |
|---|---|
| Token not static and not in the registry | `401` unknown token |
| Registry var unset / empty | No registry tokens; static posture only |
| Registry var is malformed JSON | The whole registry is empty (its tokens 401); static tokens unaffected |
| Registry entry key is not 64-char sha256 hex | That entry skipped |
| Registry entry `from` missing or not a valid address | That entry skipped (its token 401) |
| Registry entry `from` valid but off `ALLOWED_FROM_DOMAIN` | Entry dropped at resolve time + logged; its token resolves to nothing -> `401`, nothing sent (`resolveFrom`'s `403 E_SENDER_NOT_ALLOWED` is the second layer) |

## 7. Operator: register a new per-member token

No code change -- the registry var in your deploy config is extended, then redeployed.

```sh
# 1. Mint a high-entropy raw token (per-identity credential).
TOKEN=$(openssl rand -hex 32)

# 2. Hash it (lowercase sha256 hex == the registry key).
HASH=$(printf %s "$TOKEN" | sha256sum | cut -d' ' -f1)

# 3. MERGE the new entry into the CURRENT registry value (never overwrite blind;
#    the current value is readable from your deploy config, or from the live
#    worker if the config drifted). Include scopes for the functions this token
#    may use (#544):
#
#    Send-only (historical default if scopes omitted):
#    { "<HASH>": { "from": "<member>@example.com", "displayName": "<Name>" } }
#
#    Read-only MCP / agent mailbox (forced to this identity):
#    { "<HASH>": { "from": "<member>@example.com", "scopes": ["read"] } }
#
#    One token for both read + send (MCP: POSTERN_API_TOKEN + POSTERN_MCP_SEND=1):
#    { "<HASH>": { "from": "<member>@example.com", "scopes": ["read", "send"],
#                  "displayName": "<Name>" } }
#
#    Put the merged object in the "vars" block of your wrangler config as
#    POSTERN_SEND_IDENTITIES. The documented form is the JSON ESCAPED INTO A STRING:
#
#      "POSTERN_SEND_IDENTITIES": "{\"<HASH>\": {\"from\": \"<member>@example.com\", \"scopes\": [\"read\", \"send\"]}}"
#
#    A plain (unquoted) JSON object is also accepted, since wrangler passes it
#    through already parsed. Then:
wrangler deploy

# 4. Hand each member their RAW $TOKEN out of band (a password manager, an
#    encrypted message). The raw token NEVER lands in the registry or any tracked file.
#
#    MCP wiring (multi-person): each person's client env gets ONLY their token as
#    POSTERN_API_TOKEN. For read+send, also set POSTERN_MCP_SEND=1 (or set
#    POSTERN_SEND_TOKEN to the same raw value). Never share an estate
#    POSTERN_API_TOKEN / _READ across people -- that credential is estate-wide.
```

Each member then presents their own raw token as `Authorization: Bearer <token>` from
their own MCP / client config. With the `send` cap the worker binds From; with the
`read` cap it reads the whole deployment (#718), while the bound identity still fixes
the send From and bounds every write.

To rotate: mint a new token, add its hash, deploy, hand out the new raw token, then
remove the old hash on the next deploy. To revoke: remove the hash and redeploy.
A runtime identity (section 10) needs no deploy for either.

## 8. Scope and boundaries

- Registry tokens grant only the caps in `scopes` (default `["send"]` when omitted).
  They **never** grant delete or admin: credential-admin / reindex / reconcile /
  hard-delete stay on static `POSTERN_API_TOKEN` (`both`) or the dedicated delete
  slot.
- **`scopes: ["read"]` or `["read","send"]` (#544, reach widened by #718):** the token
  may hit the read doors and reads **every address in the deployment**, so `to=` /
  `lens` / `mailbox` are ordinary filters rather than clamps. This is the ruled default
  and there is no key to narrow it; omit `read` to deny the read doors entirely.
  **The widening is READ only.** The bound identity still forces the send From, and
  every state-changing path (mark read, flags, move) plus the reply/forward quote
  source stay bound to that one address, so an agent can read a message it cannot act
  on. A **webmail session** is NOT affected and still reads only its own address plus
  its role queues: the two used to share one predicate and are now told apart by
  `viaSession`.
- **`scopes: ["send"]` or omitted:** send/reply + own-draft CRUD as that identity;
  read doors return `403` (historical send-only posture).
- The registry is purely ADDITIVE. The static `POSTERN_API_TOKEN_SEND` keeps working
  as the **un-bound** send token (From falls back to the caller's `from` /
  `DEFAULT_FROM`, validated against `ALLOWED_FROM_DOMAIN`), and static
  `POSTERN_API_TOKEN` / `_READ` remain **estate-wide** on purpose.
- Minting per-member tokens + setting the registry var + MCP/client wiring are the
  operator half of the multi-person rollout; the worker enforces the contract.

## 9. Provenance

| Item | Location |
|---|---|
| Resolver + registry | `inbound/src/sendidentity.ts`, `inbound/src/api.ts` (`resolveToken`) |
| From-binding | `inbound/src/mailbox.ts` (`resolveFrom`, `send`, `reply`) |
| Read viewer binding (#544) | `inbound/src/api.ts` (list/search/get + related) |
| Env mirror | `inbound/src/env.d.ts` (`POSTERN_SEND_IDENTITIES`) |
| Tests | `inbound/per-identity-send.test.ts`, `inbound/send-from-report.test.ts`, `inbound/viewer-binding.test.ts`, `inbound/scopes.test.ts` |
| Scope table | `docs/AUTH-CONTRACT.md` section 7 |
| MCP env + tools | `mcp/README.md` |
| Runtime identities + audit log (#801) | `inbound/src/agentidentities.ts`, `inbound/migrations/0016_agent_identities.sql`, `inbound/agent-identities.test.ts` |

## 10. Runtime identities: mint, list and revoke without a deploy (#801)

The registry var above is operator CONFIG, so adding or removing an entry needs a
deploy, and a credential that needs a deploy to revoke cannot be revoked in an
incident. Runtime identities are the API half, on the same shape as the SMTP
credentials (`/api/admin/smtp-credentials`, #68). They carry the same `read` / `send` /
`organize` caps with the same meaning (sections 4 and 8 apply unchanged), are stored in
D1 (migration `0016_agent_identities.sql`), and take effect on the next request.

### 10.1 Resolution order

A presented Bearer resolves in this order, and the first match wins:

1. the static scope tokens (`POSTERN_API_TOKEN*`), compared constant-time;
2. the `POSTERN_SEND_IDENTITIES` var (this document, sections 2 to 8), unchanged;
3. the `agent_identities` table, looked up by `sha256(token)`, skipping revoked rows.

An existing deploy is therefore untouched: nothing that resolved before resolves
differently. The table is read on EVERY request and nothing caches it, so a revoke
takes effect on the very next request. If the table cannot be read, the answer is
`503 E_AUTH_UNAVAILABLE`, never `401`, so a client never mistakes an outage for a
revocation and throws away a live credential.

### 10.2 Operator routes (a `both` token)

```bash
# Mint. scopes is a non-empty subset of read, send, organize. Anything else
# (delete, imap, admin, both, a typo) is 400 E_VALIDATION_ERROR, never stripped.
curl -sS -X POST "$POSTERN_API_URL/api/admin/identities" \
  -H "Authorization: Bearer $POSTERN_API_TOKEN" -H 'content-type: application/json' \
  -d '{"from":"invoices@example.com","scopes":["read","send"],"displayName":"Invoice agent","label":"invoices"}'
# -> 201 {"ok":true,"id":"idn_...","token":"pstn_...","scopes":["read","send"],...}

# List (active only; add includeRevoked=1 for revoked rows). Keyset limit/cursor.
curl -sS "$POSTERN_API_URL/api/admin/identities?limit=100" -H "Authorization: Bearer $POSTERN_API_TOKEN"

# Revoke. Idempotent; the row is kept with revokedAt.
curl -sS -X DELETE "$POSTERN_API_URL/api/admin/identities/idn_..." -H "Authorization: Bearer $POSTERN_API_TOKEN"

# The audit log, newest first. Keyset limit/cursor.
curl -sS "$POSTERN_API_URL/api/admin/audit?limit=50" -H "Authorization: Bearer $POSTERN_API_TOKEN"
```

- **`ownRead` (#987): keep an agent on its own address.** Under an unset or `estate`
  `AGENT_READ_SCOPE`, an identity with `read` reads every address. Mint with
  `"ownRead": true` (it needs the `read` scope) and this credential reads only its own
  address (and its role queues); `GET /api/whoami` then reports `identityScope.kind =
  "member"`. The flag removes the ESTATE read. It does not remove grants: an address this
  identity holds an explicit `read` grant on stays readable under `AGENT_READ_SCOPE=granted`
  (a grant is an operator act). It only narrows, the default is unchanged, and a registry entry
  takes `"ownRead": true` the same way. Fail closed, three ways: in a registry entry any value
  other than the literal `false` narrows; any key that reads as `ownRead` once case and
  punctuation are ignored (`ownread`, `own_read`, `own-read`) is the flag; and mint answers 400
  on a non-boolean value and on ANY field it does not list, so a misspelt name cannot mint a
  credential that quietly reads the estate.
  **Rollback caveat:** a worker that predates this change ignores the flag, and an identity
  minted against such a worker silently loses it (the answer is still 201). So (1) after mint
  check that the response carries `"ownRead": true`, and (2) a deployment that relies on the
  flag must check `GET /api/whoami` (`identityScope.kind` is `member`, one address) on every
  use. The inbound canary does both; a rollback is then a red canary, not a quietly wide token.
  If you roll the worker back past this change, treat every `ownRead` credential as estate-wide
  until the worker is current.
- **The token is returned EXACTLY ONCE**, by the mint call, and no route returns it
  again. The table stores only its sha256 hash (the same rule as section 5). No
  response carries the hash either: not the list, not the audit log, not whoami. A
  lost token is revoked and re-minted.
- Tokens start with `pstn_`, so a secret scanner can match a leaked one.
- `from` must be on `ALLOWED_FROM_DOMAIN`. A row whose From leaves the domain later
  (the operator changed it) stops resolving (401), the same rule as section 6.
- **`id` is stable** (`idn_` plus 24 hex characters) and is never reused: a row is
  never deleted, revocation sets `revokedAt`. Other records attribute to this id;
  #740's audit trail is the first. `GET /api/whoami` reports it as `identityId` for a
  runtime identity, and `null` for anything else.
- **A runtime identity never holds `admin`.** It cannot reach any `/api/admin/*` route,
  so it cannot mint, list or revoke credentials, including ones narrower than itself.
  Only a static `both` token can.

### 10.3 The audit log

Every mint, list and revoke writes one `audit_log` row: when, the actor, the action
(`identity.mint`, `identity.list`, `identity.revoke`), the target id, the outcome (`ok`
or `refused`) and a JSON detail (the From and scopes granted, or the error code of a
refusal). A successful mint or revoke and its row are written in ONE D1 batch, so the
action cannot land without its record. A list writes its row before it answers, and
fails if it cannot. A refusal's row is best effort: the refusal is returned either way.

The operator's rows name the `svc_both` service principal (`actor_kind` `service`, #854
M1); rows written before M1 say `operator` with no id. Agent actions on another
identity's mail (#740) are in the same log, with the agent's id as the actor.

### 10.4 Rotation and revocation

To rotate a runtime identity: mint the new one, hand it over, then revoke the old one.
No deploy at any step. To revoke in an incident: `DELETE` it; the next request with
that token is 401.
