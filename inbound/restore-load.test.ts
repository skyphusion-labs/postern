// #987: a real export carries statements D1 refuses (over 100 KB). The restore loader must
// make them loadable and lossless. The executor below enforces D1's limit, so the
// UNCONVERTED file (main's restore steps) is RED and the converted file is GREEN, over a
// real sqlite built from schema.sql (the FTS triggers included).
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
// @ts-expect-error plain .mjs script, no declaration file
import * as rl from "./scripts/restore-load.mjs";

const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const D1_LIMIT = 100_000;

const COLS = '"id","message_id","from_addr","to_addr","subject","date","in_reply_to","body_text","body_html","received_at","direction"';
/** SQL string literal the way d1 export writes it: '' escapes, \n and \r wrapped in replace(). */
function lit(s: string): string {
  let q = "'" + s.replaceAll("'", "''").replaceAll("\r", "\\r").replaceAll("\n", "\\n") + "'";
  if (s.includes("\r")) q = `replace(${q},'\\r',char(13))`;
  if (s.includes("\n")) q = `replace(${q},'\\n',char(10))`;
  return q;
}
function insert(id: number, mid: string, text: string, html: string | null): string {
  return `INSERT INTO "messages" (${COLS}) VALUES(${id},'${mid}',NULL,NULL,'subj ${id}',NULL,NULL,${lit(text)},${html === null ? "NULL" : lit(html)},'t','inbound');`;
}

/** D1 as the restore sees it: a statement over the limit is refused. */
function loadLikeD1(lines: string[]): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  for (const l of lines as string[]) {
    if (Buffer.byteLength(l) > D1_LIMIT) throw new Error("statement too long: SQLITE_TOOBIG");
    db.exec(l);
  }
  return db;
}

// Text with newlines, quotes, backslashes before letters, and multibyte and 4-byte characters,
// with a findable term at the very start and the very end.
const unit = "It's a line with 'quotes', a tab\there,\r\nand ünïcödé ✓ and 𝕏 emoji 😀.\n";
const BIG = "headterm " + unit.repeat(7000) + " tailterm"; // about 500 KB
const HTML = "<p>" + "<b>it's</b>\n".repeat(9000) + "</p>"; // a second big column

const lines = [
  "PRAGMA defer_foreign_keys=TRUE;",
  insert(1, "small@x", "small body", null),
  insert(2, "big@x", BIG, HTML),
  insert(3, "small2@x", "another small body", "<p>x</p>"),
];

describe("main's restore steps are RED on a real oversized export", () => {
  it("the unconverted file is refused by the D1 statement limit", () => {
    expect(Buffer.byteLength(lines[2])).toBeGreaterThan(D1_LIMIT);
    expect(() => loadLikeD1(lines)).toThrow(/SQLITE_TOOBIG/);
  });
});

describe("the restore loader makes it loadable and lossless", () => {
  const { sql, manifest } = rl.convertText(lines.join("\n") + "\n");
  const out = sql.split("\n").filter(Boolean);

  it("every converted statement is under the loader limit, far under D1's", () => {
    expect(Math.max(...out.map((l: string) => Buffer.byteLength(l)))).toBeLessThanOrEqual(rl.STATEMENT_LIMIT);
    expect(rl.STATEMENT_LIMIT).toBeLessThan(D1_LIMIT);
  });
  it("GREEN: loads under the D1 limit and every byte of both big columns comes back equal", () => {
    const db = loadLikeD1(out);
    const row = db.prepare("SELECT body_text, body_html FROM messages WHERE id = 2").get() as { body_text: string; body_html: string };
    expect(row.body_text === BIG).toBe(true);
    expect(row.body_html === HTML).toBe(true);
    expect((db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n).toBe(3);
  });
  it("the full-text index covers the whole restored text (head and tail terms), once", () => {
    const db = loadLikeD1(out);
    const hit = (t: string) => (db.prepare("SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH ?").get(t) as { n: number }).n;
    expect(hit("headterm")).toBe(1);
    expect(hit("tailterm")).toBe(1);
    expect(hit("another")).toBe(1);
  });
  it("the manifest records chars, head and tail of each chunked column", () => {
    expect(manifest.map((m: { col: string }) => m.col).sort()).toEqual(["body_html", "body_text"]);
    const t = manifest.find((m: { col: string }) => m.col === "body_text");
    expect(t.chars).toBe([...BIG].length);
    expect(t.head).toBe([...BIG].slice(0, 64).join(""));
    expect(t.tail).toBe([...BIG].slice(-64).join(""));
  });
  it("statements under the limit pass through byte for byte", () => {
    expect(out).toContain(lines[1]);
    expect(out).toContain(lines[3]);
    expect(out).toContain("PRAGMA defer_foreign_keys=TRUE;");
  });
  it("CONTROL: a chunk that dropped one byte would be caught by the equality check", () => {
    const lastUpdate = out.map((l: string) => l.startsWith("UPDATE")).lastIndexOf(true);
    const db = loadLikeD1(out.filter((_: string, i: number) => i !== lastUpdate)); // omit the final UPDATE
    const row = db.prepare("SELECT body_html FROM messages WHERE id = 2").get() as { body_html: string };
    expect(row.body_html === HTML).toBe(false);
  });
});

describe("splitting never cuts an escape", () => {
  it("fuzz: random lengths of quote- and newline-dense text round-trip at every chunk size", () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const alphabet = ["'", "''", "\n", "\r", "a", "é", "😀", "\\", "n", "r", " "];
    for (let k = 0; k < 15; k++) {
      let s = "";
      const n = 25_000 + Math.floor(rnd() * 40_000);
      while (s.length < n) s += alphabet[Math.floor(rnd() * alphabet.length)];
      const text = s.replace(/\\(?=[nr\n\r])/g, "/"); // a literal backslash-n would be ambiguous in the export format itself
      const db = loadLikeD1(rl.convertText(insert(9, "f@x", text, null) + "\n", { chunk: 1000 + Math.floor(rnd() * 7000) }).sql.split("\n").filter(Boolean));
      const got = (db.prepare("SELECT body_text FROM messages WHERE id = 9").get() as { body_text: string }).body_text;
      expect(got === text, `case ${k}`).toBe(true);
    }
  }, 60_000);
});

describe("refusals", () => {
  it("an oversized row in a table it cannot chunk is a hard error", () => {
    const big = `INSERT INTO "drafts" ("id","x") VALUES('a','${"z".repeat(120_000)}');`;
    expect(() => rl.convertLine(big)).toThrow(/cannot be chunked/);
  });
  it("an oversized statement that is not a plain INSERT is a hard error", () => {
    expect(() => rl.convertLine("UPDATE messages SET body_text='" + "z".repeat(120_000) + "';")).toThrow(/not a plain INSERT/);
  });
  it("an oversized value with no string literal cannot be split", () => {
    const v = "1" + "0".repeat(100_000);
    expect(() => rl.convertLine(`INSERT INTO "messages" ("id","body_text") VALUES(1,${v});`)).toThrow(/no string literal/);
  });
});
