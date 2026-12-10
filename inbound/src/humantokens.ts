// Personal API tokens: the self-service routes (postern#1008, TM-PN1203C T9, T10, D2).
//
//   POST   /api/tokens             mint (re-checks the password, returns the value ONCE)
//   GET    /api/tokens             list the caller's own (never the value or the hash)
//   POST   /api/tokens/{id}/rotate new value, same label and caps, old one revoked
//   DELETE /api/tokens/{id}        revoke one
//   DELETE /api/tokens             revoke all of the caller's own
//
// COOKIE + CSRF ONLY: a Bearer of any kind (a token, a door credential, a static slot) gets
// E_SESSION_REQUIRED, so a stolen token can never mint a sibling that outlives its revoke
// (T9). Every row is scoped to the caller's own principal; another principal's id is the
// same 404 as a missing one. The server makes the value and stores sha256 only.

import { AdminError, auditStatement, fail, generateId, json, readBody, runAudited, type AuditActor } from "./adminkit";
import { b64url } from "./adminkit";
import { HUMAN_CAP_CEILING, HUMAN_TOKEN_DEFAULT_CAPS, HUMAN_TOKEN_PREFIX, HUMAN_TOKEN_TYPE } from "./humancred";
import { sha256Hex } from "./sendidentity";
import { lookup, verifySecret } from "./smtpcreds";
import { attemptKeys, clearFailures, gateAttempt, recordFailure, releaseAttempt } from "./auththrottle";
import { throttled, unavailable } from "./session";

/** Live (unrevoked, unexpired) tokens one principal may hold. */
export const MAX_LIVE_TOKENS = 10;
export const TOKEN_DEFAULT_DAYS = 90;
export const TOKEN_MAX_DAYS = 365;

const TOKEN_ID_RE = /^crd_[0-9a-f]{24}$/;
const ITEM = /^\/api\/tokens\/([^/]+)(\/rotate)?$/;
const DAY_MS = 86400000;

export interface TokenCaller {
  viaSession?: boolean;
  principalId?: string | null;
}

interface TokenRow {
  id: string;
  label: string | null;
  caps: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
}

function liveFilter(): string {
  return "type = ? AND principal_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)";
}

function view(r: TokenRow) {
  let caps: unknown = [];
  try {
    caps = JSON.parse(r.caps);
  } catch {
    /* a malformed row lists with no caps; it resolves to nothing anyway */
  }
  return { id: r.id, label: r.label, caps, createdAt: r.created_at, lastUsedAt: r.last_used_at, expiresAt: r.expires_at };
}

/** A response that carries a secret must never be stored by a cache or the browser. */
function noStore(res: Response): Response {
  res.headers.set("cache-control", "no-store");
  return res;
}

function newValue(): string {
  return HUMAN_TOKEN_PREFIX + b64url(crypto.getRandomValues(new Uint8Array(32)));
}

function parseLabel(body: Record<string, unknown>): string {
  const raw = body.label;
  // eslint-disable-next-line no-control-regex
  if (typeof raw !== "string" || raw.trim().length < 1 || raw.trim().length > 64 || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new AdminError(400, "E_VALIDATION_ERROR", "label must be 1 to 64 characters with no control characters", "label");
  }
  return raw.trim();
}

function parseCaps(body: Record<string, unknown>): string[] {
  if (body.caps === undefined) return [...HUMAN_TOKEN_DEFAULT_CAPS];
  const raw = body.caps;
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((c) => typeof c === "string" && HUMAN_CAP_CEILING.includes(c))) {
    throw new AdminError(400, "E_VALIDATION_ERROR", `caps must be a non-empty subset of ${HUMAN_CAP_CEILING.join(", ")}`, "caps");
  }
  return HUMAN_CAP_CEILING.filter((c) => raw.includes(c));
}

function parseDays(body: Record<string, unknown>): number {
  if (body.expiresInDays === undefined) return TOKEN_DEFAULT_DAYS;
  const d = body.expiresInDays;
  if (typeof d !== "number" || !Number.isInteger(d) || d < 1 || d > TOKEN_MAX_DAYS) {
    throw new AdminError(400, "E_VALIDATION_ERROR", `expiresInDays must be an integer from 1 to ${TOKEN_MAX_DAYS}`, "expiresInDays");
  }
  return d;
}

/** The caller's login, from the live password credential behind its principal. */
async function usernameOf(env: Env, principalId: string): Promise<string | null> {
  const row = await env.DB.prepare(
    "SELECT lookup FROM credentials WHERE principal_id = ? AND type = 'password' AND revoked_at IS NULL LIMIT 1",
  )
    .bind(principalId)
    .first<{ lookup: string }>();
  return row?.lookup ?? null;
}

/**
 * Re-check the caller's current password on the sign-in throttle keys, so this route is
 * not a second guessing channel (T9). Returns a Response to send on refusal, or null when
 * the password is right.
 */
export async function checkPassword(
  request: Request,
  env: Env,
  principalId: string,
  body: Record<string, unknown>,
  action: "token.mint" | "token.rotate" | "app_password.mint",
  actor: AuditActor,
): Promise<Response | null> {
  // A failed re-check is the one refusal worth a row: someone holds a session and does not
  // know the password. The row carries the reason code only, never the guess.
  const refuse = async (reason: string, res: Response): Promise<Response> => {
    try {
      await auditStatement(env, new Date().toISOString(), { action, outcome: "refused", detail: { reason } }, undefined, actor).run();
    } catch (err) {
      console.error("token audit write failed", err instanceof Error ? err.message : String(err));
    }
    return res;
  };
  const password = typeof body.password === "string" ? body.password : "";
  if (!password) throw new AdminError(400, "E_FIELD_MISSING", "password is required", "password");
  const username = await usernameOf(env, principalId);
  if (!username) throw new AdminError(401, "E_AUTH_FAILED", "authentication failed");
  const keys = attemptKeys(request, username);
  let gate;
  try {
    gate = await gateAttempt(env, keys);
  } catch {
    return refuse("store_unavailable", unavailable());
  }
  if (!gate.allowed) return refuse("throttled", throttled(gate.retryAfter));
  let ok: boolean;
  try {
    const cred = await lookup(env, username);
    ok = cred && !cred.disabled ? await verifySecret(password, cred.secretHash, cred.username, env) : false;
  } catch (err) {
    await releaseAttempt(env, gate).catch(() => {});
    throw err;
  }
  try {
    if (!ok) {
      await recordFailure(env, keys, gate);
      return refuse("bad_password", json({ ok: false, error: "E_AUTH_FAILED" }, 401));
    }
    await clearFailures(env, keys, gate);
  } catch {
    return refuse("store_unavailable", unavailable());
  }
  return null;
}

/** /api/tokens[...]. Returns null for any other path. */
export async function handleTokens(request: Request, env: Env, url: URL, resolution: TokenCaller): Promise<Response | null> {
  const path = url.pathname;
  const item = ITEM.exec(path);
  if (path !== "/api/tokens" && !item) return null;
  if (!resolution.viaSession) {
    return json(
      { ok: false, error: "E_SESSION_REQUIRED", message: "token management needs a signed-in webmail session; a token is not accepted here" },
      403,
    );
  }
  if (!resolution.principalId) {
    return json({ ok: false, error: "E_REAUTH_REQUIRED", message: "sign in again to manage tokens" }, 401);
  }
  const principalId = resolution.principalId;
  const actor: AuditActor = { kind: "human", id: principalId };
  const method = request.method;
  const none = { kind: "credential", raw: null as string | null, idRe: TOKEN_ID_RE };
  try {
    if (path === "/api/tokens") {
      if (method === "GET") return await list(env, principalId);
      if (method === "POST") return await runAudited(env, "token.mint", none, () => mint(request, env, principalId, actor), actor);
      if (method === "DELETE") return await runAudited(env, "token.revoke_all", none, () => revokeAll(env, principalId, actor), actor);
      return json({ ok: false, error: "method_not_allowed", message: "GET, POST or DELETE" }, 405);
    }
    const id = item![1];
    if (item![2]) {
      if (method !== "POST") return json({ ok: false, error: "method_not_allowed", message: "POST only" }, 405);
      return await runAudited(env, "token.rotate", { ...none, raw: id }, () => rotate(request, env, principalId, id, actor), actor);
    }
    if (method !== "DELETE") return json({ ok: false, error: "method_not_allowed", message: "DELETE only" }, 405);
    return await runAudited(env, "token.revoke", { ...none, raw: id }, () => revoke(env, principalId, id, actor), actor);
  } catch (err) {
    if (err instanceof AdminError) return fail(err);
    throw err;
  }
}

async function list(env: Env, principalId: string): Promise<Response> {
  const rows = await env.DB.prepare(
    "SELECT id, label, caps, created_at, last_used_at, expires_at FROM credentials WHERE " + liveFilter() + " ORDER BY created_at DESC, id",
  )
    .bind(HUMAN_TOKEN_TYPE, principalId, new Date().toISOString())
    .all<TokenRow>();
  return json({ ok: true, items: (rows.results ?? []).map(view), max: MAX_LIVE_TOKENS });
}

async function mint(request: Request, env: Env, principalId: string, actor: AuditActor): Promise<Response> {
  const body = await readBody(request);
  const label = parseLabel(body);
  const caps = parseCaps(body);
  const days = parseDays(body);
  const refused = await checkPassword(request, env, principalId, body, "token.mint", actor);
  if (refused) return refused;
  const value = newValue();
  const id = generateId("crd_");
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + days * DAY_MS).toISOString();
  // The cap is checked IN the insert, so two concurrent mints cannot both pass a count.
  const insert = env.DB.prepare(
    "INSERT INTO credentials (id, principal_id, type, lookup, secret, caps, protocols, label, created_at, expires_at) " +
      "SELECT ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ? WHERE (SELECT COUNT(*) FROM credentials WHERE " + liveFilter() + ") < ?",
  ).bind(id, principalId, HUMAN_TOKEN_TYPE, await sha256Hex(value), JSON.stringify(caps), label, now, expiresAt, HUMAN_TOKEN_TYPE, principalId, now, MAX_LIVE_TOKENS);
  const audit = auditStatement(
    env,
    now,
    { action: "token.mint", targetKind: "credential", targetId: id, outcome: "ok", detail: { label, caps, expiresAt } },
    { sql: "SELECT 1 FROM credentials WHERE id = ?", binds: [id] },
    actor,
  );
  const results = await env.DB.batch([insert, audit]);
  if ((results[0]?.meta?.changes ?? 0) !== 1) {
    throw new AdminError(409, "E_LIMIT", `at most ${MAX_LIVE_TOKENS} live tokens; revoke one first`);
  }
  return noStore(json({ ok: true, token: value, item: { id, label, caps, createdAt: now, lastUsedAt: null, expiresAt } }, 201));
}

async function ownLive(env: Env, principalId: string, id: string): Promise<TokenRow> {
  if (!TOKEN_ID_RE.test(id)) throw new AdminError(404, "E_NOT_FOUND", "not found");
  const row = await env.DB.prepare(
    "SELECT id, label, caps, created_at, last_used_at, expires_at FROM credentials WHERE id = ? AND " + liveFilter(),
  )
    .bind(id, HUMAN_TOKEN_TYPE, principalId, new Date().toISOString())
    .first<TokenRow>();
  if (!row) throw new AdminError(404, "E_NOT_FOUND", "not found");
  return row;
}

async function rotate(request: Request, env: Env, principalId: string, id: string, actor: AuditActor): Promise<Response> {
  const body = await readBody(request);
  const old = await ownLive(env, principalId, id);
  const refused = await checkPassword(request, env, principalId, body, "token.rotate", actor);
  if (refused) return refused;
  const value = newValue();
  const newId = generateId("crd_");
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  // The new row keeps the label and caps and gets a fresh lifetime of the same length.
  const span = old.expires_at ? Math.max(DAY_MS, Math.min(TOKEN_MAX_DAYS * DAY_MS, Date.parse(old.expires_at) - Date.parse(old.created_at))) : TOKEN_DEFAULT_DAYS * DAY_MS;
  const expiresAt = new Date(nowMs + span).toISOString();
  const revoke = env.DB.prepare("UPDATE credentials SET revoked_at = ? WHERE id = ? AND principal_id = ? AND revoked_at IS NULL").bind(now, id, principalId);
  const insert = env.DB.prepare(
    "INSERT INTO credentials (id, principal_id, type, lookup, secret, caps, protocols, label, created_at, expires_at) " +
      // changes() is the preceding revoke: it must have ended exactly the old row. Two rotates of
      // one token in one millisecond cannot both insert (the second revoke changes nothing).
      "SELECT ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ? WHERE changes() = 1",
  ).bind(newId, principalId, HUMAN_TOKEN_TYPE, await sha256Hex(value), old.caps, old.label, now, expiresAt);
  const audit = auditStatement(
    env,
    now,
    { action: "token.rotate", targetKind: "credential", targetId: newId, outcome: "ok", detail: { replaced: id, label: old.label } },
    { sql: "SELECT 1 FROM credentials WHERE id = ?", binds: [newId] },
    actor,
  );
  const results = await env.DB.batch([revoke, insert, audit]);
  if ((results[1]?.meta?.changes ?? 0) !== 1) throw new AdminError(404, "E_NOT_FOUND", "not found");
  return noStore(json({ ok: true, token: value, item: { ...view({ ...old, id: newId, created_at: now, last_used_at: null, expires_at: expiresAt }) }, replaced: id }, 201));
}

async function revoke(env: Env, principalId: string, id: string, actor: AuditActor): Promise<Response> {
  const row = await ownLive(env, principalId, id);
  const now = new Date().toISOString();
  const update = env.DB.prepare("UPDATE credentials SET revoked_at = ? WHERE id = ? AND principal_id = ? AND type = ? AND revoked_at IS NULL").bind(now, id, principalId, HUMAN_TOKEN_TYPE);
  const audit = auditStatement(
    env,
    now,
    { action: "token.revoke", targetKind: "credential", targetId: id, outcome: "ok", detail: { label: row.label } },
    { sql: "SELECT 1 FROM credentials WHERE id = ? AND revoked_at = ?", binds: [id, now] },
    actor,
  );
  const results = await env.DB.batch([update, audit]);
  if ((results[0]?.meta?.changes ?? 0) !== 1) throw new AdminError(404, "E_NOT_FOUND", "not found");
  return json({ ok: true, revoked: id });
}

async function revokeAll(env: Env, principalId: string, actor: AuditActor): Promise<Response> {
  const now = new Date().toISOString();
  const update = env.DB.prepare("UPDATE credentials SET revoked_at = ? WHERE principal_id = ? AND type = ? AND revoked_at IS NULL").bind(now, principalId, HUMAN_TOKEN_TYPE);
  // The audit row is in the SAME batch as the update, so the revoke never lands without it.
  // Its count is what the update changed, read in the statement itself.
  const audit = env.DB.prepare(
    "INSERT INTO audit_log (at, actor_kind, actor_id, action, target_kind, target_id, outcome, detail) " +
      "SELECT ?, ?, ?, 'token.revoke_all', NULL, NULL, 'ok', json_object('count', changes())",
  ).bind(now, actor.kind, actor.id);
  const results = await env.DB.batch([update, audit]);
  const count = results[0]?.meta?.changes ?? 0;
  return json({ ok: true, revoked: count });
}

/** Revoke every personal token of one principal: the operator's lever (and a helper). */
export async function revokeTokensOf(env: Env, principalId: string, now = new Date().toISOString()): Promise<number> {
  const res = await env.DB.prepare("UPDATE credentials SET revoked_at = ? WHERE principal_id = ? AND type = ? AND revoked_at IS NULL")
    .bind(now, principalId, HUMAN_TOKEN_TYPE)
    .run();
  return res.meta?.changes ?? 0;
}
