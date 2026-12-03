// Durable send record (#986, epic #980 section 2; threat model TM-PN1203-ERNST S1-S7).
//
// A send is recorded BEFORE the provider is called, so a caller that never saw the response
// can ask what happened, and a retry with the same idempotency key reconciles to ONE row
// instead of a second send. The Cloudflare send_email binding takes no idempotency key
// (EmailSendResult is only { messageId }) and the relay keeps no record of what it sent, so
// the dedupe lives here, in D1.
//
// States:
//   pending   claimed, provider not answered yet
//   accepted  the provider took it. The Sent-copy save is a SEPARATE fact (`stored`)
//   failed    a refusal that is CERTAIN to have come before acceptance. Only this state can
//             be claimed again by a retry
//   unknown   anything else (timeout, network, internal error), or a `pending` row older
//             than PENDING_STALE_MS. The mail MAY have left. Never re-dispatched
//
// Nothing in this file dispatches. A replay of pending, accepted or unknown NEVER reaches
// the transport; only a `failed` row can be re-claimed, and the claim is one atomic UPDATE.
//
// The row holds no address, subject, body or raw error text (privacy invariant).

import { sha256Hex } from "./sendidentity";

/** How long a record, and so an idempotency key, lives. After this the same key is a new
 *  send. Above the 7-day floor so it outlives SMTP retry windows. Stated in CONTRACT. */
export const SEND_RECORD_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** A `pending` row older than this is read as `unknown`: the isolate that claimed it may
 *  have died mid-dispatch. */
export const PENDING_STALE_MS = 120_000;

export type SendState = "pending" | "accepted" | "failed" | "unknown";

export const KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** Problem with an idempotency key, or null when it is usable. The key itself is never echoed. */
export function keyProblem(key: unknown): string | null {
  if (key === undefined) return null;
  if (typeof key !== "string") return "idempotencyKey must be a string";
  if (!KEY_RE.test(key)) return "idempotencyKey must be 1-128 characters of A-Z a-z 0-9 . _ : -";
  return null;
}

/** The record as a caller sees it. */
export interface SendRecordView {
  sendId: string;
  state: SendState;
  messageId: string;
  providerMessageId: string | null;
  threadId: string | null;
  sentCopy: boolean;
  attempts: number;
  errorCode: string | null;
  recipientCount: number;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  cred: string;
  owner: string;
  fingerprint: string;
  message_id: string;
  state: SendState;
  attempts: number;
  provider_message_id: string | null;
  thread_id: string | null;
  stored: number;
  error_code: string | null;
  recipient_count: number;
  created_at: string;
  updated_at: string;
}

function isStale(row: Row, now: number): boolean {
  return row.state === "pending" && Date.parse(row.updated_at) < now - PENDING_STALE_MS;
}

function view(row: Row, now = Date.now()): SendRecordView {
  const stale = isStale(row, now);
  return {
    sendId: row.id,
    state: stale ? "unknown" : row.state,
    messageId: row.message_id,
    providerMessageId: row.provider_message_id,
    threadId: row.thread_id,
    sentCopy: row.stored === 1,
    attempts: row.attempts,
    errorCode: stale ? "E_SEND_STALE" : row.error_code,
    recipientCount: row.recipient_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type Claim =
  | { kind: "claimed"; id: string; messageId: string; attempts: number }
  | { kind: "replay"; record: SendRecordView }
  | { kind: "in_progress"; id: string }
  | { kind: "unknown"; id: string }
  | { kind: "mismatch" };

export interface ClaimInput {
  /** Who made the call: a credential string the API derives, or null when there is none
   *  (RPC entrypoints, a session with no principal). Null gets a UNIQUE owner per record,
   *  never a shared default, so such a caller can neither collide nor reconcile. */
  credential: string | null;
  fromEmail: string;
  key?: string;
  fingerprint: string;
  messageId: string;
  recipientCount: number;
}

const nowIso = () => new Date().toISOString();

/**
 * Claim a send. ONE atomic INSERT ... ON CONFLICT DO NOTHING RETURNING decides the winner;
 * there is no read-then-write. A failed write here throws, so the caller fails closed
 * BEFORE any dispatch.
 */
export async function claim(env: Env, input: ClaimInput): Promise<Claim> {
  try {
    await env.DB.prepare(`DELETE FROM send_records WHERE created_at < ?`)
      .bind(new Date(Date.now() - SEND_RECORD_TTL_MS).toISOString())
      .run();
  } catch {
    // Pruning is housekeeping; a failure must not fail a send.
  }
  const id = `snd_${crypto.randomUUID().replace(/-/g, "")}`;
  const cred = await sha256Hex(input.credential === null ? `anon|${id}` : input.credential);
  const owner = await sha256Hex(input.credential === null ? `anon|${id}` : `${cred}|${input.fromEmail.toLowerCase()}`);
  const keyHash = input.key === undefined ? null : await sha256Hex(`${owner}|${input.key}`);

  for (let attempt = 0; attempt < 3; attempt++) {
    const now = nowIso();
    const won = await env.DB.prepare(
      `INSERT INTO send_records
         (id, cred, owner, key_hash, fingerprint, message_id, state, attempts, stored,
          recipient_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', 1, 0, ?, ?, ?)
       ON CONFLICT DO NOTHING
       RETURNING id`,
    )
      .bind(id, cred, owner, keyHash, input.fingerprint, input.messageId, input.recipientCount, now, now)
      .first<{ id: string }>();
    if (won) return { kind: "claimed", id, messageId: input.messageId, attempts: 1 };
    if (keyHash === null) throw new Error("send record insert did not land");

    const row = await env.DB.prepare(`SELECT * FROM send_records WHERE owner = ? AND key_hash = ?`)
      .bind(owner, keyHash)
      .first<Row>();
    if (!row) continue; // pruned between the two statements: try the claim again
    if (row.fingerprint !== input.fingerprint) return { kind: "mismatch" };
    if (row.state === "accepted") return { kind: "replay", record: view(row) };
    if (row.state === "failed") {
      // Certain pre-acceptance refusal: ONE retry may take it back. changes()==1 decides.
      const re = await env.DB.prepare(
        `UPDATE send_records SET state = 'pending', attempts = attempts + 1, error_code = NULL, updated_at = ?
         WHERE id = ? AND state = 'failed' RETURNING message_id, attempts`,
      )
        .bind(nowIso(), row.id)
        .first<{ message_id: string; attempts: number }>();
      if (re) return { kind: "claimed", id: row.id, messageId: re.message_id, attempts: re.attempts };
      continue; // somebody else took it: re-read what they made of it
    }
    if (row.state === "pending") {
      if (!isStale(row, Date.now())) return { kind: "in_progress", id: row.id };
      await env.DB.prepare(
        `UPDATE send_records SET state = 'unknown', error_code = 'E_SEND_STALE', updated_at = ?
         WHERE id = ? AND state = 'pending'`,
      )
        .bind(nowIso(), row.id)
        .run();
    }
    return { kind: "unknown", id: row.id };
  }
  throw new Error("send record claim did not settle");
}

/** The provider took it. Written BEFORE the Sent-copy save and independent of it. A late
 *  truth wins over a stale `unknown`. */
export async function markAccepted(env: Env, id: string, providerMessageId: string | undefined): Promise<void> {
  await env.DB.prepare(
    `UPDATE send_records SET state = 'accepted', provider_message_id = ?, error_code = NULL, updated_at = ?
     WHERE id = ? AND state IN ('pending', 'unknown')`,
  )
    .bind(providerMessageId ?? null, nowIso(), id)
    .run();
}

export async function markStored(env: Env, id: string, threadId: string): Promise<void> {
  await env.DB.prepare(`UPDATE send_records SET stored = 1, thread_id = ?, updated_at = ? WHERE id = ?`)
    .bind(threadId, nowIso(), id)
    .run();
}

export async function markOutcome(env: Env, id: string, state: "failed" | "unknown", code: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE send_records SET state = ?, error_code = ?, updated_at = ? WHERE id = ? AND state = 'pending'`,
  )
    .bind(state, code, nowIso(), id)
    .run();
}

/** Codes a provider/transport throws for a refusal that came BEFORE it accepted anything. */
const CERTAIN_REFUSALS = new Set([
  "E_VALIDATION_ERROR",
  "E_FIELD_MISSING",
  "E_PAYLOAD_TOO_LARGE",
  "E_CONTENT_TOO_LARGE",
  "E_SEND_AS_UNSUPPORTED",
  "E_RATE_LIMIT_EXCEEDED",
]);

/**
 * `failed` only when the refusal is CERTAIN to precede acceptance; every other dispatch
 * error is `unknown`, because the relay may already have handed the mail to SMTP. The
 * stored code is a fixed E_* token, never the error text (relay detail can carry upstream
 * SMTP text).
 */
export function classifyDispatchError(err: unknown): { state: "failed" | "unknown"; code: string } {
  const raw =
    err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "";
  const code = /^E_[A-Z0-9_]{1,60}$/.test(raw) ? raw : "E_INTERNAL_SERVER_ERROR";
  const refused = !!err && typeof err === "object" && (err as { refusedBeforeAcceptance?: unknown }).refusedBeforeAcceptance === true;
  return { state: refused || CERTAIN_REFUSALS.has(code) ? "failed" : "unknown", code };
}

/** One record, readable only by the credential that made the send, and only inside the retention window. Anything else, a foreign
 *  id included, is null: the caller answers the same 404 as for an id that does not exist. */
export async function readForCredential(env: Env, id: string, credential: string | null): Promise<SendRecordView | null> {
  if (credential === null || !/^snd_[0-9a-f]{32}$/.test(id)) return null;
  const cred = await sha256Hex(credential);
  const row = await env.DB.prepare(`SELECT * FROM send_records WHERE id = ? AND cred = ? AND created_at >= ?`)
    .bind(id, cred, new Date(Date.now() - SEND_RECORD_TTL_MS).toISOString())
    .first<Row>();
  return row ? view(row) : null;
}
