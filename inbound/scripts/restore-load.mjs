#!/usr/bin/env node
// Restore loader (#987). `wrangler d1 export` writes one INSERT per row, however large,
// and D1 refuses any single statement over its 100 KB limit (SQLITE_TOOBIG, "statement too
// long"). Measured on a live drill 2026-12-03: 14 of 54,724 `messages` INSERTs were over
// 100 KB, the largest 522,490 bytes, and `d1 execute --file` on the export failed. A
// restore of the documented backup therefore failed at the data load.
//
// This rewrites such a row as: an INSERT carrying every small column and the FIRST chunk of
// each big column, then `UPDATE ... SET col = col || <chunk> WHERE <pk>` for the rest. Every
// emitted statement stays at or under STATEMENT_LIMIT bytes (90,000, margin under D1's
// 100,000). Statements already under the limit pass through byte for byte.
//
//   node scripts/restore-load.mjs <export.sql> <restore.sql> [--manifest m.json]
//
// The export format this reads (one statement per line, a column list, string values with
// '' escapes, and newlines and carriage returns encoded as replace(...,'\n',char(10))) was
// read from real `wrangler d1 export` output.
//
// Limits, stated: only tables whose first column is an INTEGER PRIMARY KEY can be chunked
// (messages, attachments, audit_log, draft_attachments); an oversized row anywhere else
// is a hard error, never a silent drop. Each UPDATE fires the messages_au FTS trigger,
// which deletes and re-adds the row's index entry, so the FTS ends consistent with the
// final text.

import { createReadStream, createWriteStream, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export const STATEMENT_LIMIT = 90_000; // bytes; D1 refuses 100,000
export const CHUNK_BYTES = 20_000; // bytes of literal per chunk
const INT_PK_TABLES = new Set(["messages", "attachments", "audit_log", "draft_attachments"]);
const bytes = (s) => Buffer.byteLength(s, "utf8");

/** Split the text inside VALUES( ... ) into its top-level comma-separated expressions. */
export function splitValues(text) {
  const out = [];
  let depth = 0, inStr = false, start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "'") { if (text[i + 1] === "'") i++; else inStr = false; }
    } else if (c === "'") inStr = true;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) { out.push(text.slice(start, i)); start = i + 1; }
  }
  out.push(text.slice(start));
  return out;
}

/** The longest single-quoted literal in an expression: { open, close } index of its quotes. */
export function largestLiteral(expr) {
  let best = null, inStr = false, open = -1;
  for (let i = 0; i < expr.length; i++) {
    if (inStr) {
      if (expr[i] === "'") { if (expr[i + 1] === "'") i++; else { inStr = false; if (!best || i - open > best.close - best.open) best = { open, close: i }; } }
    } else if (expr[i] === "'") { inStr = true; open = i; }
  }
  return best;
}

/** Cut literal CONTENT into pieces of at most `max` bytes, never inside '' or a \\n / \\r escape. */
export function splitLiteral(content, max = CHUNK_BYTES) {
  const units = [];
  for (let i = 0; i < content.length;) {
    if (content[i] === "'" && content[i + 1] === "'") { units.push("''"); i += 2; }
    else if (content[i] === "\\" && (content[i + 1] === "n" || content[i + 1] === "r")) { units.push("\\" + content[i + 1]); i += 2; }
    else { const cp = String.fromCodePoint(content.codePointAt(i)); units.push(cp); i += cp.length; }
  }
  const pieces = [];
  let cur = "", curBytes = 0;
  for (const u of units) {
    const b = bytes(u);
    if (curBytes + b > max && cur !== "") { pieces.push(cur); cur = ""; curBytes = 0; }
    cur += u; curBytes += b;
  }
  pieces.push(cur);
  return pieces;
}

/** The text a literal piece decodes to, given the wrapper that follows it. */
export function decodePiece(piece, wrapper) {
  let s = piece.replace(/''/g, "'");
  if (wrapper.includes("'\\r',char(13)")) s = s.replaceAll("\\r", "\r");
  if (wrapper.includes("'\\n',char(10)")) s = s.replaceAll("\\n", "\n");
  return s;
}

const INSERT_RE = /^INSERT INTO "([A-Za-z0-9_]+)" \(([^)]*)\) VALUES\(/;

/**
 * Convert one export line. Returns { statements: string[], manifest: [] }.
 * Throws on anything it cannot chunk safely.
 */
export function convertLine(line, { limit = STATEMENT_LIMIT, chunk = CHUNK_BYTES } = {}) {
  if (bytes(line) <= limit) return { statements: [line], manifest: [] };
  const m = INSERT_RE.exec(line);
  if (!m || !line.endsWith(");")) throw new Error(`restore-load: an oversized statement is not a plain INSERT (${bytes(line)} bytes); cannot chunk it`);
  const [, table, colText] = m;
  if (!INT_PK_TABLES.has(table)) throw new Error(`restore-load: an oversized row in table "${table}" cannot be chunked (no integer primary key known)`);
  const cols = colText.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
  const vals = splitValues(line.slice(m[0].length, -2));
  if (vals.length !== cols.length) throw new Error("restore-load: column and value counts differ; refusing to guess");
  const pk = vals[0].trim();
  if (!/^-?\d+$/.test(pk)) throw new Error("restore-load: first value is not an integer key; cannot chunk safely");

  const first = [...vals];
  const updates = [];
  const manifest = [];
  vals.forEach((v, i) => {
    if (bytes(v) <= chunk) return;
    const lit = largestLiteral(v);
    if (!lit) throw new Error(`restore-load: an oversized value in "${table}"."${cols[i]}" has no string literal to split`);
    const before = v.slice(0, lit.open), after = v.slice(lit.close + 1);
    const pieces = splitLiteral(v.slice(lit.open + 1, lit.close), chunk);
    const wrap = (p) => `${before}'${p}'${after}`;
    first[i] = wrap(pieces[0]);
    for (const p of pieces.slice(1)) updates.push(`UPDATE "${table}" SET "${cols[i]}" = "${cols[i]}" || ${wrap(p)} WHERE "${cols[0]}" = ${pk};`);
    const text = pieces.map((p) => decodePiece(p, after)).join("");
    const cps = [...text];
    manifest.push({ table, pk: Number(pk), col: cols[i], chars: cps.length, head: cps.slice(0, 64).join(""), tail: cps.slice(-64).join("") });
  });
  const insert = `INSERT INTO "${table}" (${colText}) VALUES(${first.join(",")});`;
  const statements = [insert, ...updates];
  for (const s of statements) if (bytes(s) > limit) throw new Error(`restore-load: a converted statement is ${bytes(s)} bytes, over ${limit}`);
  return { statements, manifest };
}

export function convertText(text, opts) {
  const out = [], manifest = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const r = convertLine(line, opts);
    out.push(...r.statements);
    manifest.push(...r.manifest);
  }
  return { sql: out.join("\n") + "\n", manifest };
}

export async function convertFile(inPath, outPath, manifestPath) {
  const out = createWriteStream(outPath, { mode: 0o600 });
  const manifest = [];
  let rows = 0, chunked = 0, statements = 0, maxBytes = 0;
  const rl = createInterface({ input: createReadStream(inPath, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line === "") continue;
    const r = convertLine(line);
    rows++;
    if (r.statements.length > 1) chunked++;
    for (const s of r.statements) { statements++; maxBytes = Math.max(maxBytes, bytes(s)); if (!out.write(s + "\n")) await new Promise((res) => out.once("drain", res)); }
    manifest.push(...r.manifest);
  }
  await new Promise((res) => out.end(res));
  if (manifestPath) writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  return { rows, chunkedRows: chunked, statements, maxStatementBytes: maxBytes, manifestEntries: manifest.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inPath, outPath, ...rest] = process.argv.slice(2);
  const mi = rest.indexOf("--manifest");
  if (!inPath || !outPath) { console.error("usage: restore-load.mjs <export.sql> <restore.sql> [--manifest m.json]"); process.exit(2); }
  convertFile(inPath, outPath, mi >= 0 ? rest[mi + 1] : null).then(
    (r) => console.log(`restore-load ok: statements read=${r.rows} chunkedRows=${r.chunkedRows} written=${r.statements} maxStatementBytes=${r.maxStatementBytes}`),
    (e) => { console.error(e.message); process.exit(1); },
  );
}
