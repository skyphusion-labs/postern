#!/usr/bin/env node
// Post-deploy check (#1028): does D1 report `meta.changes` the way the code assumes?
//
//   node scripts/check-d1-changes.mjs --db <database name> [--config <wrangler config>] [--remote | --local]
//
// The conditional session insert (`INSERT ... SELECT ... WHERE ? IS NULL OR EXISTS (...)`),
// the conditional credential insert (`... WHERE NOT EXISTS (...)`), the compare-and-set
// UPDATE and the DELETE each decide what to do from `meta.changes`: 0 means "the condition
// refused", 1 means "it landed". The test suite runs on in-process SQLite, not D1, so this
// is the one place the assumption meets the real engine. It runs the SAME statement shapes
// against a probe table, asserts the count each must report, then drops the probe.
//
// It touches only the table `_postern_changes_probe` (created, used, dropped) and prints
// counts and verdicts, never a row. Default target is --remote (the point of the check);
// --local rehearses it against wrangler's local store. A statement that does not answer, or
// answers without a numeric `changes`, is a FAIL, never a pass: "could not measure" is data.

import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const T = "_postern_changes_probe";
const A = "_postern_changes_probe_src";

/** [label, sql, expected meta.changes]. Order matters: each builds on the one before. */
export const STEPS = [
  ["setup: drop leftovers", `DROP TABLE IF EXISTS ${T}; DROP TABLE IF EXISTS ${A}`, null],
  ["setup: create", `CREATE TABLE ${A} (k TEXT PRIMARY KEY, h TEXT NOT NULL, ok INTEGER NOT NULL); CREATE TABLE ${T} (id TEXT PRIMARY KEY, k TEXT, state TEXT)`, null],
  ["setup: seed the source row", `INSERT INTO ${A} (k, h, ok) VALUES ('alice', 'hash-1', 1)`, 1],
  // The session insert shape: written only while the verified hash is still the stored one.
  ["conditional insert, condition holds", `INSERT INTO ${T} (id, k, state) SELECT 's1', 'alice', 'open' WHERE 'hash-1' IS NULL OR EXISTS (SELECT 1 FROM ${A} WHERE k = 'alice' AND h = 'hash-1' AND ok = 1)`, 1],
  ["conditional insert, condition refuses (hash moved)", `INSERT INTO ${T} (id, k, state) SELECT 's2', 'alice', 'open' WHERE 'hash-0' IS NULL OR EXISTS (SELECT 1 FROM ${A} WHERE k = 'alice' AND h = 'hash-0' AND ok = 1)`, 0],
  ["conditional insert, no verified hash (IS NULL branch)", `INSERT INTO ${T} (id, k, state) SELECT 's3', 'alice', 'open' WHERE NULL IS NULL OR EXISTS (SELECT 1 FROM ${A} WHERE k = 'nobody')`, 1],
  // The credential insert shape: only while no live row exists.
  ["insert-if-absent, a row exists", `INSERT INTO ${T} (id, k, state) SELECT 'c1', 'alice', 'live' WHERE NOT EXISTS (SELECT 1 FROM ${T} WHERE k = 'alice' AND state = 'live')`, 1],
  ["insert-if-absent, now present", `INSERT INTO ${T} (id, k, state) SELECT 'c2', 'alice', 'live' WHERE NOT EXISTS (SELECT 1 FROM ${T} WHERE k = 'alice' AND state = 'live')`, 0],
  ["on conflict do nothing, duplicate key", `INSERT INTO ${T} (id, k, state) VALUES ('s1', 'alice', 'open') ON CONFLICT DO NOTHING`, 0],
  // The compare-and-set shape.
  ["compare-and-set, expected hash matches", `UPDATE ${A} SET h = 'hash-2' WHERE k = 'alice' AND h = 'hash-1'`, 1],
  ["compare-and-set, expected hash stale", `UPDATE ${A} SET h = 'hash-3' WHERE k = 'alice' AND h = 'hash-1'`, 0],
  // The teardown shapes.
  ["delete, guarded and the guard holds", `DELETE FROM ${T} WHERE k = 'alice' AND state = 'open' AND EXISTS (SELECT 1 FROM ${A} WHERE k = 'alice' AND h = 'hash-2')`, 2],
  ["delete, guarded and the guard fails", `DELETE FROM ${T} WHERE k = 'alice' AND state = 'live' AND EXISTS (SELECT 1 FROM ${A} WHERE k = 'alice' AND h = 'never')`, 0],
  ["update revoke, rows match", `UPDATE ${T} SET state = 'revoked' WHERE k = 'alice' AND state = 'live'`, 1],
  ["update revoke, nothing left to match", `UPDATE ${T} SET state = 'revoked' WHERE k = 'alice' AND state = 'live'`, 0],
  ["teardown: drop the probe", `DROP TABLE ${T}; DROP TABLE ${A}`, null],
];

/** What a wrangler `--json` answer says the write changed. Two readings, both asked for:
 *  `meta` is the write's own `meta.changes`, and `fn` is the `changes()` SQL function selected
 *  right after it (the last statement). Either may be absent (the local store carries no
 *  `meta.changes`); a null means "not reported". Pure. */
export function readingsOf(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { meta: null, fn: null };
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const num = (x) => (typeof x === "number" ? x : null);
  const write = list.length >= 2 ? list[list.length - 2] : null;
  const sel = list[list.length - 1];
  return { meta: num(write && write.meta && write.meta.changes), fn: num(sel && sel.results && sel.results[0] && sel.results[0].c) };
}

/** One verdict per step. A step with no expectation only has to succeed. Every reading that IS
 *  reported must equal the expectation, and at least one must be reported. Pure. */
export function judge(label, expected, run) {
  if (run.status !== 0) return { label, ok: false, why: "the statement did not run" };
  if (expected === null) return { label, ok: true };
  const { meta, fn } = readingsOf(run.stdout);
  const got = [["meta.changes", meta], ["changes()", fn]].filter(([, v]) => v !== null);
  if (got.length === 0) return { label, ok: false, why: "no changes reading in the answer (could not measure)" };
  for (const [name, v] of got) if (v !== expected) return { label, ok: false, why: `${name} was ${v}, the code assumes ${expected}` };
  return { label, ok: true };
}

export function parseArgs(argv) {
  const a = { db: "", config: "", remote: true };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "--db") a.db = argv[++i] ?? "";
    else if (x === "--config") a.config = argv[++i] ?? "";
    else if (x === "--local") a.remote = false;
    else if (x === "--remote") a.remote = true;
    else throw new Error(`unknown argument ${x}`);
  }
  if (!a.db) throw new Error("--db <database name> is required");
  return a;
}

function execute(args, sql) {
  const argv = ["wrangler", "d1", "execute", args.db, args.remote ? "--remote" : "--local", "--json", "--command", sql];
  if (args.config) argv.push("--config", args.config);
  const r = spawnSync("npx", argv, { encoding: "utf8" });
  return { status: r.status ?? 1, stdout: r.stdout ?? "" };
}

export function main(argv, run = execute) {
  const args = parseArgs(argv);
  // A step with an expectation asks for `changes()` in the same command, straight after the write.
  const verdicts = STEPS.map(([label, sql, expected]) => judge(label, expected, run(args, expected === null ? sql : `${sql}; SELECT changes() AS c`)));
  // The probe tables must not outlive the run, pass or fail.
  if (verdicts.some((v) => !v.ok)) run(args, `DROP TABLE IF EXISTS ${T}; DROP TABLE IF EXISTS ${A}`);
  for (const v of verdicts) console.log(`${v.ok ? "ok  " : "FAIL"} ${v.label}${v.ok ? "" : `: ${v.why}`}`);
  const bad = verdicts.filter((v) => !v.ok).length;
  console.log(bad === 0 ? `PASS: D1 (${args.remote ? "remote" : "local"}) reports changes() as the code assumes` : `FAIL: ${bad} step(s)`);
  return bad === 0 ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
}
