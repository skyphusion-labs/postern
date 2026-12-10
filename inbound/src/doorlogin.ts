// The IMAP door's password login and logout (postern#1008, TM-PN1203C T7, T8, T11 to T14).
//
//   POST /api/door/login   {username, password, clientIp?}   gated by the `door` slot
//   POST /api/door/logout  (a door credential revokes itself)
//
// The door host holds ONE secret for native mode, the `door` slot. It exchanges a user's
// password for a short-lived door credential (`psd_`, one `credentials` row of type `door`),
// and every later call carries that credential, so the Worker, not the door, decides whose
// mail a call may touch. The login runs the SAME path webmail sign-in runs: the account
// throttle, the per-IP layer (here on the relayed `clientIp`, trusted only because the caller
// holds the `door` slot), the dummy-hash path for unknown or disabled accounts, and
// authenticateAccount (a legacy pbkdf2 row verifies and re-hashes on first good sign-in, T14).
// /api/smtp-auth is untouched: it keeps its exact contract and mints nothing (T13).

import { json, generateId, b64url, auditStatement, type AuditActor } from "./adminkit";
import { authenticateAccount, normalizeUsername } from "./smtpcreds";
import { attemptKeysFor, clearFailures, gateAttempt, recordFailure, releaseAttempt } from "./auththrottle";
import { ensureHumanPrincipal } from "./principals";
import { NATIVE_SESSION_CAPS } from "./caps";
import { sha256Hex } from "./sendidentity";
import { throttled, unavailable, webmailAuthBackend } from "./session";
import { readBodyCapped, PayloadTooLargeError } from "./body";
import { appAttemptKeys, appDoorLabel, authenticateAppPassword, isAppPasswordValue } from "./apppasswords";
import { DOOR_ABSOLUTE_MS, DOOR_CREDENTIAL_PREFIX, DOOR_CREDENTIAL_TYPE, DOOR_IDLE_MS, DOOR_IN_USE_WINDOW_MS } from "./humancred";

const DOOR_ACTOR: AuditActor = { kind: "service", id: "svc_door" };

/** Live door credentials one principal may hold. A login at the cap evicts only IDLE ones
 *  (none used in DOOR_IN_USE_WINDOW_MS); when every one is in use it is refused (#1037). */
export const MAX_LIVE_DOOR_CREDENTIALS = 20;
/** Successful logins per principal per minute (#1037 S3): three full reconnects of the cap. */
export const MAX_DOOR_LOGINS_PER_MINUTE = 3 * MAX_LIVE_DOOR_CREDENTIALS;
/** At most one `refused` audit row per principal per this long (#1037 S2). */
const REFUSED_AUDIT_EVERY_MS = 10 * 60 * 1000;
/** Expired or revoked door rows removed per login, so the table never grows without a cron. */
const PRUNE_BATCH = 50;
const MAX_BODY = 4096;
const CLIENT_IP_RE = /^[0-9a-fA-F:.]{2,45}$/;

function authFailed(): Response {
  // The smtp-auth convention: a bad login is a 200 with ok:false, so the door tells it from
  // an infra failure (non-200) without parsing status codes as verdicts.
  return json({ ok: false });
}

// #1044 L1: the per-minute login limit, reached ONLY after the password verified. Its own code,
// so the door can tell it from the sign-in throttle (`throttled()`, E_RATE_LIMITED, password NOT
// verified) and keep counting only the second as a failed guess. Same 429 and Retry-After, so an
// old door (which counts every 429) behaves as before.
export const DOOR_LOGIN_LIMIT_CODE = "E_LOGIN_LIMIT";
function loginLimited(retryAfter: number): Response {
  const seconds = Math.max(1, Math.ceil(retryAfter));
  return new Response(
    JSON.stringify({ ok: false, error: DOOR_LOGIN_LIMIT_CODE, message: "too many sign-ins for this account; retry shortly", retryAfter: seconds }),
    { status: 429, headers: { "content-type": "application/json", "retry-after": String(seconds) } },
  );
}

export async function handleDoorLogin(request: Request, env: Env): Promise<Response> {
  // One kill switch for every human credential (Q3): the native backend must be on.
  if (webmailAuthBackend(env) !== "native") {
    return json({ ok: false, error: "E_AUTH_DISABLED", message: "native sign-in is not enabled on this deploy" }, 403);
  }
  let raw: string;
  try {
    raw = await readBodyCapped(request, MAX_BODY);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) return json({ ok: false, error: "E_PAYLOAD_TOO_LARGE" }, 413);
    throw err;
  }
  let body: { username?: unknown; password?: unknown; clientIp?: unknown };
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    return json({ ok: false, error: "E_VALIDATION_ERROR", message: "invalid JSON body" }, 400);
  }
  const username = typeof body?.username === "string" ? body.username.trim() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  if (!username || !password) {
    return json({ ok: false, error: "E_FIELD_MISSING", message: "username and password are required" }, 400);
  }
  const clientIp = typeof body.clientIp === "string" && CLIENT_IP_RE.test(body.clientIp.trim()) ? body.clientIp.trim() : "";

  // #1052: a value with the app password prefix is an app password and nothing else here. It
  // is checked for IMAP (always), on its OWN throttle key, and never reaches the main password
  // verify or its throttle row (M1, M7, S1).
  const viaApp = isAppPasswordValue(password);
  const keys = viaApp ? appAttemptKeys(username, clientIp) : attemptKeysFor(username, clientIp);
  let gate;
  try {
    gate = await gateAttempt(env, keys);
  } catch {
    return unavailable();
  }
  if (!gate.allowed) return throttled(gate.retryAfter);

  let account;
  let app: Awaited<ReturnType<typeof authenticateAppPassword>> = null;
  try {
    if (viaApp) {
      app = await authenticateAppPassword(env, username, password, "imap");
      account = app ? { username: app.username, fromAddr: app.fromAddr, displayName: app.displayName, secretHash: "" } : null;
    } else {
      account = await authenticateAccount(env, username, password);
    }
  } catch (err) {
    await releaseAttempt(env, gate).catch(() => {});
    throw err;
  }
  if (!account) {
    try {
      await recordFailure(env, keys, gate);
    } catch {
      return unavailable();
    }
    return authFailed();
  }
  try {
    await clearFailures(env, keys, gate);
  } catch {
    return unavailable();
  }

  let principalId: string | null = null;
  try {
    principalId = app ? app.principalId : await ensureHumanPrincipal(env, account.username);
  } catch (err) {
    console.error("door login principal lookup failed", err instanceof Error ? err.message : String(err));
  }
  // A door credential is a row of a human principal. With no principal there is nothing to
  // hang it on: infra trouble, not a bad password.
  if (!principalId) return unavailable();

  const value = DOOR_CREDENTIAL_PREFIX + b64url(crypto.getRandomValues(new Uint8Array(32)));
  const id = generateId("crd_");
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + DOOR_ABSOLUTE_MS).toISOString();
  const idleCutoff = new Date(nowMs - DOOR_IDLE_MS).toISOString();
  const inUseCutoff = new Date(nowMs - DOOR_IN_USE_WINDOW_MS).toISOString();
  const absoluteCutoff = new Date(nowMs - DOOR_ABSOLUTE_MS).toISOString();
  // S3: bound successful logins per principal per minute (a login and logout loop writes two
  // audit rows a turn). After the password verify, so a wrong password is untouched (M1). The
  // answer is the throttled one and writes no row. The audit rows are the counter.
  try {
    const recent = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'door.login' AND outcome = 'ok' AND target_id = ? AND at > ?",
    ).bind(principalId, new Date(nowMs - 60_000).toISOString()).first<{ n: number }>();
    if ((recent?.n ?? 0) >= MAX_DOOR_LOGINS_PER_MINUTE) return loginLimited(60);
  } catch (err) {
    console.error("door login rate read failed", err instanceof Error ? err.message : String(err));
    return unavailable();
  }
  try {
    const results = await env.DB.batch([
      // Prune (T13): this principal's dead door rows, a bounded number per login.
      env.DB.prepare(
        "DELETE FROM credentials WHERE id IN (SELECT id FROM credentials WHERE principal_id = ? AND type = ? AND " +
          "(revoked_at IS NOT NULL OR expires_at <= ? OR COALESCE(last_used_at, created_at) <= ? OR created_at <= ?) LIMIT ?)",
      ).bind(principalId, DOOR_CREDENTIAL_TYPE, now, idleCutoff, absoluteCutoff, PRUNE_BATCH),
      // Cap (T13, #1037): keep room for this one by revoking IDLE credentials only (none used in
      // the in-use window), least recently used first, and only as many as the cap needs. A
      // credential in use is never revoked: a dead tick loop would otherwise churn forever.
      env.DB.prepare(
        "UPDATE credentials SET revoked_at = ? WHERE id IN (SELECT id FROM credentials WHERE principal_id = ? AND type = ? AND revoked_at IS NULL AND " +
          "COALESCE(last_used_at, created_at) <= ? ORDER BY COALESCE(last_used_at, created_at) ASC, id ASC " +
          "LIMIT MAX(0, (SELECT COUNT(*) FROM credentials WHERE principal_id = ? AND type = ? AND revoked_at IS NULL) - ?))",
      ).bind(now, principalId, DOOR_CREDENTIAL_TYPE, inUseCutoff, principalId, DOOR_CREDENTIAL_TYPE, MAX_LIVE_DOOR_CREDENTIALS - 1),
      env.DB.prepare(
        // Written only while the hash this login verified is still the stored one, in this one
        // statement: a password change that lands after the verify leaves no credential behind.
        "INSERT INTO credentials (id, principal_id, type, lookup, secret, caps, protocols, label, created_at, last_used_at, expires_at) " +
          "SELECT ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ? " +
          // The guard is the credential this login verified, read in the same statement: the
          // password hash for a password login, the app password row for an app password
          // (M6), so a revoke that lands after the verify leaves no door credential behind.
          (app
            ? "WHERE EXISTS (SELECT 1 FROM credentials a JOIN smtp_credentials u ON u.username = ? AND u.disabled = 0 WHERE a.id = ? AND a.type = 'app_password' AND a.principal_id = ? AND a.revoked_at IS NULL) "
            : "WHERE EXISTS (SELECT 1 FROM smtp_credentials WHERE username = ? AND secret_hash = ? AND disabled = 0) ") +
          // M2: the count guard is IN the insert, in the same batch, so concurrent logins cannot
          // leave more than the cap live.
          "AND (SELECT COUNT(*) FROM credentials WHERE principal_id = ? AND type = ? AND revoked_at IS NULL) < ?",
      ).bind(id, principalId, DOOR_CREDENTIAL_TYPE, await sha256Hex(value), JSON.stringify(NATIVE_SESSION_CAPS), app ? appDoorLabel(app.credentialId) : "imap door", now, now, expiresAt,
        normalizeUsername(account.username), app ? app.credentialId : (account.secretHash ?? ""), ...(app ? [principalId] : []), principalId, DOOR_CREDENTIAL_TYPE, MAX_LIVE_DOOR_CREDENTIALS),
    ]);
    // The password changed (or the account was disabled) after the verify: nothing was minted,
    // and the answer is the one a wrong password gets.
    if ((results[2]?.meta?.changes ?? 0) === 0) {
      const stillValid = app
        ? await env.DB.prepare("SELECT 1 AS ok FROM credentials a JOIN smtp_credentials u ON u.username = ? AND u.disabled = 0 WHERE a.id = ? AND a.type = 'app_password' AND a.principal_id = ? AND a.revoked_at IS NULL")
            .bind(normalizeUsername(account.username), app.credentialId, principalId)
            .first()
        : await env.DB.prepare("SELECT 1 AS ok FROM smtp_credentials WHERE username = ? AND secret_hash = ? AND disabled = 0")
            .bind(normalizeUsername(account.username), account.secretHash ?? "")
            .first();
      if (!stillValid) return authFailed();
      // Every live credential is in use: mint nothing, revoke nothing. A refusal the door can
      // tell from a wrong password; only reached after the password verified (M1). At most one
      // audit row per principal per 10 minutes (S2): refusals are retried fast.
      try {
        await auditStatement(
          env, now,
          { action: "door.login", targetKind: "principal", targetId: principalId, outcome: "refused", detail: { reason: "limit" } },
          { sql: "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM audit_log WHERE action = 'door.login' AND outcome = 'refused' AND target_id = ? AND at > ?)", binds: [principalId, new Date(nowMs - REFUSED_AUDIT_EVERY_MS).toISOString()] },
          DOOR_ACTOR,
        ).run();
      } catch (err) {
        console.error("door login refusal audit write failed", err instanceof Error ? err.message : String(err));
      }
      return json({ ok: false, error: "E_DOOR_LIMIT", message: "too many open connections for this account; close one or change the password" });
    }
  } catch (err) {
    console.error("door credential write failed", err instanceof Error ? err.message : String(err));
    return unavailable();
  }
  // One audit row per successful login (no password, no credential, no client address). A
  // failed guess is NOT audited: it is attacker-driven volume, and the throttle table already
  // records it. The actor is the door slot, the target is the human principal.
  try {
    await auditStatement(env, now, { action: "door.login", targetKind: "principal", targetId: principalId, outcome: "ok", ...(app ? { detail: { appPassword: app.credentialId } } : {}) }, undefined, DOOR_ACTOR).run();
  } catch (err) {
    console.error("door login audit write failed", err instanceof Error ? err.message : String(err));
  }
  const identity: { from: string; displayName?: string } = { from: account.fromAddr };
  if (account.displayName) identity.displayName = account.displayName;
  return json({ ok: true, credential: value, identity, expiresIn: Math.floor(DOOR_IDLE_MS / 1000) });
}

/** A door credential revokes itself. Any other credential is refused: this is not a general
 *  revoke, and a token must not be ended by a route a door can reach. */
export async function handleDoorLogout(
  env: Env,
  resolution: { humanCred?: string; credential?: string },
): Promise<Response> {
  const id = resolution.humanCred === "door" && resolution.credential?.startsWith("k:") ? resolution.credential.slice(2) : null;
  if (!id) {
    return json({ ok: false, error: "E_DOOR_CREDENTIAL_REQUIRED", message: "logout ends a door credential; present one" }, 403);
  }
  const now = new Date().toISOString();
  const row = await env.DB.prepare("SELECT principal_id FROM credentials WHERE id = ? AND type = ?").bind(id, DOOR_CREDENTIAL_TYPE).first<{ principal_id: string }>();
  await env.DB.prepare("UPDATE credentials SET revoked_at = ? WHERE id = ? AND type = ? AND revoked_at IS NULL")
    .bind(now, id, DOOR_CREDENTIAL_TYPE)
    .run();
  if (row) {
    try {
      await auditStatement(env, now, { action: "door.logout", targetKind: "credential", targetId: id, outcome: "ok" }, undefined, { kind: "human", id: row.principal_id }).run();
    } catch (err) {
      console.error("door logout audit write failed", err instanceof Error ? err.message : String(err));
    }
  }
  return json({ ok: true });
}
