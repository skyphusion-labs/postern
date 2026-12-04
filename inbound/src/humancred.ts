// Human bearer credentials (postern#1008, threat model TM-PN1203C T1 to T6, T15).
//
// Two kinds of Bearer value belong to a HUMAN principal, both stored in `credentials`
// as a sha256 lookup with no secret column:
//   - a personal API token (`human_token`, value prefix `pst_`), made on the webmail
//     token page, independent of the password;
//   - a door credential (`door`, value prefix `psd_`), minted by the IMAP door login
//     route after a good password check, short idle life.
//
// The prefix decides the credential type BEFORE any query, so a token value never
// touches the door path and the reverse, and neither is ever tried as a webmail cookie.
// This module only RESOLVES a presented value. Minting, listing and revoking live with
// the routes that own them.

import { NATIVE_SESSION_CAPS } from "./caps";
import { IdentityStoreUnavailable } from "./agentidentities";
import { sha256Hex, type BoundIdentity } from "./sendidentity";

export const HUMAN_TOKEN_PREFIX = "pst_";
export const DOOR_CREDENTIAL_PREFIX = "psd_";
export const HUMAN_TOKEN_TYPE = "human_token";
export const DOOR_CREDENTIAL_TYPE = "door";

/** The most a human credential can ever carry (T4). `both`, `imap`, `admin` and `door`
 *  are never in it, so none can come out of a human credential, even a hand-edited row. */
export const HUMAN_CAP_CEILING: readonly string[] = ["read", "send", "delete", "organize"];

/** Caps a freshly minted token carries when the user names none (D2: no `delete`). */
export const HUMAN_TOKEN_DEFAULT_CAPS: readonly string[] = ["read", "send"];

/** A door credential's sliding idle life and absolute life, in milliseconds. */
export const DOOR_IDLE_MS = 30 * 60 * 1000;
export const DOOR_ABSOLUTE_MS = 24 * 60 * 60 * 1000;

/** `last_used_at` is written at most this often, so a burst of requests is one write. */
const USE_WRITE_THROTTLE_MS = 60 * 1000;

/** A door credential counts as IN USE for this long after its last recorded use (#1037 M3).
 *  It must exceed the use-write throttle above (a live connection's last_used_at can lag by
 *  that much) plus the door's check interval plus its miss allowance
 *  (imap/posternimap/config.py DOOR_IN_USE_WINDOW_SECONDS mirrors it and a test pins the
 *  arithmetic). At the cap, only credentials idle longer than this are evicted. */
export const DOOR_IN_USE_WINDOW_MS = 5 * 60 * 1000;

export type HumanCredKind = "token" | "door";

export interface HumanBearerHit {
  /** credentials.id of the presented value. */
  credentialId: string;
  humanCred: HumanCredKind;
  principalId: string;
  identity: BoundIdentity;
  caps: string[];
}

/** Which kind of human credential a presented Bearer value claims to be, by prefix only. */
export function humanCredKindOf(value: string): HumanCredKind | null {
  if (value.startsWith(HUMAN_TOKEN_PREFIX)) return "token";
  if (value.startsWith(DOOR_CREDENTIAL_PREFIX)) return "door";
  return null;
}

/** Stored caps intersected with the ceiling, in ceiling order. Malformed input is no caps. */
export function ceilingCaps(stored: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return HUMAN_CAP_CEILING.filter((c) => parsed.includes(c));
}

interface HumanRow {
  id: string;
  principal_id: string;
  caps: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  from_addr: string;
  display_name: string | null;
}

// ONE read, joined to the live account (T5, T6): the credential must be live, its principal
// must be a human and enabled, and the address is the live smtp_credentials.from_addr of the
// account behind that principal, never a snapshot and never principal_addresses.
const RESOLVE_SQL =
  "SELECT c.id, c.principal_id, c.caps, c.created_at, c.last_used_at, c.expires_at, " +
  "u.from_addr, u.display_name " +
  "FROM credentials c " +
  "JOIN principals p ON p.id = c.principal_id AND p.kind = 'human' AND p.disabled_at IS NULL " +
  "JOIN credentials pw ON pw.principal_id = p.id AND pw.type = 'password' AND pw.revoked_at IS NULL " +
  "JOIN smtp_credentials u ON u.username = pw.lookup AND u.disabled = 0 " +
  "WHERE c.type = ? AND c.lookup = ? AND c.revoked_at IS NULL LIMIT 1";

/**
 * Resolve a presented `pst_` or `psd_` Bearer value to a human credential, or null.
 *
 * Read on every request, no cache: that is what makes a revoke, a disable, a delete and a
 * From change take effect on the very next request. A read failure throws
 * IdentityStoreUnavailable (503), never null and never a fall-through to a weaker answer.
 */
export async function resolveHumanBearer(
  env: Env,
  value: string,
  allowedDomain: string,
  now = Date.now(),
): Promise<HumanBearerHit | null> {
  const kind = humanCredKindOf(value);
  if (kind === null) return null;
  const type = kind === "token" ? HUMAN_TOKEN_TYPE : DOOR_CREDENTIAL_TYPE;
  const lookup = await sha256Hex(value);
  let row: HumanRow | null;
  try {
    row = await env.DB.prepare(RESOLVE_SQL).bind(type, lookup).first<HumanRow>();
  } catch (err) {
    console.error("human credential lookup failed", err instanceof Error ? err.message : String(err));
    throw new IdentityStoreUnavailable("identity store unavailable");
  }
  if (!row) return null;

  const created = Date.parse(row.created_at);
  if (!Number.isFinite(created)) return null;
  if (row.expires_at !== null) {
    const exp = Date.parse(row.expires_at);
    if (!Number.isFinite(exp) || exp <= now) return null;
  }
  if (kind === "door") {
    if (created + DOOR_ABSOLUTE_MS <= now) return null;
    const last = row.last_used_at !== null ? Date.parse(row.last_used_at) : created;
    if (!Number.isFinite(last) || last + DOOR_IDLE_MS <= now) return null;
  }

  const from = row.from_addr.trim().toLowerCase();
  if (from.split("@")[1] !== allowedDomain.toLowerCase()) return null;

  // A door credential holds the webmail session set (the IMAP login is the same human);
  // a token holds what it was minted with. Both pass through the ceiling at resolve.
  const caps = ceilingCaps(kind === "door" ? JSON.stringify(NATIVE_SESSION_CAPS) : row.caps);
  if (caps.length === 0) return null;

  await touch(env, row, now);

  const identity: BoundIdentity = { from };
  if (row.display_name) identity.displayName = row.display_name;
  return { credentialId: row.id, humanCred: kind, principalId: row.principal_id, identity, caps };
}

/** Record use, at most once a minute. A failed write never fails the request. */
async function touch(env: Env, row: HumanRow, now: number): Promise<void> {
  const last = row.last_used_at !== null ? Date.parse(row.last_used_at) : 0;
  if (Number.isFinite(last) && now - last < USE_WRITE_THROTTLE_MS) return;
  try {
    await env.DB.prepare("UPDATE credentials SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL")
      .bind(new Date(now).toISOString(), row.id)
      .run();
  } catch (err) {
    console.error("human credential last_used_at write failed", err instanceof Error ? err.message : String(err));
  }
}
