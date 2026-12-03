#!/usr/bin/env node
// Postern inbound MX canary (#987, section 4 of #980).
//
// Question it answers: does mail from OUTSIDE our Cloudflare account, resolved through
// public MX, still reach the worker and get stored? It is deliberately independent of the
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
//       response body, address, subject, token or SMTP transcript is ever printed.
//
// Environment (all required; names only appear in the log when one is missing):
//   POSTERN_CANARY_BASE_URL     https://<worker origin>
//   POSTERN_CANARY_READ_TOKEN   token of a runtime identity: scopes ["read"], one address
//   POSTERN_CANARY_TO           that one address (the canary mailbox)
//   POSTERN_CANARY_SMTP_URL     e.g. smtps://smtp.example.net:465 (a third party, outside
//                               our Cloudflare account)
//   POSTERN_CANARY_SMTP_USER / POSTERN_CANARY_SMTP_PASS   its credential
//   POSTERN_CANARY_FROM         envelope and header From for the probe
// Optional: POSTERN_CANARY_TIMEOUT_MS (default 240000), POSTERN_CANARY_POLL_MS (10000).

import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const SUBJECT_PREFIX = "postern-canary ";
const NONCE_BYTES = 16;

export const REQUIRED_ENV = [
  "POSTERN_CANARY_BASE_URL",
  "POSTERN_CANARY_READ_TOKEN",
  "POSTERN_CANARY_TO",
  "POSTERN_CANARY_SMTP_URL",
  "POSTERN_CANARY_SMTP_USER",
  "POSTERN_CANARY_SMTP_PASS",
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
  if (!scope || scope.kind !== "member") return `identity-scope-${typeof scope?.kind === "string" ? scope.kind : "missing"}`;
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

/** Build the probe message. Fixed text; nothing from the environment but the addresses. */
export function buildMessage({ from, to, nonce, now = new Date() }) {
  const lines = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subjectFor(nonce)}`,
    `Date: ${now.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <canary-${nonce}@canary.invalid>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Postern inbound canary probe. Safe to delete.",
    "",
  ];
  return lines.join("\r\n");
}

/** curl config text. Written to a 0600 file so no credential is ever on a command line. */
export function curlConfig({ url, user, pass, from, to, file }) {
  const q = (v) => `"${String(v).replace(/[\\"\r\n]/g, "")}"`;
  return [
    `url = ${q(url)}`,
    `user = ${q(`${user}:${pass}`)}`,
    `mail-from = ${q(from)}`,
    `mail-rcpt = ${q(to)}`,
    `upload-file = ${q(file)}`,
    "ssl-reqd",
    "silent",
    "show-error",
    "max-time = 60",
    "",
  ].join("\n");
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

function sendProbe(env, nonce) {
  const dir = mkdtempSync(join(tmpdir(), "canary-"));
  try {
    const msgFile = join(dir, "msg.eml");
    const cfgFile = join(dir, "curl.cfg");
    writeFileSync(msgFile, buildMessage({ from: env.POSTERN_CANARY_FROM, to: env.POSTERN_CANARY_TO, nonce }), { mode: 0o600 });
    writeFileSync(cfgFile, curlConfig({
      url: env.POSTERN_CANARY_SMTP_URL,
      user: env.POSTERN_CANARY_SMTP_USER,
      pass: env.POSTERN_CANARY_SMTP_PASS,
      from: env.POSTERN_CANARY_FROM,
      to: env.POSTERN_CANARY_TO,
      file: msgFile,
    }), { mode: 0o600 });
    // stdout/stderr are captured and DISCARDED: curl's message can carry a host or an
    // address, and C4 allows the exit code only.
    const r = spawnSync("curl", ["--config", cfgFile], { stdio: ["ignore", "pipe", "pipe"], timeout: 90000 });
    return r.status ?? 255;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  const code = io.sendProbe(env, nonce);
  log(`smtp send exit=${code}`);
  if (code !== 0) { log("canary RED: the external probe could not be handed to the sender"); return 1; }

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
