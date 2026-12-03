#!/usr/bin/env node
// The D1 backup table list (#987, threat model R3). The documented export used to name 10
// of the 19 tables in schema.sql, which silently dropped the human-only thread marks,
// the audit trail, runtime agent identities, delegation grants and every principal and
// credential. This module is the ONE list. inbound/backup-tables.test.ts fails when
// schema.sql gains a table that is in neither INCLUDE nor EXCLUDE, so a new table cannot
// ship unclassified.
//
//   node scripts/backup-tables.mjs            prints: --table a --table b ...
//   (use it as:  wrangler d1 export postern --remote --no-schema $(node scripts/backup-tables.mjs) ...)

import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

/** Tables whose DATA is exported. */
export const INCLUDE = [
  "messages",
  "attachments",
  "smtp_credentials",
  "vector_ledger", // derived, but cheap, and lets a restore skip a full reindex
  "message_seen_by",
  "drafts",
  "draft_attachments",
  "mailbox_placement",
  "mailbox_uid_counter",
  "agent_identities",
  "audit_log",
  "delegation_grants",
  "delegation_exclusions",
  "principals",
  "credentials",
  "principal_addresses",
  // #986 send record: the idempotency ledger of sends. INCLUDED because dropping it makes a
  // client retry that reuses an Idempotency-Key after a restore send the mail AGAIN. It holds
  // no address, subject or body (counts, states, hashes, ids), so keeping it costs no privacy.
  // A restore revives records of the last backup window, which is the intended dedupe.
  "send_records",
];

/** Tables NOT exported, each with the reason. */
export const EXCLUDE = {
  messages_fts: "virtual FTS5 index; wrangler d1 export cannot dump it. Derived: the messages triggers rebuild it on load.",
  webmail_sessions: "live session grants. Restoring them would revive sessions that may have been ended since the backup; users sign in again.",
  webmail_auth_failures: "transient sign-in throttle counters. Restoring stale lockouts would deny real users.",
  principal_read_misses: "daily read-path parity counters, no mail and no identifiers; rebuilt by use.",
};

/** Table names (including virtual) that schema.sql creates, in file order. */
export function schemaTables(sql) {
  const names = [];
  const re = /^\s*CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([A-Za-z0-9_]+)["`]?/gim;
  let m;
  while ((m = re.exec(sql)) !== null) names.push(m[1]);
  return names;
}

/** Tables that use AUTOINCREMENT (their high-water mark lives in sqlite_sequence). */
export function autoincrementTables(sql) {
  const out = [];
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([A-Za-z0-9_]+)["`]?\s*\(([\s\S]*?)\n\);/gi;
  let m;
  while ((m = re.exec(sql)) !== null) if (/AUTOINCREMENT/i.test(m[2])) out.push(m[1]);
  return out;
}

/** Problems with the classification against `sql`: [] means every table is classified once. */
export function coverageProblems(sql, include = INCLUDE, exclude = EXCLUDE) {
  const problems = [];
  const have = new Set(schemaTables(sql));
  const ex = new Set(Object.keys(exclude));
  for (const t of have) if (!include.includes(t) && !ex.has(t)) problems.push(`schema.sql table "${t}" is in neither INCLUDE nor EXCLUDE`);
  for (const t of include) {
    if (!have.has(t)) problems.push(`INCLUDE names "${t}", which schema.sql does not create`);
    if (ex.has(t)) problems.push(`"${t}" is in both INCLUDE and EXCLUDE`);
  }
  for (const t of ex) if (!have.has(t)) problems.push(`EXCLUDE names "${t}", which schema.sql does not create`);
  for (const [t, why] of Object.entries(exclude)) if (!why || why.length < 10) problems.push(`EXCLUDE "${t}" has no reason`);
  return problems;
}

export const exportArgs = (include = INCLUDE) => include.flatMap((t) => ["--table", t]);

export function readSchema() {
  return readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "schema.sql"), "utf8");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problems = coverageProblems(readSchema());
  if (problems.length > 0) {
    for (const p of problems) console.error(`backup-tables: ${p}`);
    process.exit(1);
  }
  console.log(exportArgs().join(" "));
}
