# The Postern contract (M1, Core v1.0)

Status: authoritative for M1. Sourced from design issue #33; field names map 1:1 to the
code in `inbound/src/index.ts`, `inbound/src/mailbox.ts`, and `inbound/schema.sql` so the
refactor diff stays traceable. Section 10 (M8, #189) extends the data model to envelope
fidelity v2; where it and section 1 disagree, section 10 wins.

Postern is **one mailbox** reachable two ways: by agents (structured API) and by humans
(IMAP/webmail, which are *clients* of that same API). Underneath it is a **store** plus two
**transport seams**. Cloudflare Email is the default transport on each seam, never a hard
dependency. Anything that maps to the shapes below (an alternate SMTP relay, another
provider) plugs into the same seam without touching the store or the API.

```
 inbound transports                                                outbound transports
  CF Email Routing ─┐                                            ┌─ CF Email Sending  (default)
  postern-relay   ──┼─▶ ingest(ParsedInbound) ─▶ STORE ◀─ dispatch(OutboundMessage) ─┼─ relay / SES / ...
  (SMTP)            │        (#22)         (D1+R2+Vectorize)      (#23)               │
                    │                          ▲   │                                 │
                    │                    store  │   │  read                          │
                    │                           │   ▼                                │
                    │                       MAILBOX API  (list / get / search / send / reply)
                    └───────────────────────────┼─────────────────────────────────────┘
                                                 │  Bearer token  /  same-account RPC
                            agents · postern-imap · webmail · skyphusion-llm-public
```

Consumers reach the API two ways: a same-account **RPC entrypoint**
(`MailboxService extends WorkerEntrypoint`, tokenless, no network hop) and a token-gated
**HTTP** surface (`Authorization: Bearer <token>`). They are two doors onto the identical
operations; neither sees D1, R2, or Vectorize directly.

---

## 1. The store (data model)

`inbound/schema.sql` is the foundation. Migration `0002` makes it two-way and threaded;
nothing else in the schema changes.

```sql
ALTER TABLE messages ADD COLUMN direction TEXT NOT NULL DEFAULT 'inbound'; -- 'inbound' | 'outbound'
ALTER TABLE messages ADD COLUMN thread_id TEXT;
CREATE INDEX IF NOT EXISTS idx_thread ON messages(thread_id, date);
```

- `message_id` stays `UNIQUE`. Outbound messages get a Message-ID generated at send time, so
  they dedup and thread exactly like inbound ones.
- **`message_id` is the header the sender sent, VERBATIM** (`<>`-stripped and trimmed, nothing
  else). It is the only machine-parseable handle a sender gives us -- GitHub encodes
  `owner/repo/{issues,pull}/N@github.com` in it -- so the core does not rewrite it. Ids longer
  than **255 UTF-8 bytes** collapse to their sha256 hex, because the id is a path segment of
  the R2 attachment key (`att/<message_id>/<n>-<name>`) and R2 bounds keys at 1024 BYTES; the
  budget is counted the same way the limit is, so the guarantee is exact rather than resting
  on slack. No Message-ID observed in production comes near it, and RFC 5322 message-ids are
  ASCII, so bytes and characters agree for every real id. #486 removed an earlier 64-char collapse
  whose stated Vectorize reason was stale: vector ids are derived BY HASH from the message id
  at any length (section 5), so the store never needed a short id.
- **An id that cannot survive a header collapses too** (#494). The RFC822 projection
  neutralizes CR and LF into spaces before emitting `Message-ID:`, so an id carrying an
  interior break is served back DIFFERENT from the way it is stored; a client replying
  from the projected message quotes the mangled form, matches nothing, and forks the
  thread. Such an id is stored as its sha256 hex, which round-trips a header exactly.
  One rule: **verbatim unless the id cannot be represented**, either because it does not
  fit the budget above or because it cannot survive a header. The collapse runs AFTER the
  legacy existence check, so a redelivery of a header already stored under the pre-#486
  hash still merges (#178) instead of forking; that hash is hex too, so the round-trip
  guarantee holds on either answer. RFC 5322 `msg-id` has no control characters and a
  folded header is unfolded by the parser before we see it, so this decides malformed
  input only. As with #486 there is NO backfill: the raw header was never persisted, the
  hash is one-way, and existing rows stay readable.

- **A message identifier is emitted, never RFC 2047 encoded** (#500). `Message-ID` and
  `In-Reply-To` are `msg-id` (RFC 5322 section 3.6.4), a STRUCTURED field body, and RFC 2047
  section 5 states an encoded-word "MUST NOT be used ... in any structured field body except
  within a 'comment' or 'phrase'". The projection used to B-encode any non-ASCII header value
  including these two, which put an encoded-word in a structured field AND did not round-trip:
  measured against the real door, Mutt 2.2.12 quoted the encoded-word back verbatim in
  `In-Reply-To`, matched no stored `message_id`, and forked the thread. Both projectors
  (`inbound/src/rfc822Project.ts`, `imap/posternimap/rfc822.py`) now emit an identifier exactly
  as stored; `Subject` and the address headers are unstructured and keep their RFC 2047
  encoding.
- **A non-ASCII id is not representable either, so it collapses too** (#500). This is the
  #494 rule applied to a newly measured fact, not a second rule. Emitting such an id as
  stored was measured on the live door and it CANNOT be carried: the door re-parses its own
  rendered bytes to answer a FETCH, the stdlib returns an `email.header.Header` for an 8-bit
  line, and both `spew_envelope` and `spew_body` raised, so the FETCH never completed;
  hardened to keep the wire legal, the id came back ASCII-replaced (`na??ve-...`) and a real
  client's reply still matched nothing. RFC 6532 makes a non-ASCII `msg-id` LEGAL for an
  internationalized (SMTPUTF8, RFC 6531) message, so this is a limitation of what our door
  can carry, NOT a judgement that the sender is wrong. Since #504 the door DOES offer
  `UTF8=ACCEPT`, so it can carry those bytes to a client that asked for them; widening the
  storage rule to match is a separate, deliberate decision and has NOT been taken. The rule
  stays one sentence: **verbatim unless the id cannot be represented**, whether
  because it does not fit the budget, cannot survive a header, or cannot be served in one.
  `ingest.representableId()` IS that rule and it is pure, with `normalizeMessageId` layering
  the legacy existence check on top.
- **Thread resolution matches an id in BOTH forms** (#500). `in_reply_to` and `references`
  are stored raw, so a reply from a client that never saw our projection quotes the sender's
  own header. Each candidate is tried as written and as `representableId` would have stored
  it, raw form first, so a collapsed parent is still found and the collapse does not simply
  move the fork one seam over. Purely additive: no lookup that succeeded before can start
  failing, and for a representable id both forms are the same string.
  At the time of this change the production store held ZERO rows with a non-ASCII
  `message_id` or `in_reply_to` out of 10634 (counted with a live detector control), so no
  projected byte moved for any existing row and neither `PROJECTION_VERSION` nor
  `UIDVALIDITY` changed. As with #486 and #494 there is NO backfill.

- **STORAGE and WIRE are different layers, and identifier handling depends on both**
  (#504). These two questions look alike and are not, and conflating them is what made
  #504 read as a change to the storage rule when it is not:

  | | question | who answers | connection-dependent? |
  |---|---|---|---|
  | **Storage** | what form does this id LIVE under in D1? | the Worker, `ingest.representableId()` | **no**, and it has nowhere to put a connection |
  | **Wire** | what bytes may THIS socket receive? | the IMAP door, per-connection RFC 6855 state | **yes**, that is the whole point |

  They are not merely different layers, they are different PROCESSES: the door never calls
  `representableId` and the Worker never learns that a connection exists. So RFC 6855 did
  not make representability connection-dependent, and `representableId` stayed one pure
  function that both the serve seam and the thread-match seam share.

  **Why a client-dependent serve form cannot fork a thread.** If the storage rule ever
  widens so a non-ASCII id is stored raw, a client that enabled the extension is served
  the raw form and one that did not is served the ASCII fold. Neither forks, for different
  reasons: the raw form resolves through the dual-candidate lookup above, the stored form
  resolves directly, and the ASCII FOLD IS NEVER A THREAD KEY. The fold is lossy and many
  distinct ids collapse onto it, so it must never match a stored row, or two unrelated
  conversations sharing a fold would merge. That is also the argument for the extension
  existing: a client that can only ever see the fold cannot reply into the right thread.
  Pinned by `inbound/utf8-accept-layering.test.ts`.

  **What the door does NOT do, even with the extension enabled.** It does not decode RFC
  2047: an encoded-word is passed through as it stands, because RFC 6855 permits a server
  to SEND UTF-8 and does not require it to undo a sender's encoding. It does not implement
  the RFC 6855 `APPEND ... UTF8 (<literal8>)` syntax, nor `UTF8=ONLY`; an APPEND whose
  HEADERS carry 8-bit characters is refused with a tagged `NO` unless the connection has
  enabled `UTF8=ACCEPT` (an 8-bit BODY is ordinary 8BITMIME traffic and is always
  accepted). And `ENABLE` is bound in the authenticated state ONLY, so issuing it once a
  mailbox is selected answers `BAD`, per RFC 5161 section 3.1.

- **One stored header value is served as ONE string on every seam** (#517). The stdlib
  hands back a `str` for an ASCII header and an `email.header.Header` over `unknown-8bit`
  for one carrying raw 8-bit bytes, and `str()` of that Header is lossy (one U+FFFD per
  BYTE). Reading both with `str()` meant the summary path folded per CHARACTER and the
  re-parsed path folded per BYTE, so the same `In-Reply-To` was served as two different
  strings and WHICH one a client got depended on whether something else in the same FETCH
  had forced hydration. `imap/posternimap/rfc822.py` `header_text()` is the single
  canonicaliser and every consumer goes through it. Header ORDER is canonical too: the
  summary path follows the projection's order rather than iterating a set, whose order was
  randomised per process. `BODY[]` is unaffected and still carries the raw projection
  bytes that `RFC822.SIZE` describes (#507).

- `attachments` and the FTS5 triggers are untouched. The triggers only read
  `subject` / `body_text`, which both directions populate.

**Threading** (resolved on every store, inbound or outbound):

1. If `in_reply_to` matches an existing row's `message_id`, inherit its `thread_id`.
2. Else if any id in `references` matches an existing row, inherit that `thread_id`.
3. Else start a new thread: `thread_id = this.message_id`.

Only `in_reply_to` and the most recent `MAX_THREAD_REFERENCES` (20) entries of `references`
are read, newest first, and every candidate is looked up in one query. For a Message-ID that
more than one row has claimed, a trusted message is preferred (10.x). **Whose rows count:**
a send by a bound member (`/api/send` and `/api/reply` under an agent identity or a
session) resolves its parent only among messages that member can read, the same scope
`GET /api/messages/:id` applies; a parent outside it is treated like an id that does not
exist, and the message starts its own thread. Inbound mail, estate callers and the
send-only token resolve across the whole store. The send-only token stays whole-store on
purpose: it cannot read, so a scoped lookup would never find a parent and its sent copies
would never join a thread, and thread resolution hands it back only a thread id, no
message content.

**The references asymmetry (resolved).** Inbound carries threading as a typed
`ParsedInbound.references: string[]` (the parser already split the `References` header); outbound
carries it inside `OutboundMessage.headers` as the wire `In-Reply-To` / `References` strings
(that is what the provider must transmit). The store's input (`StoreInput`) takes the **typed**
`inReplyTo` + `references[]` form for both directions: `ingest()` passes the parsed list straight
through, and `mailbox` parses its own outbound header strings back into the typed list before
`store.put()`. So thread resolution always reads one typed shape; the header-string form exists
only on the wire, never in the resolver. Ids are compared with `<>` stripped on both sides.

`core/store.ts` is the **only** code that touches D1, R2, or Vectorize. Its surface:

```ts
store.put(msg: StoredMessage): Promise<{ stored: boolean; threadId: string }>;
//   INSERT OR IGNORE + thread resolve + attachments (R2) + opt-in Vectorize.
//   stored=false on a dedup hit (changes === 0).
store.get(messageId: string): Promise<StoredMessage | null>;
store.list(q: ListQuery): Promise<Page<StoredMessageSummary>>;
store.search(q: SearchQuery): Promise<Page<SearchHit>>;   // fts + substr; semantic/hybrid in M4
store.thread(threadId: string): Promise<StoredMessage[]>; // ordered by date
```

`StoredMessage` is the `messages` row plus its `attachments[]`. No new vocabulary; the column
names are the field names.

```ts
interface StoredMessage {
  messageId: string;                  // messages.message_id
  direction: "inbound" | "outbound";  // messages.direction
  threadId: string;                   // messages.thread_id
  from: string;                       // messages.from_addr -- the raw RFC 5322 From HEADER
                                      // (display name preserved, e.g. '"Cloudflare"
                                      // <noreply@notify.cloudflare.com>'), like to_addr holds
                                      // the raw To header. NOT the SMTP envelope sender (MAIL
                                      // FROM), which for VERP/bounce senders is a dynamic
                                      // bounce address; the envelope sender is not stored.
                                      // reply() extracts the bare angle address to route.
  to: string;                         // messages.to_addr
  subject: string;                    // messages.subject
  date: string;                       // messages.date (ISO)
  inReplyTo: string | null;           // messages.in_reply_to
  bodyText: string;                   // messages.body_text
  bodyHtml: string | null;            // messages.body_html; the raw HTML body when the
                                      // message carried an HTML part, else null. Stored
                                      // for rich rendering (webmail iframe, IMAP text/html
                                      // projection); bodyText stays the FTS + plain fallback.
  auth: { spf: string; dkim: string; dmarc: string }; // messages.spf/dkim/dmarc
  trusted: boolean;                   // messages.trusted (0/1)
  receivedAt: string;                 // messages.received_at (ISO)
  seen: boolean;                      // messages.seen (0/1) -- read state (#seen). Inbound
                                      // mail is stored unread (false); outbound sent copies
                                      // read (true). Flipped by POST /api/messages/seen; backs
                                      // the IMAP \Seen flag + webmail unread view so a human
                                      // can tell new mail from mail already read.
  attachments: AttachmentMeta[];
}

interface AttachmentMeta {
  filename: string | null;            // attachments.filename
  mime: string | null;                // attachments.mime
  size: number;                       // attachments.size
}
```

`StoredMessageSummary` is `StoredMessage` without `bodyText`, `bodyHtml`, and `attachments` (list views
do not pay for the body); it adds `attachmentCount: number`, `hasHtml: boolean`, and `uid: number`.

`hasHtml` is true when the store holds a non-empty `body_html` column. It is derived body-free
(`TRIM(body_html) <> ''`) so the IMAP door can project `multipart/alternative` and serve the top
`Content-Type` (with boundary) without a per-message body fetch (#220).

```ts
interface StoredMessageSummary {
  uid: number;                        // messages.id (AUTOINCREMENT rowid) -- see below
  // ...all StoredMessage fields except bodyText, bodyHtml + attachments...
  attachmentCount: number;
  hasHtml: boolean;                   // true when body_html is non-empty (#220)
}
```

**`uid` -- the monotonic insertion key / IMAP UID (#103, RFC 3501).** `uid` is the
store's `messages.id`, an `INTEGER PRIMARY KEY AUTOINCREMENT` rowid assigned strictly
ascending at ARRIVAL and NEVER reused (AUTOINCREMENT keeps a high-water mark, so a new
row is always greater than any id that has ever existed, even across deletions). It is
the durable value the IMAP proxy maps each message to: order the mailbox by `uid`
(arrival order) and surface it as the per-message IMAP UID under a constant
`UIDVALIDITY`. This is what makes the proxy RFC 3501-conformant. Contrast `date`:
ordering by `date` is non-conformant because a backdated inbound message (an old
`Date:` header arriving now) inserts MID-order and shifts the positional UID of every
later message, corrupting a client's cached UID -> message mapping. Ordered by `uid`, a
backdated message simply gets the next-highest `uid` and appears last -- correct IMAP
semantics, no cache corruption. `uid` is also the `id` half of the keyset pagination
cursor (a `Page` cursor encodes `(date, id)`); it is always present and `> 0`.

```ts
interface ListQuery {
  to?: string; from?: string; thread?: string;
  direction?: "inbound" | "outbound";  // the STORED wire fact, filtered exactly
  lens?: "inbox" | "sent";             // named viewer-relative view (needs a viewer)
  seenFor?: string;                    // whose seen state to RENDER (projection only)
  q?: string;                         // FTS over subject + body
  limit?: number;                     // default 50, max 200
  cursor?: string;                    // opaque; encodes (date, id) of the last row
  fields?: string;                    // RESPONSE projection: comma-separated summary keys (see 10.9)
  after?: string;                     // INCLUSIVE lower bound on messages.date (see 10.9)
  before?: string;                    // INCLUSIVE upper bound, a bare date covering its whole day
}
interface SearchQuery { q: string; mode?: "fts" | "substr" | "semantic" | "hybrid"; field?: "subject" | "body" | "text"; direction?: "inbound" | "outbound"; lens?: "inbox" | "sent"; seenFor?: string; limit?: number; cursor?: string; fields?: string }
interface Page<T> {
  items: T[];
  cursor?: string | null;   // string = more, here is how. null = THERE ARE NO MORE. ABSENT = incomplete, and no continuation exists.
  complete?: boolean;       // items + the cursor chain is the WHOLE answer set. Absent = true.
  retrievalCap?: number;    // the retrieval ceiling that applied; only with complete:false
  degraded?: string;        // why it is incomplete, when the reason is not just the ceiling
}
interface SearchHit { message: StoredMessageSummary; score?: number }
```

The `cursor` is opaque: keyset pagination on `(date DESC, id DESC)` (the encoded last tuple),
stable under concurrent inserts; `cursor: null` means no more rows. Read endpoints fetch
`limit + 1` rows to decide whether a next cursor exists.

**`cursor` has THREE states and the third is not a synonym for the second** (#631). A string means
there is more and this is how to reach it. `null` is a positive CLAIM of exhaustion, and only a
surface that pages a real ordering may make it. An ABSENT `cursor` key means the answer is
incomplete AND no continuation exists, which is the honest position of the score-ranked search
modes: a vector index has no offset to resume from. They used to answer `null` there, asserting an
exhaustion they could not deliver, in the one field a careful caller trusts most; that was the
defect #631 was filed for. **Read `complete`; never read an absent cursor as exhaustion, and never
normalise an absent cursor to `null` in a client** (that is how a door turns an honest worker answer
back into a false one).

**`direction` vs `lens` (#403).** `direction` filters the STORED wire fact and nothing else:
a row returned under `direction=inbound` always reports `direction: "inbound"`, viewer-scoped
or not, so "did anything ARRIVE for this address" is answerable and our own sent copy can never
answer it. A viewer-relative VIEW is named by `lens` instead (10.9): `inbox` = delivered to the
viewer and not written by the viewer, `sent` = written by the viewer. `lens` requires a viewer
(`to=`, or a bound session) and cannot be combined with `direction` -- both filter the same axis,
so the pair is `E_VALIDATION_ERROR` rather than a silent winner, and a viewerless `lens` is
refused rather than degraded to the estate view. Before #403 the INBOX lens was implicit in
`direction=inbound` whenever a viewer was present, which made the explicit filter unexpressible.

The `q` / search text is **sanitized**
into a phrase expression before it reaches FTS5 `MATCH` (word tokens, each quoted, **AND-joined**),
so caller input cannot inject FTS operators or break the query; an all-punctuation query matches
nothing. AND (not OR, pre-#403) is what makes ABSENCE representable: every token of the query must
appear in a hit, so a marker string that was never delivered returns an EMPTY set instead of every
message that happens to share one of its words. Only the first 16 word tokens are required (a
bound on the MATCH expression); under AND that cap can only widen a match, never hide one, and no
read-back marker comes close to it. All filter values are bound params. `search` modes: `fts` (M1, date-ordered + cursor-paged), `substr` (M9, exact case-insensitive substring for IMAP SEARCH parity, see 10.8), `semantic` and `hybrid` (M4, over the
Vectorize index the store populates for BOTH inbound and outbound mail, #116 ws2). `semantic` embeds the query with the same model
(`@cf/baai/bge-base-en-v1.5`) and queries Vectorize, collapsing chunk-hits to unique messages
(best chunk score wins) and hydrating from D1; `hybrid` blends the fts and semantic result sets
by `message_id` on a normalized score.

**What is embedded (#813).** Each message embeds as body chunks (1200 chars, 150 overlap, at most
24), with `Subject: <subject>` ahead of chunk 0 (`inbound/src/embedtext.ts`, recipe
`EMBED_VERSION` 2). A message with an empty body and a subject is one subject-only chunk.
`vector_ledger.embed_version` records the recipe of every vector.

**Template families (#813).** After hydration and every access filter (the viewer scope, the
#853 agent guard, the post-retrieval filters), semantic ranking groups hits into template
families: the sender plus the subject with hex runs of 7 or more, `#`-ids and digit runs masked
(`inbound/src/semrank.ts`). Inside a family, hits within 0.03 cosine of the family's best are
reordered by exact query-token overlap with subject and body (a commit hash, an order number), then
newest first; each takes the score of the slot it lands in, so hybrid inherits the order.
`collapse` (semantic only, default **on**) then folds each family into its winner, which carries
`similar: { count, ids }`: the family's OTHER visible members, best first, `ids` capped at 20,
`count` exact. `collapse=0` lists every member. `collapse=1` (or `true`) in any other mode is
refused (`E_VALIDATION_ERROR`, HTTP 400), never accepted and ignored; hybrid never collapses.
`similar` covers only mail the caller may see: a member hidden from it is not counted.

**Thread collapse (#926).** `collapseThreads` (semantic only, default **on** since #930) then folds the
hits of one thread (`threadId`) into its best hit, which carries `threadHits: { count, ids }`: the
thread's other visible hits that are not already inside some hit's `similar`, best first, `ids`
capped at 20. `collapseThreads=0` lists every hit; `collapseThreads=1` in any other mode is refused
(`E_VALIDATION_ERROR`, HTTP 400); hybrid never folds threads. Like `similar`, it covers visible
mail only.

**Hybrid family cap (#930).** Hybrid does not fold, it caps: at most `familyCap` hits per template
family in the blended page (an integer 0..10, default **2**; `0` lists every member). Each half
fetches up to 5x `limit` so the page refills. When the cap left any match off, the page is not
complete: no `cursor`, `complete: false`, and `degraded` names how many rows were left off. The
members left off are not lost (#940): the family's best kept hit carries them as
`similar: { count, ids }`, best first, `ids` capped at 20, the same shape and meaning as in
semantic (same-family messages not listed as rows). The rows are exactly what the cap kept;
only members inside the fetched window are known. A
non-zero `familyCap` in any other mode is refused (400). The cap counts visible mail only. semantic/hybrid are SCORE-ranked, so they return a single
ranked page of up to `limit` hits. A date keyset `cursor` does not continue them: supplying one
with `mode=semantic` or `mode=hybrid` is refused (`E_VALIDATION_ERROR`, HTTP 400) rather than
accepted and dropped (#803). `fts` and `substr` still page on that cursor, and so does a search
that omits `mode` (that default is `fts`). Paging a re-ranked semantic set remains a post-v1
nicety. They therefore report completeness explicitly rather than implying
it: `cursor: null` with `complete: true` ONLY when the vector index ran out of candidates before the
retrieval ceiling did, and otherwise NO `cursor` key plus `complete: false` and `retrievalCap`.

**The ceiling is Vectorize's, not ours, and it is why an exhaustive score-ranked answer is not
always possible.** `topK` maxes at 50 with `returnMetadata: "all"` (100 only with no values and no
metadata; 20 on a legacy V1 index), and we need metadata to read `message_id` back. There is no
"fetch more" to loop on. Two consequences are load-bearing:

- **Filters are applied AFTER retrieval** for these modes (the vector index is neither
  recipient-, date-, nor direction-keyed), so a filtered query is "whatever survives your filter out
  of the global top N", not "the top N inside your filter". When any post-retrieval filter is
  present the retrieval asks for the ceiling outright and does NOT truncate the candidate set to
  `limit` before filtering; `limit` bounds the ANSWER, not the pool. Truncating first is what made a
  month-wide query answer with two hits.
- **Widening this for real means pushing the predicate INTO the query** with Vectorize metadata
  filtering, so the top N is the top N inside the window. That needs metadata indexes on the index
  plus a corpus re-upsert, so it is a deliberate migration and not a code change; until then the
  truncation is DECLARED.

To prove a message is NOT present, use `fts`, which is exhaustively keyset-paged.

**Fresh mail in `mode=semantic` (#963).** Vectorize applies an upsert asynchronously (window 1
measured 127 to 213 s from upsert to queryable), so a vector search cannot see mail from the last
few minutes. `mode=semantic` therefore ALSO runs a keyword (`fts`) pass over mail whose vector
upsert is newer than the index's processing point, and appends those matches after the scored
hits. Each carries `indexPending: true` and no `score`; a hit the index already serves is the
scored one, never listed twice. These hits pass through exactly the same viewer, direction, lens,
`from`, Bcc, mailbox, date, attachment and `seen` rules as the vector hits, so a member sees
only their own. The index's processing point is estate-wide and is NEVER returned: `indexPending`
is a boolean on a hit the caller may already see, and a response with none says nothing about
the index or about other mailboxes. The candidate query carries the caller's own scope, so its 50-row cap counts only mail the caller may see and
`complete` never depends on other members' mail. `limit` still bounds the answer (fresh hits take at most
half of it); anything left off sets `complete: false` with a `degraded` reason, as does a failure of the
keyword pass (the vector answer is still returned). The accepted cost of the boolean: `indexPending` on
your own hit stops showing when the index passes that message. The default mode
(`fts`) is unchanged, and `hybrid` already carries a keyword half, so it is unchanged too. The
pass is skipped, with no error, when the binding reports no processing point. The processing
point is read with one `describe()` per Worker instance per 10 seconds. The `search-debug` route
(`fused`) shows the vector search alone and does not include this pass.

If the AI or Vectorize binding is not configured, semantic/hybrid return zero rows with
`complete: false` and a `degraded` reason naming the missing binding. They do NOT return a bare
empty page: zero rows with a null cursor is the wire form of "searched and found nothing", and what
actually happened is that no query ran. A degrade may happen; it may not be silent. An unknown mode
returns `E_VALIDATION_ERROR`.

### 10.9.1 `identityScope`: every read declares the scope it was answered under

**EVERY read-scoped route returns an `identityScope` field**, which is the unbuilt half of #544
("reads attributable to the identity that made them"), ask 1 of #631, and since #717 a property of
the whole read surface rather than of two routes on it:

```ts
type ReadScopeReport =
  | { kind: "estate" }                                   // a static operator/IMAP token: no bound member
  | { kind: "member"; addresses: string[] }              // forced to the bound identity (#544)
  | { kind: "role"; address: string };                   // a queue view (#425), a DIFFERENT set, not a wider one
```

It reports what the SERVER imposed, never what the caller asked for: a caller-supplied `to=` or
`from=` is deliberately absent, because the caller already knows its own filters and this answers the
question it cannot answer for itself. **A scoped view that does not announce its scope is
indistinguishable from a complete one**, which is how a zero result gets read as "not in the estate"
when it means "not in your slice".

**Where it appears (#717).** #636 shipped the field on `GET /api/messages` and `GET /api/search` and
stopped there, so five read surfaces kept answering silently and the defect stayed open on all of
them. The field is now on every route whose row set an access predicate can narrow:

| Route | Carries it on |
|---|---|
| `GET /api/whoami` | the answer (it IS the answer) |
| `GET /api/messages` | the page, and the `countOnly` total |
| `GET /api/search` | the page |
| `GET /api/messages/{id}` | the hit **and the 404** |
| `GET /api/messages/{id}/attachments/{i}` | the **404** only (a hit is raw bytes, not JSON) |
| `DELETE /api/messages/{id}` | the **404** only (a hit stays `{ok, deleted}`; see below) |
| `GET /api/threads/{id}` | the page |
| `GET /api/folders` | the rail |
| `GET /api/recipients/recent` | the list |

`GET /api/mobileconfig` is the one read-scoped route that does NOT carry it, because it serves an
Apple `.mobileconfig` plist built from env rather than a row set: no predicate narrows it, so there
is no scope to declare. A test derived from `ROUTE_TABLE` enforces this split
(`inbound/read-scope-announced.test.ts`): a new `read` route must be probed or exempted with a
reason, so the next read surface cannot ship silent by omission.

**The delete refusal states its scope too, and it is a NARROWER one (#731).** `DELETE
/api/messages/{id}` is `delete`-scoped, not a read, so the read-scope test above does not cover
it. Its 404 reports the scope the check actually ran under: a webmail session is held to its
SINGLE bound identity (the #404 ruling: a role view is read plus `\Seen` only, so a member must
not delete on behalf of a queue), while a static delete or both token reports `estate`. So the
SAME session reads an id under `{kind: "member", addresses: [self, ...queues]}` and has the same
id's delete refused under `{kind: "member", addresses: [self]}`. That difference is correct.
It is not an existence oracle: an id the caller may not read produces, on BOTH routes, exactly the
pair an absent id produces (`inbound/delete-404-oracle.test.ts` makes both calls in one test).
**A session's delete also requires the message to be in the trash, and #745 makes that refusal
its own answer.** `409` with `error: "E_NOT_IN_TRASH"` and the same `identityScope`, for a message
that is in the caller's OWN mail and is not trashed (inbox, sent, archive or junk). The body says
to move it to the trash (`POST /api/messages/move`, `mailbox=trash`) and delete it again; the two
calls then succeed in order. The predicate is the same single-identity accessibility check the
delete already ran, minus only the trash precondition, so the `409` is reachable only for mail the
caller can already read. An id the caller may not read, an absent id, and a queue message (readable
through #425 but neither deletable nor trashable by the #404 ruling, so "trash it first" would be
wrong advice) all remain the byte-identical `404`. A static delete or both token has no trash
precondition and is unchanged. `inbound/delete-404-oracle.test.ts` asserts the reachability
invariant with both calls in one test and carries two injections that must turn it red.

**#718 changed which callers are narrowed, not what the field means.** A read-capable
registry token (an agent credential) now reads the estate and reports `{kind: "estate"}`;
a webmail session is still bound and still reports `{kind: "member", ...}`. The two were
one case here before, and are told apart by `viaSession`. One read route is deliberately
NOT widened: `GET /api/recipients/recent` stays keyed to the bound identity, because it
answers "who have I corresponded with" for composing rather than reading a mailbox, and it
reports `{kind: "member", ...}` for an agent accordingly. That is the field doing its job:
two read routes under one credential can honestly report different scopes.

**On the single-object routes the report names the WHOLE scope the read used**, which is the bound
member plus every role queue it belongs to (`sessionReadScope`), not the member alone. Those routes
genuinely read under the wider set, and naming only the member would understate their reach, which
is the same completeness defect pointing the other way. The value is derived FROM the scope handed to
the store, never re-derived beside it, so the report and the predicate cannot drift.

**The 404 is the point, and it is still ONE answer.** `GET /api/messages/{id}` is where "not your
mail" and "no such mail" collapse, and they STAY collapsed: the refusal body is byte-identical
whether the id is absent or withheld, and both attachment refusals share one body too. The field adds
the fact a caller cannot otherwise obtain, that the 404 came out of a narrowed read and so is not
evidence about the mailbox; it never adds the fact a caller must not obtain, whether some particular
message exists. **A response that says "this message exists but is not yours" would leak existence
and is explicitly NOT the contract.** For the same reason the field is present on hits and misses
alike: were it present only on a miss, its presence would itself be the existence oracle.

Clients relay it rather than interpret it. In `@skyphusion/postern-mcp` it rides on `mailbox_get`
(including `found: false`), `mailbox_get_attachment`, `mailbox_thread`, `mailbox_folders`,
`mailbox_recipients_recent`, `mailbox_list`, `mailbox_search` and `mailbox_whoami`. In `postern-client` (Python) it rides on
`get_message_envelope`, `get_folders_envelope` and `get_thread_page`, with `get_message` and
`get_folders` kept as lossy projections of the first two for existing callers, and the `postern get`
and `postern folders` CLI commands emit the envelope (#730). An absent field means the worker sent
none (an older deployment); a client must leave it absent and must never substitute
`{kind: "estate"}`, which would present a guess as the server's answer.

**A client must not reconstruct what the worker withheld.** The two 404 bodies on
`GET /api/messages/{id}` are byte-identical by design, so a client that returned a different SHAPE
for a withheld miss than for an absent one would rebuild the existence oracle at the layer above.
The Python envelope returns `{"message": None, "identity_scope": ...}` for both and carries no third
key, and the scope rides on hits as well, because a field present only on a miss makes its own
presence the oracle.

---

## 2. Inbound transport contract: `ingest()` (#22)

The seam that decouples intake from CF Email Routing. Every inbound transport normalizes the
message it received into one shape and calls one function.

```ts
interface ParsedInbound {
  messageId?: string;          // raw Message-ID without <>; core stores it VERBATIM (see below)
  from: string;                // envelope/header From
  to: string;                  // the delivered-to recipient
  subject?: string;
  date?: string;               // ISO; defaults to now
  inReplyTo?: string;
  references?: string[];
  text?: string;
  html?: string;               // core derives body_text from text, else stripped html
  attachments?: { filename?: string; mimeType?: string; content: ArrayBuffer }[];
  auth?: {                     // SMTP transport may omit
    spf?: string; dkim?: string; dmarc?: string; // spf: stored, never a trust input
    dkimDomains?: string[];     // d= of each passing DKIM signature
    dmarcFrom?: string;         // header.from DMARC was evaluated for
  };
}

// core/ingest.ts
ingest(env: Env, parsed: ParsedInbound): Promise<{ messageId: string; stored: boolean; threadId: string }>;
```

`ingest()` owns exactly what `inbound/src/index.ts` does today (dedup key, body cleaning,
trust verdict, D1 insert, R2 attachments, opt-in Vectorize), but as a pure function of
`ParsedInbound` rather than of a `ForwardableEmailMessage`. Two drivers feed it:

- **In-Worker (default).** The CF `email()` handler runs `postal-mime`, builds `ParsedInbound`
  from the parsed message and the available auth headers, and calls `ingest()`. This is the
  one surviving `email()` handler (#21).
- **Out-of-Worker.** `POST /ingest` (transport-token gated) accepts a `ParsedInbound` JSON
  body and calls `ingest()`. This is how **postern-relay** delivers SMTP-received mail without
  CF Email Routing (#29). `content` arrives base64-encoded over JSON; the driver decodes to
  `ArrayBuffer` before the call.

  **Failure answer (#442).** A malformed body is refused with its own status
  (`400 E_FIELD_MISSING` / `E_VALIDATION_ERROR`, `413 E_PAYLOAD_TOO_LARGE`), and an
  UNEXPECTED failure (a store outage) answers a fixed
  `500 { ok:false, error:"E_INTERNAL_SERVER_ERROR", message:"ingest unavailable" }` --
  no echo of the internal error, which goes to the worker log instead. 5xx is load-bearing:
  the driver branches on the status alone and maps any non-2xx to **SMTP 451** (transient),
  so the sending MTA retries rather than bouncing the message. A driver MUST NOT read the
  error `message` as machine-readable; the `error` code is the contract.

`trusted` needs the header From (exactly one address) on `TRUSTED_SENDER_DOMAINS` AND either
DMARC `pass` with `dmarcFrom` equal to the From domain, or a first DKIM verdict of `pass` with
an aligned entry in `dkimDomains` (aligned = equal, or one is a subdomain of the other). SPF is
never a trust input: its evidence echoes the sender-chosen HELO and MAIL FROM unescaped, so an
allowlisted domain with no DMARC record and no aligned DKIM is not trusted. When `ParsedInbound.auth` is **absent
or partial**, the missing verdicts default to `none` and nothing is trusted: an SMTP transport
that omits `auth` stores its mail untrusted, never an implicit pass. The in-Worker driver
reads only the first (CF-prepended) instance of `Authentication-Results`, and nothing at or after
its first `spf=`; any unbalanced quote or comment before that voids the header. It reads that
instance only when the raw message starts with CF's trace block: header 1 is CF's own `Received`
(`from <helo> (<ip>) by cloudflare-email.com (cloudflare) id <id> for <rcpt>; <date>`, matched
exactly), the block ends at the first `X-CF-SpamH-Score`, every header between is one CF writes
(`ARC-Seal`, `ARC-Message-Signature`, `ARC-Authentication-Results`, `Received-SPF`,
`Authentication-Results`, each at most once), and exactly one `Authentication-Results` is inside
it. Any other shape yields no verdict (`none`), so nothing is trusted.

**Forwarding** (`FORWARD_TO` / `FORWARD_FOR`) stays, but only in the in-Worker driver: it
needs the live `message.forward()` on the `ForwardableEmailMessage`, which an out-of-Worker
transport does not have. The forward happens before `message.raw` is consumed by the parser
(consuming the stream first silently breaks delivery), then `ingest()` runs on the parsed
result. This ordering is load-bearing and must not move into `ingest()`.

---

## 3. Outbound transport contract: `dispatch()` (#23)

The mirror seam. Send/reply validation lives in `inbound/src/mailbox.ts`; only the final `env.EMAIL.send()` call moves behind an
interface.

```ts
interface OutboundMessage {           // normalized, post-validation
  messageId: string;                  // core-generated, so we can thread + store the sent copy
  to: string[]; cc?: string[]; bcc?: string[];
  from: EmailAddress;                 // already domain-checked by resolveFrom()
  replyTo?: EmailAddress;
  subject: string;
  html?: string; text?: string;
  headers?: Record<string, string>;   // carries In-Reply-To / References on replies
}

interface Transport {
  dispatch(msg: OutboundMessage): Promise<{ providerMessageId?: string }>;
}
```

`providerMessageId` is **best-effort and provider-dependent**: populated only when the provider
returns an id (CF Email Sending does; an SMTP relay may not). Callers must not treat its absence
as failure, and must thread/store on the core-generated `messageId`, never on `providerMessageId`.
The sent copy also records `providerMessageId` (angle brackets stripped) as its `claimed_id` when it
differs from `messageId`. CF Email Sending replaces our Message-ID with its own, so the recipient
sees only the provider id and quotes it when replying. Thread resolution matches `claimed_id`, and
the sent copy is trusted, so such a reply joins the sent copy's thread. A read by id still uses
`messageId` only.

- **`CfEmailTransport` (default).** Wraps `env.EMAIL.send()`, byte-for-byte the current
  behavior. Selected when `OUTBOUND_TRANSPORT` is unset or `cf`.
- **`RelayTransport` (done) and others.** POST the `OutboundMessage` to the postern-relay
  `/dispatch` bridge (or another provider). The "not locked into CF" escape hatch (#28),
  selected by `OUTBOUND_TRANSPORT=relay`. Config: `RELAY_DISPATCH_URL` + the transport token
  `POSTERN_TRANSPORT_TOKEN` (NOT the mailbox API token). It maps the relay'"'"'s status back to the
  `E_*` vocabulary: 401/missing-config -> `E_INTERNAL_SERVER_ERROR`, 400 -> `E_VALIDATION_ERROR`,
  413 -> `E_PAYLOAD_TOO_LARGE`, 5xx / network failure -> `E_DELIVERY_FAILED` (retryable -> 502).

**The `/dispatch` wire shape** (pinned against the M3 relay, `relay/http.go`). A relay-style
transport POSTs the `OutboundMessage` as JSON to `POST /dispatch`, gated by
`POSTERN_TRANSPORT_TOKEN` (`Authorization: Bearer ...`, constant-time):

- Request body: the `OutboundMessage` JSON above, field-for-field (the relay decodes with
  unknown-field rejection, so the producer sends exactly these keys). `bcc` is envelope-only: it
  rides in `OutboundMessage.bcc`, never in `headers`. `sender` (`{email, name?}`, #740 S4) is
  present only on a send_as send and is written as the `Sender:` header right after `From:`;
  it is the only way a Sender reaches the wire (a caller `Sender` header stays reserved).
- Transport capability: a transport declares `canSetSender`. `CfEmailTransport` cannot (Cloudflare
  Email Sending has no Sender field or allowlisted header), so a send_as send on it is refused
  `422 E_SEND_AS_UNSUPPORTED` before dispatch; `RelayTransport` can (DELEGATION.md section 4.5).
- `200`: `{ "ok": true, "messageId": "<core id>", "providerMessageId": "<or empty>" }`.
- `400`: `{ "ok": false, "error": "..." }` for a malformed body (bad JSON / no recipients / empty
  message / a `headers` name that is not an RFC 5322 field-name, is longer than 76 characters, or is
  reserved: From, Sender, To,
  Cc, Bcc, Reply-To, Return-Path, Received, Received-SPF, Authentication-Results, ARC-*, DKIM-Signature, Resent-*, Subject, Date, MIME-Version, Content-*, and
  Message-ID other than the core-stamped `<messageId>`; the worker applies the same rule to
  `SendRequest.headers` on every transport). `401`: missing or wrong transport token. `413`: body over the size cap. `502`:
  `{ "ok": false, "error": "dispatch failed: ..." }` when the upstream SMTP send fails (core may
  retry with backoff).

`mailbox.send()` is: `validate -> resolveFrom -> generate Message-ID -> dispatch() ->
store.put(direction: "outbound")`. The sent copy lands in the same store, so threads are complete
(#27). `mailbox.reply({messageId})` pulls the referenced stored message, routes to its sender,
prefixes `Re:` (collapsing an existing prefix), and rebuilds `In-Reply-To` / `References` from
**stored state, not caller input**, so a reply cannot be pointed at an arbitrary thread.

`send()`, `reply()`, and a forward (`forwardMessageId` on `send`) return
`{ messageId, threadId, from, sender?, providerMessageId? }` (`sender`, the agent identity,
only on a send_as send, #740 S4). `from` is the address actually used,
after identity binding and the domain check, and it is the same address stored on the
outbound copy. A registry token that passed a different `from` still sees its bound
address here (#804). `POST /api/send`, `POST /send`, `POST /api/reply`, and
`POST /api/drafts/{id}/send` all return that object (`{ ok: true, ... }`). An unbound
token reports the address it honored (the caller `from`, or `DEFAULT_FROM`).

---

## 4. The one mailbox API

One structured channel, exposed as token-gated HTTP **and** a same-account RPC entrypoint
(`MailboxService extends WorkerEntrypoint`). Agents, `postern-imap`, and webmail all speak it;
none touches D1 directly (#25, #26).

| Method | Route | Purpose | Milestone |
|---|---|---|---|
| GET | `/api/messages?to=&from=&thread=&direction=&lens=&seenFor=&mailbox=&q=&after=&before=&fields=&countOnly=&limit=&cursor=` | list / filter (`q` = FTS; `direction` = the stored fact; `lens=inbox\|sent` = viewer view, needs a viewer, not combinable with `direction`; `seenFor=` = whose seen state to RENDER; `mailbox=archive\|trash\|junk\|all`, unset = arrival views; `fields=` = RESPONSE projection, see 10.9; `after=` / `before=` = INCLUSIVE date bounds, see 10.9; `countOnly=1` = a TOTAL for the same filters and scope, no items and no cursor, see 10.9) | M1 / webmail v2 (#352) / #403 / #404 / #646 / #647 / #648 |
| GET | `/api/messages/{messageId}` | full message + attachment metadata | M1 (done) |
| GET | `/api/messages/{messageId}/attachments/{i}` | attachment bytes | M1 |
| GET | `/api/threads/{threadId}?limit=&cursor=` | one BOUNDED page of a thread, oldest first: `{ok, threadId, messages, cursor}`. Default 20, max 200. `cursor: null` is the POSITIVE claim that this is the whole thread, so a non-null cursor means first page, not thread | M1 (done) / #649 |
| GET | `/api/search?q=&mode=fts\|substr\|semantic\|hybrid&field=&fields=&to=&from=&direction=&lens=&seenFor=&mailbox=&after=&before=&hasAttachment=&seen=&limit=&cursor=` | search (fts + substr + semantic + hybrid); common filters apply in every mode (#354), and `direction` / `lens` / `seenFor` / `fields` mean exactly what they do on `/api/messages` (#403/#404/#646). Mind the pair: `field` (singular) = the substr COLUMN matched, `fields` (plural) = the summary keys RETURNED. `cursor` pages `fts` and `substr` only; on `semantic` and `hybrid` it is refused (`E_VALIDATION_ERROR`, 400), never dropped (#803) | M1 / M4 / M9 / webmail v2 (#212/#354) / #403 / #404 / #646 / #803 |
| GET | `/api/recipients/recent?viewer=&to=&limit=` | recent outbound To/Cc/Bcc correspondents for the session-bound identity, or an explicit `viewer=`/`to=` on BYO; never estate-wide unbound. Each entry is `{address, displayName, lastUsedAt, messageCount}`. `scanLimited: true` means the 200-row scan stopped and `messageCount` omits older mail (#805) | webmail v2 (#354) / #805 |
| GET | `/api/mobileconfig?user=&username=&name=` | per-user Apple .mobileconfig profile (iOS Mail one-tap setup) | M9 (#187) |
| GET/POST/DELETE | `/api/session` | webmail native session: POST signs in `{username,password}` -> `Set-Cookie` + identity + caps + CSRF token; GET is whoami/restore; DELETE signs out | webmail v2 (#352) |
| POST | `/api/session/refresh` | explicit session extend (a sliding refresh also happens on any authed request) | webmail v2 (#352) |
| POST | `/api/session/password` | self-service change password `{currentPassword, newPassword}`: cookie session + CSRF only (a Bearer is `403 E_SESSION_REQUIRED`), throttled on the sign-in keys, rotates this session and ends the others. The response carries `sessionsEnded` and `tokensLive` (#1018): personal API tokens are NOT revoked by a password change, by design, so the count tells the user how many stay live | #790 |
| POST | `/api/door/login` | `{username, password, clientIp?}`, gated by the `door` slot: runs the webmail sign-in path (account throttle, per-IP layer on the relayed `clientIp`, dummy hash, legacy hash re-hash) and mints a door credential. `200 {ok:true, credential:"psd_...", identity, expiresIn}`; `200 {ok:false}` for a bad login; `429` `E_RATE_LIMITED` with `Retry-After` when the sign-in throttle refuses (password not verified); `429` `E_LOGIN_LIMIT` with `Retry-After` past 60 successful logins per minute (sent only after the password verified; the door does not count it as a failed guess, #1044); `503` on infra; `403 E_AUTH_DISABLED` unless `WEBMAIL_AUTH_BACKEND` is native. At most 20 live per principal (the oldest is revoked); 30 minute idle life, 24 hour absolute life | #1008 |
| POST | `/api/door/logout` | a door credential revokes itself; any other credential is `403 E_DOOR_CREDENTIAL_REQUIRED` | #1008 |
| POST | `/api/import` | `{folder, rawMime}` (organize scope): file a raw message as the caller's own private copy, for a human credential with a bound identity. The identity is the credential's own; a body `identity` that differs is `403 E_IDENTITY_MISMATCH`. Same folders, size cap and rules as `/api/imap/import` | #1008 |
| POST | `/api/tokens` | mint a personal API token `{label, caps?, expiresInDays?, password}`: cookie session + CSRF only (any Bearer is `403 E_SESSION_REQUIRED`), re-checks the password on the sign-in throttle. `caps` is a subset of `read, send, delete, organize` (default `read, send`), expiry 1 to 365 days (default 90), at most 10 live. The `pst_` value is returned once; only its sha256 is stored. A token reads and deletes its own mailbox only and honours human-only threads | #1008 |
| GET | `/api/tokens` | the caller's live tokens: `id, label, caps, createdAt, lastUsedAt, expiresAt`; never the value | #1008 |
| POST | `/api/tokens/{id}/rotate` | `{password}`: a new value with the same label and caps; the old one is revoked in the same batch | #1008 |
| DELETE | `/api/tokens/{id}` | revoke one of the caller's own tokens; any other id is the same 404 as a missing one | #1008 |
| DELETE | `/api/tokens` | revoke every one of the caller's own tokens. A password change does NOT revoke tokens (by design); this is the lever | #1008 |
| POST | `/api/admin/revoke-tokens/{username}` | operator: revoke every personal token of a user and nothing else (admin scope) | #1008 |
| POST | `/api/app-passwords` | mint an app password `{label, protocols?, password}`: cookie session + CSRF only (any Bearer is `403 E_SESSION_REQUIRED`), re-checks the password on the sign-in throttle. `label` is 1 to 64 characters, no control characters; `protocols` is a non-empty subset of `imap, smtp` (default both); at most 10 live (`409 E_LIMIT`). The `psa_` value is returned once, in `appPassword`; only its sha256 is stored. Audited (`app_password.mint`) | #1052 |
| GET | `/api/app-passwords` | the caller's live app passwords: `id, label, protocols, createdAt, lastUsedAt` (and `max`); never the value or the hash | #1052 |
| DELETE | `/api/app-passwords/{id}` | revoke one of the caller's own app passwords and the door credentials made from it; any other id, or a token's id, is the same 404 as a missing one. A password change does NOT revoke app passwords. An open SMTP session is not ended | #1052 |
| DELETE | `/api/app-passwords` | revoke every one of the caller's own app passwords and their door credentials | #1052 |
| POST | `/api/admin/revoke-app-passwords/{username}` | operator: revoke every app password of a user and the door credentials made from them, and nothing else (admin scope) | #1052 |
| GET | `/api/session` | the COOKIE whoami. A Bearer holder cannot reach it; `GET /api/whoami` above is the token-reachable equivalent | webmail v2 (#352) |
| POST | `/api/send` | send (body = `SendRequest`). Response `from` is the address actually used, the same one stored on the sent copy (#804) | M2 (done) / #804 |
| POST | `/api/reply` | reply to `{messageId, mode?: "reply"\|"replyAll", quoteOriginal?, html?, text?, attachments?}`; core derives recipients, excludes/dedupes self for reply-all, fills subject/thread headers, and carries attachments. Response `from` is the address actually used (#804) | M2 / webmail v2 (#353) / #804 |
| POST | `/api/messages/seen` | mark `{ids: string[], seen: boolean, for?: address}` (un)read; returns `{updated}` (READ-scoped, #seen). Under SESSION auth the viewer is FORCED to the bound identity and a mismatched `for` is `403 E_FORBIDDEN` (#410) | (#seen) |
| POST | `/api/messages/flags` | set durable `{ids, set: {flagged?, answered?}}` flags (read-scoped organize operation) | webmail v2 (#352) |
| POST | `/api/messages/move` | move/restore `{ids, mailbox: "archive"\|"trash"\|"junk"\|null}`; Trash is soft-delete | webmail v2 (#352) |
| GET | `/api/folders` | authoritative Inbox/Sent/All/Drafts/Trash/Junk/Archive counts + unread counts; durable folders also return `uidValidity` | webmail v2 (#352) |
| GET | `/api/whoami` | the caller identity and the scope the SERVER imposes on its reads: `{identity, identityId, identityScope, roleQueues, delegations, capabilities, via}` (`identityId` is the stable id of a runtime agent identity, #801, else `null`; `delegations` is its active grants `[{id, address, powers}]`, #740 S2, `[]` when none). `read`-scoped and Bearer-reachable, which `/api/session` is not. `identityScope` is the SAME projection the two read routes emit; `capabilities` is derived by asking the live gate about each scope. Takes no parameters, so it reports the scope a BARE read would get | #650 |
| GET/POST | `/api/drafts` | list or create an identity-owned server-side draft | webmail v2 (#352) |
| GET/PUT/DELETE | `/api/drafts/{id}` | read, optimistic-concurrency replace, or discard own draft | webmail v2 (#352) |
| GET/POST | `/api/drafts/{id}/attachments` | list or stage raw attachment bytes for an identity-owned draft | webmail v2 (#353) |
| DELETE | `/api/drafts/{id}/attachments/{attachmentId}` | remove one staged attachment and its R2 bytes | webmail v2 (#353) |
| POST | `/api/drafts/{id}/send` | load staged attachments, send through the one send core, then remove the draft and staging only after success. Response `from` is the address actually used (#804) | webmail v2 (#352/#353) / #804 |
| GET/POST/PUT/DELETE | `/api/imap/drafts[/{id}]` | IMAP-service draft projection for an explicitly asserted, already-authenticated identity; PUT is the autosave revision, mirroring `PUT /api/drafts/{id}` | webmail v2 (#352) |
| POST | `/api/imap/import` | preserve a genuine Sent/Trash/Junk/Archive APPEND from raw MIME without transmitting it; `rawMime` decoding past **22 MiB** is `413 E_PAYLOAD_TOO_LARGE` BEFORE the MIME is parsed | webmail v2 (#352/#493) |
| DELETE | `/api/messages/{messageId}` | irreversible hard-delete + attachments + Vectorize tombstone (`delete` or `both` scope). A webmail session may delete only mail already in the trash: its own untrashed mail answers `409 E_NOT_IN_TRASH`, an unreadable or absent id answers one `404`, both under `identityScope` (see 10.9.1) | (#278/#352/#731/#745) |
| POST | `/api/smtp-auth` | validate an SMTP submission login; returns the bound `from` (TRANSPORT-token gated) | M6 (#68) |
| POST | `/api/admin/smtp-credentials` | mint / rotate a submission credential (returns the secret once). A rotation keeps the stored From unless `from` is sent, and never changes the disabled flag; the response carries `from` and `disabled`. Enable and disable: `PATCH /api/admin/users/{username}` | M6 (#68) / #1003 |
| DELETE | `/api/admin/smtp-credentials/{username}` | revoke a submission credential (an alias of the user delete; ends the user's sessions) | M6 (#68) / #790 |
| GET/POST | `/api/admin/users` | list users (keyset `limit`/`cursor`, never a hash) or create one (never overwrites: `409 E_CONFLICT`; a generated password is returned once). See webmail-v2-contracts 1.10.4 | #790 |
| GET/PATCH/DELETE | `/api/admin/users/{username}` | show, change `{disabled?, displayName?, from?}`, or delete a user. Disable, a `from` change and delete end the user's webmail sessions | #790 |
| POST | `/api/admin/users/{username}/password` | operator reset `{password?}`: ends the user's sessions and clears both Worker account lockouts (main and app passwords) | #790 |
| GET/POST | `/api/admin/identities` | list runtime agent identities (keyset `limit`/`cursor`, `includeRevoked=1`; never a token or hash) or mint one `{from, scopes, displayName?, label?}` (`201`, the token is returned ONCE and never again). Scopes: `read`, `send`, `organize`; anything else is `400`. A runtime identity never reaches `/api/admin/*`. See SEND-IDENTITIES.md section 10 | #801 |
| DELETE | `/api/admin/identities/{id}` | revoke an identity; the next request with its token is `401`. Idempotent | #801 |
| GET/POST | `/api/admin/delegations` | list delegation grants (keyset `limit`/`cursor`, `includeRevoked=1`, `grantee=`, `address=`) or grant one `{granteeId, address, powers, label?}`: the grantee must be a LIVE agent identity (`400 E_GRANTEE_INVALID`), powers from `read`, `organize`, `quote`, `send_as` (every power implies `read`), one active grant per (grantee, address) (`409 E_CONFLICT`). Stored only; nothing enforces a grant yet. See DELEGATION.md | #740 S1 |
| DELETE | `/api/admin/delegations/{id}` | revoke a grant. Idempotent | #740 S1 |
| GET | `/api/delegations/mine/grantees` | #740 S5, webmail SESSION only (a Bearer is 403 E_SESSION_REQUIRED): live agent identities, exactly `{id, displayName, from}` | #740 S5 |
| GET/POST | `/api/delegations/mine` | #740 S5, session only: list the active grants on my address / grant on it `{granteeId, powers, label?}` (no address field; audited, actor human). CSRF on POST | #740 S5 |
| DELETE | `/api/delegations/mine/{id}` | #740 S5, session only: revoke a grant on my address; any other id is 404. CSRF | #740 S5 |
| GET/POST | `/api/delegations/mine/exclusions` | #853, session only: list my human-only marks `{id, threadId, subject, createdAt}` / mark a thread `{threadId}` (201, a repeat 200; a thread without my mail is 404; audited `delegation.exclude`, actor human). CSRF on POST. No agent then reaches my mail in that thread. See DELEGATION.md 4.8 | #853 |
| DELETE | `/api/delegations/mine/exclusions/{id}` | #853, session only: remove my mark; any other id is 404. Audited `delegation.unexclude`. CSRF | #853 |
| GET | `/api/audit/mine` | #740 S5, session only: the audit rows about my address, newest first (keyset `limit`/`cursor`), the `/api/admin/audit` row shape | #740 S5 |
| GET | `/api/admin/audit` | the audit log, newest first (keyset `limit`/`cursor`): actor, action, target, outcome, detail; refusals included. The operator is actor `{kind: "service", id: "svc_both"}` since #854 M1 (older rows: `operator`, `null`) | #801 |
| GET | `/api/admin/principals/parity` | does every agent identity and human user agree with its principal and credential? `{agents: {checked, diffs, sample}, humans: {checked, diffs, withoutPrincipal, sample}, orphans: {diffs, sample}, readMisses: {agent, human, byDay}, gate, measured: {agents, humans}, reason, outOfScope: {registryAgents, webmailAuthBackend}}` (read misses over the last 30 days). `gate` is `fail` on any diff, orphan or miss, `unmeasured` when no row of either kind was compared (never a pass), else `pass`; `outOfScope` names the identity sources parity cannot see: counts and opaque ids (`idn_`/`prn_`/`crd_`) only, never a hash, secret, username or address. The evidence for retiring the old-table fallback (IDENTITY.md section 6) | #854 M2 |
| GET | `/api/admin/principals` | one keyset page (`limit`/`cursor`) of principals, ordered by `createdAt`: `{id, kind, displayName, label, createdBy, createdAt, disabledAt}`. Enabled only unless `includeDisabled=1`; `kind=human|agent|service`. Read only. Audited `principal.list` | #854 M3a |
| GET | `/api/admin/principals/{id}` | one principal (`idn_`, `prn_` or `svc_` id) with its `credentials` (`{id, type, caps, protocols, label, createdAt, lastUsedAt, expiresAt, revokedAt}`, never the lookup or the secret) and `addresses` (`{address, primary}`). A path that is not an id is the same 404 as a missing id. Read only. Audited `principal.show` | #854 M3a |
| POST | `/api/admin/principals/backfill` | copy agent identities, human users and the static slots into the principal tables; idempotent and convergent; returns `{services, agents, humans, addressConflicts}`. Store only: nothing authorizes from these tables yet (IDENTITY.md section 6) | #854 M1 |
| POST | `/api/admin/reindex` | backfill / re-embed the mailbox into Vectorize, one page per call | M4 (#116 ws4) |
| POST | `/api/admin/reproject` | refill `projected_size` after a `PROJECTION_VERSION` bump (one keyset page; body: `cursor?`, `limit?`, `dryRun?`, `countOnly?`) | #507 / #520 |
| POST | `/api/admin/reconcile` | read-only orphan-vector audit (admin; spans the estate) | #134 |
| GET | `/api/admin/search-debug` | operator measurement, **the `both` token only** (the `admin` gate admits the #904 slot; the handler refuses it, 403 `E_FORBIDDEN`, audited, because the slot cannot read mail), and **404 unless the deploy sets `SEARCH_DEBUG=1` AND `SEARCH_DEBUG_UNTIL` (UTC `YYYY-MM-DDTHH:MM:SSZ`, in the future, at most 2h ahead of the Worker clock; #1038)**. For `q` (`mode` semantic or hybrid, `limit` 1..50): `raw`, the Vectorize matches `{rank, vectorId, score, exact, chunk, messageId}` in Vectorize order (`score` is Vectorize's score, high-precision since #963 b so it should equal `exact` to rounding; `exact` the cosine recomputed from the stored vector), before the collapse to messages, scope, family tiebreak or blend; `fused`, the page `/api/search` returns for the same `q`, `mode` and `limit` (shipped defaults), each `{rank, messageId, score, rawRank, similarCount, threadHitsCount}`; `topK`, `exhausted`, `floorScore` (the K-th score when the list is full), `floorExact` (the lowest exact score of a full list), `scoring` (`high-precision`), `approxError` (`{n, max, median}` of the score gap); `scoreCheck` (rank 1 recomputed from its stored vector). With `gold` (a Message-ID): its ledger vectors with exact cosine and raw rank, `exactRankInRaw`, and a `verdict` judged on the exact scale (`in-raw`, `ann-miss`, `outranked`, `not-in-short-result`, `not-indexed`, `vectors-missing`, `unscored`). Ids and scores only, never mail content. Audited `search.debug` (query length, never the query). OPERATIONS.md section 7 | #950 |

**The table above has a machine-readable twin: `contracts/api-routes.json`** (#417), plus its
parameter sibling `contracts/api-params.json` (the query names and body keys each route reads, keyed
by the same route id). Both are GENERATED from `inbound/src/routes.ts` by `npm run routes:emit`, and
**the worker's own scope gate calls the `requiredScope()` derived from those same rows** (there is no
second copy of the mapping in `api.ts`), so the code and the contract cannot disagree by
construction. Edit the source and re-emit; never hand-edit the JSON. Four tests keep it honest, in
both directions:

- `inbound/route-contract.test.ts` drives the REAL `handleApi` for every row: each route is called
  with every token scope that is NOT its own and must answer `403 forbidden ... scope`, then with a
  matching token as the positive control. A row the worker does not serve fails (the wrong-scope
  request sails past a gate that has no rule for it), and any `/api/...` path literal in `api.ts`
  with no row fails the coverage assertion. It found an undeclared route on its first run.
- `inbound/route-table.test.ts` proves the DERIVATION: the derived `requiredScope` answers
  identically to the if-chain it replaced over every route plus adversarial paths, no row is shadowed
  by an earlier one, and the committed JSON equals the projection of the source. It caught three ways
  a naive matcher silently moves the auth gate, including a plain prefix on `/api/drafts` swallowing
  the sibling `/api/drafts2`, which is why two rows carry `requireSeparator`.
- `inbound/route-params.test.ts` proves every declared PARAMETER against the real handler: each must
  be strictly refused when bogus, or demonstrably change the result set. An inert declared parameter
  is the #413/#422 defect shape (a filter the answer was not filtered by) and fails here, and a
  declared parameter with no probe fails too.
- One contract suite per client (`mcp/test/worker-contract.test.ts`,
  `clients/python/postern_client/tests/test_worker_contract.py`,
  `imap/posternimap/tests/test_worker_contract.py`) drives the REAL client and asserts it emits only
  paths, methods, query names and body keys the contract declares (soundness), and can reach
  everything the worker honors (parity). A worker-side rename fails in every client at once, instead
  of 404ing in production.

**Adding or renaming a route means editing that file in the same commit.** This exists because every
suite used to mock its own idea of the worker, which is how the published clients drifted a full
feature generation behind while every suite stayed green.

`POST /api/imap/import` stores a message that was not delivered through this instance, so the row is
**private to the importing identity** (postern#1001): its delivered set is exactly the importer, whatever
the folder and the From, and the To, Cc and Bcc headers are kept for the importer's own view only. No
other address reads it, gets an unread mark for it, or finds it in list, search, thread or folder
counts. An import never joins, moves or flags a row it did not create: an import is always stored under a
derived id (the importer is part of the hash) and `claimed_id` keeps the header id, so an importer
never chooses a stored `message_id`; a scoped thread lookup and the message read by Message-ID find
an import by that claimed id for its importer only, and the folder placement runs scoped to the importer. A
real delivery never joins an imported row either, and a whole-store thread lookup skips imported rows,
so an import is never the parent of mail that reaches another user. Repeating the same import by the
same importer answers `200 { stored:false }` with the same id. Read limits: a delegate with a read
grant on the importing address, the members of a role queue when the importing identity is the role
address, and estate readers see the row.

`POST /api/imap/import` carries a whole message as base64 `rawMime`, and the DECODED size is
capped at **22 MiB** (`MAX_IMPORT_MIME_BYTES` in `inbound/src/api.ts`), checked BEFORE the MIME is
parsed (#493). Past it the answer is `413 { ok:false, error:"E_PAYLOAD_TOO_LARGE" }`, which the IMAP
door turns into a tagged `NO` on the APPEND; it is never a 5xx, because 5xx on these seams means
transient infra and is load-bearing for relay retry semantics (#429/#442). The number is derived,
not arbitrary: `rawMime` rides inside the JSON body, which is bounded at 30 MiB, and base64 spends 4
bytes per 3, so the largest payload that can reach the handler already decodes to about 22.5 MiB.
22 MiB therefore refuses nothing that can arrive today while giving the parser a STATED bound rather
than an arithmetic side effect of the body cap, and it stays reachable, so the refusal is provable
against the real handler instead of being dead code. A larger APPEND ceiling means raising the body
cap and this together, in that order.

**The asserted identity on `/api/imap/*` (#619).** The door token authenticates the DOOR; it carries
no bound identity, so every call names the already-authenticated account it is acting as (`identity`,
in the query for GET/DELETE and in the body for POST/PUT, and in the body for the import APPEND).
That name is not taken on trust: it must be a valid bare address **on `ALLOWED_FROM_DOMAIN`**, and
all five routes check it through the one helper (`requireImapIdentity` in `inbound/src/api.ts`).
Three distinct refusals, so a reader can tell whose fault a failure is:

| Condition | Answer |
|---|---|
| `identity` absent or not a string | `400 E_FIELD_MISSING`, "identity is required" |
| `ALLOWED_FROM_DOMAIN` unset on the deploy | `500 E_INTERNAL_SERVER_ERROR`, "ALLOWED_FROM_DOMAIN is not configured" |
| `identity` malformed, or on another domain | `403 E_IDENTITY_NOT_ALLOWED`, "identity is not allowed" |

The middle row is the point of #619. The unset case used to SKIP the domain comparison rather than
refuse it, so on a deploy that had never set the variable any well-formed address was accepted as
the identity, and the import APPEND would file a message under it. It is an operator-config fault,
not a caller fault, which is why it answers `500` with the same code and message as the other
fail-closed `ALLOWED_FROM_DOMAIN` seams (#615) and not the `403` beside it. Nothing is written on
any of the three refusals.

`POST /api/admin/reindex` is the **backfill** (#116 ws4): it (re)embeds the EXISTING mailbox into
the semantic index so history predating the live index -- and all historical outbound -- becomes
queryable. It is `both`-scoped (admin, #85), so a read or send token gets `403`. Body
`{ cursor?, limit?, dryRun?, staleOnly? }`; it processes ONE keyset page per call (same `(date DESC, id DESC)`
order + opaque cursor as the read API), applies the SAME `VECTORIZE_FOR` gate as live ingest
(`store.shouldVectorize`: outbound always, inbound per allowlist), and AWAITS the embeds so a page
finishes inside request limits. It returns
`{ ok, total?, processed, indexed, vectors, skippedByGate, skippedCurrent, nextCursor, done, dryRun,
embedVersion }` (`total` only on the first call). `staleOnly: true` (#813) skips every message
whose ledger rows are all at the current embed recipe (`skippedCurrent` counts them), so a re-embed
after a recipe change resumes without paying twice; `inbound/reindex.mjs --stale-only`. Each message is embedded through the SAME `embedAndUpsert` the live path uses, so
backfilled vectors are byte-identical to live ones, and the vector id is deterministic
(`sha256(messageId).slice + chunk`) so a re-run OVERWRITES -- the backfill is **idempotent** and safe
to resume or repeat. `dryRun: true` does everything except the embed/upsert, summing the chunk count
so the exact vector total (and cost) is known before the real run. A thin runner (`inbound/reindex.mjs`)
loops it until `done`.

`POST /api/messages/seen` (#seen) flips per-message read state: body `{ ids: string[], seen: boolean }`,
returns `{ ok, updated }` (rows actually changed; unknown ids are skipped, an empty list is a no-op).
It is **`read`-scoped**, not send/admin: marking mail read is a side effect of READING it, and the IMAP
read door commonly holds only a read token, so a read token must be able to persist its own read state.
It backs the IMAP `\Seen` flag (`postern-imap` STOREs it) and the webmail unread view. Inbound mail is
stored unread; outbound sent copies are stored read. IMAP hard delete uses a dedicated `delete`
token; read-only IMAP credentials can still mark `\Seen`. The store writes those defaults at
insert time (`store.put`); the column DEFAULT is `read`, so migration 0007 backfilled existing
rows without resurfacing the whole historical mailbox as unread.

**Viewer binding under session auth (#410).** For a BEARER caller the route behaves
exactly as it always has: `for` is honored verbatim (the IMAP door is legitimately
estate-scoped, #350/#357) and omitting it flips the row-level estate flag. For a
SESSION-authed caller (webmail) the viewer is the session identity, never a
caller-supplied address: an explicit `for` that is not the bound identity is refused
with `403 { "error": "E_FORBIDDEN" }`, omitting `for` writes the caller OWN
per-recipient override instead of the row-level `messages.seen`, and every write is
filtered by the same accessibility predicate `flags` / `move` and the single-message
routes apply -- an id the session cannot see is skipped (it does not count toward
`updated`), never written. This closes the gap where a session could write another
account read-state or flip estate-wide read flags on messages it would be denied on
read. **The webmail client also sends its own `for` in session mode** (the IMAP door
already does the same, `posternimap/client.py`): belt and braces with the server
binding, and correct against an older worker that lacks it. BYO-token webmail carries
no bound identity in the page, so it sends none and keeps the estate behavior.

`GET /api/mobileconfig` (#187) returns a per-user Apple configuration profile
(`application/x-apple-aspen-config`) that sets up iOS Mail in one tap: IMAP
`imap.<domain>:993` (implicit TLS) plus submission `smtp.<domain>:587` (STARTTLS,
expressed as `OutgoingMailServerUseSSL=true` on port 587, per Apple's schema, which
has no separate STARTTLS key). It is `read`-scoped: it bakes in NO password (iOS
prompts on install), so it emits no secret. Params: `user` (required, an address on
`ALLOWED_FROM_DOMAIN`), optional `username` (login, defaults to the address local part -- the mail doors bind by bare directory username) and
`name` (display name); all user-supplied fields are XML-escaped. The two
`PayloadUUID`s are minted per generation while the `PayloadIdentifier`s are stable
per user, so a reinstall REPLACES the profile instead of duplicating the account on
the device. Hostnames/labels come from the `MOBILECONFIG_*` env (domain-derived
defaults).

`POST /send` (today's bare endpoint) stays as a back-compat alias of `/api/send`. All responses
keep the current `{ ok, ... }` + `E_*` code shape from `INTEGRATION.md`, so existing callers
(skyphusion-llm-public, the relay) do not break.

**Compose parity (#353).** Caller-authored HTML is sanitized server-side at SEND
by a zero-dependency closed allowlist (`sanitize-html.ts`). The same sanitized
string is dispatched and persisted in the outbound Sent row's `body_html`; draft
HTML remains authored state until send. Reply-all recipients come from stored
Reply-To/From + To/Cc, are case-insensitively deduped, and exclude the resolved
sending identity. Reply/forward quote text uses `body_text`, falling back through
HTML-to-text when the original is HTML-only.

Draft attachment staging is identity-bound metadata in `draft_attachments` plus
R2 bytes under `drafts/<draft-id>/...`. It shares send's hard caps (20 parts,
25 MiB decoded total). A failed draft send leaves the draft and staged bytes
unchanged; deletion occurs only after dispatch and Sent-copy storage succeed.

**Draft-send idempotency.** A draft send is recorded like any other send (below), keyed
`draft:<draftId>:<draft updatedAt>` under the caller's own owner, so two concurrent sends of
one draft dispatch once, and an edited draft is a new send. Once the provider accepts, the
draft is deleted even if the Sent copy could not be saved (the mail was sent).

### 4.x Durable send record (#986)

Every send, reply and draft send writes a row to `send_records` as `pending` BEFORE the
provider is called, and fails closed (503, nothing dispatched) if that row cannot be
written. The answer to a send carries `sendId` (random, server-minted; neither the
Message-ID nor the key), `state: "accepted"`, `sentCopy` and `replayed`.

**Provider idempotency: none.** The Cloudflare `send_email` binding takes no idempotency
key (`EmailSendResult` is only `{ messageId }`) and the relay keeps no record of what it
sent, so the dedupe is ours, in D1. Measured 2026-12-03 against `@cloudflare/workers-types`
5.20261121.1.

| state | meaning | a retry with the same key |
|---|---|---|
| `pending` | claimed, provider not answered | 409 `E_SEND_IN_PROGRESS`, no dispatch |
| `accepted` | the provider took it | 200, the original result, `replayed: true`, no dispatch |
| `failed` | refused, CERTAINLY before acceptance | re-claims the record (same Message-ID, `attempts` + 1) and dispatches once |
| `unknown` | may have been sent | 409 `E_SEND_OUTCOME_UNKNOWN`, no dispatch. Send again only with a NEW key |

- `failed` only for a `MailboxError`, a relay 400/401/413, or a provider code in
  {`E_VALIDATION_ERROR`, `E_FIELD_MISSING`, `E_PAYLOAD_TOO_LARGE`, `E_CONTENT_TOO_LARGE`,
  `E_SEND_AS_UNSUPPORTED`, `E_RATE_LIMIT_EXCEEDED`}. Every other dispatch error is
  `unknown`, and so is a `pending` row older than 120 s. Nothing (no cron, sweeper or
  restore) dispatches from a stored record.
- `accepted` is written the moment the provider answers, independent of the Sent-copy save.
  If that save fails the send is still `accepted` and answers 200 with `sentCopy: false`
  and `threadId: null`. No path answers 5xx once the provider has accepted.
- **Key.** Optional body field `idempotencyKey` on `/api/send`, `/send`, `/api/reply`:
  1-128 characters of `A-Z a-z 0-9 . _ : -`, else 400 and no row. Unique per OWNER:
  sha256(credential + resolved From). The credential is a runtime identity id, the
  sha256 of the presented token, or a session principal; never taken from the request. The
  From part separates the SMTP users behind the one door token. A caller with no nameable
  credential (the RPC entrypoints, a session with no principal) is recorded under an owner
  nobody shares and may not use a key (400). Another owner's key behaves exactly like an
  unused one. The same owner and key with a different request is 409
  `E_IDEMPOTENCY_MISMATCH`, no dispatch, and the first record is not returned.
- **Retention: 14 days.** Rows older than that are pruned on the next claim; after that the
  same key is a NEW send.
- **Read: `GET /api/sends/{sendId}`**, scope `send`, readable only by the credential that made the send (keyed on the credential,
  not the From), and only within the 14-day retention. Another credential's id, an unknown id and a malformed one are the same 404.
  There is no list and no lookup by key. The row holds ids, state, a count of recipients,
  a fixed `E_*` code and timestamps; never an address, subject, body, raw error text or the
  key itself (only a hash).
- Not covered: the SMTP submission door sends no key, so a keyless worker 5xx still reaches
  the client as 451 and may be retried; the door deriving a key is a follow-up.

The RPC entrypoint mirrors the read + write operations as typed methods (`list`, `get`,
`thread`, `search`, `send`, `reply`) returning the same shapes, no HTTP envelope.

---

## 5. Auth

- **Same-account Workers:** the `MailboxService` RPC entrypoint (or legacy `EmailService` alias), tokenless.
- **Everyone else:** `Authorization: Bearer <token>`, **constant-time** compare. Keep the
  existing `timingSafeEqual`; do not switch to `===`. Length may leak (tokens are high-entropy);
  the byte contents must not.
- `POSTERN_API_TOKEN` is the back-compatible `both` secret. Optional comma-set slots
  `POSTERN_API_TOKEN_READ`, `POSTERN_API_TOKEN_SEND`, `POSTERN_API_TOKEN_DELETE`, and
  `POSTERN_API_TOKEN_IMAP`
  grant only their named function. `both` alone preserves the single-key posture.

`POST /ingest` and `dispatch`-to-relay are infra seams, not API clients. They use a
**separate** transport token (`POSTERN_TRANSPORT_TOKEN`), not the API token, so an API
credential leak cannot inject mail and vice versa. (Decided, section 8.)

**Webmail native sessions** are a separate auth path, cookie- not Bearer-based
(design source: `docs/design/webmail-v2-contracts.md` section 1.5). `/api/session` mints an
opaque session id in a `__Host-postern_session` cookie (`__Host-` forces `Secure`, `Path=/`,
no `Domain`); the cookie is same-origin only (CORS never reflects credentials for these
routes) and is revocable server-side (delete the row) rather than a self-contained JWT.
CSRF is closed with SameSite + a required custom header + a synchronizer token. A native
session carries its own capability set (read/send/delete; never admin), gated the same
way as a Bearer token scope.

---

## 6. Refactor plan (maps to the M1 issues)

The end state is **one `core/` Worker** that owns the `send_email` binding **and**
D1 / R2 / Vectorize / AI together. The mailbox API needs the store and the sender in the same
isolate; keeping them in two Workers forces a cross-worker hop on every send-and-store. The Go
relay stays its own repo.

```
postern/
  core/
    src/
      index.ts        email() trigger + fetch router + MailboxService RPC
      store.ts        #25  the only D1/R2/Vectorize code
      ingest.ts       #22  ParsedInbound -> store  (+ in-Worker postal-mime driver, #21)
      mailbox.ts      #26  send()/reply(): validate -> dispatch -> store
      transport/
        index.ts      #23  Transport interface + selector
        cf.ts         #23  CfEmailTransport (default; wraps env.EMAIL.send)
      api.ts          #25/#26  the /api routes
      env.d.ts        merged Env
    migrations/0002_direction_thread.sql   #27
```

Order that stays green at each step:

1. **#21** unify the two `email()` handlers behind one `ingest()` (behavior unchanged, tests
   still pass).
2. **#22 + #23** extract the two seams behind the unchanged behavior.
3. **#25** read API on the store.
4. **#27 + #26** schema migration + send/reply.
5. **#24** the smoke gate.

M3 (relay), M4 (AI Search), M5 (postern-imap) attach to these finished seams.

**Where M2 landed (status).** The outbound loop lives in the `inbound/` worker, the isolate
that owns the store (D1/R2/Vectorize/AI). `inbound/` holds the `send_email` (EMAIL) binding,
the transport seam (`transport/index.ts` + `transport/cf.ts`), `mailbox.ts` (send/reply),
`store.ts` (the sole D1/R2/Vectorize owner), and `api.ts` (the HTTP routes) plus
`MailboxService` RPC entrypoint (and a legacy `EmailService` alias for send-only bindings,
#190). The standalone `worker/` send-only Worker was retired in #190. Send + store share one
isolate (no cross-worker hop), which is the property section 6 required; the directory rename
to `core/` is cosmetic and deferred.

---

## 7. Acceptance (the v1.0 gate, #24)

A stranger, from a fresh clone with only their own domain configured:

1. `wrangler deploy` succeeds with the default (CF) transports.
2. `POST /api/send` -> mail arrives.
3. Inbound mail to their domain appears in `GET /api/messages` and is findable via
   `GET /api/search?q=`.
4. `POST /api/reply` to that message threads (shared `thread_id`) and the sent copy is in the
   store.

Scripted, with zero skyphusion-specific assumptions. That green run is the launch artifact.

---

## 8. Decisions

All M1 contract decisions are locked. The list below is authoritative; build against it.

- One Worker, not two (rationale above).
- CF Email = default transport behind `dispatch` / `ingest`, never a hard dependency.
- One API for agents and humans; IMAP is a client of it, not a peer.
- `thread_id` denormalized onto `messages` (simple, indexable) over a separate threads table.
- API secret is `POSTERN_API_TOKEN` (formerly `RELAY_TOKEN`, rename complete as of #190).
- **Transport auth (DECIDED):** `/ingest` and `dispatch`-to-relay use a **separate**
  `POSTERN_TRANSPORT_TOKEN`, never the mailbox API token. Transports are infra, not API clients,
  so an API-token leak cannot inject mail and a transport-token leak cannot read the mailbox.
- **Attachment delivery (DECIDED):** stream **bytes** for v1, base64-encoded over JSON on the
  `/ingest` body (`ParsedInbound.attachments[].content`) and as raw bytes on
  `GET /api/messages/{messageId}/attachments/{i}`. A short-lived signed R2 URL for large files
  is a post-v1 enhancement, not built now.
- **Runtime deps (DECIDED):** `postal-mime` is accepted in `core` (the store/ingest path needs
  it). The Go relay's core transport + the default (native) submission auth are stdlib-only
  (`go-smtp` + `enmime`, plus `go-sasl` which IS go-smtp's own server AUTH API surface). The
  optional `ldap` auth backend adds pure-Go `go-ldap` (no cgo); the optional `system` (PAM)
  backend is a cgo, build-tagged (`-tags pam`) extra (`msteinert/pam`) excluded from the default
  static binary. The lean-default spirit holds: a fresh clone with `AUTH_BACKEND=native` pulls no
  auth dependency beyond the go-smtp family.
- **Submission auth is PLUGGABLE (DECIDED, #68):** the daemon has an `AuthProvider` interface
  (`Authenticate(username, secret) -> identity`) selected by `AUTH_BACKEND`, with three backends.
  **native** (DEFAULT, zero extra deps): validate at the worker `POST /api/smtp-auth` (transport
  token) against the `smtp_credentials` D1 table (PBKDF2 hash, never plaintext); the fresh-clone
  quickstart uses this and needs no LDAP/PAM. **ldap**: direct-bind + self-read over TLS via
  pure-Go `go-ldap` (`LDAP_BIND_DN_TEMPLATE`; the search+bind path is retired, #182); bound
  identity = the mail attribute read from the user's own entry. **system**: local Unix accounts via PAM,
  a cgo build-tagged (`-tags pam`) extra excluded from the default static binary; bound identity =
  `<user>@<configured-domain>`. From-enforcement is identical for every backend.
- **Submission attachments (DECIDED, #68 + #70 + #363, DONE):** `/api/send` AND `/api/reply` carry attachments as
  `SendRequest.attachments?: { filename?; mimeType?; content }[]` (reply takes the SAME shape and validation,
  #363), where `content` is standard base64
  over JSON (the same shape as inbound `ParsedInbound.attachments`). The submission daemon maps the
  parsed MIME parts (attachments, inline, and other non-body parts) to that shape and forwards them; the
  worker hands them to the Cloudflare Email Sending binding, which builds the multipart MIME itself, so
  there is no hand-rolled RFC 5322 and no added runtime dependency. `CfEmailTransport` base64-DECODES
  `content` to bytes for the binding. Limits: at most 20 parts and 25 MiB decoded total (the CF message
  cap), else `E_PAYLOAD_TOO_LARGE` (413, mapped to SMTP `552`). For v1 every part is delivered with
  disposition `attachment`; rendering inline parts inline (cid) is a tracked refinement, never a silent
  drop (the bytes are always preserved). The default CF transport is the supported attachment path for
  The relay `/dispatch` OUTBOUND bridge (`OUTBOUND_TRANSPORT=relay`) carries attachments as
  `OutboundMessage.attachments` (base64 over JSON, multipart/mixed MIME, #92 DONE).
- **AI Search: hand-rolled Vectorize query, not managed AutoRAG (DECIDED, #31).** The store
  populates a Vectorize index (one vector per body chunk, `@cf/baai/bge-base-en-v1.5`, metadata
  carries `message_id`, `chunk`, `direction`, `from`, `to`, `date`, `subject`). The index covers
  mail in BOTH directions (#116 ws2): inbound received mail AND the outbound sends / replies the
  mailbox stores back, so a status / decision query finds the answer WE wrote, not just the
  question. `direction` ("inbound" | "outbound") in the metadata lets a query attribute or filter
  "what we said" vs "what was asked". Indexing default is index-ALL: outbound is always our own mail
  and is indexed unconditionally; inbound indexing is index-all by default, optionally NARROWED by
  the `VECTORIZE_FOR` allowlist (opt-in privacy gate for shared-domain crew mail). M4 semantic/hybrid
  query THAT index directly (embed query -> Vectorize
  query -> collapse chunks to messages -> hydrate from D1) rather than standing up managed CF AI
  Search / AutoRAG. Rationale: AutoRAG would re-index from a separate data source, duplicating
  storage + embeddings and adding a managed dependency, against the no-rent/no-lock-in thesis. The
  hand-rolled path reuses the existing index, the existing `SearchHit`/`Page` read shape, and adds
  zero dependencies. If a deployment omits the AI/Vectorize bindings, semantic/hybrid degrade to
  empty (fts still works).

Lane split: Strummer = transports / #23 + relay; Rollins = store + API + send / #25 / #26 /
#27; Joan = the API client surface (#32). Mackaye owns this contract end to end.

---

## 9. Submission transport seam: authenticated SMTP for clients (#68)

The third transport seam, paired with M5's IMAP read proxy so postern is a real human mailbox:
a standard IMAP client (Thunderbird / Apple Mail / mobile) sends AS the operator's own domain
through an authenticated **SMTP submission** endpoint that bridges to the existing `/api/send` seam.
This is the generic send-as-your-own-domain feature, not skyphusion-specific: nothing below hardcodes
a domain (the bound identity comes from the auth backend), so postern is self-hostable from a fresh
clone with only the operator's own domain configured. Workers cannot listen on submission ports, so
this lives in the Go **relay** (`relay/submission.go`), alongside the inbound `ingest` and outbound
`dispatch` bridges; it reuses the proven send seam rather than a new send path.

```
 IMAP client ──TLS (STARTTLS or implicit)──▶ relay submission daemon
   │  AUTH PLAIN/LOGIN (only after TLS)                 │
   │                              AuthProvider backend (native | ldap | system)
   │                                                    ▼
   │                                   resolve the bound identity (the user's address)
   │  MAIL/RCPT/DATA (MIME)                             │
   ▼  enforce From == bound identity                    ▼
 relay ──POST /api/send (mailbox API token)──▶ worker: DKIM-sign + send + store sent copy ─▶ MX
```

### Listeners (arbitrary, configurable)

`SUBMISSION_LISTENERS` is a comma-separated list of `<addr>:<mode>` entries (mode = `starttls` or
`implicit`; a bare port means `:<port>`). It is a LIST, not a fixed 587/465: ISPs/providers commonly
block 25/587, so an operator can bind alternate ports (e.g. `2525`, `8025`) to route around the
block. Every listener shares the same AUTH + From-enforcement + `/api/send` bridge; AUTH is offered
only after TLS on all of them. The TLS cert is read from `SUBMISSION_TLS_CERT` / `_KEY` and
**hot-reloaded** when the file changes (a renewal needs no daemon restart); how the operator obtains
and renews the cert (certbot, acme.sh, DNS-01, commercial, self-signed for testing) is THEIR choice,
never a daemon dependency.

### Auth (pluggable: native | ldap | system)

The daemon offers SMTP AUTH (PLAIN + LOGIN) **only after TLS** (go-smtp `AllowInsecureAuth=false` +
`TLSConfig`; a cleartext `AUTH` is answered `523`). An `AuthProvider` interface verifies the login
and returns the bound identity; the backend is chosen by `AUTH_BACKEND` (default `native`). All three
share the same From-enforcement.

- **native** (default, zero extra deps): validate `{username, secret}` at the worker via:

```
POST /api/smtp-auth          Authorization: Bearer <POSTERN_TRANSPORT_TOKEN>
  { "username": "...", "secret": "...", "protocol": "imap" | "smtp" }
  200 { "ok": true,  "from": "user@your-domain" }      // good credential
  200 { "ok": false }                                   // bad credential -> daemon answers 535
  200 { "ok": false, "error": "E_AUTH_THROTTLED", "retryAfter": n }  // account locked (Worker throttle); a failure to the door
  503 { "ok": false, "error": "E_SERVICE_UNAVAILABLE" }  // throttle store unreadable (fail-closed)
  401                                                    // wrong transport token (relay misconfig)
  400 { "ok": false, "error": "E_FIELD_MISSING" }      // missing username/secret
  500 { "ok": false, "error": "E_INTERNAL_SERVER_ERROR" }  // the check itself is unavailable (#442)
```

  **`protocol` (#1052)** is the caller's CLAIM of which door asks: the relay sends `smtp`, the
  legacy native IMAP door sends `imap`. It matters only for an **app password**, a `secret` that
  starts with `psa_`. Such a value is checked as an app password and nothing else: on its own
  throttle key, against the row's `protocols`, never as a main password. With `protocol` absent
  or any value but `imap` or `smtp`, no app password is accepted (it answers `200 {ok:false,
  error:"E_AUTH_FAILED"}`, the same as a wrong value). A `secret` without the prefix ignores
  `protocol` and works as before. Both doors hold the one transport token, so the Worker cannot
  prove which door calls; the field is a claim from trusted infrastructure.

  The endpoint is gated by the **transport token**, never the mailbox API token (section 5): the
  relay is an infra seam, not an API client. `smtp_credentials` (migration `0004`) stores the secret
  only as a `pbkdf2-sha512$<iterations>$<salt>$<hash>` derivation (Web Crypto PBKDF2-HMAC-SHA512,
  #828; a legacy `pbkdf2$` PBKDF2-HMAC-SHA256 row still verifies); an
  unknown user is verified against a dummy hash so timing does not reveal whether the username
  exists. Operators manage these accounts through the `admin`-scoped `/api/admin/users` routes
  (#790, webmail-v2-contracts 1.10.4) or the legacy `POST` / `DELETE /api/admin/smtp-credentials`
  upsert (the secret is returned once and never logged). A hash not at the current target (a
  legacy SHA-256 row, or a lower iteration count) is re-hashed on the next successful sign-in.
  The production target is 100,000. `POSTERN_TEST_PBKDF2_ITERATIONS` is a test-only
  override the shipping Worker configs do not set; hashing honors it only in the
  vitest suite. The tagged deploy and the installer refuse if the name appears in
  wrangler vars or the Worker secret list. Unset, new hashes and the dummy hash
  stay at 100,000.

  The 2xx body is the only one a daemon parses; every other status is an INFRA failure, not a
  verdict on the credential. That split is load-bearing (#442): the worker answers an unexpected
  throw (a credential-store outage) with the fixed `500` above and never a `200 { ok:false }`,
  because a `200 { ok:false }` means "wrong password" -- a permanent `535` AND, in this daemon,
  a strike against the #105 per-account throttle, so an outage would lock every account out. The
  daemon in turn logs a non-2xx as an infra error, answers the client the same generic `535`, and
  deliberately does NOT count it toward the throttle. The detail stays in the worker log.
- **ldap**: LDAP direct-bind + self-read (`LDAP_BIND_DN_TEMPLATE` required) over TLS (`ldaps://`
  or `LDAP_STARTTLS`). After bind success the backend self-reads the user's entry for the
  `LDAP_MAIL_ATTR` identity (default `mail`) and optional `LDAP_REQUIRE_GROUP` gate (#182).
  The search+bind vars (`LDAP_BIND_DN`, `LDAP_SEARCH_*`) are retired. Pure-Go `go-ldap`, no cgo.
  An empty password is rejected before the wire (an empty bind can be an anonymous-bind bypass).
- **system**: local Unix accounts via PAM. The bound identity is `<user>@AUTH_SYSTEM_DOMAIN`. PAM
  needs cgo, so this backend is **build-tagged**: the default static binary excludes it and rejects
  `AUTH_BACKEND=system` with a "rebuild with -tags pam" error. Build `go build -tags pam` (libpam
  headers) and add a PAM service file (default `/etc/pam.d/postern`).

### From-enforcement (the core safety property)

On authenticated `DATA` the message header `From` MUST equal the bound identity returned by
`/api/smtp-auth` (case-insensitive). A missing or mismatched `From` is a spoof attempt and is
rejected `550`. SPF/DKIM/DMARC alignment stays owned by `/api/send`; submission never bypasses it.
Only the SENDER is authenticated per user; the mailbox/store stays the shared per-domain D1.

### Bridge to `/api/send`

The parsed MIME is mapped to a `SendRequest` and POSTed to `/api/send` (gated by the **mailbox API
token**, carried by the relay as `POSTERN_SEND_TOKEN`), so it gets the same DKIM-signing + sent-copy
store as an API send. Recipient reconstruction keeps Bcc private through the field-based API:

- `to` / `cc` are the `To` / `Cc` header addresses **intersected with the envelope** (a header
  address not in `RCPT TO` is not a real recipient and is not delivered);
- `bcc` = envelope `RCPT TO` minus those (kept envelope-only, never headered);
- `In-Reply-To` / `References` ride in `headers` so a client reply threads on the wire.

The relay maps `/api/send` status to SMTP replies: `2xx` -> `250`; `400`/`403` -> `550` (permanent);
`401` (relay's send token wrong) and `5xx` / network -> `451` (transient, MTA may retry); `413` ->
`552`.

### v1 limitations (locked, honest, not silent)

- **Attachments are supported** (#70): a real MUA (Thunderbird / Apple Mail) can send with attachments.
  The daemon maps the parsed MIME parts to `SendRequest.attachments` (base64 over JSON) and forwards them
  to `/api/send`, which hands them to the Cloudflare Email Sending binding. Limits: 20 parts and 25 MiB
  decoded total (the CF message cap); over that is rejected (`552`). The remaining v1 limitation is
  *fidelity*: every part is delivered with disposition `attachment`, so an inline image arrives as an
  attachment rather than rendered inline (cid). The bytes are always preserved, never a silent drop.
- **Bcc-only submission is rejected** (`550`): the worker requires at least one `To`; the daemon
  does not silently rewrite the visible header. A normal client always sets a `To`.

Both are documented follow-ups, not silent degrades.

### Config (relay)

`SUBMISSION_LISTENERS` (the `<addr>:<mode>` list) enables the daemon; `SUBMISSION_TLS_CERT` / `_KEY`
(required, AUTH is TLS-only, hot-reloaded), `SUBMISSION_HOSTNAME` (cosmetic greeting, default
`localhost`), `POSTERN_SEND_URL` + `POSTERN_SEND_TOKEN` (the send bridge, the mailbox API token), and
`AUTH_BACKEND` (`native` | `ldap` | `system`) with its backend-specific vars: native needs
`POSTERN_SMTP_AUTH_URL` + `POSTERN_TRANSPORT_TOKEN`; ldap needs `LDAP_URL` (+ template or search
vars); system needs `AUTH_SYSTEM_DOMAIN` and a `-tags pam` build. Unlike the loopback-only intake
listener, these listeners are AUTH-required, so binding them publicly is correct. See
`relay/skyphusion-email-relay.env.example` for every variable.

---

## 10. Envelope fidelity v2 (M8, #189)

The v1 model stores a single `to_addr` string, no Cc/Bcc/Sender/Reply-To, and dedups on
Message-ID alone. That minimalism is the common root of a live symptom family: IMAP ENVELOPE
returning NIL for Cc/Bcc/Sender/Reply-To, per-recipient copies of multi-recipient mail dropped
by the dedup (#178), and no stored record of the wire size (see the RFC822.SIZE rule in
10.3 for what "spec-true SIZE" actually means for a projection-serving door). v2 closes
the class. Everything below is ADDITIVE: old rows keep NULL in every new column and render
exactly as today; no data rewrite, no backfill.

### 10.1 The fidelity / semantics split

Two kinds of address data, kept deliberately separate:

- **Header fidelity columns** carry the RFC 5322 headers as they appeared on the wire
  (raw decoded header strings, display names and all; NEVER re-formatted, NEVER naively
  split -- a display name may contain a comma). These exist so ENVELOPE and human clients
  can render the truth.
- **Envelope semantics** carry who this message was actually DELIVERED to, as a normalized
  set of bare lower-cased addresses. This is what mailbox views filter on.

```sql
-- migration 0006 (additive ALTERs only; flows through the #112 gate, auto-applies)
ALTER TABLE messages ADD COLUMN delivered_to  TEXT;  -- semantics: ",a@x,b@y," normalized set
ALTER TABLE messages ADD COLUMN cc_addr       TEXT;  -- fidelity: raw Cc header
ALTER TABLE messages ADD COLUMN bcc_addr      TEXT;  -- fidelity: outbound only (see 10.4)
ALTER TABLE messages ADD COLUMN sender_addr   TEXT;  -- fidelity: raw Sender header
ALTER TABLE messages ADD COLUMN reply_to_addr TEXT;  -- fidelity: raw Reply-To header
ALTER TABLE messages ADD COLUMN wire_size     INTEGER; -- raw RFC822 byte size at intake
```

`to_addr` changes MEANING for new inbound rows: it becomes the raw decoded `To` HEADER
(fidelity), because `delivered_to` now owns the envelope role `to_addr` played in v1.
Outbound `to_addr` was already the header To list; unchanged. Old inbound rows keep the
single envelope address they were written with, which every consumer treats as both (the
`COALESCE` below).

`delivered_to` stores the set with LEADING AND TRAILING commas (`",a@x,b@y,"`) so
membership is one delimiter-safe predicate (`delivered_to LIKE '%,' || ? || ',%'`) with no
string surgery, and so the atomic append in 10.2 needs no edge-casing. Addresses in it are
bare and lower-cased; display names never enter this column.

### 10.2 Dedup v2: merge, not duplicate rows (#178)

CF Email Routing delivers a multi-recipient message once per envelope recipient, each
invocation carrying the same Message-ID. v1's `message_id UNIQUE` + `INSERT OR IGNORE`
stored the first and silently dropped the rest.

**`message_id` stays the unique message identity.** Everything keys on it (R2 attachment
keys, thread resolution, FTS rowids, Vectorize ids, the IMAP `uid`); one row per recipient
would fork that identity and duplicate body storage, search hits, and embeddings. Instead,
a dedup hit MERGES: the new envelope recipient is appended to the existing row's
`delivered_to`. One message, one row, N mailbox views -- which is what the mail actually is.

The merge is ONE atomic upsert, safe under CF's concurrent per-recipient invocations:

```sql
INSERT INTO messages (message_id, ..., delivered_to) VALUES (?, ..., ',' || ? || ',')
ON CONFLICT(message_id) DO UPDATE SET
  delivered_to = CASE
    WHEN COALESCE(delivered_to, ',' || to_addr || ',') LIKE '%,' || excluded_recipient || ',%'
      THEN delivered_to                                   -- retry/loop: true dedup, no-op
    ELSE COALESCE(delivered_to, ',' || to_addr || ',') || excluded_recipient || ','
  END;
```

(Illustrative; the real statement binds the recipient membership pattern once. The
`COALESCE(..., to_addr)` arm seeds `delivered_to` from a v1 row's envelope address on its
first merge, so pre-0006 rows join the new world lazily and correctly.)

**A MERGE REQUIRES THE SAME MESSAGE, not just the same `message_id`.** `message_id` is
UNIQUE and it arrives WITH the message rather than being derived by the store, so on its
own it identifies a ROW, not a message. `delivered_to` is the column every access check
filters on (10.3), so the merge is what decides who may read a stored message, and it
widens only when the incoming delivery IS the stored row's message. The upsert's
`DO UPDATE ... WHERE` therefore carries two conditions, and the `FILE_ALSO_UNDER` append
(10.2b) carries both as well since it is keyed on `message_id` alone:

1. the incoming envelope recipient is not already on `delivered_to` (the idempotence
   guard, which makes a retry a true no-op), and
2. `from_addr`, `subject` and `body_text` on the stored row equal this delivery's, each
   `COALESCE`d to `''` so a legacy NULL column is not read as a difference.

**`date` is deliberately NOT compared.** A message arriving with no `Date` header is
stamped `new Date()` at ingest, so two per-recipient invocations of ONE delivery would
disagree on it and a legitimate second recipient would be forked off into its own row.
`body_text` carries the comparison: it is a pure function of the MIME bytes, so
per-recipient invocations of one delivery agree on it by construction.

**When condition 2 fails the delivery is STORED, never dropped**, under a derived id:
`sha256(message_id \0 from \0 subject \0 bodyText)`. That id is deterministic, so a
retry of the same delivery resolves to the same row instead of minting a new one per
attempt, and `store.put()` returns the id it actually wrote in `PutResult.messageId`.
**Callers must place and reference the row by `result.messageId`, never by the id they
passed in.** If the derived id ALSO collides with a different message, `put` throws rather
than drop the message or widen a `delivered_to` to place it. Refs GHSA-pjv6-4xmx-29cw.

**A Message-ID is first-writer-wins.** The first message stored under an id holds it, and
a read by that id (`GET /api/messages/:id`, MCP `mailbox_get`) returns that message. A
later, DIFFERENT message that arrives with the same id is stored under its derived id with
`claimed_id` set to the id it arrived with (migration 0018; rows forked before 0018 carry
NULL). An outbound sent copy also sets `claimed_id`, to the provider's Message-ID when the
transport replaced ours (section on transports). **A consumer that keys on a structured Message-ID, such as a GitHub notification id,
must check `trusted` on the message it reads.** Thread resolution (section 1) prefers a
trusted message for an id: the holder when it is trusted, else the earliest trusted
claimant, else the holder. An untrusted claimant is never chosen as a parent.

- `store.put()` returns `{ stored: false, merged: true, threadId }` on a merge;
  `{ stored: false, merged: false }` stays the true-dedup (retry/loop) result. Attachments,
  FTS, and Vectorize run ONLY on first insert (`stored: true`) -- a merge touches one column.
- The dedup KEY is effectively `(message_id, envelope recipient)`; the table constraint
  stays `message_id UNIQUE`, so NO core-table rebuild and no supervised window.
- Outbound is untouched: we generate our own Message-IDs; `mailbox` writes `delivered_to`
  complete at insert (10.4).

### 10.2b Role-address filing: FILE_ALSO_UNDER

A role address (`abuse@`, `security@`, `support@`) belongs to a FUNCTION, not a person, so nothing in
the message says which human reads it. On a deployment whose mailbox views are scoped per account
(10.3: every view filters `delivered_to` by the viewer address), an unowned role address is stored,
searchable through the API, and present in NO view at all. For a published abuse intake, that is the
failure mode publishing it was meant to prevent.

`FILE_ALSO_UNDER` is a comma-separated `recipient=alsoFileUnder` map applied at ingest. When a
delivery matches the left address, the right one is added to the delivered set for that message:

```
FILE_ALSO_UNDER="abuse@example.com=owner@example.com,security@example.com=owner@example.com"
```

It changes FILING, not transport. One message, one row, one body, one search hit, one more view
(exactly the 10.2 model). No copy is stored, nothing is re-transmitted, and no mail leaves the
estate: contrast `FORWARD_TO` / `FORWARD_FOR`, which re-deliver the envelope to another address and
would loop if pointed at an address on the same domain.

Contract details worth relying on:

| property | behavior |
| --- | --- |
| ordering | filing is delivery-order independent (#407): the atomic upsert always merges in the envelope recipient for this invocation, and each additional owner (`FILE_ALSO_UNDER`) gets its own idempotent `UPDATE ... WHERE NOT LIKE` (`store.ts` :310/:405), so whichever delivery lands first no longer decides who gets filed |
| hops | SINGLE. The map is consulted once against the delivered address; a target is never expanded, so no chain or cycle is expressible |
| self-map / duplicate | no-op; the delivered set cannot carry an address twice |
| malformed entry | skipped, with a `console.warn` naming the entry. Parsed on the DELIVERY path, so throwing would turn one typo into refused mail for every recipient |
| unset / empty | nothing changes; an unmapped address files exactly as before |
| Vectorize | UNCHANGED. The RAG opt-in gate still keys on the envelope recipient only, so filing a role address under a person does not enrol that mail in their embeddings |

### 10.3 Read side: views filter on semantics, render fidelity

Every place that answers "mail for X" (the `to=` filter in `ListQuery`, `/api/messages`,
the IMAP account mapping) switches its predicate to:

```sql
COALESCE(m.delivered_to, ',' || m.to_addr || ',') LIKE '%,' || ? || ',%'
```

Old rows (NULL `delivered_to`) match on their v1 envelope `to_addr` exactly as today; new
rows match on the delivered set, so a message to `support@` AND `security@` appears in BOTH
views (the #178 acceptance). The rendered `to` field stays the fidelity column.

`StoredMessage` / `StoredMessageSummary` gain (all nullable; absent = old row = render as
today):

```ts
cc: string | null;           // messages.cc_addr        raw header
bcc: string | null;          // messages.bcc_addr       outbound only
sender: string | null;       // messages.sender_addr    raw header
replyTo: string | null;      // messages.reply_to_addr  raw header
deliveredTo: string[];       // parsed from messages.delivered_to; v1 fallback [to_addr]
wireSize: number | null;     // messages.wire_size
projectedSize: number | null; // messages.projected_size (#342)
projectionVersion: number | null; // messages.projection_version (#342)
```

The IMAP proxy fills ENVELOPE Cc/Bcc/Sender/Reply-To from the fidelity fields (NIL when
NULL -- today's render, honest for old rows).

**RFC822.SIZE (corrected during M8 review; supersedes the first cut of this section).**
RFC 3501's SIZE is the size of the message AS THE SERVER SERVES IT: a client may validate
the BODY[] literal against an earlier SIZE, so the two MUST agree byte-for-byte. This
proxy serves a rendered projection as BODY[] (raw wire bytes are deliberately not stored,
section 10.7), therefore RFC822.SIZE stays the PROJECTED size -- self-consistent is what
spec-true means here.

**Self-consistent requires ONE serializer (#507).** Announcing the projected size is only
honest while the projection is also what goes on the wire, and until #507 it was not. The
door implemented `IMessagePart` but not `IMessageFile`, so twisted fell back to
`imap4.MessageProducer`, which RE-SERIALIZES a message from the parsed tree: it re-joined
the headers with CRLF, copied the body file through verbatim, and wrote its own multipart
boundary lines. BODY[] was therefore a SECOND serialization that `projected_size` had
never described. Measured on a raw socket: a plain message announced 226 and served
{235}, an html message announced 518 and served {540}, and the gap was `header_lines + 1`
on single-part mail rather than one byte per line. The door now implements
`imap4.IMessageFile.open()`, which both `spew_body` and `spew_rfc822` prefer, so twisted
streams the rendered projection verbatim: the size matching the literal is a consequence
of there being one serializer, not a coincidence to be maintained. Gated at the wire in
`imap/posternimap/tests/test_size_literal_e2e.py`.

**Line endings are CRLF, end to end (#507).** RFC 5322 section 2.1: a line is terminated
by CRLF, and CR and LF "MUST NOT appear independently". The projection emitted bare LF
until projection v3, so the door served a body the RFC does not permit (the header block
arrived CRLF only because twisted re-joined it). `_NL` in `imap/posternimap/rfc822.py`
and `NL` in `inbound/src/rfc822Project.ts` are now the single source of the terminator on
each side, and stored body text (which lands in D1 with LF) is normalized through
`_to_crlf` / `toCrlf`, idempotently, so a body already carrying CRLF never gains a second
CR. `wireSize` is stored fidelity for API consumers and diagnostics; it
becomes the IMAP SIZE only in a future milestone where FETCH itself is byte-exact (raw
blob storage). Serving `wireSize` against a projected body would make SIZE and the
literal disagree, which is the one combination that actually breaks clients.

**Cached projection (#342).** `projectedSize` / `projectionVersion` cache the byte length of
the canonical RFC822 projection (deterministic MIME boundaries from message-id + part path).
Computed at `store.put` / attachment finalize from D1 metadata only (body lengths +
attachment size/filename/mime; no R2 reads). The IMAP door prefers this for RFC822.SIZE when
`projectionVersion` matches the renderer's version, so bulk `UID FETCH … RFC822.SIZE` does
zero attachment GETs. A renderer change bumps the version and requires a
`POSTERN_IMAP_UIDVALIDITY` bump on the door image roll (same discipline as other projection
changes). Pre-0012 rows keep NULL and fall back to a placeholder hydrate (message GET, still
zero attachment GETs for SIZE). Projection v2 introduced hand-rolled RFC 2047
Base64 encoded-words for non-ASCII headers and filenames in both
`inbound/src/rfc822Project.ts` and `imap/posternimap/rfc822.py` -- never Python
`email.header.Header` Q-encoding/folding, which diverged from the Worker cache.
**Projection v3 (current)** is v2 plus CRLF terminators (#507).

**A version bump needs a backfill, not just a bump (#507).** The door ignores a cached
size whose stored `projection_version` does not match the renderer it is running, so the
day a bump ships EVERY pre-existing row is a cache MISS and each `RFC822.SIZE` on old
mail costs a full message hydration, which is the cost this cache exists to remove.
Nothing refills them on its own: `refreshProjectedSize` only ever runs at store time.
`POST /api/admin/reproject` (admin scope) sweeps one keyset page per call and returns a
cursor; `inbound/scripts/reproject-sweep.mjs` is the runner (dry-run by default, `--yes`
to write). Every row is recomputed through `store.projectedSizeFor`, the same entry point
live ingest uses, and every write is READ BACK and reported as `failed` if it did not
land. The sweep is idempotent and safe to re-run after an interruption.

**Count-only mode (#520):** `POST /api/admin/reproject` with `{ "countOnly": true }` is a
read-only aggregate census -- no paging, no writes:

```json
{ "ok": true, "countOnly": true, "total": N, "atCurrent": K, "notCurrent": M, "projectionVersion": 4 }
```

`notCurrent` is `COUNT(*)` where `projection_version` is NULL or not equal to the live
`PROJECTION_VERSION` constant. The same result always satisfies
`atCurrent + notCurrent === total` (positive control against a broken WHERE that would
read as a clean sweep). This is the authoritative answer the operator (and the runner
after a write pass) should trust over the paging start/end total floor (#515).

### 10.4 Write side: who populates what

| field | inbound (in-Worker driver) | inbound (relay `/ingest`) | outbound (`mailbox`) |
|---|---|---|---|
| `to_addr` | raw To header (postal-mime), fallback envelope rcpt | `toHeader`, fallback `to` | joined To list (as v1) |
| `delivered_to` | envelope rcpt (`message.to`), merged per delivery | `to`, merged per delivery | full recipient set: to + cc + bcc, complete at insert |
| `cc_addr` | raw Cc header | `cc` | joined cc |
| `bcc_addr` | never (sender's secret, not on our wire) | never | joined bcc |
| `sender_addr` | raw Sender header | `sender` | never (we are the author) |
| `reply_to_addr` | raw Reply-To header | `replyTo` | replyTo when set |
| `wire_size` | raw message byte size | `rawSize` | NULL (CF builds the MIME; no wire size to know) |

Inbound `bcc_addr` is structurally NULL: a Bcc that reaches us was the sender's secret and
is not in our headers. Outbound `bcc_addr` is our own sent copy in our own store, same
privacy boundary as v1's stored body; the API exposes it only where the full message is
already exposed. Outbound `delivered_to` includes bcc recipients so "mail involving X"
views are complete for our own sent mail.

`ParsedInbound` gains optional fields (wire-compatible: an old relay simply omits them):

```ts
toHeader?: string;   // raw decoded To header; core stores it as to_addr when present
cc?: string;         // raw decoded Cc header
sender?: string;     // raw decoded Sender header
replyTo?: string;    // raw decoded Reply-To header
rawSize?: number;    // RFC822 wire byte size as received
```

`to` keeps its v1 meaning (THE delivered-to envelope recipient) so every existing driver
stays correct without changes.

**Reply routing (RFC 5322 fidelity):** `mailbox.reply()` routes to the stored message's
`reply_to_addr` when present, else `from` -- v1 always used `from`, which mis-routes replies
to any list or role mail that sets Reply-To. Still resolved from STORED state, never caller
input.

### 10.5 Intake keeps every MIME part (#184)

The relay's inbound intake (`buildParsedInbound`) carries only `env.Attachments`; the
submission path deliberately carries Attachments + Inlines + OtherParts so nothing is
silently dropped. The intake seam adopts the SAME mapping (one shared collector). An inline
image or multipart/related part arrives as a stored attachment part -- fidelity of BYTES is
the contract; inline (cid) RENDERING remains the tracked refinement it already is on the
submission side. The in-Worker driver already stores postal-mime's full attachment set.

### 10.6 Search direction (#128, amended by #403)

`/api/search` reads the `direction` query param (`inbound` | `outbound`, else
`E_VALIDATION_ERROR`), passing it into `store.search()` exactly as `/api/messages` already
does. Additive; the param was previously ignored.

**#403:** `direction` is the STORED wire fact in EVERY mode and on both read endpoints, never
re-interpreted into a view (see section 1 and 10.9), and `/api/messages` now validates it as
strictly as `/api/search` always has -- a typo was previously coerced to "no filter", which
returned the unfiltered set as though it had been filtered.

### 10.6b Search filters + recent recipients (#354)

Common filters apply in **every** search mode (fts / substr / semantic / hybrid), not only
substr:

- `mailbox=` -- same folder lens as `/api/messages` (`archive` / `trash` / `junk` / `all`, or
  unset for the direction-default views)
- `after=` / `before=` -- ISO-8601 inclusive bounds on `messages.date`, on BOTH read
  surfaces since #647, and genuinely inclusive at both ends since #647 (see 10.9)
- `hasAttachment=0|1` -- EXISTS / NOT EXISTS over `attachments` for the message
- `seen=0|1` -- effective per-viewer seen (same COALESCE path as list)

`GET /api/recipients/recent` is D-CONTACTS-1: a read-only scan of recent outbound
`to` / `cc` / `bcc` for **one** identity. Session mode uses the bound identity; BYO requires
explicit `viewer=` (or `to=`). Unbound BYO without a viewer returns validation error -- never
an estate-wide contact dump. No recipients table; see 10.7.

Each correspondent is `{ address, displayName, lastUsedAt, messageCount }` (#805).
`address` is the bare mailbox. `displayName` is taken from the newest scanned header
that carried one, and is null when every header in the scan was a bare address.
`lastUsedAt` is the date of the newest outbound message in the scan that named the
address. `messageCount` is how many of those scanned messages named it; one message
counts once even when the address is on more than one of to, cc, and bcc. The scan
is the newest 200 outbound messages from that identity. When the response includes
`scanLimited: true`, the scan stopped at that cap and `messageCount` does not include
older mail. The flag is omitted when the scan saw every outbound row. The caller's
own address is not a correspondent of itself. Inbound mail is not part of this list.

Thread search vs thread panel: `/api/search` finds matching messages; `GET /api/threads/{id}`
still returns every stored sibling for the viewer (filter chips do not trim the thread panel).

### 10.7 What v2 deliberately does NOT do

- No recipients TABLE. The delimiter-set column + `LIKE` predicate serves every current
  view; a normalized table buys nothing until a per-recipient STATE (read/flagged per
  mailbox) exists, and it would fork the message identity today. Revisit only with that
  feature. `GET /api/recipients/recent` (#354) is a query over outbound columns, not a
  contacts store.
- No backfill/rewrite of old rows (NULLs render as today; `COALESCE` carries them), no
  destructive migration, no supervised window: 0006 is ALTER-ADD only.
- No raw-wire (RFC822 blob) storage. `wire_size` fixes SIZE honestly; storing full raw
  MIME is an R2-cost decision for a future milestone if byte-exact FETCH ever matters.


### 10.8 Substring search (#212, M9)

`mode=substr` serves IMAP `SEARCH` parity (#148). IMAP `SEARCH SUBJECT/BODY/TEXT` are
case-insensitive **substring** matches (RFC 3501); the default `fts` mode is FTS5
word-token matching and returns a DIFFERENT set (a token query cannot express a
substring: `foo` does not match `foobar`, and a multi-word query is AND-of-tokens, not
a contiguous phrase), so pushing IMAP `SEARCH` to `fts` would lose behavior and break
the RFC-as-source-of-truth rule. `substr` is the exact-substring predicate the IMAP
door pushes to.

Semantics (`field` selects the column, default `text`):

- `field=subject` -> `lower(subject) LIKE '%' || q || '%'`
- `field=body` -> `lower(body_text) LIKE '%' || q || '%'`
- `field=text` (default) -> the RFC 3501 `TEXT` key (header OR body). We implement the
  RFC semantics, NOT Twisted's body-only `search_TEXT` stub: declaring
  `ISearchableMailbox` means the door owns `search()` end to end, so it serves the spec,
  not the library bug. The predicate is a substring match, via `COALESCE(col,'')`, over
  every header column the store SERVES in the rendered projection UNION `body_text`:
  `subject`, `from_addr`, `to_addr`, `cc_addr`, `bcc_addr`, `sender_addr`,
  `reply_to_addr`, `message_id`, `in_reply_to`. Post-M8 these hold the RAW header
  fidelity (e.g. `from_addr`/`to_addr` carry display names), so a display-name substring
  IS matched. Same honesty frame as RFC822.SIZE (#207): `TEXT` searches exactly the
  headers `BODY[]` would render, never raw wire bytes we do not store; headers we never
  persist (`Received`, `X-*`, etc.) are not searchable, and that self-consistency IS the
  spec-true posture, not a gap.

The `direction` filter (`inbound` | `outbound`) and the `lens` view apply exactly as for
`fts` (10.6 / 10.9): one shared builder, so no mode can drift from another.

Rules:

- **`LIKE` metacharacters are escaped, BACKSLASH FIRST.** The predicate is
  `LIKE ? ESCAPE '\'`, so the escape character itself must be escaped before the
  wildcards, in this order: `\` -> `\\`, THEN `%` -> `\%`, THEN `_` -> `\_`. Doing
  `%`/`_` first would let a literal backslash in `q` corrupt the following escape.
- **THIS RULE IS NOT SEARCH-ONLY. It binds every `LIKE` in the store, including the
  delivered-set membership predicate the access checks are built from** (10.3). An
  address is DATA, never a pattern: `_` and `%` in a viewer address are literal
  characters, so a viewer matches its own mail and nothing merely shaped like it. One
  escaper (`escapeLikeMeta`) and one membership helper (`membershipClause`) serve every
  call site, read and write, aliased or not, so there is no second copy to drift; a `LIKE`
  that appears in `store.ts` without its `ESCAPE` clause fails
  `inbound/membership-literal.test.ts`. Refs GHSA-pjv6-4xmx-29cw.
  So `50%` and `a\b` match literally. `q` is a bound param (no injection).
- **ASCII-only case folding.** SQLite `LIKE` folds case for ASCII only, while the IMAP
  door's in-memory fallback uses full-Unicode `.lower()`. So the door pushes to `substr`
  ONLY for an ASCII query and FALLS BACK to the manual scan for a query containing
  non-ASCII, so a non-ASCII `SEARCH` is never served wrong. The split is the door's; the
  API contract is simply "ASCII case-insensitive substring".
- **Not indexed.** A leading-`%` `LIKE` cannot use an index: `substr` is a bounded table
  scan (same `limit` / cursor shape as `fts`). Acceptable at current mailbox sizes;
  documented here, not hidden.
- **Scope + errors.** `read` scope; `E_FIELD_MISSING` when `q` is empty;
  `E_VALIDATION_ERROR` for an unknown `field` or `direction`, matching the existing
  `/api/search` handler.

`SearchQuery` gains `mode: "substr"` and an optional `field: "subject" | "body" |
"text"` (default `text`; ignored by the other modes).

### 10.9 Recipient-relative views: viewer-relative INBOX + per-recipient seen (#350)

The store is ONE mailbox shared by many identities. Two facts that were row-global
become **viewer-relative** the moment a read carries a viewer address (`to=V`): which
direction-default view a message appears in, and whether it has been read. Both are
additive; a read with no `to` is the estate lens and behaves exactly as before. The
`message_id` stays the identity and `delivered_to` stays the semantics set (10.1);
nothing forks a message into per-recipient copies.

**Why:** a same-domain send (a@ALLOWED to b@ALLOWED) is stored ONCE, `direction=outbound`,
`messages.seen=1` (the sender Sent copy, 10.4). So every new-mail lens the recipient has
missed it: it is not `direction=inbound`, and it is not unseen. This is the fc#792 false
"relay ate the mail" report; no mail was ever lost, it was invisible to the recipient
lens. External recipients read through their own provider, never our lenses, so only
same-domain recipients are in scope.

**Viewer-relative INBOX: `lens=inbox` (AMENDED by #403).** `direction` is the stored wire
fact, always and everywhere. The viewer-relative INBOX is a NAMED view, requested with
`lens=inbox` on a viewer-scoped query (`to=V`, or a bound session):

```sql
-- "INBOX for V" = mail delivered to V that V did not send   (lens=inbox)
COALESCE(m.delivered_to, ',' || m.to_addr || ',') LIKE '%,' || :V || ',%'
AND (m.direction = 'inbound' OR (m.direction = 'outbound' AND lower(m.from_addr) <> :V))
```

Applied in ONE builder (`store.recipientWhere`, `store.accountWhere` for a bound session)
shared by `list`, `fts`, and `substr`, and mirrored predicate-for-predicate by the
`passesViewerScope` post-filter the score-ranked modes use. `lens=sent` is the sender-based
Sent view (`direction = 'outbound' AND lower(from_addr) = V`), never delivered-set based.
**Authored by V** means exactly that predicate everywhere (read access, the account
boundary, the Sent lens and folder count): a message postern SENT as V. The From header of
inbound mail is written by the sender, so it never makes V the author; V reaches inbound
mail only through the delivered set. `passesViewerScope` compares the stored `from_addr`
the same way SQL does (ASCII `lower()`), never an address parsed out of a display name.
Unscoped queries (no viewer)
are unchanged. **Edge (accepted, documented):** a true self-send (V to V only) stays
Sent-only for V, born seen; correct, you wrote it.

**`to=` under a bound SESSION is a recipient FILTER, not the viewer (#422).** With a
session the ACCOUNT is the viewer (the boundary is "delivered to V or authored by V"),
so `to=` no longer answers "whose mailbox is this". It is applied as ordinary
delivered-set membership ANDed INSIDE that boundary, which is the same predicate `to=`
means on every other auth path:

```sql
-- session viewer V, caller filter to=X
(<account boundary for V>) AND COALESCE(m.delivered_to, ',' || m.to_addr || ',') LIKE '%,' || :X || ',%'
```

It can only ever NARROW the answer: a session asking `to=` another account's address gets
an empty page, never that account's mail. It composes with `lens` (`lens=sent&to=X` is "my
sent mail that went to X") and with `direction`, and it does NOT move the seen projection
key, which stays the session identity unless `seenFor` says otherwise. Before #422 the
parameter was accepted and then dropped: a session that filtered by correspondent got the
UNFILTERED page back with no way to tell (the same false-PASS family as the swallowed
`direction` in section 1). Role addresses are handled ahead of this rule: a session
`to=R` for a role R the session is a member of is rewritten into the role boundary
(#425) and never reaches the account-boundary path.

**Why it moved (#403).** As first shipped, this predicate was implicit: `to=V` +
`direction=inbound` WAS the lens. That made the plain filter unexpressible -- a caller asking
"what actually arrived for `abuse@`" got the stored SENT copy of a message addressed to
`abuse@` back under `direction=inbound`, i.e. a row contradicting the filter it was returned
under, and a self-sent probe read as a delivery. Naming the view fixes it without weakening
the view: `to=V` alone still returns everything delivered to V (including same-domain sends),
`lens=inbox` is byte-identical to the old predicate, and `direction` now answers the arrival
question honestly. Callers of the lens: webmail's Inbox/Sent folders in SESSION mode (token
mode has no viewer, so it keeps the estate arrival view, matching `/api/folders`), and the
IMAP door in `per_account` mode. `/api/folders` counts already used these predicates directly
and are unchanged.

**Per-recipient seen (sparse override).** A new table (migration 0009):

```sql
CREATE TABLE message_seen_by (
  message_id TEXT NOT NULL,
  recipient  TEXT NOT NULL,   -- bare lower-cased address
  seen       INTEGER NOT NULL,
  PRIMARY KEY (message_id, recipient)
);
```

Effective seen for viewer V = `COALESCE(override(id, V), messages.seen)`. `messages.seen`
stays the row-level / legacy flag and the estate-lens truth. **No backfill:** an absent
override renders as today, so nothing historical floods a recipient unread count. This is
the per-mailbox state 10.7 named as the precondition for normalizing recipients; it
layers beside message identity, it does not fork it.

- **Write (seed):** a fresh same-domain outbound insert seeds `seen=0` overrides for
  every `delivered_to` recipient on `ALLOWED_FROM_DOMAIN` except the sender
  (`store.seedSameDomainSeen`). `messages.seen` stays 1 (Sent view unchanged). Inbound
  seeds nothing (`messages.seen=0` is already honest for all recipients).
- **Write (`POST /api/messages/seen`):** gains optional `for` (a bare address). With
  `for`: upsert the `(id, for)` override only, never touching `messages.seen`; unknown
  ids are skipped (as legacy). Without `for` (legacy callers): UPDATE `messages.seen`
  AND realign any EXISTING override rows for those ids, so the estate lens stays
  authoritative when used. Old callers keep working unchanged. `read`-scoped as before. Since
  #410 a SESSION-authed caller does not choose: `for` is forced to the bound identity
  (a mismatch is `403 E_FORBIDDEN`) and both the override write and the estate write are
  restricted to messages that viewer can see. Bearer callers are untouched.
- **Read:** viewer-scoped `list`/`search` (`to=V`) render effective seen via the
  COALESCE join; unscoped reads render `messages.seen`. `/api/search` gains an optional
  `to=` mirroring `/api/messages` across ALL modes: `fts` and `substr` push the
  membership + effective-seen into SQL (the shared builder); `semantic` and `hybrid` are
  score-ranked and the vector index is not recipient-keyed, so they enforce `to=` by
  post-filtering the hydrated hits on delivered-set membership + the viewer-relative
  direction rule (and hydrate effective seen). No mode silently ignores `to=`.
- **Delete:** `deleteMessage` also purges `message_seen_by` rows for the id.

**IMAP door (as-shipped): a shared estate view, unchanged by #350.** The door is a
whole-estate shared mailbox (`INBOX` = `direction=inbound` with no `to=`; `Sent` =
`direction=outbound` with no `from=`; `All` = both), so it reads the estate lens and keeps
calling `POST /api/messages/seen` WITHOUT `for` (bit-identical to before #350). Concretely:
**the door's INBOX stays BLIND to same-domain sends** (they are `direction=outbound`, and
the door's INBOX has no viewer to trigger the viewer-relative predicate); such mail is
visible in the door's **Sent** and **All** folders. This is unchanged behavior, not a
regression #350 introduces. Per-recipient honesty lands in the viewer-scoped
API/webmail/MCP callers that pass `to=V`, which is where fc#792 actually lived.

**Per-account door mode (#357, opt-in).** The door gained a `POSTERN_IMAP_VIEWER_MODE`:
`estate` (default) is byte-identical to the above; `per_account` scopes each login to a
viewer address V derived from the authenticated username, turning the shared folders into
viewer lenses: INBOX = `to=V` + `lens=inbox` (the recipient predicate above, so it
now surfaces same-domain sends; it sends `lens`, NOT `direction`, since #403), Sent =
`from=V` + `direction=outbound`, All = `to=V` both directions (unwindowed). `\Seen` STOREs on the `to=V` lenses carry `for=V` (per-recipient
override); Sent keeps the estate flag, matching what a `from=V` read renders. This is a
VIEW tier (a deterrent), NOT a credential boundary: the door still reads with an
estate-wide token, so per-user privacy stays the later credential work (#351 / D-AUTH-2).
Flipping a live door bumps `POSTERN_IMAP_UIDVALIDITY` on the same roll (folder membership
changes; RFC 3501). See `imap/README.md`.

**Whose seen state a read RENDERS: `seenFor` (#404).** The projection key and the row
predicate are SEPARATE axes. `to=` / the session identity select WHICH ROWS come back;
the optional `seenFor=<bare address>` selects WHOSE `message_seen_by` row the effective-seen
COALESCE reads, and nothing else. Absent, the key is the viewer exactly as above
(session identity, else `to=`), so every pre-#404 read is byte-identical.

It exists because a folder view keyed to a ROLE address (`to=abuse@`) has no human
behind the key: the role owns no read/unread state, so before #404 such a view could
only render `messages.seen`, the estate flag. With `seenFor=conrad@` the same rows come
back rendered as their actual reader sees them. `seenFor` NEVER widens or narrows the
row set; it also keys the `seen=` FILTER (search), so "R's mail that I have not read"
is one query rather than a client-side subtraction. (`/api/messages` has no `seen=`
filter at all; the filtered form is `/api/search` or `/api/folders`.)

Authorization: a BOUND SESSION may only name ITSELF (`E_FORBIDDEN` otherwise) -- sessions
are per-person and another person's read state is theirs, so a rendering parameter must
not become a peephole. A static token is estate-scoped by construction (it already reads
every row) and may name any address, which is what an operator or door read needs. A
malformed address is `E_VALIDATION_ERROR`, never a silently-dropped parameter.

**WHICH KEYS a read RETURNS: `fields` (#646).** The third independent axis, and the same
discipline as `seenFor` above: `to=` / the session identity select WHICH ROWS come back,
`seenFor=` selects WHOSE read state is rendered, and the optional
`fields=<comma-separated summary keys>` selects WHICH KEYS each returned row carries.
Nothing else. The row set, the `cursor`, `complete` / `retrievalCap` / `degraded`, and
`identityScope` are byte-identical to an unprojected read, so a caller can survey a window
with a projection and then fetch the bodies it decided it wants.

It exists because a wide read could not be made to FIT. #631 recorded a 15-day window at
`limit: 100` coming back as 129,446 characters and being refused outright as a single tool
result, with no parameter that would shrink it. **Correcting the record while we are here:
that size is NOT bodies.** The list/search summary has never carried `bodyText` or
`bodyHtml` (see `StoredMessageSummary`); the cost is 27 envelope keys per row. Measured on
`inbound/route-params.test.ts`'s own harness: a 100-row page is 64,121 characters, and
`fields=uid,date,from,subject` is 16,641, a 3.85x reduction. Both #631 and #646 attribute
the bulk to projected bodies, and both are wrong on that point; the SIZE problem they
describe is real.

Accepted names are exactly the keys of `StoredMessageSummary`: `uid`, `messageId`,
`direction`, `threadId`, `from`, `to`, `subject`, `date`, `inReplyTo`, `trusted`,
`receivedAt`, `seen`, `flagged`, `answered`, `mailbox`, `trashedAt`, `folderUid`, `cc`,
`bcc`, `sender`, `replyTo`, `deliveredTo`, `wireSize`, `projectedSize`,
`projectionVersion`, `attachmentCount`, `hasHtml`. That list is single-sourced as
`SUMMARY_FIELDS` in `inbound/src/store.ts` with a compile-time exhaustiveness assertion in
both directions, so a field added to the type and not the list fails `npm run typecheck`
rather than becoming a projection hole.

Three refusals, all `E_VALIDATION_ERROR`, and each one is the point:

- An **unknown name** is refused, never dropped. A projection that silently discarded a
  name would answer with fewer keys than the caller asked for and give it no way to tell:
  the #632/#637 accepted-and-ignored defect in a new hat. The error lists every accepted name.
- An **empty** `fields=` is refused, including when a client built it from an empty list, so
  "I asked for a projection" can never be read as "I asked for none".
- `fields=snippet` is refused, because there is no such key. `snippet` was declared on the
  search hit (and in `mcp/src/types.ts`) with ZERO producers; #652 settled it by DELETING
  the declaration, since this projection was the one caller that could have required a
  producer and it did not. The refusal is kept as a named case so re-adding an unproduced
  field cannot quietly become projectable.

On `/api/search` the projection narrows `hit.message` only; `score` and the page envelope
are untouched. **`fields` is NOT a filter, and is deliberately not declared alongside the view
filters** in `inbound/src/routes.ts`: filters change which messages come back, a projection
changes the shape of each one.

What this does NOT do: it is applied at the API edge, after the query, so it shrinks the
RESPONSE and not the `SELECT`. The D1 column and row cost of a projected read is unchanged.
A SQL-level projection is a separate, separately-measurable change and is not claimed here.

`hasAttachment` is worth calling out because #646 lists it as an envelope column: it is a
search FILTER, not a summary key. The projectable name for the same fact is
`attachmentCount`. Inventing a `hasAttachment` output field would have created exactly the
producerless field that #652 deleted.

**A THREAD READ IS BOUNDED: `limit` / `cursor` (#649).** `GET /api/threads/{id}` used to
select EVERY message in the thread, bodies included, with no LIMIT and no cursor, so the size
of the answer was the size of the conversation. One long thread returned whole into a single
response. That is the same failure the list route had, on a surface nobody had looked at, and
it was worse here: there was not even a `limit` to lower.

It is now keyset-paginated on the SAME `(date, id)` tuple the other read routes use, read
FORWARD because a thread reads oldest first. The default is **20**, deliberately lower than
the 50 summary default: a thread row is a full message with `bodyText` and `bodyHtml`, so it
is an order of magnitude heavier than a summary row and fifty of them is the payload problem
rather than a bound on it. Max is 200.

`cursor` is the ONLY truncation signal, and that is deliberate. Per the `Page` contract,
`cursor: null` is a positive claim of exhaustion, so a non-null cursor states "this is a first
page, not a thread". A second flag meaning the same thing is how two names for one fact drift
apart. `complete` stays absent, meaning true, exactly as the list route leaves it: items plus
the cursor chain IS the whole thread, because this is a keyset ordering and not a score-ranked
retrieval.

The bound lives in `store.thread`, not in the HTTP handler, so every seam gets it: the
`MailboxService` RPC `thread()` returns a `Page` too, matching its `list` and `search`
siblings. `thread` was the one read on that entrypoint that returned an unbounded array,
which is exactly why it was the one that could return a whole conversation in a single call.

**SURVEYING A THREAD WITHOUT BODIES: there is no `fields=` on `GET /api/threads/{id}` (#705).**
`fields` (#646) is a projection over the SUMMARY row, and a thread read returns the full
message, so declaring it there would make one parameter mean two things. It was declined
rather than built, because no caller has asked. The nearest substitute is
`GET /api/messages?thread=<id>&mailbox=all&fields=...`, and it is NOT the same read. A caller
that swaps one for the other must know four differences:

1. **Mailbox.** The list route defaults to `mailbox` unset, which keeps only rows with no
   mailbox placement, so archived, trashed and junked members of the thread are dropped.
   `mailbox=all` removes that filter. `GET /api/threads/{id}` has no mailbox filter at all.
   This difference is NOT announced in the response.
2. **Order.** The list route is newest first; the thread route is oldest first. Also not
   announced, and cursors are not interchangeable between the two.
3. **Scope.** The list route reads under the single bound member. The thread route reads under
   the member PLUS every role queue it belongs to (#425). So for the same caller, the list
   survey can return FEWER rows than the thread. Each route carries `identityScope` (#717), which
   states the scope THAT route was answered under. Nothing in either response says the two
   routes would disagree with each other about this thread, so a caller will not notice the
   shortfall from the field alone; the non-equivalence is documented here and nowhere else.
   The shortfall is only PARTLY closable, and never completely. A bound member reaches a role
   queue on the list route with `to=<role address>`, accepted only when that address is a queue
   the member belongs to (#425). It is bounded three ways, and a caller who learns only the
   first half will wrongly think it reproduces the thread route's reach. (a) ONE role per call,
   so rebuilding the thread row set is one member call plus one call per role plus a union,
   against the thread route's single read. (b) The inbox lens only: a role view is refused with
   `E_VALIDATION_ERROR` if it names `direction=` or a non-inbox `lens`. (c) No `mailbox=` at
   all, `mailbox=all` included: a role queue has no durable folders. Because the member path
   needs `mailbox=all` to see archived, trashed and junked members and the role path refuses it,
   those rows are not reachable through a role view in any number of calls. For a caller with
   role queues and any such mail in the thread, the list route cannot reproduce the thread row
   set at all. On the role-queue path the substitute is strictly less capable than on the
   member path.
4. **Payload.** List rows are summary rows: no `bodyText` or `bodyHtml`, with `hasHtml` and
   `attachmentCount` in their place. That is why it serves a survey at all.

If a caller needs the thread route's reach with summary rows, that is option 1 or 2 of #705
and is a contract change, not a documentation one.

**HOW MANY ROWS MATCH: `countOnly` (#648).** The fifth axis, and the only one that changes
what the response IS rather than what it contains. `countOnly=1` on `/api/messages` answers
`{ok, identityScope, total}`: no `items`, no `cursor`.

Why it exists: "how many messages match this" was otherwise answerable only by paging the
whole result and counting, which for any window worth asking about is the payload problem
that made #631 unanswerable. It is also the cheapest way for a caller to decide whether to
spend a real query, and the only way to tell "nothing matches" apart from "the page was
truncated".

Three properties are load-bearing.

1. The total is computed from the SAME predicate the rows are, so it is always a number the
   caller could reach by paging the same query. `store.listPredicate` is shared by
   `store.list` and `store.countList`; there is no second set of filters that could disagree.
   This is the discipline `store.folders` already uses for its counts.
2. It runs under the SAME access scope. A count that ignored scope would be a disclosure
   channel: it would tell an identity-scoped caller how much mail exists OUTSIDE its slice,
   which is a fact no read of that slice can reveal. The count is taken after the viewer and
   role scoping are applied to the query object, not before.
3. It is REFUSED alongside `limit`, `cursor` and `fields`, with a message naming the clash.
   All three describe rows a count does not return, so accepting one and ignoring it is the
   accepted-and-ignored defect this cluster is about: `countOnly=1&limit=10` could
   reasonably be read as a count capped at ten. `countOnly=0` and `countOnly=false` are an
   ordinary read, byte for byte, and a value outside `0|1|true|false` is a 400.

`identityScope` is reported on a count for the same reason it is reported on a page: a bare
`0` means a different thing under a member scope than under an estate one.

The name and the shape mirror `POST /api/admin/reproject`'s own `countOnly` (#520), which
returns `{total, atCurrent, notCurrent}` with no paging, rather than introducing a second
vocabulary for the same idea.

**WHICH ROWS a date window RETURNS: `after` / `before` (#354, #647).** The fourth axis, and
the last of the four a read can vary independently: `to=` / the session identity select whose
rows, `seenFor=` whose read state is rendered, `fields=` which keys come back, and
`after=` / `before=` which window. **Both ends are INCLUSIVE.**

Accepted on `/api/messages` since #647; before that only `/api/search` had them, so the one
date-capable path was the relevance-ranked one. That mattered more than a missing convenience:
a ranked, floored search cannot prove a message is ABSENT (#631, #632 F3), so "was anything
delivered in this window" had no exhaustive answer. It has one now, and #632 F1's correction
stands: `mailbox_list` never silently ignored date filters, it never accepted them.

A value is an ISO-8601 **bare date** (`2026-01-31`) or a **full timestamp**
(`2026-01-31T12:00:00Z`, offsets allowed). A bare `after` means from `00:00:00.000` that day;
a bare `before` means through `23:59:59.999` that day, so `after=2026-01-01&before=2026-01-31`
is the whole of that January. Anything else is `E_VALIDATION_ERROR`, including an empty value
and an impossible calendar day.

**Three boundary defects lived here before #647, and all three were MEASURED on the real
engine, not reasoned about.** They are recorded because each one passed the route-params bar
(refused-when-bogus or changes-the-answer) while answering wrongly, which is the failure shape
this contract keeps running into:

1. **`before` was documented inclusive since #354 and was not**, for a bare date.
   `before=2026-01-31` dropped every message ON the 31st, because
   `"2026-01-31T12:00:00.000Z" > "2026-01-31"` as a string. A caller asking for January
   silently lost its last day. `webmail/index.html` compensated for this in the CLIENT
   (appending `T23:59:59.999Z`), which means the webmail was correct and **every other door
   was wrong about the same documented parameter** -- one definition, two behaviours, decided
   by which door you came through. That compensation now lives on the Worker, once, and the
   webmail sends the bare date like everyone else.
2. **A bogus value was accepted and silently applied, failing in opposite directions at the
   two ends.** `before=yesterday` returned EVERY row (the predicate vanished, since
   `"yesterday"` sorts above any ISO string) while `after=yesterday` returned ZERO, both
   `200 OK`. The zero case is the serious one: #631 was Conrad unable to distinguish "never
   ingested" from "not retrieved", and this manufactured that exact ambiguity out of a typo.
3. **A full timestamp mis-compared when its form differed from the stored one.**
   `after=2026-06-01T00:00:00Z` EXCLUDED a message stored at `2026-06-01T00:00:00.000Z`,
   because `"Z" > "."` lexically. An inclusive bound that excludes the instant it names.

The single root cause of all three is comparing a caller's string against a column whose
format the caller cannot see. So there is one rule: **validate the shape AND the calendar,
canonicalize to the exact form the column stores (`Date.toISOString()`), and only then let SQL
compare strings.** `parseDateBound` in `inbound/src/api.ts` is that rule, shared by both
routes; `pushDateRange` in `inbound/src/store.ts` is the single predicate, shared by `list()`
and every search mode. The calendar check is a round trip through `Date.UTC`, deliberately
**not** `Date.parse`: measured, `Date.parse("2026-02-30T00:00:00.000Z")` does not return `NaN`,
it rolls over to March 2, while `new Date("2026-02-30")` does reject. A validator resting on
that difference would accept an impossible day and answer for a different one.

The IMAP door does not push these down: Twisted answers `SINCE`/`BEFORE` over the summaries
already loaded for the selected folder, which is why `messages-list` joins `search` in that
door's `NOT_PUSHED_DOWN` ledger rather than being wired.

**Role queues (#404, opt-in, per_account only).** A role address belongs to a FUNCTION,
so under per-account scoping it is nobody viewer address and its mail is delivered,
stored, searchable and visible in NO view. Ruling (2026-07-25): role mail gets its OWN
folder per role address, never merged into a personal INBOX. Membership is ONE map on
the Worker, `POSTERN_VIEWER_ROLES` (`role=member+member`, full addresses both sides),
which makes a viewer resolve to a SET of addresses: V plus every role V is a member of.
The IMAP door READS that map (`GET /api/imap/roles`, #438) rather than configuring its
own copy. `POSTERN_IMAP_VIEWER_MAP` stays 1:1 and membership is keyed on the RESOLVED
address, so the two compose by construction (login -> V, then roles(V)).

- **Folder shape:** each role publishes as `Roles/<local part>` under a `\Noselect`
  `Roles` parent, in the existing personal namespace (delimiter `/`). Role folder names
  are new, so introducing them needs no UIDVALIDITY bump; repointing an existing name at
  a different address does.
- **Predicate:** `to=<role address>` with `lens=inbox` -- the same named
  viewer-relative view INBOX uses, applied to the role. It sends the LENS, never
  `direction=inbound`: since #403 `direction` is the stored wire fact, so filtering
  on it would drop same-domain sends delivered to the queue, and a reply sent AS the
  role stays out of the view (`from = R`). INBOX keeps `to=V`, so the personal and
  queue views never merge.
- **Read state stays per MEMBER, not per queue:** a role read passes `seenFor=V` (the
  projection key defined above) and a `\Seen` STORE writes `for=V`. Without it the
  queue view would render `messages.seen`, i.e. QUEUE state, making "Ada read it"
  indistinguishable from "the queue is handled" -- a shared-queue workflow this
  contract does NOT model yet. The door reads with a static, estate-scoped service
  token, which is the caller class allowed to name an address other than itself.
- **Write posture:** read plus `\Seen` only. APPEND, COPY/MOVE, EXPUNGE, `\Flagged`
  and `\Answered` on a role folder are refused (tagged NO): each would write
  estate-wide state on behalf of every other member of the queue.
- **Fail-closed:** a malformed, duplicated, self-referential or name-colliding role map
  is refused ENTIRE by the Worker parser, so every consumer sees an EMPTY map and no
  queue at all; the door inherits that refusal instead of re-deriving it, and refuses
  on its own only what the Worker cannot own (a response shape it will not build
  folders from, or two roles colliding on one folder name), again whole-map. A door
  that cannot READ the map (unreachable Worker, wrong token, a Worker older than #438)
  serves no queue and logs it; an expired cached map is dropped, never reused, so the
  cache TTL bounds revocation. A login with no derivable V serves nothing, roles
  included. A non-member never sees the folder and cannot SELECT it.
- **Interaction with 10.2b:** `FILE_ALSO_UNDER` adds an owner to the DELIVERED SET at
  ingest, so a deployment running both shows role mail in the owner INBOX as well as the
  role folder. Once a role has a folder, drop it from `FILE_ALSO_UNDER`.
- **Webmail (#425)** reaches the same queues, so the two human doors cannot disagree
  about what one person may see. `POSTERN_VIEWER_ROLES` is read at the SESSION layer
  here and, since #438, is the SINGLE source: the door reads the same parsed map over
  the imap-scoped seam instead of mirroring it in a var of its own. One map, one
  refusal set, one deploy artifact; the retired door var is a startup refusal, never
  ignored.
  - **Membership answer:** `GET /api/folders` under a bound session appends one entry per
    role that identity is a member of -- `{ id: "role:<address>", label: <local part>,
    role: <address>, count, unread }` -- after the fixed personal set. Enumeration is
    session-only (a static token is estate-scoped already and reads the queue directly).
    The response is a projection for the rail, NEVER the authorization: every role read
    is checked again at its own route against the same map.
  - **Read:** a session read naming `to=R`, where R is a role that session is a member
    of, swaps the account boundary for the role ARRIVAL view (`to=R` + `lens=inbox`) with
    `seenFor=V` derived SERVER-side, which is byte for byte the call the door makes. Any
    OTHER `to=` value keeps its existing behavior untouched (see #422), so a non-member
    gets the same answer for a role address as for any address: the refusal is never an
    existence oracle. A role read that also names `lens=sent`, a `direction=`, or a
    durable `mailbox=` is `E_VALIDATION_ERROR` -- a queue has one view, not a folder set.
  - **Single message, attachment and thread** reads resolve against the SET (V plus its
    roles); `search` takes the same swap. The WRITE paths (delete, flags, move) stay on V
    alone, so a queue message is simply not accessible to them and is skipped -- the same
    read-plus-`\Seen` posture the door enforces with a tagged NO.
  - **Seen:** a webmail mark-read writes `for=V` (#410) and never touches `messages.seen`
    for a queue message, so one member reading is never the queue being handled.
  - **You answer the queue as YOURSELF.** Reply and forward from a role view send under
    the session identity, not the role address; sending AS a role address is a send-
    identity question this contract does not model. The page states this in the view.
  - **Fail-closed:** an unset or UNPARSEABLE map serves no queue at all -- one bad entry
    drops the WHOLE map (a half-applied membership map is indistinguishable from "that
    person is not on the queue"), logged once naming the offending entry. Contrast
    `FILE_ALSO_UNDER` (10.2b), which skips per entry because it sits on the DELIVERY
    path where refusing costs mail; this is a READ path, where refusing costs access.
  - **Operator:** `GET /api/roles` (`both` scope) prints the parsed map, which is how a
    membership question is answered without shelling into a container. `GET
    /api/imap/roles` is the same projection at `imap` scope: the door credential reads
    membership, and only membership, without holding the admin token the operator
    route demands. Deploy ordering is unchanged and now enforced by the read itself:
    Worker first, then the door.

`/api/folders` unread counts (#352) MUST use effective seen when they land.
