// App passwords for IMAP and SMTP clients (postern#1052, D-ID-4; threat model TM-PN1210-ERNST part A).
//
// An app password is a long random value a signed-in human mints for one mail client. A lost
// phone is one revoke. It is a row of the human's principal in `credentials`
// (type `app_password`, value prefix `psa_`, lookup = sha256 of the value, no secret column).
//
// WHAT IT CAN DO: sign in at the two mail doors (IMAP through /api/door/login, SMTP through
// /api/smtp-auth), and only for the protocols named on the row. It is NOT a webmail password
// (the shared password verify never sees it, M1), NOT a Bearer (the Bearer resolver knows two
// prefixes only, M2), and NOT a way to mint or change anything (M9).
//
// ROUTES (cookie + CSRF only, like the token routes):
//   POST   /api/app-passwords        mint (re-checks the password, returns the value ONCE)
//   GET    /api/app-passwords        list the caller's own (never the value or the hash)
//   DELETE /api/app-passwords/{id}   revoke one, and the door credentials made from it (M6)
//   DELETE /api/app-passwords        revoke all of the caller's own, same
//
// THROTTLE (lead ruling PN1210-S1): app password attempts use their OWN key, `p:<username>`,
// never the main password's `a:<username>`. A success clears only that key (M7), a lock on the
// main password does not stop a phone, and a wrong app password never locks the main password.

import { AdminError, auditStatement, b64url, fail, generateId, json, readBody, runAudited, type AuditActor } from "./adminkit";
import { sha256Hex } from "./sendidentity";
import { normalizeUsername } from "./smtpcreds";
import { checkPassword } from "./humantokens";
import { clearFailures, gateAttempt, recordFailure, releaseAttempt, type AttemptKeys } from "./auththrottle";

export const APP_PASSWORD_PREFIX = "psa_";
export const APP_PASSWORD_TYPE = "app_password";
/** Live app passwords one principal may hold. */
export const MAX_LIVE_APP_PASSWORDS = 10;
export const APP_PROTOCOLS: readonly string[] = ["imap", "smtp"];
export type AppProtocol = "imap" | "smtp";

/** The label of a door credential made from an app password: how a revoke finds it (M6). */
const DOOR_LABEL_PREFIX = "imap door app:";
export function appDoorLabel(appPasswordId: string): string {
  return DOOR_LABEL_PREFIX + appPasswordId;
}

const ID_RE = /^crd_[0-9a-f]{24}$/;
const ITEM = /^\/api\/app-passwords\/([^/]+)$/;
/** `last_used_at` is written at most this often (S6): sign-in volume is not write volume. */
const USE_WRITE_THROTTLE_MS = 60 * 1000;

/** A presented secret that claims to be an app password, by prefix only (S7). */
export function isAppPasswordValue(value: string): boolean {
  return value.startsWith(APP_PASSWORD_PREFIX);
}

/** The throttle keys of an app password attempt: its OWN account key, never `a:` (S1, M7). */
export function appAttemptKeys(username: string, clientIp = ""): AttemptKeys {
  const account = "p:" + normalizeUsername(username).slice(0, 190);
  const ip = clientIp.trim();
  return ip ? { account, client: "i:" + ip.slice(0, 64) } : { account };
}

/** The protocols a stored row allows. NULL, empty, malformed or unknown means NONE (M3). */
export function appProtocolsOf(stored: string | null): AppProtocol[] {
  if (stored === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return APP_PROTOCOLS.filter((p) => parsed.includes(p)) as AppProtocol[];
}

export interface AppPasswordHit {
  credentialId: string;
  principalId: string;
  username: string;
  fromAddr: string;
  displayName: string | null;
  lastUsedAt: string | null;
}

// ONE read, joined to the live account (M4, M5): the value must be live, its principal a
// human and enabled, the principal's password credential live and equal to the PRESENTED
// username, and the account row enabled. The address in the answer is the live
// smtp_credentials.from_addr, never the request's.
const VERIFY_SQL =
  "SELECT c.id, c.principal_id, c.protocols, c.last_used_at, u.username, u.from_addr, u.display_name " +
  "FROM credentials c " +
  "JOIN principals p ON p.id = c.principal_id AND p.kind = 'human' AND p.disabled_at IS NULL " +
  "JOIN credentials pw ON pw.principal_id = p.id AND pw.type = 'password' AND pw.revoked_at IS NULL AND pw.lookup = ? " +
  "JOIN smtp_credentials u ON u.username = pw.lookup AND u.disabled = 0 " +
  "WHERE c.type = ? AND c.lookup = ? AND c.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at > ?) LIMIT 1";

/**
 * Check a presented app password for one protocol and one username. Null for every refusal
 * (wrong value, wrong user, wrong protocol, revoked, disabled, deleted): the caller gives one
 * answer for all of them (M8). A protocol that is not exactly `imap` or `smtp` accepts nothing (M3).
 */
export async function authenticateAppPassword(
  env: Env,
  username: string,
  value: string,
  protocol: string | null | undefined,
): Promise<AppPasswordHit | null> {
  if (!isAppPasswordValue(value)) return null;
  const wanted = protocol === "imap" || protocol === "smtp" ? protocol : null;
  const user = normalizeUsername(username);
  const now = new Date();
  const row = await env.DB.prepare(VERIFY_SQL)
    .bind(user, APP_PASSWORD_TYPE, await sha256Hex(value), now.toISOString())
    .first<{ id: string; principal_id: string; protocols: string | null; last_used_at: string | null; username: string; from_addr: string; display_name: string | null }>();
  if (!row || wanted === null || !appProtocolsOf(row.protocols).includes(wanted)) return null;
  await touch(env, row.id, row.last_used_at, now.getTime());
  return {
    credentialId: row.id,
    principalId: row.principal_id,
    username: row.username,
    fromAddr: row.from_addr,
    displayName: row.display_name ?? null,
    lastUsedAt: row.last_used_at,
  };
}

async function touch(env: Env, id: string, lastUsedAt: string | null, nowMs: number): Promise<void> {
  const last = lastUsedAt !== null ? Date.parse(lastUsedAt) : 0;
  if (Number.isFinite(last) && nowMs - last < USE_WRITE_THROTTLE_MS) return;
  try {
    await env.DB.prepare("UPDATE credentials SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL").bind(new Date(nowMs).toISOString(), id).run();
  } catch (err) {
    console.error("app password last_used_at write failed", err instanceof Error ? err.message : String(err));
  }
}

/**
 * POST /api/smtp-auth for an app password (the relay's SMTP and the legacy native IMAP door).
 * The protocol is the caller's CLAIM (both doors hold the one transport token, so the Worker
 * cannot prove which door calls); absent or unknown, no app password is accepted (M3).
 * Its own throttle key (S1); a success never touches the main password row (M7).
 */
export async function smtpAuthAppPassword(env: Env, username: string, secret: string, protocol: unknown): Promise<Response> {
  const keys = appAttemptKeys(username);
  let gate;
  try {
    gate = await gateAttempt(env, keys);
  } catch {
    return json({ ok: false, error: "E_SERVICE_UNAVAILABLE", message: "auth throttle unavailable" }, 503);
  }
  if (!gate.allowed) return json({ ok: false, error: "E_AUTH_THROTTLED", retryAfter: gate.retryAfter });
  let hit: AppPasswordHit | null;
  try {
    hit = await authenticateAppPassword(env, username, secret, typeof protocol === "string" ? protocol : null);
  } catch (err) {
    await releaseAttempt(env, gate).catch(() => {});
    throw err;
  }
  if (!hit) {
    await recordFailure(env, keys, gate);
    return json({ ok: false, error: "E_AUTH_FAILED" });
  }
  await clearFailures(env, keys, gate);
  return json({ ok: true, from: hit.fromAddr });
}

// --- the self-service routes -------------------------------------------------------

export interface AppPasswordCaller {
  viaSession?: boolean;
  principalId?: string | null;
}

interface Row {
  id: string;
  label: string | null;
  protocols: string | null;
  created_at: string;
  last_used_at: string | null;
}

function liveFilter(): string {
  return "type = ? AND principal_id = ? AND revoked_at IS NULL";
}

function view(r: Row) {
  return { id: r.id, label: r.label, protocols: appProtocolsOf(r.protocols), createdAt: r.created_at, lastUsedAt: r.last_used_at };
}

function noStore(res: Response): Response {
  res.headers.set("cache-control", "no-store");
  return res;
}

function parseLabel(body: Record<string, unknown>): string {
  const raw = body.label;
  // eslint-disable-next-line no-control-regex
  if (typeof raw !== "string" || raw.trim().length < 1 || raw.trim().length > 64 || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new AdminError(400, "E_VALIDATION_ERROR", "label must be 1 to 64 characters with no control characters", "label");
  }
  return raw.trim();
}

function parseProtocols(body: Record<string, unknown>): AppProtocol[] {
  if (body.protocols === undefined) return [...APP_PROTOCOLS] as AppProtocol[];
  const raw = body.protocols;
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((p) => typeof p === "string" && APP_PROTOCOLS.includes(p))) {
    throw new AdminError(400, "E_VALIDATION_ERROR", `protocols must be a non-empty subset of ${APP_PROTOCOLS.join(", ")}`, "protocols");
  }
  return APP_PROTOCOLS.filter((p) => raw.includes(p)) as AppProtocol[];
}

function newValue(): string {
  return APP_PASSWORD_PREFIX + b64url(crypto.getRandomValues(new Uint8Array(24)));
}

/** /api/app-passwords[...]. Returns null for any other path. */
export async function handleAppPasswords(request: Request, env: Env, url: URL, resolution: AppPasswordCaller): Promise<Response | null> {
  const path = url.pathname;
  const item = ITEM.exec(path);
  if (path !== "/api/app-passwords" && !item) return null;
  if (!resolution.viaSession) {
    return json(
      { ok: false, error: "E_SESSION_REQUIRED", message: "app password management needs a signed-in webmail session; a token is not accepted here" },
      403,
    );
  }
  if (!resolution.principalId) {
    return json({ ok: false, error: "E_REAUTH_REQUIRED", message: "sign in again to manage app passwords" }, 401);
  }
  const principalId = resolution.principalId;
  const actor: AuditActor = { kind: "human", id: principalId };
  const method = request.method;
  const none = { kind: "credential", raw: null as string | null, idRe: ID_RE };
  try {
    if (path === "/api/app-passwords") {
      if (method === "GET") return await list(env, principalId);
      if (method === "POST") return await runAudited(env, "app_password.mint", none, () => mint(request, env, principalId, actor), actor);
      if (method === "DELETE") return await runAudited(env, "app_password.revoke_all", none, () => revokeAll(env, principalId, actor), actor);
      return json({ ok: false, error: "method_not_allowed", message: "GET, POST or DELETE" }, 405);
    }
    const id = item![1];
    if (method !== "DELETE") return json({ ok: false, error: "method_not_allowed", message: "DELETE only" }, 405);
    return await runAudited(env, "app_password.revoke", { ...none, raw: id }, () => revoke(env, principalId, id, actor), actor);
  } catch (err) {
    if (err instanceof AdminError) return fail(err);
    throw err;
  }
}

async function list(env: Env, principalId: string): Promise<Response> {
  const rows = await env.DB.prepare(
    "SELECT id, label, protocols, created_at, last_used_at FROM credentials WHERE " + liveFilter() + " ORDER BY created_at DESC, id",
  )
    .bind(APP_PASSWORD_TYPE, principalId)
    .all<Row>();
  return json({ ok: true, items: (rows.results ?? []).map(view), max: MAX_LIVE_APP_PASSWORDS });
}

async function mint(request: Request, env: Env, principalId: string, actor: AuditActor): Promise<Response> {
  const body = await readBody(request);
  const label = parseLabel(body);
  const protocols = parseProtocols(body);
  const refused = await checkPassword(request, env, principalId, body, "app_password.mint", actor);
  if (refused) return refused;
  const value = newValue();
  const id = generateId("crd_");
  const now = new Date().toISOString();
  // The cap is checked IN the insert, so two concurrent mints cannot both pass a count.
  const insert = env.DB.prepare(
    "INSERT INTO credentials (id, principal_id, type, lookup, secret, caps, protocols, label, created_at) " +
      "SELECT ?, ?, ?, ?, NULL, '[]', ?, ?, ? WHERE (SELECT COUNT(*) FROM credentials WHERE " + liveFilter() + ") < ?",
  ).bind(id, principalId, APP_PASSWORD_TYPE, await sha256Hex(value), JSON.stringify(protocols), label, now, APP_PASSWORD_TYPE, principalId, MAX_LIVE_APP_PASSWORDS);
  const audit = auditStatement(
    env,
    now,
    { action: "app_password.mint", targetKind: "credential", targetId: id, outcome: "ok", detail: { label, protocols } },
    { sql: "SELECT 1 FROM credentials WHERE id = ?", binds: [id] },
    actor,
  );
  const results = await env.DB.batch([insert, audit]);
  if ((results[0]?.meta?.changes ?? 0) !== 1) {
    throw new AdminError(409, "E_LIMIT", `at most ${MAX_LIVE_APP_PASSWORDS} live app passwords; revoke one first`);
  }
  return noStore(json({ ok: true, appPassword: value, item: { id, label, protocols, createdAt: now, lastUsedAt: null } }, 201));
}

async function revoke(env: Env, principalId: string, id: string, actor: AuditActor): Promise<Response> {
  if (!ID_RE.test(id)) throw new AdminError(404, "E_NOT_FOUND", "not found");
  const row = await env.DB.prepare("SELECT label FROM credentials WHERE id = ? AND " + liveFilter())
    .bind(id, APP_PASSWORD_TYPE, principalId)
    .first<{ label: string | null }>();
  if (!row) throw new AdminError(404, "E_NOT_FOUND", "not found");
  const now = new Date().toISOString();
  const update = env.DB.prepare("UPDATE credentials SET revoked_at = ? WHERE id = ? AND principal_id = ? AND type = ? AND revoked_at IS NULL").bind(now, id, principalId, APP_PASSWORD_TYPE);
  // M6: the door credentials that came from this app password end in the same batch.
  const doors = env.DB.prepare("UPDATE credentials SET revoked_at = ? WHERE principal_id = ? AND type = 'door' AND revoked_at IS NULL AND label = ?")
    .bind(now, principalId, appDoorLabel(id));
  const audit = auditStatement(
    env,
    now,
    { action: "app_password.revoke", targetKind: "credential", targetId: id, outcome: "ok", detail: { label: row.label } },
    { sql: "SELECT 1 FROM credentials WHERE id = ? AND revoked_at = ?", binds: [id, now] },
    actor,
  );
  const results = await env.DB.batch([update, doors, audit]);
  if ((results[0]?.meta?.changes ?? 0) !== 1) throw new AdminError(404, "E_NOT_FOUND", "not found");
  return json({ ok: true, revoked: id });
}

async function revokeAll(env: Env, principalId: string, actor: AuditActor): Promise<Response> {
  const now = new Date().toISOString();
  const results = await env.DB.batch(revokeAllStatements(env, principalId, now, "app_password.revoke_all", actor.kind, actor.id));
  return json({ ok: true, revoked: results[0]?.meta?.changes ?? 0 });
}

/**
 * Revoke every app password of one principal AND the door credentials made from them (M6),
 * with one audit row, in one batch. The first statement's change count is the number of app
 * passwords revoked; the audit row reads it first. Used by the self-service route and by the
 * operator lever; touches app passwords and their door credentials only (M10).
 */
export function revokeAllStatements(
  env: Env,
  principalId: string,
  now: string,
  action: string,
  actorKind: string,
  actorId: string,
  target?: { kind: string; id: string },
): D1PreparedStatement[] {
  return [
    env.DB.prepare("UPDATE credentials SET revoked_at = ? WHERE principal_id = ? AND type = ? AND revoked_at IS NULL").bind(now, principalId, APP_PASSWORD_TYPE),
    // The audit row sits straight after the update so changes() is the app password count.
    env.DB.prepare(
      "INSERT INTO audit_log (at, actor_kind, actor_id, action, target_kind, target_id, outcome, detail) " +
        "SELECT ?, ?, ?, ?, ?, ?, 'ok', json_object('count', changes())",
    ).bind(now, actorKind, actorId, action, target?.kind ?? null, target?.id ?? null),
    env.DB.prepare("UPDATE credentials SET revoked_at = ? WHERE principal_id = ? AND type = 'door' AND revoked_at IS NULL AND label LIKE ?")
      .bind(now, principalId, DOOR_LABEL_PREFIX + "%"),
  ];
}
