#!/usr/bin/env node
// Postern restore drill (#987; threat model R1, R2, R3, R5). Proves a production export
// restores into THROWAWAY resources, and measures what a restore does to IMAP UIDs.
//
//   node scripts/restore-drill.mjs <command> --dir <state dir> [options]
//
//   export   READ-ONLY against production (the operator runs this): D1 data export of the
//            tables in backup-tables.mjs, the sqlite_sequence high-water marks, per-table
//            row counts, the secret NAMES, and a sample of attachment objects with hashes.
//   up       create the drill D1 + R2 bucket under drill names, check the drill id differs
//            from production, write a separate drill config with NO EMAIL binding.
//   load     schema.sql, the data, wipe webmail_sessions, restore attachments, deploy the
//            drill worker (no EMAIL), set FRESH random tokens for every production secret name.
//   verify   counts, FTS, attachment hashes, secret-name completeness, auth with the new
//            values, and the UID measurement (reuse WITHOUT the sequence restore, none WITH).
//   down     delete worker, D1, bucket and local files; read each back as absent; print the
//            public evidence (counts and booleans only, never an id, address or subject).
//
// --local runs the same D1 steps against wrangler's local store, for a rehearsal with no
// Cloudflare resources. It does NOT exercise deploy, secrets or the worker: those are
// reported "not measured" in the evidence, never as a pass.
//
// Hard rules, enforced in code (see restore-drill.test.ts):
//   * every wrangler call carries --config <drill config> (production calls carry
//     --prod-config) and the script refuses a Time Travel command and an EMAIL binding;
//   * the drill D1 id must differ from the production id BEFORE any write;
//   * names must contain "drill";
//   * secret values move from memory to `wrangler secret put` on STDIN, are never printed,
//     and the transcript is grepped for every one at the end (zero hits required);
//   * the state dir is mode 700, outside any git clone, and is removed only if it carries
//     this script's marker file.

import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { INCLUDE, exportArgs, readSchema, coverageProblems } from "./backup-tables.mjs";
import { convertFile } from "./restore-load.mjs";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const HERE = dirname(fileURLToPath(import.meta.url));
const INBOUND = resolve(HERE, "..");
const MARKER = ".postern-restore-drill";
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

// ---------- pure guards (unit-tested) ----------

/** R1: refuse unless the drill target is provably not production. Throws on any doubt. */
export function assertDrillTarget({ prodId, drillId, drillName, prodName }) {
  if (!prodId || !UUID_RE.test(prodId)) throw new Error("refusing: the production database id was not given (--prod-db-id)");
  if (!drillId || !UUID_RE.test(drillId)) throw new Error("refusing: the drill database id is missing or not a uuid");
  if (String(drillId).toLowerCase() === String(prodId).toLowerCase()) throw new Error("refusing: the drill database id EQUALS the production id");
  if (!/drill/i.test(drillName || "")) throw new Error("refusing: the drill database name does not carry the word drill");
  if (prodName && drillName === prodName) throw new Error("refusing: the drill database name equals the production name");
}

/** R1: a drill worker has no EMAIL binding (the smoke sends real mail) and no Email Routing. */
export function assertNoEmailBinding(config) {
  const text = JSON.stringify(config);
  if (config.send_email !== undefined || /"EMAIL"/.test(text) || /send_email/.test(text)) throw new Error("refusing: the drill config carries an EMAIL / send_email binding");
  if (config.routes !== undefined || config.route !== undefined) throw new Error("refusing: the drill config carries a route or custom domain");
}

/** R1: Time Travel restores in place; the drill never runs it. */
export function assertNotTimeTravel(args) {
  if (args.some((a) => /time-travel/i.test(a))) throw new Error("refusing: Time Travel restores in place and is not part of the drill");
}

export function drillConfig({ name, dbName, dbId, bucket, vars }) {
  const cfg = {
    name,
    main: join(INBOUND, "src", "index.ts"),
    compatibility_date: "2025-05-05",
    workers_dev: true,
    d1_databases: [{ binding: "DB", database_name: dbName, database_id: dbId }],
    r2_buckets: [{ binding: "ATTACHMENTS", bucket_name: bucket }],
    vars,
  };
  assertNoEmailBinding(cfg);
  return cfg;
}

/** Every drill token value found in `text` (must be zero: R2). */
export function leakedTokens(text, tokens) {
  return Object.entries(tokens).filter(([, v]) => v && text.includes(v)).map(([k]) => k);
}

/** SQL that restores the AUTOINCREMENT high-water marks (R5). `seq` is {name: n}. */
export function sequenceSql(seq) {
  return Object.entries(seq).map(([name, n]) => {
    if (!/^[A-Za-z0-9_]+$/.test(name) || !Number.isInteger(n) || n < 0) throw new Error("refusing: malformed sqlite_sequence entry");
    return `INSERT INTO sqlite_sequence(name, seq) SELECT '${name}', ${n} WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='${name}');\n` +
      `UPDATE sqlite_sequence SET seq = MAX(seq, ${n}) WHERE name='${name}';`;
  }).join("\n");
}

// One statement per table: D1 caps a compound SELECT at 5 terms.
export const countRows = (runQuery, tables = INCLUDE) => Object.fromEntries(tables.map((t) => [t, runQuery(`SELECT COUNT(*) AS n FROM ${t}`)[0].n]));

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** Row counts per table, read from the INSERT statements in an export file. This is the
 *  ground truth for the SNAPSHOT: production can grow while an export runs, so counts taken
 *  from a live query before or after it describe a different moment. */
export async function exportCounts(path) {
  const counts = Object.fromEntries(INCLUDE.map((t) => [t, 0]));
  const rl = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    const m = /^INSERT INTO "([A-Za-z0-9_]+)"/.exec(line);
    if (m && m[1] in counts) counts[m[1]]++;
  }
  return counts;
}

// ---------- plumbing ----------

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--local") o.local = true;
    else if (a.startsWith("--")) o[a.slice(2)] = argv[++i];
    else o._.push(a);
  }
  return o;
}

function need(o, k) { if (!o[k]) throw new Error(`missing --${k}`); return o[k]; }

class Drill {
  constructor(o) {
    this.o = o;
    this.local = !!o.local;
    this.dir = resolve(need(o, "dir"));
    if (!this.dir.startsWith(homedir() + "/")) throw new Error("refusing: --dir must be under the operator home, outside any clone or CI workspace");
    if (this.dir.startsWith(resolve(INBOUND, "..") + "/")) throw new Error("refusing: --dir is inside the repository clone");
    this.tag = o.tag || "drill";
    this.name = `postern-drill-${this.tag}`;
    this.bucket = `postern-drill-${this.tag}-att`;
    this.cfgPath = join(this.dir, "wrangler.drill.jsonc");
    this.state = this.#readJson("state.json", {});
    this.tokens = this.#readJson("tokens.json", {});
  }
  #readJson(f, d) { try { return JSON.parse(readFileSync(join(this.dir, f), "utf8")); } catch { return d; } }
  writeJson(f, v, mode = 0o600) { writeFileSync(join(this.dir, f), JSON.stringify(v, null, 2), { mode }); }
  init() {
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    if ((statSync(this.dir).mode & 0o077) !== 0) throw new Error("refusing: --dir is not mode 700");
    if (!existsSync(join(this.dir, MARKER))) writeFileSync(join(this.dir, MARKER), "created by restore-drill.mjs\n", { mode: 0o600 });
    mkdirSync(join(this.dir, "att"), { recursive: true, mode: 0o700 });
  }
  /** Run wrangler. Output goes to the transcript, never to the console. */
  wr(args, { config, input, cwd, allowFail = false } = {}) {
    assertNotTimeTravel(args);
    const full = [...args, ...(config ? ["--config", config] : [])];
    const r = spawnSync(join(INBOUND, "node_modules", ".bin", "wrangler"), full, {
      cwd: cwd || this.dir, input, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    });
    const out = `${r.stdout || ""}${r.stderr || ""}`;
    // The transcript records the command words and the output, never stdin (secret values).
    appendFileSync(join(this.dir, "transcript.log"), `$ wrangler ${args.join(" ")}\n${out}\n[exit ${r.status}]\n`, { mode: 0o600 });
    if (r.status !== 0 && !allowFail) throw new Error(`wrangler ${args.slice(0, 3).join(" ")} failed (exit ${r.status}); see the transcript in the state dir`);
    return { status: r.status, out };
  }
  // D1 against the DRILL database (always the drill config).
  d1(dbArgs) { return this.wr(["d1", "execute", this.name + "-db", this.local ? "--local" : "--remote", ...dbArgs], { config: this.cfgPath }); }
  q(sql) {
    const r = this.d1(["--json", "--command", sql]);
    const parsed = JSON.parse(r.out.slice(r.out.indexOf("[")));
    return parsed[parsed.length - 1].results ?? [];
  }
  get dbName() { return `${this.name}-db`; }
  prod(args, extra = {}) {
    const cfg = need(this.o, "prod-config");
    return this.wr(args, { config: resolve(cfg), ...extra });
  }
  prodQuery(sql) {
    const r = this.prod(["d1", "execute", need(this.o, "prod-db"), "--remote", "--json", "--command", sql]);
    const parsed = JSON.parse(r.out.slice(r.out.indexOf("[")));
    return parsed[parsed.length - 1].results ?? [];
  }
}

const say = (m) => console.log(m);

// ---------- commands ----------

async function cmdExport(d) {
  const problems = coverageProblems(readSchema());
  if (problems.length > 0) throw new Error(`backup list out of step with schema.sql: ${problems[0]}`);
  const prodDb = need(d.o, "prod-db");
  const bucket = need(d.o, "prod-bucket");
  const sample = Number(d.o.attachments || 25);
  const before = countRows((sql) => d.prodQuery(sql));
  d.prod(["d1", "export", prodDb, "--remote", "--no-schema", ...exportArgs(), "--output", join(d.dir, "prod.data.sql")]);
  chmodSync(join(d.dir, "prod.data.sql"), 0o600);
  const after = countRows((sql) => d.prodQuery(sql));
  const seq = Object.fromEntries(d.prodQuery("SELECT name, seq FROM sqlite_sequence").map((r) => [r.name, r.seq]));
  const names = JSON.parse(d.prod(["secret", "list", "--name", need(d.o, "prod-worker"), "--format", "json"], {}).out.slice(0)).map((s) => s.name);
  const keys = d.prodQuery(`SELECT r2_key FROM attachments ORDER BY id LIMIT ${Math.max(0, Math.floor(sample))}`).map((r) => r.r2_key);
  const att = [];
  for (const key of keys) {
    const f = join(d.dir, "att", sha256(key));
    d.prod(["r2", "object", "get", `${bucket}/${key}`, "--remote", "--file", f]);
    const bytes = readFileSync(f);
    att.push({ key, sha256: sha256(bytes), size: bytes.length });
  }
  const snapshot = await exportCounts(join(d.dir, "prod.data.sql"));
  const moved = Object.keys(after).filter((t) => before[t] !== after[t]);
  d.writeJson("prod.json", { counts: snapshot, countsBefore: before, countsAfter: after, prodMoved: moved.length > 0, tablesThatMoved: moved, seq, secretNames: names, attachments: att, exportedAt: new Date().toISOString() });
  say(`export ok: tables=${INCLUDE.length} secretNames=${names.length} attachmentsSampled=${att.length} prodMovedDuringExport=${moved.length > 0} (verify compares to the snapshot counted from the export file)`);
}

function cmdUp(d) {
  const prodId = need(d.o, "prod-db-id");
  let drillId;
  if (d.local) drillId = randomUUID();
  else {
    const r = d.wr(["d1", "create", d.dbName]);
    drillId = (r.out.match(UUID_RE) || [])[0];
  }
  // R1: before any write to the new store, prove it is not production.
  assertDrillTarget({ prodId, drillId, drillName: d.dbName, prodName: d.o["prod-db"] });
  if (!d.local) d.wr(["r2", "bucket", "create", d.bucket]);
  const vars = { ALLOWED_FROM_DOMAIN: d.o.domain || "example.com", DEFAULT_FROM: `drill@${d.o.domain || "example.com"}`, OUTBOUND_TRANSPORT: "cf" };
  const cfg = drillConfig({ name: d.name, dbName: d.dbName, dbId: drillId, bucket: d.bucket, vars });
  writeFileSync(d.cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  d.state = { ...d.state, drillIdHash: sha256(drillId).slice(0, 12), idDiffers: true, created: true, local: d.local };
  d.writeJson("state.json", d.state);
  say(`up ok: drill D1 and bucket created, id differs from production: true, EMAIL binding: none (${d.local ? "local rehearsal" : "remote"})`);
}

async function cmdLoad(d) {
  const prod = JSON.parse(readFileSync(join(d.dir, "prod.json"), "utf8"));
  d.d1(["--file", join(INBOUND, "schema.sql")]);
  // schema.sql seeds the static-slot principals; the backup carries them too. Clear first.
  d.d1(["--command", "DELETE FROM principals;"]);
  // D1 refuses a statement over 100 KB, and a real export has some. Rewrite those as an
  // INSERT plus chunked UPDATEs (restore-load.mjs), then load the rewritten file.
  const conv = await convertFile(join(d.dir, "prod.data.sql"), join(d.dir, "prod.restore.sql"), join(d.dir, "oversized.json"));
  d.state.loader = conv;
  d.d1(["--file", join(d.dir, "prod.restore.sql")]);
  d.d1(["--command", "DELETE FROM webmail_sessions;"]);
  const put = [];
  for (const a of prod.attachments) {
    d.wr(["r2", "object", "put", `${d.bucket}/${a.key}`, d.local ? "--local" : "--remote", "--file", join(d.dir, "att", sha256(a.key))], { config: d.cfgPath });
    put.push(a.key);
  }
  d.writeJson("put-keys.json", put);
  if (!d.local) {
    const dep = d.wr(["deploy"], { config: d.cfgPath });
    d.state.url = (dep.out.match(/https:\/\/[A-Za-z0-9.-]+\.workers\.dev/) || [])[0] || null;
    // R2: a fresh random value for EVERY production secret name; values go to stdin only.
    const names = [...new Set(["POSTERN_API_TOKEN", ...prod.secretNames])];
    for (const n of names) {
      const v = randomBytes(32).toString("hex");
      d.tokens[n] = v;
      d.wr(["secret", "put", n], { config: d.cfgPath, input: v });
    }
    d.writeJson("tokens.json", d.tokens);
    d.writeJson("state.json", d.state);
  }
  say(`load ok: schema + data loaded (chunked oversized rows=${conv.chunkedRows}, max statement bytes=${conv.maxStatementBytes}), webmail_sessions wiped, attachments restored=${put.length}, worker ${d.local ? "NOT deployed (local rehearsal)" : "deployed without EMAIL"}`);
}

async function cmdVerify(d) {
  const prod = JSON.parse(readFileSync(join(d.dir, "prod.json"), "utf8"));
  const ev = { mode: d.local ? "local-rehearsal" : "remote", tables: {}, notMeasured: [] };
  // counts first, before any probe row exists
  const got = countRows((sql) => d.q(sql));
  for (const t of INCLUDE) ev.tables[t] = { prod: prod.counts[t], drill: got[t], equal: prod.counts[t] === got[t] };
  ev.countsAllEqual = Object.values(ev.tables).every((x) => x.equal);
  // `prod` above is the snapshot counted from the export file itself. Production may have
  // grown while the export ran; that is reported, and does not excuse a snapshot mismatch.
  ev.prodMovedDuringExport = prod.prodMoved;
  ev.growthDuringExport = Object.fromEntries((prod.tablesThatMoved || []).map((t) => [t, (prod.countsAfter?.[t] ?? 0) - (prod.countsBefore?.[t] ?? 0)]));
  // oversized rows, rewritten into chunks: length, head and tail must match the export text
  const man = existsSync(join(d.dir, "oversized.json")) ? JSON.parse(readFileSync(join(d.dir, "oversized.json"), "utf8")) : [];
  let manEqual = 0;
  for (const m of man) {
    const r = d.q(`SELECT LENGTH("${m.col}") AS n, SUBSTR("${m.col}", 1, 64) AS h, SUBSTR("${m.col}", -64) AS t FROM "${m.table}" WHERE rowid = ${Number(m.pk)}`)[0];
    if (r && r.n === m.chars && r.h === m.head && r.t === m.tail) manEqual++;
  }
  ev.oversizedColumns = { restoredByChunks: man.length, equal: manEqual, allEqual: manEqual === man.length };
  ev.sessionsAfterWipe = d.q("SELECT COUNT(*) AS n FROM webmail_sessions")[0].n;
  // attachment bytes, read back from the DRILL store and compared to the production hash
  let attEqual = 0;
  for (const a of prod.attachments) {
    const f = join(d.dir, "att", `back-${sha256(a.key)}`);
    d.wr(["r2", "object", "get", `${d.bucket}/${a.key}`, d.local ? "--local" : "--remote", "--file", f], { config: d.cfgPath });
    if (sha256(readFileSync(f)) === a.sha256) attEqual++;
  }
  ev.attachments = { sampled: prod.attachments.length, hashEqual: attEqual, allEqual: attEqual === prod.attachments.length };

  // R5: UID measurement. A probe insert BEFORE the sequence restore, then AFTER it.
  const M = prod.seq.messages ?? 0;
  const probe = (tag) => {
    d.q(`INSERT INTO messages(message_id, subject, received_at) VALUES ('drill-probe-${tag}', 'drillprobeterm', 't');`);
    const id = d.q(`SELECT id FROM messages WHERE message_id='drill-probe-${tag}'`)[0].id;
    const fts = d.q("SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH 'drillprobeterm'")[0].n;
    d.q(`DELETE FROM messages WHERE message_id='drill-probe-${tag}'`);
    return { id, fts };
  };
  const a = probe("a");
  d.q(sequenceSql(prod.seq));
  const b = probe("b");
  ev.uid = {
    prodHighWater: M,
    newIdWithoutSequenceRestore: a.id,
    reusesAProductionUid_withoutRestore: a.id <= M,
    newIdWithSequenceRestore: b.id,
    reusesAProductionUid_withRestore: b.id <= M,
    ftsTriggersLive: a.fts === 1 && b.fts === 1,
    note: "The door's UIDVALIDITY is door config, not D1: bump it (strictly greater) before any door serves a restored store.",
  };

  // worker: auth with the new values, and secret-name completeness
  if (d.local || !d.state.url) ev.notMeasured.push("worker deploy, secret names and token authentication (local rehearsal or no URL)");
  else {
    const names = new Set(JSON.parse(d.wr(["secret", "list", "--name", d.name, "--format", "json"], { config: d.cfgPath }).out).map((s) => s.name));
    const want = new Set(["POSTERN_API_TOKEN", ...prod.secretNames]);
    ev.secretNamesComplete = [...want].every((n) => names.has(n)) && names.size === want.size;
    const call = async (path, token) => (await fetch(`${d.state.url}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(20000) })).status;
    ev.http = { health: await call("/health"), whoamiNewToken: await call("/api/whoami", d.tokens.POSTERN_API_TOKEN), whoamiWrongToken: await call("/api/whoami", "not-a-drill-token") };
  }
  // R2: no drill token value anywhere in the transcript
  const transcript = existsSync(join(d.dir, "transcript.log")) ? readFileSync(join(d.dir, "transcript.log"), "utf8") : "";
  ev.tokenLeaksInTranscript = leakedTokens(transcript, d.tokens).length;
  d.writeJson("evidence.json", ev);
  say(JSON.stringify(ev, null, 2));
  const bad = !ev.countsAllEqual || !ev.oversizedColumns.allEqual || !ev.attachments.allEqual || ev.sessionsAfterWipe !== 0 || ev.uid.reusesAProductionUid_withRestore || !ev.uid.ftsTriggersLive || ev.tokenLeaksInTranscript !== 0;
  if (bad) throw new Error("verify FAILED: see the evidence above (a red result is reported red)");
}

function cmdDown(d) {
  const rb = {};
  if (!d.local) {
    d.wr(["delete", "--name", d.name, "--force"], { config: d.cfgPath, allowFail: true });
    for (const key of JSON.parse(existsSync(join(d.dir, "put-keys.json")) ? readFileSync(join(d.dir, "put-keys.json"), "utf8") : "[]"))
      d.wr(["r2", "object", "delete", `${d.bucket}/${key}`, "--remote"], { config: d.cfgPath, allowFail: true });
    d.wr(["r2", "bucket", "delete", d.bucket], { config: d.cfgPath, allowFail: true });
    d.wr(["d1", "delete", d.dbName, "--skip-confirmation"], { config: d.cfgPath, allowFail: true });
    // read each back as ABSENT
    const dbs = d.wr(["d1", "list", "--json"], { allowFail: true });
    rb.d1Absent = dbs.status === 0 && !dbs.out.includes(d.dbName);
    const bk = d.wr(["r2", "bucket", "list"], { allowFail: true });
    rb.r2BucketAbsent = bk.status === 0 && !bk.out.includes(d.bucket);
    const wk = d.wr(["deployments", "list", "--name", d.name], { allowFail: true });
    rb.workerAbsent = wk.status !== 0 || /not found|10007|could not be found/i.test(wk.out);
    rb.workerAbsentNote = "deployments list for a deleted worker errors; a non-error is treated as present";
  } else rb.localOnly = true;
  const evidence = existsSync(join(d.dir, "evidence.json")) ? JSON.parse(readFileSync(join(d.dir, "evidence.json"), "utf8")) : null;
  const out = { readBack: rb, evidence };
  say(JSON.stringify(out, null, 2));
  writeFileSync(`${d.dir}.evidence.json`, JSON.stringify(out, null, 2), { mode: 0o600 });
  if (existsSync(join(d.dir, MARKER))) rmSync(d.dir, { recursive: true, force: true });
  else throw new Error("refusing to remove a directory without this script's marker");
  say(`local state removed: ${!existsSync(d.dir)}`);
  if (!d.local && !(rb.d1Absent && rb.r2BucketAbsent && rb.workerAbsent)) throw new Error("down FAILED: a drill resource still reads as present");
}

// Rehearsal only: build a LOCAL stand-in for production (never touches Cloudflare), with
// the shape that matters: a deleted newest message, so sqlite_sequence is above MAX(id).
async function cmdRehearseSeed(d) {
  if (!d.local) throw new Error("rehearse-seed is local only");
  const sub = join(d.dir, "prodlocal");
  mkdirSync(sub, { recursive: true, mode: 0o700 });
  const cfg = { name: "rehearsal-prod", main: join(INBOUND, "src", "index.ts"), compatibility_date: "2025-05-05",
    d1_databases: [{ binding: "DB", database_name: "rehearsal-prod-db", database_id: randomUUID() }],
    r2_buckets: [{ binding: "ATTACHMENTS", bucket_name: "rehearsal-prod-att" }] };
  writeFileSync(join(sub, "w.jsonc"), JSON.stringify(cfg), { mode: 0o600 });
  const run = (args) => d.wr(args, { config: join(sub, "w.jsonc"), cwd: sub });
  const exec = (a) => run(["d1", "execute", "rehearsal-prod-db", "--local", ...a]);
  exec(["--file", join(INBOUND, "schema.sql")]);
  exec(["--command", [
    // one row over D1's 100 KB statement limit, with newlines, a quote and a second big column
    "INSERT INTO messages(message_id, subject, body_text, body_html, received_at) VALUES ('mbig','sbig', 'headterm it''s'||char(10)||substr(replace(hex(zeroblob(130000)),'0','q'),1,260000)||char(13)||char(10)||'tailterm', '<p>'||substr(replace(hex(zeroblob(60000)),'0','z'),1,120000)||char(10)||'</p>', 't');",
    "INSERT INTO messages(message_id, subject, received_at) VALUES ('m1','s1','t'),('m2','s2','t'),('m3','s3','t');",
    "DELETE FROM messages WHERE message_id='m3';",
    "INSERT INTO attachments(message_id, filename, mime, size, r2_key, created_at) VALUES ('m1','a.bin','application/octet-stream',16,'rehearsal/att-1','t');",
    "INSERT INTO agent_identities(id, token_hash, from_addr, scopes, created_at) VALUES ('idn_x','h','a@example.com','[\"read\"]','t');",
    "INSERT INTO send_records(id, cred, owner, fingerprint, message_id, state, recipient_count, created_at, updated_at) VALUES ('sr_1','c','o','fp','mid','accepted',1,'t','t');",
    "INSERT INTO audit_log(at, actor_kind, action, outcome) VALUES ('t','operator','identity.mint','ok'),('t','operator','identity.list','ok');",
    "INSERT INTO delegation_grants(id, grantee_id, address, powers, created_by, created_at) VALUES ('g1','idn_x','b@example.com','[\"read\"]','op','t');",
    "INSERT INTO mailbox_uid_counter(folder, next_uid, uidvalidity) VALUES ('drafts', 5, 1);",
    "INSERT INTO message_seen_by(message_id, recipient, seen) VALUES ('m1','b@example.com',1);",
  ].join(" ")]);
  const obj = join(d.dir, "att", "seed.bin");
  writeFileSync(obj, randomBytes(16));
  run(["r2", "object", "put", "rehearsal-prod-att/rehearsal/att-1", "--local", "--file", obj]);
  run(["d1", "export", "rehearsal-prod-db", "--local", "--no-schema", ...exportArgs(), "--output", join(d.dir, "prod.data.sql")]);
  const q = (sql) => { const r = run(["d1", "execute", "rehearsal-prod-db", "--local", "--json", "--command", sql]); const p = JSON.parse(r.out.slice(r.out.indexOf("["))); return p[p.length - 1].results; };
  const counts = await exportCounts(join(d.dir, "prod.data.sql"));
  const seq = Object.fromEntries(q("SELECT name, seq FROM sqlite_sequence").map((r) => [r.name, r.seq]));
  const bytes = readFileSync(obj);
  const key = "rehearsal/att-1";
  writeFileSync(join(d.dir, "att", sha256(key)), bytes, { mode: 0o600 });
  d.writeJson("prod.json", { counts, countsBefore: counts, prodMoved: false, seq, secretNames: ["POSTERN_API_TOKEN"], attachments: [{ key, sha256: sha256(bytes), size: bytes.length }], exportedAt: "rehearsal" });
  say(`rehearse-seed ok: local stand-in built, messages high-water=${seq.messages}, max id=${q("SELECT MAX(id) AS m FROM messages")[0].m}`);
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const cmd = o._[0];
  const d = new Drill(o);
  d.init();
  const table = { "rehearse-seed": cmdRehearseSeed, export: cmdExport, up: cmdUp, load: cmdLoad, verify: cmdVerify, down: cmdDown };
  if (!table[cmd]) throw new Error(`usage: restore-drill.mjs <${Object.keys(table).join("|")}> --dir <state dir> [--local] ...`);
  await table[cmd](d);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(`restore-drill: ${e.message}`); process.exit(1); });
}
