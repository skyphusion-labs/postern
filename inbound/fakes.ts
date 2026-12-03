// Shared in-memory test doubles for the storage + send bindings. The D1 fake
// keeps real rows and supports the prepare/bind/run/first/all surface the store
// uses (including INSERT OR IGNORE dedup, thread-id SELECTs, attachment + thread
// reads), so threading and store-back can be asserted against actual state, not
// a recording of calls.

interface Row {
  id: number;
  message_id: string;
  from_addr: string;
  to_addr: string;
  subject: string;
  date: string;
  in_reply_to: string | null;
  body_text: string;
  body_html: string | null;
  spf: string;
  dkim: string;
  dmarc: string;
  trusted: number;
  received_at: string;
  seen: number;
  direction: string;
  thread_id: string | null;
  delivered_to: string | null;
  cc_addr: string | null;
  bcc_addr: string | null;
  sender_addr: string | null;
  reply_to_addr: string | null;
  wire_size: number | null;
  projected_size: number | null;
  projection_version: number | null;
  flagged: number;
  answered: number;
  mailbox: string | null;
  trashed_at: string | null;
  claimed_id?: string | null;
  imported_by?: string | null;
}

interface AttRow {
  id: number;
  message_id: string;
  filename: string | null;
  mime: string | null;
  size: number;
  r2_key: string;
  created_at: string;
}

interface LedgerRow {
  vector_id: string;
  message_id: string;
  chunk: number;
  indexed_at: string;
}

// #350 per-recipient read overrides (message_seen_by): sparse, keyed by
// (message_id, recipient); absent = fall back to the row-level messages.seen.
interface SeenByRow {
  message_id: string;
  recipient: string;
  seen: number;
}

interface DraftRow {
  id: string;
  identity: string;
  to_addr: string | null;
  cc_addr: string | null;
  bcc_addr: string | null;
  subject: string | null;
  body_text: string | null;
  body_html: string | null;
  in_reply_to: string | null;
  thread_id: string | null;
  compose_mode: string;
  source_message_id: string | null;
  uid: number;
  created_at: string;
  updated_at: string;
}

interface DraftAttachmentRow {
  id: string;
  draft_id: string;
  identity: string;
  filename: string | null;
  mime: string | null;
  size: number;
  r2_key: string;
  created_at: string;
}

interface PlacementRow {
  message_id: string;
  folder: string;
  folder_uid: number;
  added_at: string;
}

export interface FakeEnvResult {
  env: Env;
  ctx: ExecutionContext;
  settle: () => Promise<void>;
  rows: Row[];
  atts: AttRow[];
  r2: { key: string; bytes: ArrayBuffer }[];
  vectors: unknown[];
  vectorLedger: LedgerRow[];
  messageSeenBy: SeenByRow[];
  sent: SentMessage[];
}

interface SentMessage {
  to: string | string[];
  from: unknown;
  subject: string;
  html?: string;
  text?: string;
  cc?: string | string[];
  bcc?: string | string[];
  replyTo?: unknown;
  headers?: Record<string, string>;
  // #70: attachments the binding receives (content already decoded to bytes by
  // the transport). disposition is "attachment" for v1.
  attachments?: {
    filename: string;
    type: string;
    disposition: string;
    content: ArrayBuffer | ArrayBufferView;
  }[];
}

/** What SQLite would match for a `LIKE ? ESCAPE '\\'` pattern, as a plain substring.
 *
 *  The store escapes every LIKE pattern it binds (store.escapeLikeMeta), so a fake that
 *  compared the RAW bind would look for the escape characters literally and match
 *  nothing. Unwrap the leading/trailing wildcards, then undo the escapes in the reverse
 *  order they were applied. Refs GHSA-pjv6-4xmx-29cw. */
function likeNeedle(pattern: string): string {
  return pattern
    .replace(/^%/, "")
    .replace(/%$/, "")
    .replace(/\\%/g, "%")
    .replace(/\\_/g, "_")
    .replace(/\\\\/g, "\\")
    .toLowerCase();
}

export function makeFakeEnv(overrides: Partial<Record<string, unknown>> = {}): FakeEnvResult {
  const rows: Row[] = [];
  const atts: AttRow[] = [];
  const r2: { key: string; bytes: ArrayBuffer }[] = [];
  const vectors: unknown[] = [];
  const vectorLedger: LedgerRow[] = [];
  const messageSeenBy: SeenByRow[] = [];
  const sent: SentMessage[] = [];
  const drafts: DraftRow[] = [];
  const draftAttachments: DraftAttachmentRow[] = [];
  const placements: PlacementRow[] = [];
  const counters = new Map<string, { next_uid: number; uidvalidity: number }>();
  // #350 effective seen: a viewer's per-recipient override wins over messages.seen;
  // no override (or no viewer) = the row-level flag.
  const effSeen = (r: Row, viewer: string | null): number => {
    if (viewer) {
      const o = messageSeenBy.find((x) => x.message_id === r.message_id && x.recipient === viewer);
      if (o) return o.seen;
    }
    return r.seen;
  };
  let seq = 1;
  let attSeq = 1;
  // #986 send_records, just enough SQL for src/sendrecord.ts. The real engine (realdb.ts)
  // proves the statements themselves in send-record.test.ts; this only lets the suites that
  // drive send() through the fake keep sending.
  type SendRecordRow = Record<string, unknown> & { id: string; owner: string; key_hash: string | null; cred: string };
  const sendRecords: SendRecordRow[] = [];

  function makeStmt(sql: string) {
    let bound: unknown[] = [];
    return {
      bind(...args: unknown[]) {
        bound = args;
        return this;
      },
      async run() {
        if (/DELETE FROM send_records/i.test(sql)) {
          for (let i = sendRecords.length - 1; i >= 0; i--) if (String(sendRecords[i].created_at) < String(bound[0])) sendRecords.splice(i, 1);
          return { meta: { changes: 0 } };
        }
        if (/UPDATE send_records/i.test(sql)) {
          const id = String(bound[bound.length - 1]);
          const row = sendRecords.find((r) => r.id === id);
          if (!row) return { meta: { changes: 0 } };
          if (/SET state = 'accepted'/i.test(sql)) Object.assign(row, { state: "accepted", provider_message_id: bound[0] ?? null, updated_at: bound[1] });
          else if (/SET stored = 1/i.test(sql)) Object.assign(row, { stored: 1, thread_id: bound[0], updated_at: bound[1] });
          else if (/SET state = \?/i.test(sql)) { if (row.state === "pending") Object.assign(row, { state: bound[0], error_code: bound[1], updated_at: bound[2] }); }
          else if (/SET state = 'unknown'/i.test(sql)) { if (row.state === "pending") Object.assign(row, { state: "unknown", error_code: "E_SEND_STALE", updated_at: bound[0] }); }
          return { meta: { changes: 1 } };
        }
        if (/INSERT OR IGNORE INTO messages/i.test(sql)) {
          const [
            message_id, from_addr, to_addr, subject, date, in_reply_to, body_text, body_html,
            spf, dkim, dmarc, trusted, received_at, direction, thread_id,
          ] = bound as [string, string, string, string, string, string | null, string, string | null, string, string, string, number, string, string, string];
          if (rows.some((r) => r.message_id === message_id)) {
            return { meta: { changes: 0 } };
          }
          rows.push({
            id: seq++, message_id, from_addr, to_addr, subject, date, in_reply_to,
            body_text, body_html, spf, dkim, dmarc, trusted, received_at, seen: 1, direction, thread_id,
            flagged: 0, answered: 0, mailbox: null, trashed_at: null,
          } as Row);
          return { meta: { changes: 1 } };
        }
        // The delivered_to APPEND for every address after the envelope recipient
        // (role-address filing). Mirrors the production statement including its
        // delimiter-safe idempotence guard. A fake that silently ignored this
        // statement would let an order-dependent bug pass green, which is exactly
        // how the first version of that feature shipped.
        if (/UPDATE messages\s+SET delivered_to = COALESCE/i.test(sql)) {
          const extra = String(bound[0]);
          const id = String(bound[1]);
          const row = rows.find((r) => r.message_id === id);
          if (!row) return { meta: { changes: 0 } };
          const cur = row.delivered_to ?? `,${row.to_addr},`;
          if (cur.toLowerCase().includes(likeNeedle(String(bound[2])))) return { meta: { changes: 0 } };
          // The same same-message condition the production statement carries, since this
          // append is keyed on message_id alone. Binds: extra(0), id(1), membership
          // pattern(2), from(3), subject(4), body_text(5). Refs GHSA-pjv6-4xmx-29cw.
          if (
            (row.from_addr ?? "") !== String(bound[3]) ||
            (row.subject ?? "") !== String(bound[4]) ||
            (row.body_text ?? "") !== String(bound[5])
          ) {
            return { meta: { changes: 0 } };
          }
          row.delivered_to = `${cur}${extra},`;
          return { meta: { changes: 1 } };
        }
        if (/INSERT INTO attachments/i.test(sql)) {
          const [message_id, filename, mime, size, r2_key, created_at] = bound as [string, string | null, string | null, number, string, string];
          atts.push({ id: attSeq++, message_id, filename, mime, size, r2_key, created_at });
          return { meta: { changes: 1 } };
        }
        if (/DELETE FROM vector_ledger WHERE message_id/i.test(sql)) {
          const message_id = String(bound[0]);
          let changes = 0;
          for (let i = vectorLedger.length - 1; i >= 0; i--) {
            if (vectorLedger[i].message_id === message_id) {
              vectorLedger.splice(i, 1);
              changes++;
            }
          }
          return { meta: { changes } };
        }
        if (/INSERT INTO vector_ledger/i.test(sql)) {
          const [vector_id, message_id, chunk] = bound as [string, string, number];
          vectorLedger.push({
            vector_id,
            message_id,
            chunk,
            indexed_at: new Date().toISOString(),
          });
          return { meta: { changes: 1 } };
        }
        if (/DELETE FROM attachments WHERE message_id/i.test(sql)) {
          const message_id = String(bound[0]);
          let changes = 0;
          for (let i = atts.length - 1; i >= 0; i--) {
            if (atts[i].message_id === message_id) {
              atts.splice(i, 1);
              changes++;
            }
          }
          return { meta: { changes } };
        }
        if (/DELETE FROM messages WHERE message_id/i.test(sql)) {
          const message_id = String(bound[0]);
          let changes = 0;
          for (let i = rows.length - 1; i >= 0; i--) {
            if (rows[i].message_id === message_id) {
              rows.splice(i, 1);
              changes++;
            }
          }
          return { meta: { changes } };
        }
        // #350: seed (VALUES (?, ?, 0) ON CONFLICT DO NOTHING) or scoped upsert
        // (VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET seen = excluded.seen).
        if (/INSERT INTO message_seen_by/i.test(sql)) {
          const message_id = String(bound[0]);
          const recipient = String(bound[1]);
          const existing = messageSeenBy.find((x) => x.message_id === message_id && x.recipient === recipient);
          if (/DO NOTHING/i.test(sql)) {
            if (!existing) messageSeenBy.push({ message_id, recipient, seen: 0 });
          } else {
            const val = Number(bound[2]);
            if (existing) existing.seen = val;
            else messageSeenBy.push({ message_id, recipient, seen: val });
          }
          return { meta: { changes: 1 } };
        }
        // #350 legacy realign: UPDATE message_seen_by SET seen = ? WHERE message_id IN (...).
        if (/UPDATE message_seen_by SET seen/i.test(sql)) {
          const value = Number(bound[0]);
          const ids = bound.slice(1).map((b) => String(b));
          let changes = 0;
          for (const x of messageSeenBy) {
            if (ids.includes(x.message_id)) {
              x.seen = value;
              changes++;
            }
          }
          return { meta: { changes } };
        }
        if (/DELETE FROM message_seen_by WHERE message_id/i.test(sql)) {
          const message_id = String(bound[0]);
          let changes = 0;
          for (let i = messageSeenBy.length - 1; i >= 0; i--) {
            if (messageSeenBy[i].message_id === message_id) {
              messageSeenBy.splice(i, 1);
              changes++;
            }
          }
          return { meta: { changes } };
        }
        if (/INSERT OR IGNORE INTO mailbox_uid_counter/i.test(sql)) {
          const folder = String(bound[0]);
          if (!counters.has(folder)) counters.set(folder, { next_uid: 1, uidvalidity: Number(bound[1]) });
          return { meta: { changes: 1 } };
        }
        if (/UPDATE messages SET mailbox = \?, trashed_at = \?/i.test(sql)) {
          const row = rows.find((r) => r.message_id === String(bound[2]));
          if (!row) return { meta: { changes: 0 } };
          row.mailbox = bound[0] === null ? null : String(bound[0]);
          row.trashed_at = bound[1] === null ? null : String(bound[1]);
          return { meta: { changes: 1 } };
        }
        if (/UPDATE messages SET projected_size = \?, projection_version = \?/i.test(sql)) {
          const row = rows.find((r) => r.message_id === String(bound[2]));
          if (!row) return { meta: { changes: 0 } };
          row.projected_size = bound[0] === null ? null : Number(bound[0]);
          row.projection_version = bound[1] === null ? null : Number(bound[1]);
          return { meta: { changes: 1 } };
        }
        if (/DELETE FROM mailbox_placement WHERE message_id/i.test(sql)) {
          const id = String(bound[0]);
          let changes = 0;
          for (let i = placements.length - 1; i >= 0; i--) {
            if (placements[i].message_id === id) {
              placements.splice(i, 1);
              changes++;
            }
          }
          return { meta: { changes } };
        }
        if (/INSERT INTO mailbox_placement/i.test(sql)) {
          placements.push({
            message_id: String(bound[0]), folder: String(bound[1]),
            folder_uid: Number(bound[2]), added_at: String(bound[3]),
          });
          return { meta: { changes: 1 } };
        }
        if (/INSERT INTO drafts/i.test(sql)) {
          const [id, identity, to_addr, cc_addr, bcc_addr, subject, body_text, body_html,
            in_reply_to, thread_id, compose_mode, source_message_id, uid, created_at, updated_at] = bound;
          // Mirror D1 PRIMARY KEY (id): reject duplicate inserts so IDOR tests
          // cannot pass only because the fake silently dual-owns a draft id.
          if (drafts.some((d) => d.id === String(id))) {
            throw new Error("UNIQUE constraint failed: drafts.id");
          }
          drafts.push({
            id: String(id), identity: String(identity), to_addr: to_addr as string | null,
            cc_addr: cc_addr as string | null, bcc_addr: bcc_addr as string | null,
            subject: subject as string | null, body_text: body_text as string | null,
            body_html: body_html as string | null, in_reply_to: in_reply_to as string | null,
            thread_id: thread_id as string | null, compose_mode: String(compose_mode),
            source_message_id: source_message_id as string | null, uid: Number(uid),
            created_at: String(created_at), updated_at: String(updated_at),
          });
          return { meta: { changes: 1 } };
        }
        if (/UPDATE drafts SET/i.test(sql)) {
          const row = drafts.find((d) => d.id === String(bound[12]) && d.identity === String(bound[13]));
          if (!row) return { meta: { changes: 0 } };
          [row.to_addr, row.cc_addr, row.bcc_addr, row.subject, row.body_text, row.body_html,
            row.in_reply_to, row.thread_id] = bound.slice(0, 8) as (string | null)[];
          row.compose_mode = String(bound[8]);
          row.source_message_id = bound[9] as string | null;
          row.uid = Number(bound[10]);
          row.updated_at = String(bound[11]);
          return { meta: { changes: 1 } };
        }
        if (/INSERT INTO draft_attachments/i.test(sql)) {
          const [id, draft_id, identity, filename, mime, size, r2_key, created_at] = bound;
          draftAttachments.push({
            id: String(id), draft_id: String(draft_id), identity: String(identity),
            filename: filename as string | null, mime: mime as string | null,
            size: Number(size), r2_key: String(r2_key), created_at: String(created_at),
          });
          return { meta: { changes: 1 } };
        }
        if (/DELETE FROM draft_attachments WHERE id/i.test(sql)) {
          const index = draftAttachments.findIndex((a) =>
            a.id === String(bound[0]) && a.draft_id === String(bound[1]) && a.identity === String(bound[2]));
          if (index < 0) return { meta: { changes: 0 } };
          draftAttachments.splice(index, 1);
          return { meta: { changes: 1 } };
        }
        if (/DELETE FROM draft_attachments WHERE draft_id/i.test(sql)) {
          let changes = 0;
          for (let i = draftAttachments.length - 1; i >= 0; i--) {
            if (draftAttachments[i].draft_id === String(bound[0]) &&
                draftAttachments[i].identity === String(bound[1])) {
              draftAttachments.splice(i, 1);
              changes++;
            }
          }
          return { meta: { changes } };
        }
        if (/DELETE FROM drafts WHERE id/i.test(sql)) {
          const i = drafts.findIndex((d) => d.id === String(bound[0]) && d.identity === String(bound[1]));
          if (i < 0) return { meta: { changes: 0 } };
          drafts.splice(i, 1);
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 0 } };
      },
      async first<T>() {
        if (/INSERT INTO send_records/i.test(sql)) {
          const [id, cred, owner, key_hash, fingerprint, message_id, recipient_count, created_at, updated_at] = bound;
          if (key_hash !== null && sendRecords.some((r) => r.owner === owner && r.key_hash === key_hash)) return null as T | null;
          sendRecords.push({ id: String(id), cred: String(cred), owner: String(owner), key_hash: key_hash as string | null, fingerprint, message_id, state: "pending", attempts: 1, provider_message_id: null, thread_id: null, stored: 0, error_code: null, recipient_count, created_at, updated_at });
          return { id } as T;
        }
        if (/SELECT \* FROM send_records WHERE owner/i.test(sql)) {
          return (sendRecords.find((r) => r.owner === bound[0] && r.key_hash === bound[1]) ?? null) as T | null;
        }
        if (/SELECT \* FROM send_records WHERE id/i.test(sql)) {
          return (sendRecords.find((r) => r.id === bound[0] && r.cred === bound[1]) ?? null) as T | null;
        }
        if (/UPDATE send_records SET state = 'pending'/i.test(sql)) {
          const row = sendRecords.find((r) => r.id === bound[1] && r.state === "failed");
          if (!row) return null as T | null;
          Object.assign(row, { state: "pending", attempts: Number(row.attempts) + 1, error_code: null, updated_at: bound[0] });
          return { message_id: row.message_id, attempts: row.attempts } as T;
        }
        if (/UPDATE mailbox_uid_counter SET next_uid/i.test(sql)) {
          const row = counters.get(String(bound[0]));
          if (!row) return null as T | null;
          const uid = row.next_uid++;
          return { uid, uidvalidity: row.uidvalidity } as T;
        }
        if (/SELECT next_uid, uidvalidity FROM mailbox_uid_counter/i.test(sql)) {
          const row = counters.get(String(bound[0]));
          return (row ? { next_uid: row.next_uid, uidvalidity: row.uidvalidity } : null) as T | null;
        }
        // #507 reproject read-back: the sweep re-reads every row it writes, so the
        // fake must answer that read for real. A fake that returned null here would
        // make every swept row look FAILED, and a fake that echoed the write without
        // storing it would make a broken write look verified.
        if (/SELECT projected_size, projection_version FROM messages WHERE message_id/i.test(sql)) {
          const row = rows.find((r) => r.message_id === String(bound[0]));
          return (row
            ? { projected_size: row.projected_size, projection_version: row.projection_version }
            : null) as T | null;
        }
        if (/SELECT mailbox FROM messages WHERE message_id/i.test(sql)) {
          const row = rows.find((r) => r.message_id === String(bound[0]));
          return (row ? { mailbox: row.mailbox } : null) as T | null;
        }
        if (/FROM drafts WHERE id = \? AND identity = \?/i.test(sql)) {
          return (drafts.find((d) => d.id === String(bound[0]) && d.identity === String(bound[1])) ?? null) as T | null;
        }
        if (/SELECT identity FROM drafts WHERE id = \?/i.test(sql)) {
          const row = drafts.find((d) => d.id === String(bound[0]));
          return (row ? { identity: row.identity } : null) as T | null;
        }
        if (/SELECT COUNT\(\*\) AS count, COALESCE\(SUM\(size\)/i.test(sql)) {
          const matched = draftAttachments.filter((a) =>
            a.draft_id === String(bound[0]) && a.identity === String(bound[1]));
          return {
            count: matched.length,
            bytes: matched.reduce((sum, a) => sum + a.size, 0),
          } as T;
        }
        if (/SELECT r2_key FROM draft_attachments WHERE id/i.test(sql)) {
          const row = draftAttachments.find((a) =>
            a.id === String(bound[0]) && a.draft_id === String(bound[1]) && a.identity === String(bound[2]));
          return (row ? { r2_key: row.r2_key } : null) as T | null;
        }
        if (/SELECT message_id FROM messages WHERE message_id = \?/i.test(sql)) {
          const row = rows.find((r) => r.message_id === String(bound[0]));
          return (row ? { message_id: row.message_id } : null) as T | null;
        }
        if (/SELECT COUNT\(\*\) AS n FROM messages/i.test(sql)) {
          return { n: rows.length } as unknown as T;
        }
        // #520 projection census: total + at_current + not_current in one aggregate.
        if (
          /AS at_current/i.test(sql) &&
          /AS not_current/i.test(sql) &&
          /FROM messages/i.test(sql)
        ) {
          const ver = Number(bound[0]);
          let atCurrent = 0;
          let notCurrent = 0;
          for (const r of rows) {
            if (r.projection_version === ver) atCurrent++;
            else notCurrent++;
          }
          return {
            total: rows.length,
            at_current: atCurrent,
            not_current: notCurrent,
          } as unknown as T;
        }
        // Also the post-conflict read, which selects the content columns beside
        // thread_id so store.put can tell a true dedup from a reused Message-ID.
        if (/SELECT thread_id(, from_addr, subject, body_text)? FROM messages WHERE message_id/i.test(sql)) {
          const id = bound[0] as string;
          const row = rows.find((r) => r.message_id === id);
          return (row
            ? {
                thread_id: row.thread_id,
                from_addr: row.from_addr,
                subject: row.subject,
                body_text: row.body_text,
              }
            : null) as T | null;
        }
        if (/FROM messages WHERE message_id = \? LIMIT 1/i.test(sql)) {
          const id = bound[0] as string;
          const row = rows.find((r) => r.message_id === id);
          return (row ?? null) as T | null;
        }
        // getAttachment: i-th attachment row, ORDER BY id, LIMIT 1 OFFSET ?.
        if (/FROM attachments\s+WHERE message_id = \? ORDER BY id LIMIT 1 OFFSET/i.test(sql)) {
          const id = bound[0] as string;
          const offset = Number(bound[1]);
          const matched = atts.filter((a) => a.message_id === id).sort((a, b) => a.id - b.id);
          return ((matched[offset] ?? null) as unknown) as T | null;
        }
        return null as T | null;
      },
      async all<T>() {
        // #350 scoped setSeen existence check: SELECT message_id FROM messages WHERE
        // message_id IN (...). Distinct from summariesByIds (that uses the `m` alias).
        if (/SELECT message_id FROM messages WHERE message_id IN/i.test(sql)) {
          const ids = bound.map((b) => String(b));
          return {
            results: rows.filter((r) => ids.includes(r.message_id)).map((r) => ({ message_id: r.message_id })) as unknown as T[],
          };
        }
        // setSeen(): UPDATE messages SET seen = ? WHERE message_id IN (?, ...) RETURNING
        // message_id. Bind[0] is the new seen value, the rest are ids. RETURNING yields
        // one row per matched message row (mirrors the real query's count semantics).
        if (/UPDATE messages SET seen = \? WHERE message_id IN/i.test(sql)) {
          const value = Number(bound[0]);
          const ids = bound.slice(1).map((b) => String(b));
          const matched = rows.filter((r) => ids.includes(r.message_id));
          for (const r of matched) r.seen = value;
          return { results: matched.map((r) => ({ message_id: r.message_id })) as unknown as T[] };
        }
        if (/UPDATE messages SET .* WHERE message_id IN/i.test(sql) && /RETURNING message_id/i.test(sql)) {
          let i = 0;
          const flagged = /flagged = \?/i.test(sql) ? Number(bound[i++]) : undefined;
          const answered = /answered = \?/i.test(sql) ? Number(bound[i++]) : undefined;
          const idCount = (sql.match(/\?/g) ?? []).length - i;
          const ids = bound.slice(i, i + idCount).map(String);
          const matched = rows.filter((r) => ids.includes(r.message_id));
          for (const row of matched) {
            if (flagged !== undefined) row.flagged = flagged;
            if (answered !== undefined) row.answered = answered;
          }
          return { results: matched.map((r) => ({ message_id: r.message_id })) as unknown as T[] };
        }
        if (/FROM drafts WHERE identity = \?/i.test(sql)) {
          return {
            results: drafts.filter((d) => d.identity === String(bound[0]))
              .sort((a, b) => b.updated_at.localeCompare(a.updated_at)) as unknown as T[],
          };
        }
        if (/FROM draft_attachments/i.test(sql)) {
          const matched = draftAttachments.filter((a) =>
            a.draft_id === String(bound[0]) && a.identity === String(bound[1]))
            .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
          if (/SELECT r2_key FROM/i.test(sql)) {
            return { results: matched.map((a) => ({ r2_key: a.r2_key })) as unknown as T[] };
          }
          return { results: matched as unknown as T[] };
        }
        // M8 upsert (#178): INSERT ... ON CONFLICT(message_id) DO UPDATE ...
        // RETURNING thread_id, is_fresh. Faithful to store.put()'s single atomic
        // statement -- fresh insert (is_fresh=1), merge-append (is_fresh=0), or a
        // true-dedup no-op (recipient already a member -> WHERE false -> no row).
        // Bind order (#342): delivered_set(15), cc(16), bcc(17), sender(18),
        // reply_to(19), wire_size(20), projected_size(21), projection_version(22),
        // seen(23), claimed_id(24), imported_by(25), merge_rcpt(26), where-rcpt(27), is_fresh
        // cmp = delivered_set(last); the imported_by guard bind is the one before it.
        if (/INSERT INTO messages/i.test(sql) && /ON CONFLICT/i.test(sql)) {
          const b = bound as unknown[];
          const message_id = b[0] as string;
          const delivered_set = b[15] as string;
          const merge_rcpt = b[26] as string;
          const importedGuard = b[b.length - 2] as string;
          const existing = rows.find((r) => r.message_id === message_id);
          if (!existing) {
            rows.push({
              id: seq++,
              message_id,
              from_addr: b[1] as string,
              to_addr: b[2] as string,
              subject: b[3] as string,
              date: b[4] as string,
              in_reply_to: b[5] as string | null,
              body_text: b[6] as string,
              body_html: b[7] as string | null,
              spf: b[8] as string,
              dkim: b[9] as string,
              dmarc: b[10] as string,
              trusted: b[11] as number,
              received_at: b[12] as string,
              direction: b[13] as string,
              thread_id: b[14] as string | null,
              delivered_to: delivered_set,
              cc_addr: b[16] as string | null,
              bcc_addr: b[17] as string | null,
              sender_addr: b[18] as string | null,
              reply_to_addr: b[19] as string | null,
              wire_size: b[20] as number | null,
              projected_size: b[21] as number | null,
              projection_version: b[22] as number | null,
              seen: b[23] as number,
              flagged: 0,
              answered: 0,
              mailbox: null,
              trashed_at: null,
              claimed_id: b[24] as string | null,
              imported_by: b[25] as string | null,
            });
            return { results: [{ thread_id: b[14] as string | null, is_fresh: 1 }] as unknown as T[] };
          }
          // Conflict: SQLite LIKE is case-insensitive, so compare lower-cased.
          const current = existing.delivered_to ?? `,${existing.to_addr},`;
          if (current.toLowerCase().includes(`,${merge_rcpt.toLowerCase()},`)) {
            return { results: [] as unknown as T[] }; // already a member: no-op
          }
          // The production DO UPDATE WHERE also requires that the stored row holds the
          // SAME MESSAGE before appending a recipient to delivered_to. A fake that
          // merged regardless would report a delivered_to the store would never write,
          // and every suite built on this fake would inherit that answer. Refs
          // GHSA-pjv6-4xmx-29cw.
          if (
            (existing.from_addr ?? "") !== (b[1] as string) ||
            (existing.subject ?? "") !== (b[3] as string) ||
            (existing.body_text ?? "") !== (b[6] as string)
          ) {
            return { results: [] as unknown as T[] }; // different message: no merge
          }
          // The row must also be of the same origin: an imported row joins only its own importer's
          // import, and a delivered row is never joined by an import.
          if ((existing.imported_by ?? "") !== importedGuard) return { results: [] as unknown as T[] };
          existing.delivered_to = `${current}${merge_rcpt},`;
          const is_fresh = existing.delivered_to === delivered_set ? 1 : 0;
          return { results: [{ thread_id: existing.thread_id, is_fresh }] as unknown as T[] };
        }
        if (/FROM attachments WHERE message_id/i.test(sql)) {
          const id = bound[0] as string;
          if (/SELECT r2_key FROM attachments/i.test(sql)) {
            return {
              results: atts.filter((a) => a.message_id === id).map((a) => ({ r2_key: a.r2_key })) as unknown as T[],
            };
          }
          return { results: atts.filter((a) => a.message_id === id) as unknown as T[] };
        }
        if (/FROM vector_ledger WHERE message_id/i.test(sql)) {
          const message_id = String(bound[0]);
          return {
            results: vectorLedger
              .filter((r) => r.message_id === message_id)
              .sort((a, b) => a.chunk - b.chunk)
              .map((r) => ({ vector_id: r.vector_id })) as unknown as T[],
          };
        }
        if (/FROM vector_ledger/i.test(sql)) {
          let work = vectorLedger.slice().sort((a, b) => a.vector_id.localeCompare(b.vector_id));
          let i = 0;
          if (/vector_id > \?/i.test(sql)) {
            const after = String(bound[i++]);
            work = work.filter((r) => r.vector_id > after);
          }
          const limit = /LIMIT \?/i.test(sql) ? Number(bound[i++]) : work.length;
          return {
            results: work.slice(0, limit).map((r) => ({ vector_id: r.vector_id })) as unknown as T[],
          };
        }
        // reindex page (#116 ws4): SELECT ... body_text FROM messages [WHERE keyset]
        // ORDER BY date DESC, id DESC LIMIT ?. Walks the same keyset the live list
        // uses, returning the body so the backfill can re-embed without an N+1.
        if (/body_text\s+FROM messages/i.test(sql) && /ORDER BY date DESC, id DESC/i.test(sql)) {
          let i = 0;
          let work = rows.slice();
          if (/date < \?/i.test(sql)) {
            const d = String(bound[i++]);
            const d2 = String(bound[i++]);
            const cid = Number(bound[i++]);
            void d2;
            work = work.filter((r) => r.date < d || (r.date === d && r.id < cid));
          }
          const limit = Number(bound[i++]);
          work.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
          const limited = work.slice(0, limit);
          const results = limited.map((r) => ({
            id: r.id,
            message_id: r.message_id,
            direction: r.direction,
            from_addr: r.from_addr,
            to_addr: r.to_addr,
            subject: r.subject,
            date: r.date,
            body_text: r.body_text,
          }));
          return { results: results as unknown as T[] };
        }
        // #507 reproject page: SELECT id, message_id, date, projected_size,
        // projection_version FROM messages [WHERE keyset] ORDER BY date DESC, id DESC
        // LIMIT ?. Same keyset walk as the reindex page above, different columns.
        if (
          /projection_version\s+FROM messages/i.test(sql) &&
          /ORDER BY date DESC, id DESC/i.test(sql)
        ) {
          let i = 0;
          let work = rows.slice();
          if (/date < \?/i.test(sql)) {
            const d = String(bound[i++]);
            const d2 = String(bound[i++]);
            const cid = Number(bound[i++]);
            void d2;
            work = work.filter((r) => r.date < d || (r.date === d && r.id < cid));
          }
          const limit = Number(bound[i++]);
          work.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
          const results = work.slice(0, limit).map((r) => ({
            id: r.id,
            message_id: r.message_id,
            date: r.date,
            projected_size: r.projected_size,
            projection_version: r.projection_version,
          }));
          return { results: results as unknown as T[] };
        }
        // store.resolveThreadId: every thread candidate in one IN (...) query. Like SQL,
        // it returns the matching rows in no promised order; the store picks by
        // candidate order.
        if (/SELECT id, message_id, claimed_id, thread_id, trusted, imported_by FROM messages WHERE \(?message_id IN \(/i.test(sql)) {
          const skipImported = /imported_by IS NULL/i.test(sql);
          const ids = new Set(bound as string[]);
          const results = rows
            .filter((r) => ids.has(r.message_id) || (r.claimed_id != null && ids.has(r.claimed_id)))
            .filter((r) => !skipImported || r.imported_by == null)
            .reverse()
            .map((r) => ({ id: r.id, message_id: r.message_id, claimed_id: r.claimed_id ?? null, thread_id: r.thread_id, trusted: r.trusted, imported_by: r.imported_by ?? null }));
          return { results: results as unknown as T[] };
        }
        if (/FROM messages WHERE thread_id = \?/i.test(sql)) {
          const id = bound[0] as string;
          const matched = rows
            .filter((r) => r.thread_id === id)
            .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
          return { results: matched as unknown as T[] };
        }
        // #354 recent recipients: outbound rows for one bound From.
        // The LIMIT is the scan window (store.RECENT_RECIPIENT_SCAN). Read it from
        // the SQL so a changed cap is what this double applies, not a second 200.
        if (/SELECT to_addr, cc_addr, bcc_addr, date FROM messages/i.test(sql)) {
          const owner = String(bound[0]).toLowerCase();
          const scan = Number(/LIMIT\s+(\d+)/i.exec(sql)?.[1] ?? "200");
          const matched = rows
            .filter((r) => r.direction === "outbound" && r.from_addr.toLowerCase() === owner)
            .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id))
            .slice(0, scan)
            .map((r) => ({
              to_addr: r.to_addr,
              cc_addr: r.cc_addr,
              bcc_addr: r.bcc_addr,
              date: r.date,
            }));
          return { results: matched as unknown as T[] };
        }
        // summariesByIds(): FROM messages m WHERE m.message_id IN (?, ?, ...).
        // All binds are message ids; no ordering guarantee (caller re-orders).
        if (/FROM messages m WHERE m\.message_id IN \(/i.test(sql)) {
          let j = 0;
          let seenViewer: string | null = null;
          if (/COALESCE\(\(SELECT sb\.seen FROM message_seen_by/i.test(sql)) {
            seenViewer = String(bound[j++]).toLowerCase();
          }
          const ids = bound.slice(j).map((b) => String(b));
          const matched = rows.filter((r) => ids.includes(r.message_id));
          const results = matched.map((r) => ({
            id: r.id,
            message_id: r.message_id,
            direction: r.direction,
            thread_id: r.thread_id,
            from_addr: r.from_addr,
            to_addr: r.to_addr,
            subject: r.subject,
            date: r.date,
            in_reply_to: r.in_reply_to,
            trusted: r.trusted,
            received_at: r.received_at,
            seen: effSeen(r, seenViewer),
            delivered_to: r.delivered_to,
            cc_addr: r.cc_addr,
            bcc_addr: r.bcc_addr,
            sender_addr: r.sender_addr,
            reply_to_addr: r.reply_to_addr,
            wire_size: r.wire_size,
            projected_size: r.projected_size,
            projection_version: r.projection_version,
            has_html: r.body_html && String(r.body_html).trim() ? 1 : 0,
            attachment_count: atts.filter((a) => a.message_id === r.message_id).length,
            flagged: r.flagged,
            answered: r.answered,
            mailbox: r.mailbox,
            trashed_at: r.trashed_at,
            folder_uid: placements.find((p) => p.message_id === r.message_id && p.folder === r.mailbox)?.folder_uid ?? null,
          }));
          return { results: results as unknown as T[] };
        }
        // list() / search(): FROM messages m with optional WHERE fragments. We
        // walk the bound params in the SAME order store.ts appends them (fts, to,
        // from, thread, direction, cursor tuple, then limit+1) so the fake stays
        // a faithful interpreter of the two query shapes the store emits.
        if (/FROM messages m/i.test(sql)) {
          let i = 0;
          let work = rows.slice();
          // #350: the effective-seen subquery binds the viewer recipient FIRST (it
          // lives in the SELECT column list, ahead of every WHERE bind).
          let seenViewer: string | null = null;
          if (/COALESCE\(\(SELECT sb\.seen FROM message_seen_by/i.test(sql)) {
            seenViewer = String(bound[i++]).toLowerCase();
          }
          // substr search (#212): COALESCE(m.col,'') LIKE ? ESCAPE '\' OR ... .
          // Detect by the ESCAPE clause (the list from= filter is a bare LIKE ?,
          // never ESCAPE), pull the OR'd columns in order, consume one identical
          // pattern bind per column, then filter by case-insensitive substring
          // (LIKE folds ASCII case). Unescape the pattern to the raw needle.
          const likeCols = [...sql.matchAll(/COALESCE\(m\.(\w+),''\) LIKE \? ESCAPE/gi)].map((mm) => mm[1]);
          if (likeCols.length) {
            const pat = String(bound[i]);
            i += likeCols.length;
            const needle = pat
              .replace(/^%/, "")
              .replace(/%$/, "")
              .replace(/\\%/g, "%")
              .replace(/\\_/g, "_")
              .replace(/\\\\/g, "\\")
              .toLowerCase();
            work = work.filter((r) =>
              likeCols.some((c) => String((r as unknown as Record<string, unknown>)[c] ?? "").toLowerCase().includes(needle)),
            );
          }
          if (/messages_fts MATCH \?/i.test(sql)) {
            const expr = String(bound[i++]); // phrase OR expression: "a" OR "b"
            const terms = (expr.match(/"([^"]+)"/g) ?? []).map((t) => t.replace(/"/g, "").toLowerCase());
            work = work.filter((r) =>
              terms.some(
                (t) => r.subject.toLowerCase().includes(t) || r.body_text.toLowerCase().includes(t),
              ),
            );
          }
          // M8 (#178/#189): COALESCE(m.delivered_to, ',' || m.to_addr || ',') LIKE ?
          // ESCAPE. The bind is the delimited, ESCAPED pattern (store.membershipPattern),
          // so unwrap it to the ",addr," needle and match the delivered set, falling back
          // to a v1 row's to_addr. Delimiter-safe, and literal: a `_` in the address is a
          // `_`, not a wildcard.
          if (/COALESCE\(m\.delivered_to/i.test(sql)) {
            const needle = likeNeedle(String(bound[i++]));
            if (/OR lower\(m\.from_addr\) = \?/i.test(sql)) {
              const from = String(bound[i++]).toLowerCase();
              work = work.filter((r) =>
                (r.delivered_to ?? `,${r.to_addr},`).toLowerCase().includes(needle) ||
                r.from_addr.toLowerCase() === from,
              );
            } else {
              work = work.filter((r) => (r.delivered_to ?? `,${r.to_addr},`).toLowerCase().includes(needle));
            }
          }
          if (/lower\(m\.from_addr\) LIKE \?/i.test(sql)) {
            const v = likeNeedle(String(bound[i++]));
            work = work.filter((r) => r.from_addr.toLowerCase().includes(v));
          }
          if (/m\.thread_id = \?/i.test(sql)) {
            const v = String(bound[i++]);
            work = work.filter((r) => r.thread_id === v);
          }
          if (/m\.direction = 'inbound' OR/i.test(sql)) {
            // #350 viewer-relative INBOX: inbound OR (outbound AND from != viewer).
            const notFrom = String(bound[i++]).toLowerCase();
            work = work.filter(
              (r) => r.direction === "inbound" || (r.direction === "outbound" && r.from_addr.toLowerCase() !== notFrom),
            );
          } else if (/m\.direction = \?/i.test(sql)) {
            const v = String(bound[i++]);
            work = work.filter((r) => r.direction === v);
          } else if (/(?:WHERE|AND) lower\(m\.from_addr\) = \?/i.test(sql)) {
            const v = String(bound[i++]).toLowerCase();
            work = work.filter((r) => r.from_addr.toLowerCase() === v);
          }
          if (/m\.mailbox IS NULL/i.test(sql)) work = work.filter((r) => r.mailbox === null);
          else if (/m\.mailbox = \?/i.test(sql)) {
            const mailbox = String(bound[i++]);
            work = work.filter((r) => r.mailbox === mailbox);
          }
          // #354 search filters: date range, attachment presence, seen.
          if (/m\.date >= \?/i.test(sql)) {
            const after = String(bound[i++]);
            work = work.filter((r) => r.date >= after);
          }
          if (/m\.date <= \?/i.test(sql)) {
            const before = String(bound[i++]);
            work = work.filter((r) => r.date <= before);
          }
          if (/NOT EXISTS \(SELECT 1 FROM attachments/i.test(sql)) {
            work = work.filter((r) => !atts.some((a) => a.message_id === r.message_id));
          } else if (/EXISTS \(SELECT 1 FROM attachments/i.test(sql)) {
            work = work.filter((r) => atts.some((a) => a.message_id === r.message_id));
          }
          if (/\(m\.seen\) = 1/i.test(sql) || /\(COALESCE\(\(SELECT sb\.seen[\s\S]*?\)\) = 1/i.test(sql)) {
            work = work.filter((r) => effSeen(r, seenViewer) === 1);
          } else if (/\(m\.seen\) = 0/i.test(sql) || /\(COALESCE\(\(SELECT sb\.seen[\s\S]*?\)\) = 0/i.test(sql)) {
            work = work.filter((r) => effSeen(r, seenViewer) === 0);
          }
          if (/m\.date < \?/i.test(sql)) {
            const d = String(bound[i++]);
            const d2 = String(bound[i++]);
            const cid = Number(bound[i++]);
            void d2;
            work = work.filter((r) => r.date < d || (r.date === d && r.id < cid));
          }
          const limit = Number(bound[i++]);
          work.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
          const limited = work.slice(0, limit);
          const results = limited.map((r) => ({
            id: r.id,
            message_id: r.message_id,
            direction: r.direction,
            thread_id: r.thread_id,
            from_addr: r.from_addr,
            to_addr: r.to_addr,
            subject: r.subject,
            date: r.date,
            in_reply_to: r.in_reply_to,
            trusted: r.trusted,
            received_at: r.received_at,
            seen: effSeen(r, seenViewer),
            delivered_to: r.delivered_to,
            cc_addr: r.cc_addr,
            bcc_addr: r.bcc_addr,
            sender_addr: r.sender_addr,
            reply_to_addr: r.reply_to_addr,
            wire_size: r.wire_size,
            projected_size: r.projected_size,
            projection_version: r.projection_version,
            has_html: r.body_html && String(r.body_html).trim() ? 1 : 0,
            attachment_count: atts.filter((a) => a.message_id === r.message_id).length,
            flagged: r.flagged,
            answered: r.answered,
            mailbox: r.mailbox,
            trashed_at: r.trashed_at,
            folder_uid: placements.find((p) => p.message_id === r.message_id && p.folder === r.mailbox)?.folder_uid ?? null,
          }));
          return { results: results as unknown as T[] };
        }
        return { results: [] as T[] };
      },
    };
  }

  const env = {
    TRUSTED_SENDER_DOMAINS: "skyphusion.org,example.com",
    VECTORIZE_FOR: "",
    ALLOWED_FROM_DOMAIN: "skyphusion.org",
    DEFAULT_FROM: "noreply@skyphusion.org",
    DEFAULT_FROM_NAME: "Skyphusion",
    POSTERN_API_TOKEN: "test-token",
    DB: {
      prepare: (sql: string) => makeStmt(sql),
      batch: async (statements: Array<{ run: () => Promise<unknown> }>) => Promise.all(statements.map((s) => s.run())),
    },
    ATTACHMENTS: {
      async put(key: string, bytes: ArrayBuffer) {
        r2.push({ key, bytes });
      },
      async get(key: string) {
        const obj = r2.find((o) => o.key === key);
        if (!obj) return null;
        // Minimal R2ObjectBody shape: getAttachment only reads .body (a stream).
        return {
          body: new Response(obj.bytes).body,
          async arrayBuffer() {
            return obj.bytes;
          },
        };
      },
      async delete(key: string) {
        const i = r2.findIndex((o) => o.key === key);
        if (i >= 0) r2.splice(i, 1);
      },
    },
    VECTORIZE: {
      async upsert(v: unknown[]) {
        vectors.push(...v);
      },
      // Cosine-similarity nearest-neighbour over whatever upsert() stored, so
      // semantic-search tests rank by real vector closeness (paired with the
      // deterministic embedder in AI.run below).
      async query(vec: number[], opts?: { topK?: number }) {
        const topK = opts?.topK ?? 10;
        const scored = (vectors as { id: string; values: number[]; metadata?: unknown }[])
          .map((v) => ({ id: v.id, score: cosine(vec, v.values), metadata: v.metadata }))
          .sort((a, b) => b.score - a.score)
          .slice(0, topK);
        return { matches: scored };
      },
      // #134 reconcile: report the live vector total (legacy binding field name).
      async describe() {
        return { vectorsCount: vectors.length };
      },
      // #134 reconcile: fetch raw vectors (with values + metadata) by id, the only
      // way to confirm an expected id is present and to pull probe values for sampling.
      // Enforces the live Vectorize cap (max 20 ids/call, VECTOR_GET_ERROR 40007 above)
      // so the batching in store.getByIdsBatched is pinned by the test suite.
      async getByIds(ids: string[]) {
        if (ids.length > 20) throw new Error("too many ids in payload; max id count is 20");
        const want = new Set(ids);
        return (vectors as { id: string; values: number[]; metadata?: unknown }[]).filter((v) =>
          want.has(v.id),
        );
      },
      async deleteByIds(ids: string[]) {
        if (ids.length > 20) throw new Error("too many ids in payload; max id count is 20");
        const drop = new Set(ids);
        for (let i = vectors.length - 1; i >= 0; i--) {
          const v = vectors[i] as { id: string };
          if (drop.has(v.id)) vectors.splice(i, 1);
        }
      },
    },
    AI: {
      // Deterministic bag-of-words embedding over a tiny fixed vocabulary, so the
      // same words map to the same vector in both ingest and query -- enough for
      // tests to assert that semantically-overlapping text ranks higher.
      async run(_model: string, input: { text: string[] }) {
        return { data: input.text.map((t) => embedText(t)) };
      },
    },
    EMAIL: {
      async send(message: SentMessage) {
        sent.push(message);
        return { messageId: "provider-123" };
      },
    },
    ...overrides,
  } as unknown as Env;

  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
  } as unknown as ExecutionContext;

  return { env, ctx, settle: async () => { await Promise.all(pending); }, rows, atts, r2, vectors, vectorLedger, messageSeenBy, sent };
}


// --- Deterministic embedding helpers for the fakes (test-only) ---

const VOCAB = [
  "invoice", "payment", "money", "billing", "lunch", "tacos", "food",
  "deploy", "release", "green", "build", "meeting", "schedule", "calendar",
  "bug", "error", "crash", "fix", "render", "video", "gpu",
];

function embedText(text: string): number[] {
  const words = (text.toLowerCase().match(/[a-z]+/g) ?? []);
  const vec = new Array(VOCAB.length).fill(0) as number[];
  for (const w of words) {
    const i = VOCAB.indexOf(w);
    if (i >= 0) vec[i] += 1;
  }
  // Add a tiny constant so all-zero vectors still have a defined direction.
  for (let i = 0; i < vec.length; i++) vec[i] += 0.01;
  return vec;
}

function cosine(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
