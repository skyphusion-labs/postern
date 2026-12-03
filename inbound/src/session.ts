// Webmail v2 session store (#351, epic #338, contract docs/design/webmail-v2-contracts.md
// section 1). A webmail session is a short-lived, DERIVED capability grant with an
// HttpOnly cookie custody and instant server-side revocation -- NOT a second identity
// store. It is minted by verifying an EXISTING credential (phase 2: `native`, the
// smtp_credentials PBKDF2 the submission relay already uses) and resolves to the SAME
// { caps, bound identity } shape a Bearer token does (contract 1.2/1.8), so downstream
// authorization learns no new concept: a session is a third way to arrive at
// { scope/caps, identity }, alongside static tokens and the send registry.
//
// Custody (contract 1.4): an HttpOnly, Secure, SameSite=Lax, same-origin cookie holds
// an OPAQUE server-side session id. We store only the sha256 HASH of that id (same
// discipline as the send registry storing token hashes), so a read of the sessions
// table yields no usable cookie. HttpOnly means an XSS through rendered email cannot
// read the credential; the opaque id is a handle to a server row, so revocation is
// instant (contract D-AUTH-1 / D-SESSION-STORE-1).
//
// CSRF (contract 1.6): a readable companion cookie __Host-postern_csrf carries the raw
// synchronizer token; every state-changing request must echo it in X-Postern-CSRF, and
// the server checks the header EQUALS the companion cookie (double-submit) AND hashes to
// the session row csrf_hash (session binding). Both must pass.
//
// Directory (ldap/system) login is contract 1.9 / decision D-AUTH-2: DEFERRED and
// Conrad-gated, NOT built here. Phase 2 recognizes `native` and `off` only.

import {
  authenticateAccount,
  hashSecret,
  lookup,
  normalizeUsername,
  passwordProblem,
  setPassword,
  verifySecret,
  type AuthenticatedAccount,
} from "./smtpcreds";
import { sha256Hex } from "./sendidentity";
import type { BoundIdentity } from "./sendidentity";
import { readBodyCapped, PayloadTooLargeError } from "./body";
import { attemptKeys, gateAttempt, recordFailure, clearFailures, releaseAttempt } from "./auththrottle";
import { anyUser } from "./smtpcreds";

export const SESSION_COOKIE = "__Host-postern_session";
export const CSRF_COOKIE = "__Host-postern_csrf";
export const CSRF_HEADER = "x-postern-csrf";

// The auth backend that mints a session. Phase 2: `native` (smtp_credentials) or
// `off` (no session endpoint; BYO-token only). `ldap`/`system` are contract 1.9,
// deferred (D-AUTH-2), so they are treated as `off` here until that phase lands --
// an honest "sessions disabled", never a half-built directory bind.
export type AuthBackend = "native" | "off";

// DELIBERATE deploy-safety default (design-conformance note D3), REAFFIRMED by decision
// D-AUTH-3 (contract 1.10.6, #791): UNSET => `off`, always, whatever smtp_credentials
// holds. A release must never silently open a sign-in surface on an existing
// self-hosted deploy. An operator (or the installer, for a new install) opts in with
// an explicit WEBMAIL_AUTH_BACKEND=native. `ldap`/`system` (deferred, 1.9) and any typo
// are `off`. Off also means a session cookie is ignored everywhere.
export function webmailAuthBackend(env: Env): AuthBackend {
  const raw = (env.WEBMAIL_AUTH_BACKEND || "").trim().toLowerCase();
  return raw === "native" ? "native" : "off";
}

// The first-run secret (contract 1.10.7). Shorter than SETUP_TOKEN_MIN is treated as
// UNSET and logged once per isolate, so a weak value can never arm setup.
const SETUP_TOKEN_MIN = 32;
let warnedShortSetupToken = false;
export function setupToken(env: Env): string | null {
  const raw = env.POSTERN_SETUP_TOKEN || "";
  if (!raw) return null;
  if (raw.length < SETUP_TOKEN_MIN) {
    if (!warnedShortSetupToken) {
      warnedShortSetupToken = true;
      console.error(`POSTERN_SETUP_TOKEN is shorter than ${SETUP_TOKEN_MIN} characters; first-run setup stays disarmed`);
    }
    return null;
  }
  return raw;
}

export interface BackendState {
  backend: AuthBackend;
  setupRequired: boolean;
}

// Resolve the discovery state (contract 1.10.6/1.10.7). First run is armed only when
// ALL hold: an explicit native backend, a usable POSTERN_SETUP_TOKEN, and zero users.
// The "any user?" read (one indexed SELECT) runs only when the first two already hold.
export async function resolveAuthBackend(env: Env): Promise<BackendState> {
  if (webmailAuthBackend(env) === "off") return { backend: "off", setupRequired: false };
  if (setupToken(env) === null) return { backend: "native", setupRequired: false };
  return { backend: "native", setupRequired: !(await anyUser(env)) };
}

// Windows (contract 1.5.3). Idle window + absolute cap; expires_at = min(last_seen +
// idle, issued + absolute). Sliding refresh is throttled so a burst writes the row at
// most once per REFRESH_THROTTLE_S (bounds D1 write amplification, C8).
const DEFAULT_IDLE_S = 30 * 60;         // 30 minutes
const DEFAULT_ABSOLUTE_S = 12 * 60 * 60; // 12 hours
const REFRESH_THROTTLE_S = 60;

// Body cap for the mint (#409 part 2). Every gated route funnels through readJson ->
// readBodyCapped (api.ts, #196 audit F6); the ONE unauthenticated endpoint used to
// skip it and call request.json() directly, which is exactly backwards: each attempt
// costs a 210k-iteration PBKDF2, including for an unknown user (by design), so an
// oversized body is the cheapest thing to reject. 4 KiB is ample for
// { username, password } and mirrors the readJson 413 shape.
export const MAX_SESSION_BODY_BYTES = 4 * 1024;

export function idleSeconds(env: Env): number {
  return posInt(env.WEBMAIL_SESSION_IDLE_SECONDS, DEFAULT_IDLE_S);
}
function absoluteSeconds(env: Env): number {
  return posInt(env.WEBMAIL_SESSION_ABSOLUTE_SECONDS, DEFAULT_ABSOLUTE_S);
}
function posInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

// The native session capability set (design-conformance note D2, contract 4). A
// normal hosted account gets read + send + delete (delete meaning empty-its-own-Trash
// within the one shared mailbox, #352) but NOT admin (never reindex or credential
// provisioning; admin is held only by a `both` token). Carried as a SET so the
// authorization gate checks membership rather than collapsing to the single Scope enum.
// `organize` (#685) lets the human door change read state, flags and placement. It is
// snapshotted into the session row at mint, so a session minted before #685 does NOT
// carry it and is refused on those routes until the user logs in again.
export { NATIVE_SESSION_CAPS } from "./caps";
import { NATIVE_SESSION_CAPS } from "./caps";
import { ensureHumanPrincipal } from "./principals";

export interface SessionResolution {
  identity: BoundIdentity;   // the bound From (authoritative sender for this session)
  username: string | null;   // the login that minted it; null on a pre-0015 row (#790)
  /** The human principal behind the session (#854 M2), stable across sign-ins and
   *  renames. null on a row minted before migration 0020. */
  principalId: string | null;
  caps: string[];            // granted capability set, e.g. ["read","send"]
  csrfHash: string;          // sha256hex of the session synchronizer token
  expiresAt: string;         // ISO8601
}

interface SessionRow {
  id_hash: string;
  identity: string;
  display_name: string | null;
  caps: string;
  csrf_hash: string;
  issued_at: string;
  last_seen_at: string;
  expires_at: string;
  revoked: number;
  username: string | null;
  principal_id: string | null;
  // From the LEFT JOIN on smtp_credentials (#790): null when the account row is gone.
  cred_username: string | null;
  cred_disabled: number | null;
  cred_from: string | null;
}

// --- opaque id + hashing ----------------------------------------------------

// 32 bytes of CSPRNG entropy, base64url (no +/=), so the value is a clean cookie token.
function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// --- cookie helpers ---------------------------------------------------------

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

// Build a Set-Cookie for the __Host- session cookie (HttpOnly). The __Host- prefix
// forces Secure + Path=/ + no Domain, so the cookie cannot be scoped to a parent
// domain or set over plaintext. SameSite=Lax so a top-level navigation to /webmail
// still carries it; writes are additionally CSRF-gated.
export function sessionCookie(value: string, maxAgeS: number): string {
  return `${SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeS}`;
}
// The companion CSRF cookie is READABLE by JS (not HttpOnly): the page reads it and
// echoes it in X-Postern-CSRF (double-submit). Same __Host- hardening otherwise.
export function csrfCookie(value: string, maxAgeS: number): string {
  return `${CSRF_COOKIE}=${value}; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeS}`;
}
function clearCookie(name: string, httpOnly: boolean): string {
  const flags = httpOnly ? "HttpOnly; " : "";
  return `${name}=; ${flags}Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

// --- mint / resolve / revoke ------------------------------------------------

interface Minted {
  rawId: string;
  csrfToken: string;
  identity: BoundIdentity;
  caps: string[];
  expiresAt: string;
}

// Verify a native credential and mint a session row. Returns null on a bad credential
// (the caller maps that to a single indistinguishable E_AUTH_FAILED). A fresh opaque id
// is minted every time (session-fixation resistance, contract 1.6): a client-supplied
// id is never adopted.
export async function mintNativeSession(
  env: Env,
  username: string,
  password: string,
): Promise<Minted | null> {
  const account = await authenticateAccount(env, username, password);
  if (!account) return null;
  // null here is an account that changed between the verify and the write (password, or From address): the same answer as a
  // wrong password, because the password that was typed is no longer the account's password.
  return await insertSessionIfCurrent(env, account);
}

// Write a fresh session row for a verified account: a NEW opaque id and CSRF token
// every time (fixation resistance), the minting username (#790, so the account's
// sessions can be ended and re-checked), and the display name for "Sending as".
export async function insertSession(env: Env, account: AuthenticatedAccount): Promise<Minted> {
  const minted = await insertSessionIfCurrent(env, { ...account, secretHash: undefined });
  if (!minted) throw new Error("session insert wrote no row"); // unreachable without a verified hash
  return minted;
}

// The verified-sign-in form: null when the verified hash is no longer the stored one.
async function insertSessionIfCurrent(env: Env, account: AuthenticatedAccount): Promise<Minted | null> {
  const rawId = randomToken();
  const csrfToken = randomToken();
  const idHash = await sha256Hex(rawId);
  const csrfHash = await sha256Hex(csrfToken);
  const now = Date.now();
  const idle = idleSeconds(env);
  const absolute = absoluteSeconds(env);
  const issuedAt = new Date(now).toISOString();
  const expiresMs = Math.min(now + idle * 1000, now + absolute * 1000);
  const expiresAt = new Date(expiresMs).toISOString();
  const caps = NATIVE_SESSION_CAPS.slice();
  // #854 M2: every new session names its human principal. The same per-user code the
  // backfill runs, so the two can never disagree, and a user created after the last
  // backfill still gets one here.
  // A failure on the principal side never blocks a sign-in (#854 M2: a new-side failure
  // falls back to today's behaviour, never a deny). The session then carries no principal,
  // and the self-service routes (#740 S5) ask for a fresh sign-in.
  let principalId: string | null = null;
  try {
    principalId = await ensureHumanPrincipal(env, account.username);
  } catch (err) {
    console.error("session principal lookup failed; minting without one", err instanceof Error ? err.message : String(err));
  }

  // With a verified hash the row is written only while that hash and the From address this
  // sign-in read are still the stored ones, in the same statement, so a password change or a
  // From change landing after the verify cannot leave a session.
  const written = await env.DB.prepare(
    `INSERT INTO webmail_sessions
       (id_hash, identity, display_name, caps, csrf_hash, issued_at, last_seen_at, expires_at, revoked, username, principal_id)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?
     WHERE ? IS NULL OR EXISTS (SELECT 1 FROM smtp_credentials WHERE username = ? AND secret_hash = ? AND from_addr = ? AND disabled = 0)`,
  )
    .bind(idHash, account.fromAddr, account.displayName, caps.join(","), csrfHash, issuedAt, issuedAt, expiresAt,
      account.username, principalId, account.secretHash ?? null, normalizeUsername(account.username), account.secretHash ?? null, account.fromAddr)
    .run();
  if ((written.meta?.changes ?? 0) === 0) return null;

  const identity: BoundIdentity = { from: account.fromAddr };
  if (account.displayName) identity.displayName = account.displayName;
  return { rawId, csrfToken, identity, caps, expiresAt };
}

// End every session of one account (#790, contract 1.10.3): disable, reset, a from
// change, delete and change password all call this. A row minted before migration
// 0015 has no username, so it is matched by its bound identity instead. Returns how
// many sessions ended.
//
// exceptIdHash keeps one session out of the sweep (change password: the caller's own
// session is ROTATED, not ended, so it is neither deleted here nor counted, contract
// 1.10.5).
//
// #1008 (T8): the account's IMAP door credentials end here too, at every one of the call
// sites, so a password change, an operator reset, a From change, a delete and the legacy
// rotate and delete all drop a door connection's credential, not just the browser sessions.
// Personal API tokens are NOT ended here: a password change leaves them live by design (T10),
// and revoke-all is the lever. The count returned is browser sessions only.
export async function endUserSessions(
  env: Env,
  username: string,
  identity: string,
  exceptIdHash?: string,
): Promise<number> {
  const where = "(username = ? OR (username IS NULL AND identity = ?))";
  const res = exceptIdHash === undefined
    ? await env.DB.prepare("DELETE FROM webmail_sessions WHERE " + where)
        .bind(normalizeUsername(username), identity)
        .run()
    : await env.DB.prepare("DELETE FROM webmail_sessions WHERE " + where + " AND id_hash != ?")
        .bind(normalizeUsername(username), identity, exceptIdHash)
        .run();
  // Matched through the password credential row whatever its state, so a delete (which has
  // already revoked it) still reaches the principal's door rows.
  await env.DB.prepare(
    "UPDATE credentials SET revoked_at = ? WHERE type = 'door' AND revoked_at IS NULL AND principal_id IN " +
      "(SELECT principal_id FROM credentials WHERE type = 'password' AND lookup = ?)",
  )
    .bind(new Date().toISOString(), normalizeUsername(username))
    .run();
  return res.meta?.changes ?? 0;
}

// Resolve a presented session cookie to its { identity, caps, csrfHash, expiresAt }, or
// null if absent / unknown / revoked / expired. Performs the throttled sliding refresh
// (contract 1.5.3): bump last_seen_at + expires_at only when last_seen is more than
// REFRESH_THROTTLE_S stale, so a burst of requests writes the row at most once a minute.
// expires_at is re-capped at issued_at + absolute, so the absolute cap always holds.
export async function resolveSession(env: Env, rawId: string): Promise<SessionResolution | null> {
  if (!rawId) return null;
  const idHash = await sha256Hex(rawId);
  // ONE read, joined to the account (#790, contract 1.10.3): a session that names its
  // minting username resolves only while that account exists and is enabled. This
  // closes the race where a sign-in verifies just before a disable and writes its row
  // just after the disable ended the sessions.
  const row = await env.DB.prepare(
    `SELECT s.id_hash, s.identity, s.display_name, s.caps, s.csrf_hash, s.issued_at, s.last_seen_at,
            s.expires_at, s.revoked, s.username, s.principal_id, c.username AS cred_username, c.disabled AS cred_disabled, c.from_addr AS cred_from
       FROM webmail_sessions s LEFT JOIN smtp_credentials c ON c.username = s.username
      WHERE s.id_hash = ? LIMIT 1`,
  )
    .bind(idHash)
    .first<SessionRow>();
  if (!row) return null;
  if (row.revoked) return null;
  if (row.username !== null && (row.cred_username === null || row.cred_disabled === 1)) return null;
  // The address the session stores must be the account's current From: a row written on an
  // address the operator has since changed (by any path) does not resolve.
  if (row.username !== null && row.cred_from !== row.identity) return null;

  const now = Date.now();
  const expMs = Date.parse(row.expires_at);
  if (Number.isFinite(expMs) && now >= expMs) return null; // expired: inert until swept

  const identity: BoundIdentity = { from: row.identity };
  if (row.display_name) identity.displayName = row.display_name;
  const caps = row.caps.split(",").map((c) => c.trim()).filter(Boolean);
  let expiresAt = row.expires_at;

  // Throttled sliding refresh.
  const lastSeenMs = Date.parse(row.last_seen_at);
  if (!Number.isFinite(lastSeenMs) || now - lastSeenMs > REFRESH_THROTTLE_S * 1000) {
    const issuedMs = Date.parse(row.issued_at);
    const idle = idleSeconds(env);
    const absolute = absoluteSeconds(env);
    const cap = Number.isFinite(issuedMs) ? issuedMs + absolute * 1000 : now + absolute * 1000;
    const newExpMs = Math.min(now + idle * 1000, cap);
    expiresAt = new Date(newExpMs).toISOString();
    await env.DB.prepare(
      `UPDATE webmail_sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?`,
    )
      .bind(new Date(now).toISOString(), expiresAt, idHash)
      .run();
  }

  return { identity, username: row.username, principalId: row.principal_id ?? null, caps, csrfHash: row.csrf_hash, expiresAt };
}

// Revoke the session behind a presented cookie (instant, contract 1.5.3). Deletes the
// row so a re-presented cookie resolves to 401.
export async function revokeSession(env: Env, rawId: string): Promise<void> {
  if (!rawId) return;
  const idHash = await sha256Hex(rawId);
  await env.DB.prepare(`DELETE FROM webmail_sessions WHERE id_hash = ?`).bind(idHash).run();
}

// Sweep expired / revoked rows (contract 1.5.3: a cron-triggerable prune). Rows are
// inert before sweeping (resolveSession rejects them); this is housekeeping only.
// Wiring a scheduled trigger is infra (later); exported so it can be called.
export async function pruneExpiredSessions(env: Env): Promise<number> {
  const res = await env.DB.prepare(
    `DELETE FROM webmail_sessions WHERE revoked = 1 OR expires_at <= ?`,
  )
    .bind(new Date(Date.now()).toISOString())
    .run();
  return res.meta?.changes ?? 0;
}

// --- CSRF -------------------------------------------------------------------

// Double-submit + session binding (contract 1.6). The presented X-Postern-CSRF header
// must (1) be non-empty, (2) EQUAL the readable __Host-postern_csrf companion cookie
// (a cross-site caller can neither read the cookie nor set a custom header), and (3)
// hash to the session row csrf_hash (binds the token to THIS session). All three hold.
export async function verifyCsrf(request: Request, csrfHash: string): Promise<boolean> {
  const header = (request.headers.get(CSRF_HEADER) || "").trim();
  if (!header) return false;
  const cookies = parseCookies(request.headers.get("cookie"));
  const cookie = cookies[CSRF_COOKIE] || "";
  if (!timingSafeEqual(header, cookie)) return false;
  const presentedHash = await sha256Hex(header);
  return timingSafeEqual(presentedHash, csrfHash);
}

// Read the raw session id from the request cookie (or "" if absent).
export function sessionCookieValue(request: Request): string {
  return parseCookies(request.headers.get("cookie"))[SESSION_COOKIE] || "";
}

// --- the /api/session endpoints ---------------------------------------------

// Handle POST/GET/DELETE /api/session and POST /api/session/refresh. Same-origin only;
// NOT Bearer-gated (login carries no token), so api.ts routes here BEFORE the token
// gate, mirroring /api/smtp-auth. State-changing verbs (DELETE, refresh) are CSRF-gated
// here (they are past the generic gate). Returns null for a path this does not own.
export async function handleSession(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path !== "/api/session" && path !== "/api/session/refresh" && path !== "/api/session/password") return null;

  const backend = webmailAuthBackend(env);
  const idle = idleSeconds(env);
  // Off (unset included) ignores the cookie everywhere (contract 1.10.6); sign-out
  // still clears it.
  const cookieId = backend === "off" ? "" : sessionCookieValue(request);

  if (path === "/api/session" && request.method === "POST") {
    if (backend === "off") {
      return sjson({ ok: false, error: "E_SESSIONS_DISABLED", authBackend: "off" }, 404);
    }
    // Login CSRF (#409 part 3): a mint is state-changing and carries no token, so an
    // attacker page could otherwise force a victim browser to log into the ATTACKER
    // account (session fixation by proxy). Refuse anything the browser tells us is
    // not same-origin. See crossSiteMint for the exact rule.
    if (crossSiteMint(request, url)) {
      return sjson({ ok: false, error: "E_CROSS_ORIGIN", message: "cross-site sign-in refused" }, 403);
    }
    // Body cap BEFORE any work (#409 part 2). Same 413 shape as api.ts readJson.
    let rawBody: string;
    try {
      rawBody = await readBodyCapped(request, MAX_SESSION_BODY_BYTES);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return sjson({ ok: false, error: "E_PAYLOAD_TOO_LARGE", message: "request body too large" }, 413);
      }
      throw err;
    }
    let body: { username?: unknown; password?: unknown };
    try {
      body = JSON.parse(rawBody) as typeof body;
    } catch {
      return sjson({ ok: false, error: "E_VALIDATION_ERROR", message: "invalid JSON body" }, 400);
    }
    const username = typeof body.username === "string" ? body.username : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!username || !password) {
      return sjson({ ok: false, error: "E_FIELD_MISSING", message: "username and password are required" }, 400);
    }

    // Durable brute-force throttle (#409 part 1, ./auththrottle). A malformed request
    // never reaches here, so a client bug cannot burn an account budget. The gate
    // RESERVES this attempt's slot atomically before the verify, so concurrent guesses
    // are each counted.
    const keys = attemptKeys(request, username);
    let gate;
    try {
      gate = await gateAttempt(env, keys);
    } catch {
      // FAIL-CLOSED: with the counters unreadable we cannot honestly claim the
      // throttle holds, so we refuse rather than let the mint run unthrottled. This
      // costs nothing real -- the mint needs the same D1 to write its session row.
      return unavailable();
    }
    if (!gate.allowed) {
      return throttled(gate.retryAfter);
    }

    // Only a definite credential REJECTION keeps its reservation. An infra error inside
    // mintNativeSession releases it and rethrows, so a D1 outage cannot lock users out
    // (the relay draws the same line).
    let minted;
    try {
      minted = await mintNativeSession(env, username, password);
    } catch (err) {
      await releaseAttempt(env, gate).catch(() => {});
      throw err;
    }
    if (!minted) {
      try {
        await recordFailure(env, keys, gate);
      } catch {
        return unavailable();
      }
      // Constant-time verify + dummy-hash path (smtpcreds.authenticate) means a
      // bad user and a bad password are indistinguishable: one error, no enumeration.
      // The throttle preserves that -- an unknown username is counted and locked out
      // exactly like a known one -- so 429 never becomes an existence oracle.
      return sjson({ ok: false, error: "E_AUTH_FAILED" }, 401);
    }
    try {
      await clearFailures(env, keys, gate);
    } catch {
      return unavailable();
    }
    const h = new Headers({ "content-type": "application/json" });
    h.append("set-cookie", sessionCookie(minted.rawId, idle));
    h.append("set-cookie", csrfCookie(minted.csrfToken, idle));
    return new Response(
      JSON.stringify({
        ok: true,
        identity: { from: minted.identity.from, displayName: minted.identity.displayName },
        capabilities: minted.caps,
        expiresAt: minted.expiresAt,
        csrfToken: minted.csrfToken,
      }),
      { status: 200, headers: h },
    );
  }

  if (path === "/api/session" && request.method === "GET") {
    // whoami / restore. Unauthenticated returns 401 with the authBackend so the client
    // can distinguish sessions-disabled (off -> show BYO-token gate) from logged-out
    // (native -> show the sign-in form). Leaks no identity.
    const rawId = cookieId;
    const resolved = rawId ? await resolveSession(env, rawId) : null;
    if (!resolved) {
      const state = await resolveAuthBackend(env);
      return sjson({ ok: false, authBackend: state.backend, setupRequired: state.setupRequired }, 401);
    }
    // Re-set both cookies with a fresh sliding Max-Age so a reload never strands the
    // session or the CSRF companion (contract 1.5.1). The server stores only hashes and
    // cannot re-mint the raw CSRF token, so it echoes the incoming companion cookie; if
    // it is absent the client must re-login to obtain a new one (rare edge).
    const csrfRaw = parseCookies(request.headers.get("cookie"))[CSRF_COOKIE] || "";
    const h = new Headers({ "content-type": "application/json" });
    h.append("set-cookie", sessionCookie(rawId, idle));
    if (csrfRaw) h.append("set-cookie", csrfCookie(csrfRaw, idle));
    return new Response(
      JSON.stringify({
        ok: true,
        identity: { from: resolved.identity.from, displayName: resolved.identity.displayName },
        capabilities: resolved.caps,
        expiresAt: resolved.expiresAt,
        csrfToken: csrfRaw || undefined,
      }),
      { status: 200, headers: h },
    );
  }

  if (path === "/api/session" && request.method === "DELETE") {
    // Sign out. State-changing, so CSRF-gated (double-submit + session binding). A
    // logged-in client always holds the companion cookie, so this never strands it.
    const rawId = sessionCookieValue(request);
    const resolved = rawId ? await resolveSession(env, rawId) : null;
    if (resolved && !(await verifyCsrf(request, resolved.csrfHash))) {
      return sjson({ ok: false, error: "E_CSRF" }, 403);
    }
    if (rawId) await revokeSession(env, rawId);
    const h = new Headers({ "content-type": "application/json" });
    h.append("set-cookie", clearCookie(SESSION_COOKIE, true));
    h.append("set-cookie", clearCookie(CSRF_COOKIE, false));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: h });
  }

  if (path === "/api/session/password" && request.method === "POST") {
    return await handleChangePassword(request, env, url, cookieId);
  }

  if (path === "/api/session/refresh" && request.method === "POST") {
    // Explicit extend. Sliding refresh also happens on any authed request; this is the
    // deliberate call. CSRF-gated.
    const rawId = cookieId;
    const resolved = rawId ? await resolveSession(env, rawId) : null;
    if (!resolved) return sjson({ ok: false, error: "E_AUTH_FAILED" }, 401);
    if (!(await verifyCsrf(request, resolved.csrfHash))) {
      return sjson({ ok: false, error: "E_CSRF" }, 403);
    }
    const csrfRaw = parseCookies(request.headers.get("cookie"))[CSRF_COOKIE] || "";
    const h = new Headers({ "content-type": "application/json" });
    h.append("set-cookie", sessionCookie(rawId, idle));
    if (csrfRaw) h.append("set-cookie", csrfCookie(csrfRaw, idle));
    return new Response(
      JSON.stringify({ ok: true, expiresAt: resolved.expiresAt }),
      { status: 200, headers: h },
    );
  }

  return sjson({ ok: false, error: "method_not_allowed", message: "unsupported method" }, 405);
}

// POST /api/session/password (#790, contract 1.10.5): self-service change password.
// Order: no Bearer, session, CSRF, same-origin, body cap, validation + policy, THROTTLE,
// verify current, write. The throttle keys are the SIGN-IN keys, so this route is not a
// second guessing channel. A wrong current password is counted but does not end the
// session (that would hand an attacker a cheap sign-out lever). On success the hash is
// replaced (compare-and-set on the verified hash), EVERY session of the account ends,
// and a fresh one is minted for this caller (new id + new CSRF token: fixation).
async function handleChangePassword(request: Request, env: Env, url: URL, rawId: string): Promise<Response> {
  if (request.headers.has("authorization")) {
    return sjson({ ok: false, error: "E_SESSION_REQUIRED", message: "change password needs a signed-in session" }, 403);
  }
  const resolved = rawId ? await resolveSession(env, rawId) : null;
  if (!resolved) return sjson({ ok: false, error: "E_AUTH_FAILED" }, 401);
  if (!(await verifyCsrf(request, resolved.csrfHash))) {
    return sjson({ ok: false, error: "E_CSRF" }, 403);
  }
  if (crossSiteMint(request, url)) {
    return sjson({ ok: false, error: "E_CROSS_ORIGIN", message: "cross-site request refused" }, 403);
  }
  if (resolved.username === null) {
    return sjson({ ok: false, error: "E_REAUTH_REQUIRED", message: "sign in again, then retry" }, 401);
  }
  let rawBody: string;
  try {
    rawBody = await readBodyCapped(request, MAX_SESSION_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return sjson({ ok: false, error: "E_PAYLOAD_TOO_LARGE", message: "request body too large" }, 413);
    }
    throw err;
  }
  let body: { currentPassword?: unknown; newPassword?: unknown };
  try {
    body = JSON.parse(rawBody) as typeof body;
  } catch {
    return sjson({ ok: false, error: "E_VALIDATION_ERROR", message: "invalid JSON body" }, 400);
  }
  const current = typeof body?.currentPassword === "string" ? body.currentPassword : "";
  const next = typeof body?.newPassword === "string" ? body.newPassword : "";
  if (!current || !next) {
    return sjson({ ok: false, error: "E_FIELD_MISSING", message: "currentPassword and newPassword are required" }, 400);
  }
  const policy = passwordProblem(next, resolved.username, current);
  if (policy) return sjson({ ok: false, error: "E_PASSWORD_POLICY", message: policy }, 400);

  const keys = attemptKeys(request, resolved.username);
  let gate;
  try {
    gate = await gateAttempt(env, keys);
  } catch {
    return unavailable();
  }
  if (!gate.allowed) return throttled(gate.retryAfter);

  // The session resolved, so the account existed and was enabled a moment ago; a
  // vanished row here is a race and reads as a plain rejection. An infra error releases
  // the reservation the gate took, as on sign-in.
  let cred: Awaited<ReturnType<typeof lookup>>;
  let ok: boolean;
  try {
    cred = await lookup(env, resolved.username);
    ok = cred && !cred.disabled ? await verifySecret(current, cred.secretHash, cred.username, env) : false;
  } catch (err) {
    await releaseAttempt(env, gate).catch(() => {});
    throw err;
  }
  if (!cred || !ok) {
    try {
      await recordFailure(env, keys, gate);
    } catch {
      return unavailable();
    }
    return sjson({ ok: false, error: "E_AUTH_FAILED" }, 401);
  }
  try {
    await clearFailures(env, keys, gate);
  } catch {
    return unavailable();
  }
  const changed = await setPassword(env, cred.username, await hashSecret(next, env), new Date().toISOString(), cred.secretHash);
  if (!changed) {
    // An operator reset landed between our verify and our write: theirs wins.
    return sjson({ ok: false, error: "E_AUTH_FAILED" }, 401);
  }
  // sessionsEnded counts the OTHER sessions only (contract 1.10.5); the caller's own is
  // rotated: revoked here, then replaced by the fresh one minted below.
  const ended = await endUserSessions(env, cred.username, cred.fromAddr, await sha256Hex(rawId));
  await revokeSession(env, rawId);
  const minted = await insertSession(env, {
    username: cred.username, fromAddr: cred.fromAddr, displayName: cred.displayName,
  });
  const idle = idleSeconds(env);
  const h = new Headers({ "content-type": "application/json" });
  h.append("set-cookie", sessionCookie(minted.rawId, idle));
  h.append("set-cookie", csrfCookie(minted.csrfToken, idle));
  return new Response(
    JSON.stringify({
      ok: true,
      identity: { from: minted.identity.from, displayName: minted.identity.displayName },
      capabilities: minted.caps,
      expiresAt: minted.expiresAt,
      csrfToken: minted.csrfToken,
      sessionsEnded: ended,
      // T10 (#1018): a password change does not revoke personal API tokens, by design; say how
      // many stay live so the user can revoke them if the password change was a response to a leak.
      tokensLive: await liveTokenCount(env, cred.username),
    }),
    { status: 200, headers: h },
  );
}

/** Live personal API tokens of one account (human_token credentials, unrevoked, unexpired). */
async function liveTokenCount(env: Env, username: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM credentials WHERE type = 'human_token' AND revoked_at IS NULL " +
      "AND (expires_at IS NULL OR expires_at > ?) AND principal_id IN " +
      "(SELECT principal_id FROM credentials WHERE type = 'password' AND lookup = ? AND revoked_at IS NULL)",
  )
    .bind(new Date().toISOString(), normalizeUsername(username))
    .first<{ n: number }>();
  return row?.n ?? 0;
}

// Is this mint request cross-site (#409 part 3)? The rule, in order:
//   1. Sec-Fetch-Site, when the browser sent it, is authoritative: only same-origin
//      passes. `none` (a direct user navigation / no initiator) also passes;
//      `same-site` does NOT -- the session cookie is __Host- (host-scoped), so a
//      sibling subdomain is a different security context for this endpoint.
//   2. Otherwise, if an Origin header is present it must equal this request origin.
//      A literal `null` Origin (sandboxed iframe, some redirect chains) therefore
//      fails, which is the intent.
//   3. Neither header: not a browser (curl, the Python client, the MCP server, the
//      test suite). Login CSRF is a browser-only threat and every modern browser
//      sends at least Origin on a POST, so allowing this is not a hole -- and
//      refusing it would break every non-browser API client.
export function crossSiteMint(request: Request, url: URL): boolean {
  const fetchSite = (request.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (fetchSite) return !(fetchSite === "same-origin" || fetchSite === "none");
  const origin = (request.headers.get("origin") || "").trim();
  if (origin) return origin.toLowerCase() !== url.origin.toLowerCase();
  return false;
}

// A tripped lockout (#409 part 1). Retry-After is the standard signal and the
// sign-in UI already handles 429 (webmail/index.html signIn).
export function throttled(retryAfter: number): Response {
  const seconds = Math.max(1, Math.ceil(retryAfter));
  return new Response(
    JSON.stringify({
      ok: false,
      // The code the design contract specifies for this response (webmail-v2-
      // contracts.md 1.5.1). Distinct from the transport-side E_RATE_LIMIT_EXCEEDED
      // in api.ts RETRYABLE, which is an upstream send condition, not an auth gate.
      error: "E_RATE_LIMITED",
      message: "too many failed sign-in attempts",
      retryAfter: seconds,
    }),
    {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": String(seconds) },
    },
  );
}

// The fail-closed answer when the throttle store itself is unreachable: refuse the
// attempt, disclose nothing about the credential, and say so honestly rather than
// returning E_AUTH_FAILED (which would read as a bad password) or proceeding
// unthrottled (which would silently disable the control).
export function unavailable(): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error: "E_AUTH_UNAVAILABLE",
      message: "sign-in temporarily unavailable",
    }),
    { status: 503, headers: { "content-type": "application/json", "retry-after": "30" } },
  );
}

function sjson(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// Constant-time string compare (length may leak; bytes must not).
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}
