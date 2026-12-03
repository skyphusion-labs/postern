// #987 R3: the backup list covers every table in schema.sql, or names why not.
import { describe, it, expect } from "vitest";
// @ts-expect-error plain .mjs script, no declaration file
import * as bt from "./scripts/backup-tables.mjs";

const schema: string = bt.readSchema();

describe("R3 backup table coverage", () => {
  it("every table schema.sql creates is classified exactly once", () => {
    expect(bt.coverageProblems(schema)).toEqual([]);
  });
  it("reads all 21 tables (20 base + the FTS virtual table), so the parser is not silently narrow", () => {
    const t: string[] = bt.schemaTables(schema);
    expect(t.length).toBe(21);
    expect(t).toContain("send_records");
    expect(t).toContain("messages_fts");
    expect(t).toContain("principal_read_misses");
    expect(bt.INCLUDE).toContain("send_records");
  });
  it("CONTROL: a new table in schema.sql that is in neither list FAILS the check", () => {
    const grown = schema + "\nCREATE TABLE IF NOT EXISTS brand_new_table (id INTEGER PRIMARY KEY);\n";
    const problems: string[] = bt.coverageProblems(grown);
    expect(problems.length).toBe(1);
    expect(problems[0]).toContain("brand_new_table");
  });
  it("CONTROL: dropping a table from INCLUDE FAILS the check", () => {
    const short = bt.INCLUDE.filter((t: string) => t !== "audit_log");
    expect(bt.coverageProblems(schema, short).join("\n")).toContain("audit_log");
  });
  it("CONTROL: an EXCLUDE entry with no reason FAILS", () => {
    expect(bt.coverageProblems(schema, bt.INCLUDE, { ...bt.EXCLUDE, webmail_sessions: "" }).join("\n")).toContain("no reason");
  });
  it("the nine tables the old list dropped are now exported or justified", () => {
    for (const t of ["agent_identities", "audit_log", "delegation_grants", "delegation_exclusions", "principals", "credentials", "principal_addresses"]) {
      expect(bt.INCLUDE).toContain(t);
    }
    for (const t of ["principal_read_misses", "webmail_auth_failures"]) expect(Object.keys(bt.EXCLUDE)).toContain(t);
  });
  it("AUTOINCREMENT tables are known, so the sequence capture cannot miss one", () => {
    expect([...bt.autoincrementTables(schema)].sort()).toEqual(["audit_log", "messages"]);
  });
  it("exportArgs emits one --table per included table", () => {
    expect(bt.exportArgs().length).toBe(bt.INCLUDE.length * 2);
  });
});
