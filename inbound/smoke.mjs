#!/usr/bin/env node
// Postern v1.0 clean-deploy smoke (issue #25 / CONTRACT section 7).
//
// Drives a DEPLOYED Postern instance through the v1.0 acceptance path and
// asserts on the STRUCTURED store/API state (not on prose). Zero operator-
// specific assumptions: everything comes from env vars or flags, no domains,
// accounts, or resource names are baked in.
//
// What it checks (CONTRACT section 7):
//   0. The live instance is serving the version this run is supposed to measure.
//      POSTERN_EXPECT_VERSION names it and GET /health answers; the script polls
//      until they agree and FAILS on the timeout. Unset, the run is not pinned and
//      says so as a GAP. See pinToVersion() for why this is leg 0 and not a nicety.
//   1. The instance is live (GET /health) and the API token works.
//   2. POST /api/send accepts a message and the sent copy lands in the store
//      (GET /api/messages?direction=outbound finds it; GET /api/messages/{id}
//      returns it). This is the outbound + store half and needs no inbound MX.
//   3. POST /api/reply to a stored message threads (shared thread_id) and its
//      sent copy is in the store too.
//   4. (full mode, --expect-inbound) An inbound message delivered to the
//      operator's domain appears in GET /api/messages and is findable via
//      GET /api/search?q=. This leg requires a real domain on Cloudflare Email
//      Routing pointed at the deployed worker, so it is opt-in: the operator
//      sends a real email to a watched address, the script polls the store.
//   5. The deployed worker REFUSES malformed filters (direction, field,
//      hasAttachment, seen, lens+direction). Read-only, no side effects: it is the
//      negative half that makes every 200 above mean something.
//   6. Read state + placement on the message this run created: /api/messages/seen,
//      /api/messages/flags, /api/messages/move (archive and back). These demand the
//      `organize` scope (#685): with POSTERN_ORGANIZE_TOKEN set the round-trip runs; with
//      it unset the section asserts the live worker REFUSES the read token instead, and
//      reports the round-trip as a GAP. Each verified by
//      reading the state back, and each restored afterwards.
//   7. /api/folders answers with server-authoritative counts, and the count moves
//      when this run files its own message.
//   8. Attachments: a send WITH an attachment, then the bytes read back byte-for-byte
//      from /api/messages/{id}/attachments/0. The read-back is POLLED (bounded): the
//      store persists attachment rows + bytes out of band, after the send answers.
//   9. Drafts are identity-owned: a read-scoped token is refused by the SCOPE
//      gate (403); a static send-scoped token clears scope but is refused by
//      the IDENTITY gate (E_IDENTITY_REQUIRED, needs POSTERN_SEND_TOKEN set to
//      a bearer distinct from POSTERN_API_TOKEN). With POSTERN_IDENTITY_TOKEN
//      set, the full draft lifecycle runs and cleans up after itself.
//  10. With POSTERN_DELETE_TOKEN set, this run hard-deletes the messages it created,
//      so a repeated smoke does not accumulate mail in the operator's store.
//  11. The version did not change under the run. /health is re-read after the last
//      leg and a different answer VOIDS the run, because the checks above would then
//      be split across two versions.
//
// Deliberately NOT covered here, because both need operator-specific configuration
// this script refuses to assume: the webmail SESSION path (needs
// WEBMAIL_AUTH_BACKEND=native plus a real credential) and FILE_ALSO_UNDER routing
// (needs the operator's own address map). Named so their absence is a decision on the
// record rather than an oversight.
//
// Usage:
//   POSTERN_BASE_URL=https://postern.<acct>.workers.dev \
//   POSTERN_API_TOKEN=<read-scoped or both-scoped bearer> \
//   POSTERN_SEND_TOKEN=<send-scoped bearer, optional; defaults to POSTERN_API_TOKEN> \
//   POSTERN_FROM=noreply@<your-domain> \
//   POSTERN_TO=<a-mailbox-you-can-read>@<your-domain> \
//   POSTERN_ORGANIZE_TOKEN=<organize-scoped bearer, optional; unlocks the seen/flags/move \
//                            round-trip. Unset = that section asserts the 403 instead> \
//   POSTERN_NO_ORGANIZE_TOKEN=<a bearer that MUST be refused on the organize routes, \
//                            optional; unlocks the regression guard in leg 6> \
//   POSTERN_IDENTITY_TOKEN=<per-identity send token, optional; unlocks the drafts leg> \
//   POSTERN_DELETE_TOKEN=<delete-scoped bearer, optional; unlocks cleanup> \
//   POSTERN_EXPECT_VERSION=<the version the instance MUST be serving, e.g. 1.5.0 or \
//                            v1.5.0; optional but strongly recommended on a release \
//                            path. Unset = the run is not pinned and reports a GAP> \
//   node smoke.mjs [--expect-inbound] [--inbound-subject "..."] [--timeout-ms 120000] \
//                  [--version-timeout-ms 120000]
//
// Exit 0 = all asserted checks passed. Non-zero = first failure (printed).

import { describeFailure } from "./smoke-detail.mjs";

let passed = 0;

/*
 * THE COVERAGE LEDGER (#720)
 *
 * A declared GAP is only the truth if it can be PRINTED. Every gap() call site used to
 * be inline and downstream of fatal asserts in the same leg, and fail() ends the run
 * with process.exit(1), so ONE failed probe erased the coverage statement for everything
 * behind it.
 *
 * Measured on two real v1.6.0 tag deploys. Both carried the SAME uncovered property
 * (POSTERN_NO_ORGANIZE_TOKEN empty, so the refusal arm was uncoverable in both), and
 * only the green one said so:
 *
 *   run 37945846771 (red, a 401 on the leg 6 grant probe)  0 GAP, 0 NOT COVERED, 0 summary
 *   run 37946760315 (green, same step, correct token)      2 GAP, 2 NOT COVERED, 1 summary
 *
 * The red run published no coverage statement of any kind. A reader grepping it for GAP
 * gets zero hits, which greps identically to a fully covered run. So the ABSENCE of a
 * GAP line meant EITHER "this property was covered" OR "the run never reached the
 * declaration", and removing exactly that ambiguity is what the mechanism is for. A
 * check that cannot distinguish two states reports the reassuring one.
 *
 * Coverage is therefore a LEDGER with THREE states, not a side effect of control flow:
 *
 *   declare(id, why)  UNCOVERED, and known from CONFIG before any probe runs. An empty
 *                     POSTERN_NO_ORGANIZE_TOKEN makes the refusal arm uncoverable
 *                     whatever happens later, so it is stated up front and printed at
 *                     once. Independent of control flow is the whole point: it lands on
 *                     the log even if leg 0 dies.
 *   pending(id, why)  UNDECIDED. Whether the round trip is coverable depends on a LIVE
 *                     answer (can this token organize?), so it cannot be known at
 *                     startup and must not be guessed.
 *   gap(id)           resolve a pending property as UNCOVERED.
 *   covered(id)       resolve a pending property as COVERED.
 *
 * and reportCoverage() runs from process.on("exit"), which is the ONLY hook that
 * survives process.exit(). A try/finally around the legs would not work: a hard exit
 * does not unwind, so the block never runs.
 *
 * Anything still PENDING when the run ends prints as NOT REACHED. That is the state the
 * old two-way mechanism could not express, and it is a different fact from both
 * "covered" and "declared uncovered": it says the run stopped before deciding.
 */
const ledger = new Map();

function declare(id, why) {
  ledger.set(id, { state: "uncovered", why });
  console.log(`GAP   ${why} -- NOT COVERED by this run`);
}

function pending(id, why) {
  ledger.set(id, { state: "pending", why });
}

function gap(id) {
  const e = ledger.get(id);
  // A gap() for a property nobody registered is a BUG IN THIS FILE, and it must be loud
  // rather than silently absent from the ledger: an unregistered property is invisible
  // to the reconciliation below, which is the failure being fixed.
  if (!e) return fail(`internal: gap() for an unregistered property "${id}"`);
  ledger.set(id, { ...e, state: "uncovered" });
  console.log(`GAP   ${e.why} -- NOT COVERED by this run`);
}

function covered(id) {
  const e = ledger.get(id);
  if (!e) return fail(`internal: covered() for an unregistered property "${id}"`);
  ledger.set(id, { ...e, state: "covered" });
}

let coverageReported = false;
function reportCoverage(code) {
  if (coverageReported) return;
  coverageReported = true;
  const entries = [...ledger.entries()];
  for (const [id, e] of entries.filter(([, e2]) => e2.state === "pending")) {
    console.log(`GAP   ${e.why} -- NOT REACHED by this run (${id} was never decided)`);
  }
  if (entries.length === 0) {
    // Reachable: required() exits 2 while cfg is still being built, which is before any
    // property is registered. Saying "0 properties NOT COVERED" there would be the
    // reassuring reading of a run that measured nothing.
    console.log("\nCOULD NOT MEASURE: the run ended before it declared any coverage.");
    return;
  }
  const open = entries.filter(([, e]) => e.state !== "covered").length;
  const verdict =
    code === 0 ? `PASS: ${passed} checks green.` : `FAILED (exit ${code}) after ${passed} checks green.`;
  // Stated in BOTH directions on purpose. "0 properties NOT COVERED" and no coverage
  // line at all used to be the same output, so a fully covered run was indistinguishable
  // from a run whose ledger never printed.
  const coverage = open
    ? ` ${open} property(ies) NOT COVERED -- see GAP lines above.`
    : " 0 properties NOT COVERED.";
  console.log(`\n${verdict}${coverage}`);
}
process.on("exit", reportCoverage);

const cfg = {
  baseUrl: required("POSTERN_BASE_URL").replace(/\/+$/, ""),
  readToken: required("POSTERN_API_TOKEN"),
  sendToken: process.env.POSTERN_SEND_TOKEN || required("POSTERN_API_TOKEN"),
  from: required("POSTERN_FROM"),
  to: process.env.POSTERN_TO || "",
  organizeToken: process.env.POSTERN_ORGANIZE_TOKEN || "",
  // A token the operator asserts must NOT reach the organize routes. Used only to
  // prove the scope wall still refuses; never used to perform a write.
  noOrganizeToken: process.env.POSTERN_NO_ORGANIZE_TOKEN || "",
  identityToken: process.env.POSTERN_IDENTITY_TOKEN || "",
  deleteToken: process.env.POSTERN_DELETE_TOKEN || "",
  // The version this run REQUIRES the live instance to report. A leading "v" is
  // stripped so a caller can pass the git tag (v1.5.0) or the bare semver (1.5.0)
  // without the workflow having to munge it. Empty = unpinned; see pinToVersion().
  expectVersion: (process.env.POSTERN_EXPECT_VERSION || "").trim().replace(/^v/, ""),
  expectInbound: process.argv.includes("--expect-inbound"),
  inboundSubject: flag("--inbound-subject"),
  timeoutMs: Number(flag("--timeout-ms") || 120000),
  // Separate from --timeout-ms (the inbound MX poll) on purpose: this one bounds how
  // long the edge is given to converge on the expected version, which is a different
  // question with a different right answer.
  versionTimeoutMs: Number(flag("--version-timeout-ms") || 120000),
};

/*
 * Register all four coverage properties NOW, before any probe runs.
 *
 * Two are a pure function of config, so they are DECLARED uncovered here and printed
 * immediately. The other two depend on a live answer, so they start PENDING and the run
 * must resolve them; if it dies first they print as NOT REACHED rather than vanishing.
 */
if (cfg.expectVersion) {
  // The `why` names the PROPERTY, never the state: it is printed verbatim after
  // "GAP" when the run ends before deciding, so a state-shaped phrase reads as
  // nonsense there.
  pending("version-pin", `every check measured the one pinned version ${cfg.expectVersion}`);
} else {
  // Named precisely: the risk is not "no version check", it is that a run during a
  // deploy can measure the version being replaced.
  declare(
    "version-pin",
    `this run is NOT pinned: POSTERN_EXPECT_VERSION is unset, so it measures whatever ` +
      `${cfg.baseUrl} is serving, which during a deploy can be the PREVIOUS version`,
  );
}
if (cfg.noOrganizeToken) {
  pending("organize-refusal", "a token that must NOT organize is refused");
} else {
  declare(
    "organize-refusal",
    "a token that must NOT organize is refused (set POSTERN_NO_ORGANIZE_TOKEN to cover it)",
  );
}
pending("organize-roundtrip", "the seen / flags / move state round-trip (needs an organize-scoped token)");
pending("folder-counts", "folder counts move on a file (needs an organize-scoped token)");

function required(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`FATAL: ${name} is required (no default; supply your own value)`);
    process.exit(2);
  }
  return v;
}
function flag(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : "";
}

function ok(msg) { passed++; console.log(`  ok  ${msg}`); }
function fail(msg, detail) {
  console.error(`FAIL  ${msg}`);
  // Status and counts only (#987): this log is public, and a whole response can carry
  // message fields. describeFailure is an allowlist; see smoke-detail.mjs.
  if (detail !== undefined) console.error(describeFailure(detail));
  process.exit(1);
}
function assert(cond, msg, detail) { cond ? ok(msg) : fail(msg, detail); }

function emailsEqual(a, b) {
  return String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();
}

async function api(method, path, { body, auth = true, scope = "read", token } = {}) {
  const headers = { "content-type": "application/json" };
  if (auth) {
    // `organize` is NOT a scope keyword here on purpose: which token can organize is
    // resolved once against the live worker in leg 6 and then passed as `token`, so
    // there is no second place that could hold a different opinion about it.
    const bearer = token || (scope === "send" ? cfg.sendToken : cfg.readToken);
    headers.authorization = `Bearer ${bearer}`;
  }
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, json };
}

/** Raw bytes (attachments): the response is a file, not JSON. */
async function apiBytes(path, { token } = {}) {
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    headers: { authorization: `Bearer ${token || cfg.readToken}` },
  });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, bytes: buf, contentType: res.headers.get("content-type") || "" };
}

/** A filter the worker must REFUSE. The negative half of every positive above. */
async function refuses(path, what) {
  const res = await api("GET", path);
  assert(
    res.status === 400 && res.json?.error === "E_VALIDATION_ERROR",
    `${what} is refused with 400 E_VALIDATION_ERROR`,
    { path, status: res.status, body: res.json },
  );
}

/** One message summary by id, or null. */
async function summary(id) {
  const res = await api("GET", `/api/messages/${encodeURIComponent(id)}`);
  return res.json?.message ?? null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tag = `postern-smoke ${new Date().toISOString()} ${Math.random().toString(36).slice(2, 10)}`;

/**
 * Poll a stored message until it reports at least `want` attachments.
 *
 * A send answers BEFORE its attachments are persisted: store.put hands
 * storeAttachments (the D1 metadata rows + the R2 objects) to ctx.waitUntil, which by
 * definition runs after the response returns. So an immediate read-back can honestly
 * see attachments: [] on a message that is about to have them, which is exactly what
 * the v1.3.0 deploy hit -- leg 8 read ~125ms after the 200 and saw none, while the same
 * messageId carried its part when probed minutes later. The unit suite cannot catch
 * this: makeFakeEnv settle() awaits precisely those waitUntil promises, and the live
 * probe has no settle. Same property holds for inbound attachments; it is a property of
 * the store, not of the send path, and the deferral is deliberate (the send stays fast).
 *
 * Bounded on purpose: a REAL persistence failure must still fail this leg rather than
 * hang it, so we return whatever the last read saw once the deadline passes and let the
 * caller assertion speak. Returns how long we waited so the latency is visible in the
 * run rather than hidden inside a green line.
 *
 * This also covers the bytes fetch that follows: storeAttachments writes each part R2
 * object BEFORE inserting its metadata row, so a row visible here means its bytes are
 * already fetchable at that index.
 */
/** The version GET /health reports right now, or null when it does not say. */
async function liveVersion() {
  const res = await api("GET", "/health", { auth: false });
  const v = res.json?.version;
  return typeof v === "string" && v.length > 0 ? v : null;
}

/**
 * Pin this run to ONE deployed version, and return the version it is pinned to.
 *
 * A deploy does not land everywhere at once. During the v1.5.0 tag deploy, leg 6's
 * organize probe answered 200, and the very next call on the SAME route with the SAME
 * token answered 403 one second later. The scope gate is route-level and runs before any
 * handler, so the request body cannot change the answer, and a `both` token can never
 * see 403. Two consecutive requests hit two different deployed versions while the edge
 * was still converging.
 *
 * That is easy to file as a noisy flake. It is worse than that. Run the same race the
 * other way, and suppose a future release REGRESSES the organize scope wall:
 *
 *   1. Leg 6's probe lands on an OLD isolate, which still has the wall, and gets 403.
 *   2. canOrganize is therefore false, so the leg asserts the three routes REFUSE.
 *   3. Those assertions also land on OLD isolates, and get their 403s.
 *   4. The regression guard PASSES.
 *
 * The guard reports the wall intact while the newly deployed code has lost it. That is
 * the exact regression it exists to catch, and it cannot see it, because it measured the
 * previous version. A check that cannot distinguish two states reports the reassuring
 * one.
 *
 * So POSTERN_EXPECT_VERSION names the version this run must measure, and this polls
 * /health until the live instance reports it.
 *
 * The value is an INPUT. It is never inferred from what /health happens to answer,
 * because a smoke that adopts whatever it finds agrees with the PREVIOUS version exactly
 * as readily as with the new one. Agreeing with the wrong version is the defect, so a
 * self-derived expectation cannot be the fix. deploy.yml knows the tag and passes it.
 *
 * A timeout here FAILS. It does not warn, and it is not a GAP: a GAP means a property
 * this run chose not to cover, and this is a run that could not start. An unrun check
 * reports "could not measure", never "passed".
 *
 * This is NOT what .github/scripts/verify-worker-deployment.mjs does, and the two must
 * not be conflated. That step compares Cloudflare `version_id` UUIDs out of the
 * deployments API, and it proves the UPLOAD. It never reads a semver and it says nothing
 * about which version an edge POP answers with. This one asks the running artifact.
 */
async function pinToVersion() {
  console.log("0. pin this run to one deployed version");
  if (!cfg.expectVersion) {
    const seen = await liveVersion();
    assert(seen !== null, "GET /health reports a version", { version: seen });
    // The GAP itself was declared from config at startup, so it is already on the log
    // whatever happens here. This only records WHICH version the unpinned run landed on.
    console.log(`   (unpinned: this run measured ${seen}; see the GAP declared above)`);
    return seen;
  }
  const started = Date.now();
  const deadline = started + cfg.versionTimeoutMs;
  let seen = await liveVersion();
  // The sleep is clamped to what is left of the budget, so --version-timeout-ms is a
  // real bound and not "the budget plus up to one poll interval". The remaining
  // overshoot is one in-flight request, which is unavoidable and is reported as
  // waitedMs rather than hidden.
  while (seen !== cfg.expectVersion && Date.now() < deadline) {
    await sleep(Math.min(2000, Math.max(0, deadline - Date.now())));
    seen = await liveVersion();
  }
  if (seen !== cfg.expectVersion) {
    fail(`COULD NOT MEASURE: ${cfg.baseUrl} never reported version ${cfg.expectVersion}`, {
      wanted: cfg.expectVersion,
      lastSeen: seen,
      budgetMs: cfg.versionTimeoutMs,
      // May exceed budgetMs by one in-flight /health request. Printed next to the
      // budget so the two are read together and neither looks like a broken bound.
      waitedMs: Date.now() - started,
      meaning:
        "No check below this line ran, so none of them passed and none of them failed. " +
        "Either the edge did not converge inside --version-timeout-ms, or this is not " +
        "the instance the release deployed to. This run measured nothing.",
    });
  }
  ok(`GET /health reports the expected version ${cfg.expectVersion} (waited ${Date.now() - started}ms)`);
  covered("version-pin");
  return seen;
}

async function waitForAttachments(id, want, timeoutMs = 10000, intervalMs = 250) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  let got = await summary(id);
  while ((got?.attachments?.length ?? 0) < want && Date.now() < deadline) {
    await sleep(intervalMs);
    got = await summary(id);
  }
  return { got, waitedMs: Date.now() - started };
}

async function main() {
  console.log(`Postern smoke against ${cfg.baseUrl}`);
  console.log(`marker subject: "${tag}"\n`);

  // --- 0. pin the run to ONE deployed version (read pinToVersion first) ---
  const pinnedVersion = await pinToVersion();

  // --- 1. liveness + auth ---
  console.log("1. liveness + auth");
  {
    const health = await api("GET", "/health", { auth: false });
    assert(health.status === 200 && health.json?.ok === true, "GET /health is 200 ok:true", health);

    // A bad token must be rejected: proves auth is actually enforced (not open).
    const bad = await fetch(`${cfg.baseUrl}/api/messages`, { headers: { authorization: "Bearer definitely-not-the-token" } });
    assert(bad.status === 401, "GET /api/messages with a wrong token is 401", { status: bad.status });

    const list = await api("GET", "/api/messages?limit=1");
    assert(list.status === 200 && list.json?.ok === true && Array.isArray(list.json.items),
      "GET /api/messages with the real token is 200 and returns items[]", list);
  }

  // --- 2. send + sent copy in the store ---
  console.log("\n2. POST /api/send -> sent copy in the store");
  assert(cfg.to, "POSTERN_TO is required (distinct from POSTERN_FROM for the reply leg)", { from: cfg.from, to: cfg.to });
  let sentId;
  let replyId;
  let threadId;
  {
    const subject = `${tag} send`;
    const send = await api("POST", "/api/send", {
      scope: "send",
      body: {
        to: cfg.to,
        from: cfg.from,
        subject,
        text: "Postern clean-deploy smoke: outbound + store leg.",
        html: "<p>Postern clean-deploy smoke: outbound + store leg.</p>",
      },
    });
    assert(send.status === 200 && send.json?.ok === true, "POST /api/send returns 200 ok:true", send);
    sentId = send.json?.messageId;
    assert(typeof sentId === "string" && sentId.length > 0, "send response carries a core messageId", send.json);

    // The sent copy must be stored as direction=outbound (CONTRACT section 3/6).
    const got = await api("GET", `/api/messages/${encodeURIComponent(sentId)}`);
    assert(got.status === 200 && got.json?.message?.messageId === sentId,
      "GET /api/messages/{id} returns the stored sent copy", got);
    assert(got.json?.message?.direction === "outbound", "stored sent copy has direction=outbound", got.json?.message);
    threadId = got.json?.message?.threadId;
    assert(typeof threadId === "string" && threadId.length > 0, "stored sent copy has a thread_id", got.json?.message);

    // It must also be visible in the outbound-filtered list.
    const list = await api("GET", `/api/messages?direction=outbound&limit=50`);
    const found = (list.json?.items || []).some((m) => m.messageId === sentId);
    assert(found, "sent copy appears in GET /api/messages?direction=outbound", list.json);
  }

  // --- 3. reply threads + sent copy stored ---
  console.log("\n3. POST /api/reply -> shared thread, reply copy stored");
  if (emailsEqual(cfg.to, cfg.from)) {
    ok("SKIP POST /api/reply: POSTERN_TO must differ from POSTERN_FROM (outbound self-address has no reply recipient)");
  } else {
    const reply = await api("POST", "/api/reply", {
      scope: "send",
      body: { messageId: sentId, text: "Reply leg of the smoke.", html: "<p>Reply leg of the smoke.</p>" },
    });
    assert(reply.status === 200 && reply.json?.ok === true, "POST /api/reply returns 200 ok:true", reply);
    replyId = reply.json?.messageId;
    assert(typeof replyId === "string" && replyId !== sentId, "reply has its own distinct messageId", reply.json);

    const got = await api("GET", `/api/messages/${encodeURIComponent(replyId)}`);
    assert(got.json?.message?.threadId === threadId, "reply shares the original thread_id", {
      replyThread: got.json?.message?.threadId, originalThread: threadId,
    });

    const thread = await api("GET", `/api/threads/${encodeURIComponent(threadId)}`);
    const ids = (thread.json?.messages || []).map((m) => m.messageId);
    assert(ids.includes(sentId) && ids.includes(replyId),
      "GET /api/threads/{id} contains both the original and the reply", ids);
  }

  // --- 4. inbound (opt-in: needs a real domain on CF Email Routing) ---
  if (cfg.expectInbound) {
    console.log("\n4. inbound delivery -> store + search (real MX leg)");
    const subject = cfg.inboundSubject || `${tag} inbound`;
    const words = subject.split(/\s+/).filter(Boolean);
    const searchWord = words[words.length - 1]; // a distinctive token from the subject
    console.log(`   waiting up to ${cfg.timeoutMs}ms for an inbound message with subject containing "${searchWord}".`);
    console.log(`   send a real email now to an address on your domain, subject: "${subject}"`);

    const deadline = Date.now() + cfg.timeoutMs;
    let inbound = null;
    while (Date.now() < deadline) {
      const list = await api("GET", `/api/messages?direction=inbound&q=${encodeURIComponent(searchWord)}&limit=20`);
      inbound = (list.json?.items || []).find((m) => (m.subject || "").includes(searchWord));
      if (inbound) break;
      await sleep(5000);
    }
    assert(inbound, "inbound message appeared in GET /api/messages?direction=inbound", { searchedFor: searchWord });

    const search = await api("GET", `/api/search?q=${encodeURIComponent(searchWord)}`);
    const hit = (search.json?.items || []).some((h) => (h.message?.messageId) === inbound.messageId);
    assert(search.status === 200 && hit, "inbound message is findable via GET /api/search?q=", search.json);
  } else {
    console.log("\n4. inbound leg SKIPPED (pass --expect-inbound with a real CF Email Routing domain to run it)");
  }

  // --- 5. the worker REFUSES malformed filters (read-only, no side effects) ---
  // Every 200 above is only meaningful if a bad request is actually rejected. These
  // are the same refusals inbound/route-table.test.ts proves against the handler,
  // asserted here against the DEPLOYED artifact, which is the only place a stale
  // deploy shows up (#417: verify the artifact, never the pipeline).
  console.log("\n5. malformed filters are refused by the deployed worker");
  {
    await refuses("/api/messages?direction=sideways", "direction=sideways");
    await refuses("/api/messages?lens=nope", "lens=nope");
    await refuses("/api/messages?lens=inbox&direction=inbound&to=" + encodeURIComponent(cfg.to),
      "lens together with direction");
    await refuses("/api/messages?seenFor=not-an-address", "a malformed seenFor");
    await refuses("/api/search?q=x&mode=substr&field=nope", "field=nope");
    await refuses("/api/search?q=x&hasAttachment=maybe", "hasAttachment=maybe");
    await refuses("/api/search?q=x&seen=maybe", "seen=maybe");
  }

  // --- 6. read state + placement, on THIS run's own message ---
  //
  // These three routes demand the `organize` scope (#685), which `read` does not
  // satisfy. Which of the configured tokens can reach them depends on the operator's
  // token shape, and this file documents POSTERN_API_TOKEN as "read-scoped OR
  // both-scoped" -- and `both` DOES satisfy organize. So the shape cannot be inferred
  // from which variables are set; assuming it either way makes one valid configuration
  // fail for the wrong reason.
  //
  // So ASK THE LIVE WORKER once, with an empty id list that changes nothing, and let
  // the answer choose the section:
  //
  //   admitted (200) -> exercise the routes and the full state round-trip.
  //   refused  (403) -> assert the refusal names `organize`, and report the round-trip
  //                     as a GAP.
  //
  // The refused shape is deliberately not a skip. A skipped section that reads as a
  // pass is the failure this file exists to avoid, and the refusal is itself worth
  // observing against the deployed artifact: it IS the scope wall, live.
  console.log("\n6. seen / flags / move on the message this run created");
  const organizeBearer = cfg.organizeToken || cfg.readToken;
  const organizeProbe = await api("POST", "/api/messages/seen", {
    token: organizeBearer, body: { ids: [], seen: true },
  });
  assert(organizeProbe.status === 200 || organizeProbe.status === 403,
    "the organize probe answers 200 (granted) or 403 (refused), not something else",
    organizeProbe);
  const canOrganize = organizeProbe.status === 200;

  // THE DISCRIMINATOR, and the reason this leg is not decorative.
  //
  // Everything else here asks "can the configured token organize?", and a worker that
  // had LOST the scope wall would answer yes and sail through the round-trip below. So
  // that question alone cannot tell a fixed worker from a regressed one, and a check
  // that cannot distinguish two states reports the reassuring one.
  //
  // This arm asks the opposite question, which only one of those two workers passes: a
  // token that must NOT organize has to be REFUSED.
  //
  // It takes its OWN variable rather than reusing POSTERN_API_TOKEN, because only the
  // operator knows a token's intended reach. `both` legitimately organizes, and this
  // file documents POSTERN_API_TOKEN as read-scoped OR both-scoped, so inferring intent
  // from the other variables would fail a perfectly good both-token deployment and a
  // gate that cries wolf on a valid configuration is a gate somebody switches off.
  // Naming the token makes the claim unambiguous: "this one must be refused."
  if (cfg.noOrganizeToken) {
    const denied = await api("POST", "/api/messages/seen", {
      token: cfg.noOrganizeToken, body: { ids: [], seen: true },
    });
    assert(denied.status === 403 && /organize/.test(denied.json?.message || ""),
      "REGRESSION GUARD: POSTERN_NO_ORGANIZE_TOKEN is refused on the organize routes", denied);
    covered("organize-refusal");
  }

  if (!canOrganize) {
    console.log(`   (the configured token lacks organize${cfg.organizeToken ? "" : "; set POSTERN_ORGANIZE_TOKEN to cover the round-trip"}: asserting the scope wall instead)`);
    for (const [path, body] of [
      ["/api/messages/seen", { ids: [sentId], seen: false }],
      ["/api/messages/flags", { ids: [sentId], set: { flagged: true } }],
      ["/api/messages/move", { ids: [sentId], mailbox: "archive" }],
    ]) {
      const res = await api("POST", path, { token: organizeBearer, body });
      assert(res.status === 403 && /organize/.test(res.json?.message || ""),
        `POST ${path} is refused with 403 requires organize scope`, res);
    }
    gap("organize-roundtrip");
  } else {
    const seen = await api("POST", "/api/messages/seen", { token: organizeBearer, body: { ids: [sentId], seen: false } });
    assert(seen.status === 200 && seen.json?.updated === 1, "POST /api/messages/seen marks it unread", seen);
    const unread = await summary(sentId);
    assert(unread?.seen === false, "the message reads back UNSEEN", { seen: unread?.seen });

    const reread = await api("POST", "/api/messages/seen", { token: organizeBearer, body: { ids: [sentId], seen: true } });
    assert(reread.json?.updated === 1 && (await summary(sentId))?.seen === true,
      "marking it read again is honored (state restored)", reread);

    const flags = await api("POST", "/api/messages/flags", {
      token: organizeBearer,
      body: { ids: [sentId], set: { flagged: true, answered: true } },
    });
    assert(flags.status === 200 && flags.json?.updated === 1, "POST /api/messages/flags returns updated:1", flags);
    const flagged = await summary(sentId);
    assert(flagged?.flagged === true && flagged?.answered === true,
      "flagged + answered read back as set", { flagged: flagged?.flagged, answered: flagged?.answered });
    await api("POST", "/api/messages/flags", { token: organizeBearer, body: { ids: [sentId], set: { flagged: false, answered: false } } });
    const cleared = await summary(sentId);
    assert(cleared?.flagged === false && cleared?.answered === false, "flags cleared again (state restored)",
      { flagged: cleared?.flagged, answered: cleared?.answered });

    const move = await api("POST", "/api/messages/move", { token: organizeBearer, body: { ids: [sentId], mailbox: "archive" } });
    assert(move.status === 200 && move.json?.updated === 1, "POST /api/messages/move files it to archive", move);
    const inArchive = await api("GET", "/api/messages?mailbox=archive&limit=50");
    assert((inArchive.json?.items || []).some((m) => m.messageId === sentId),
      "the archived message is in GET /api/messages?mailbox=archive", inArchive.json);
    const defaultView = await api("GET", "/api/messages?direction=outbound&limit=50");
    assert(!(defaultView.json?.items || []).some((m) => m.messageId === sentId),
      "and is NO LONGER in the direction-default view", defaultView.json);
    covered("organize-roundtrip");
    const restore = await api("POST", "/api/messages/move", { token: organizeBearer, body: { ids: [sentId], mailbox: null } });
    assert(restore.json?.updated === 1, "moving it back to the default view is honored (state restored)", restore);
  }

  // --- 7. folders ---
  console.log("\n7. GET /api/folders");
  {
    const before = await api("GET", "/api/folders");
    assert(before.status === 200 && Array.isArray(before.json?.folders) && before.json.folders.length > 0,
      "GET /api/folders returns folders[]", before);
    const archiveOf = (body) => (body?.folders || []).find((f) => f.id === "archive");
    assert(archiveOf(before.json), "the archive folder is present", before.json?.folders);
    const baseline = archiveOf(before.json).count;

    // The live-counts property can only be shown by MOVING a message, which needs the
    // organize scope (#685). Without that token the folder list is still asserted above;
    // the count-moves property is reported as a gap rather than quietly dropped.
    if (!canOrganize) {
      gap("folder-counts");
    } else {
      await api("POST", "/api/messages/move", { token: organizeBearer, body: { ids: [sentId], mailbox: "archive" } });
      const after = await api("GET", "/api/folders");
      assert(archiveOf(after.json).count === baseline + 1,
        "the archive count MOVES when this run files a message (counts are live, not cached)",
        { baseline, after: archiveOf(after.json).count });
      covered("folder-counts");
      await api("POST", "/api/messages/move", { token: organizeBearer, body: { ids: [sentId], mailbox: null } });
    }
  }

  // --- 8. attachments, end to end ---
  console.log("\n8. send WITH an attachment -> read the bytes back");
  let attachmentId;
  {
    const payload = Buffer.from(`postern smoke attachment ${tag}\n`, "utf8");
    const send = await api("POST", "/api/send", {
      scope: "send",
      body: {
        to: cfg.to,
        from: cfg.from,
        subject: `${tag} attachment`,
        text: "Postern smoke: attachment leg.",
        attachments: [
          { content: payload.toString("base64"), filename: "smoke.txt", mimeType: "text/plain" },
        ],
      },
    });
    assert(send.status === 200 && send.json?.ok === true, "POST /api/send with an attachment is 200 ok:true", send);
    attachmentId = send.json?.messageId;

    const { got, waitedMs } = await waitForAttachments(attachmentId, 1);
    console.log(`   waited ${waitedMs}ms for the sent copy attachment rows to land`);
    assert((got?.attachments?.length ?? 0) >= 1, "the stored sent copy reports an attachment", got);

    const bytes = await apiBytes(`/api/messages/${encodeURIComponent(attachmentId)}/attachments/0`);
    assert(bytes.status === 200 && bytes.bytes.equals(payload),
      "GET /api/messages/{id}/attachments/0 returns the EXACT bytes sent",
      { status: bytes.status, sent: payload.length, got: bytes.bytes.length });
    assert(bytes.contentType.startsWith("text/plain"), "the attachment keeps its declared content type",
      { contentType: bytes.contentType });
  }

  // --- 9. drafts are identity-owned ---
  console.log("\n9. drafts (identity-owned)");
  {
    // (a) the SCOPE gate: /api/drafts requires send scope (routes.ts), so a
    // read-scoped token is refused here and never reaches the identity check.
    const scopeRefused = await api("GET", "/api/drafts");
    assert(scopeRefused.status === 403,
      "a read-scoped token is REFUSED on /api/drafts (403, the scope gate)", scopeRefused);

    // (b) the IDENTITY gate: a static send-scoped token clears the scope gate
    // but carries no bound identity, so it is refused here instead. Needs a
    // send-scoped credential distinct from the read token; skip loudly otherwise.
    if (!process.env.POSTERN_SEND_TOKEN || cfg.sendToken === cfg.readToken) {
      ok("SKIP the identity-gate check: set POSTERN_SEND_TOKEN (a static, non-identity, send-scoped bearer distinct from POSTERN_API_TOKEN) to run it");
    } else {
      const identityRefused = await api("GET", "/api/drafts", { token: cfg.sendToken });
      assert(identityRefused.status === 403 && identityRefused.json?.error === "E_IDENTITY_REQUIRED",
        "a static send-scoped operator token is REFUSED on /api/drafts (E_IDENTITY_REQUIRED)", identityRefused);
    }

    if (!cfg.identityToken) {
      ok("SKIP the drafts lifecycle: set POSTERN_IDENTITY_TOKEN (a per-identity send token) to run it");
    } else {
      const opts = { token: cfg.identityToken };
      const created = await api("POST", "/api/drafts", { ...opts, body: { to: cfg.to, subject: `${tag} draft`, bodyText: "draft" } });
      assert(created.status === 201 && created.json?.id, "POST /api/drafts creates a draft", created);
      const id = created.json.id;

      const fetched = await api("GET", `/api/drafts/${encodeURIComponent(id)}`, opts);
      assert(fetched.json?.draft?.subject === `${tag} draft`, "GET /api/drafts/{id} round-trips it", fetched.json);

      const stale = await api("PUT", `/api/drafts/${encodeURIComponent(id)}`, {
        ...opts, body: { subject: "stale write", updatedAt: "2000-01-01T00:00:00Z" },
      });
      assert(stale.status === 409 && stale.json?.error === "E_CONFLICT",
        "a stale updatedAt is refused with 409 E_CONFLICT", stale);

      const updated = await api("PUT", `/api/drafts/${encodeURIComponent(id)}`, {
        ...opts, body: { to: cfg.to, subject: `${tag} draft v2`, bodyText: "draft v2", updatedAt: fetched.json.draft.updatedAt },
      });
      assert(updated.json?.draft?.subject === `${tag} draft v2`, "PUT with the CURRENT updatedAt is applied", updated.json);

      const removed = await api("DELETE", `/api/drafts/${encodeURIComponent(id)}`, opts);
      assert(removed.status === 200, "DELETE /api/drafts/{id} answers 200", removed);

      const goneDraft = await api("GET", `/api/drafts/${encodeURIComponent(id)}`, opts);
      assert(goneDraft.status === 404, "the deleted draft is GONE (404 on read-back, no debris left behind)", goneDraft);
    }
  }

  // --- 10. cleanup: this run deletes what it created, if it can ---
  console.log("\n10. cleanup");
  if (!cfg.deleteToken) {
    ok("SKIP hard delete: set POSTERN_DELETE_TOKEN (a delete-scoped bearer) so a repeated smoke leaves no debris");
  } else {
    // No "the read token cannot delete" assertion here on purpose: this script cannot
    // know the SCOPE of the token it was handed, and the documented single-key default
    // (POSTERN_API_TOKEN = `both`) legitimately CAN delete. Asserting 403 would fail
    // the default deployment. The scope matrix is proved in inbound/scopes.test.ts.
    // replyId included (#496): the reply leg creates its own stored message, and it
    // was the one class cleanup missed -- 25 of the 64 debris messages the first
    // prod sweep removed were reply copies.
    for (const id of [sentId, replyId, attachmentId].filter(Boolean)) {
      const del = await api("DELETE", `/api/messages/${encodeURIComponent(id)}`, { token: cfg.deleteToken });
      assert(del.status === 200 && del.json?.ok === true, `DELETE /api/messages/{id} removed ${id}`, del);
      const gone = await api("GET", `/api/messages/${encodeURIComponent(id)}`);
      assert(gone.status === 404, "and it is GONE afterwards", { status: gone.status });
    }
  }

  // --- 11. the whole run measured ONE version ---
  //
  // Leg 0 proves the run STARTED on the right version. It cannot prove the run stayed
  // there: a deploy that lands mid-run splits every check above across two versions, and
  // each half is then a measurement of something nobody asked about. The race this file
  // was built around can still happen; the point is that it must be LOUD when it does,
  // not absorbed into a green run.
  //
  // The failure message says the RUN is void, deliberately. A version change under a
  // smoke is not evidence that the service is broken; it is evidence that the instrument
  // moved. Reporting it as a service failure would send somebody debugging the mailbox.
  console.log("\n11. the whole run measured ONE deployed version");
  {
    const after = await liveVersion();
    if (after !== pinnedVersion) {
      fail("VOID RUN: the deployed version CHANGED while this run was measuring it", {
        atStart: pinnedVersion,
        atEnd: after,
        meaning:
          "The checks above are split across two versions, so this run proves nothing " +
          "about either one. The service is not necessarily broken: the instrument moved " +
          "under it. Re-run once the edge has settled.",
      });
    }
    ok(`GET /health still reports ${after}, so every check above measured one version`);
  }

  // No summary line here on purpose. reportCoverage() owns it and runs from
  // process.on("exit"), so it is published on EVERY path and not only this one.
}

main().catch((e) => fail("unexpected error", e?.stack || String(e)));
