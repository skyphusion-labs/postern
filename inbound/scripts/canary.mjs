#!/usr/bin/env node
// Postern inbound MX canary (#987, section 4 of #980).
//
// Question it answers: does mail sent by Cloudflare Email Sending from a separate zone (the
// account may be the same one as the worker's) reach the worker and get stored? That the
// probe really crosses public MX is shown only by the injection control on #987, not assumed.
// It is deliberately independent of the
// outbound path: it never calls POST /api/send, so an outbound fault cannot turn it red
// and a broken MX or Email Routing rule cannot hide behind a working send (threat model
// TM-PN1203-ERNST C2).
//
// Controls implemented here (ids from the threat model):
//   C1  a fresh crypto nonce per run (16 random bytes), an EXACT subject match on the
//       whole nonce, and the matched row's server `receivedAt` must be later than the run
//       start (taken from the worker's own Date header, so runner clock skew cannot
//       decide it). Any missing input is a FAILURE (exit 1), never a skip.
//   C3  the reader must be a read-only identity bound to ONE address. Before it sends
//       anything the canary asks GET /api/whoami and refuses (RED) unless the identity
//       scope is that one address and the capabilities are exactly ["read"]. A read
//       identity under AGENT_READ_SCOPE unset or estate reads the whole estate unless it
//       was minted with ownRead:true (#987), and that is caught here, not assumed.
//   C4  public logs: status codes, counts and an 8-character nonce prefix only. No
//       response body, address, subject, token, account id or provider message is ever printed.
//
// Environment (all required; names only appear in the log when one is missing):
//   POSTERN_CANARY_BASE_URL     https://<worker origin>
//   POSTERN_CANARY_READ_TOKEN   token of a runtime identity: scopes ["read"], one address
//   POSTERN_CANARY_TO           that one address (the canary mailbox)
//   POSTERN_CANARY_CF_ACCOUNT_ID  the Cloudflare account that sends the probe
//   POSTERN_CANARY_CF_TOKEN       a token scoped to Email Sending on ONE sender zone, nothing else
//   POSTERN_CANARY_FROM           the probe From, an address on that sender zone. The zone is
//                                 NOT the canary's mail domain and NOT the outbound smoke's
//                                 From domain, and is not in TRUSTED_SENDER_DOMAINS.
// The probe goes out through the Cloudflare Email Sending REST API (no postern code in the
// path). If that provider is down the canary shares only the provider, which gives a false
// RED, never a false GREEN. Whether the probe really crosses public MX into Email Routing
// is what the injected-failure control proves; it is not assumed.
// Optional: POSTERN_CANARY_TIMEOUT_MS (default 240000), POSTERN_CANARY_POLL_MS (10000).

import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

export const SUBJECT_PREFIX = "postern-canary ";
const NONCE_BYTES = 16;

export const REQUIRED_ENV = [
  "POSTERN_CANARY_BASE_URL",
  "POSTERN_CANARY_READ_TOKEN",
  "POSTERN_CANARY_TO",
  "POSTERN_CANARY_CF_ACCOUNT_ID",
  "POSTERN_CANARY_CF_TOKEN",
  "POSTERN_CANARY_FROM",
];

/** Names of the required variables that are unset or empty. Names only, never values. */
export function missingEnv(env) {
  return REQUIRED_ENV.filter((name) => !env[name]);
}

/** A fresh nonce: 32 hex characters from the CSPRNG. `rand` is injectable for tests. */
export function makeNonce(rand = randomBytes) {
  return rand(NONCE_BYTES).toString("hex");
}

export const subjectFor = (nonce) => `${SUBJECT_PREFIX}${nonce}`;

/** The 8-character prefix the log is allowed to show. */
export const nonceTag = (nonce) => nonce.slice(0, 8);

/**
 * C3 guard over a GET /api/whoami body. Returns null when the identity is the one the
 * canary is allowed to use, else a short reason code (never a value from the body).
 */
export function whoamiProblem(body, address) {
  if (!body || body.ok !== true) return "whoami-not-ok";
  const scope = body.identityScope;
  // Only a known kind is named; any other string from the body prints as "unknown" (C4).
  if (!scope || scope.kind !== "member") return `identity-scope-${scope?.kind === "estate" ? "estate" : scope?.kind === undefined ? "missing" : "unknown"}`;
  const addrs = Array.isArray(scope.addresses) ? scope.addresses : [];
  const want = String(address).trim().toLowerCase();
  if (addrs.length !== 1 || String(addrs[0]).trim().toLowerCase() !== want) return "identity-scope-not-the-canary-address";
  const caps = Array.isArray(body.capabilities) ? [...body.capabilities].sort() : null;
  if (!caps || caps.length !== 1 || caps[0] !== "read") return "capabilities-not-read-only";
  if (Array.isArray(body.delegations) && body.delegations.length > 0) return "identity-holds-delegations";
  return null;
}

/**
 * C1 decision over one list page. `items` is GET /api/messages?direction=inbound.
 * `runStartMs` is the SERVER time taken before the probe was sent.
 * Returns { ok, reason }. Reasons: match | no-row | stale | wrong-direction.
 */
export function findProbe(items, nonce, runStartMs) {
  const subject = subjectFor(nonce);
  const rows = Array.isArray(items) ? items.filter((m) => m && m.subject === subject) : [];
  if (rows.length === 0) return { ok: false, reason: "no-row" };
  let sawStale = false;
  let sawOutbound = false;
  for (const m of rows) {
    if (m.direction !== "inbound") { sawOutbound = true; continue; }
    const t = Date.parse(m.receivedAt);
    if (!Number.isFinite(t) || t <= runStartMs) { sawStale = true; continue; }
    return { ok: true, reason: "match" };
  }
  return { ok: false, reason: sawStale ? "stale" : sawOutbound ? "wrong-direction" : "no-row" };
}

/** The Email Sending REST request body. Fixed text; nothing from the environment but the addresses. */
export function sendBody({ from, to, nonce }) {
  return {
    from: { address: from, name: "Postern canary" },
    to,
    subject: subjectFor(nonce),
    text: "Postern inbound canary probe. Safe to delete.",
  };
}

/** Pure reading of an Email Sending response: ok only on HTTP 200, success true, and no permanent bounce. */
export function readSendResponse(status, json) {
  const r = json && typeof json === "object" ? json.result ?? {} : {};
  const count = (k) => (Array.isArray(r[k]) ? r[k].length : 0);
  const counts = { delivered: count("delivered"), queued: count("queued"), bounced: count("permanent_bounces") };
  const ok = status === 200 && json?.success === true && counts.bounced === 0 && counts.delivered + counts.queued > 0;
  return { ok, status, counts };
}

function log(line) { console.log(line); }

async function get(base, path, token) {
  const res = await fetch(`${base}${path}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20000),
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON: never printed */ }
  return { status: res.status, json, date: res.headers.get("date") };
}

async function sendProbe(env, nonce) {
  let res;
  try {
    res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.POSTERN_CANARY_CF_ACCOUNT_ID)}/email/sending/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.POSTERN_CANARY_CF_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(sendBody({ from: env.POSTERN_CANARY_FROM, to: env.POSTERN_CANARY_TO, nonce })),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    return { ok: false, status: 0, counts: { delivered: 0, queued: 0, bounced: 0 } };
  }
  let json = null;
  try { json = await res.json(); } catch { /* never printed */ }
  return readSendResponse(res.status, json);
}

export async function run(env = process.env, io = { get, sendProbe, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: Date.now }) {
  const missing = missingEnv(env);
  if (missing.length > 0) {
    log(`canary RED: required settings are not set (${missing.join(", ")}). An enabled canary with a missing secret is a failure, never a skip.`);
    return 1;
  }
  const base = env.POSTERN_CANARY_BASE_URL.replace(/\/+$/, "");
  const token = env.POSTERN_CANARY_READ_TOKEN;
  const timeoutMs = Number(env.POSTERN_CANARY_TIMEOUT_MS) || 240000;
  const pollMs = Number(env.POSTERN_CANARY_POLL_MS) || 10000;

  // C3: prove the reader is what we think it is before anything is sent.
  let who;
  try { who = await io.get(base, "/api/whoami", token); } catch { who = { status: 0, json: null, date: null }; }
  log(`whoami status=${who.status}`);
  if (who.status !== 200) { log("canary RED: whoami was not 200 (reader credential or worker unreachable)"); return 1; }
  const problem = whoamiProblem(who.json, env.POSTERN_CANARY_TO);
  if (problem) { log(`canary RED: reader identity check failed (${problem})`); return 1; }

  // C1: the run start is the SERVER's clock (Date header, one-second resolution, so the
  // true start is never later than this). Without it the run cannot be judged.
  const serverStart = Date.parse(who.date ?? "");
  if (!Number.isFinite(serverStart)) { log("canary RED: worker answered without a usable Date header"); return 1; }

  const nonce = makeNonce();
  log(`canary nonce=${nonceTag(nonce)}`);
  const sent = await io.sendProbe(env, nonce);
  log(`send status=${sent.status} delivered=${sent.counts.delivered} queued=${sent.counts.queued} bounced=${sent.counts.bounced}`);
  if (!sent.ok) { log("canary RED: the external probe could not be handed to the sender"); return 1; }

  const t0 = io.now();
  let polls = 0;
  let last = { status: 0, items: 0, reason: "no-row" };
  while (io.now() - t0 < timeoutMs) {
    polls++;
    let res;
    try { res = await io.get(base, "/api/messages?direction=inbound&limit=50", token); } catch { res = { status: 0, json: null }; }
    const items = Array.isArray(res.json?.items) ? res.json.items : [];
    const verdict = res.status === 200 ? findProbe(items, nonce, serverStart) : { ok: false, reason: "list-not-200" };
    last = { status: res.status, items: items.length, reason: verdict.reason };
    if (verdict.ok) {
      log(`canary GREEN: nonce=${nonceTag(nonce)} arrived after ${Math.round((io.now() - t0) / 1000)}s (polls=${polls})`);
      return 0;
    }
    await io.sleep(pollMs);
  }
  log(`canary RED: no matching inbound row for nonce=${nonceTag(nonce)} after ${Math.round(timeoutMs / 1000)}s (polls=${polls}, last list status=${last.status}, items=${last.items}, reason=${last.reason})`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().then((code) => process.exit(code), () => { log("canary RED: unexpected error"); process.exit(1); });
}
