// #987 restore drill guards (R1, R2, R5). The full local rehearsal is run by hand; these
// pin the refusals so the script cannot be pointed at production or leak a drill token.
import { describe, it, expect, afterAll } from "vitest";
import { rmSync } from "node:fs";
// @ts-expect-error plain .mjs script, no declaration file
import * as drill from "./scripts/restore-drill.mjs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const PROD = "11111111-2222-4333-8444-555555555555";
const OTHER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("R1 assertDrillTarget", () => {
  it("passes for a different id and a drill name", () => {
    expect(() => drill.assertDrillTarget({ prodId: PROD, drillId: OTHER, drillName: "postern-drill-x-db", prodName: "postern" })).not.toThrow();
  });
  it("REFUSES when the drill id equals the production id (case-insensitive)", () => {
    expect(() => drill.assertDrillTarget({ prodId: PROD, drillId: PROD.toUpperCase(), drillName: "postern-drill-x-db" })).toThrow(/EQUALS the production id/);
  });
  it("REFUSES a missing or malformed id on either side", () => {
    expect(() => drill.assertDrillTarget({ prodId: "", drillId: OTHER, drillName: "drill" })).toThrow();
    expect(() => drill.assertDrillTarget({ prodId: PROD, drillId: "nope", drillName: "drill" })).toThrow();
  });
  it("REFUSES a name without the word drill, and a name equal to production", () => {
    expect(() => drill.assertDrillTarget({ prodId: PROD, drillId: OTHER, drillName: "postern" })).toThrow(/drill/);
    expect(() => drill.assertDrillTarget({ prodId: PROD, drillId: OTHER, drillName: "drill", prodName: "drill" })).toThrow(/equals the production name/);
  });
});

describe("R1 config and commands", () => {
  const base = { name: "postern-drill-x", dbName: "postern-drill-x-db", dbId: OTHER, bucket: "postern-drill-x-att", vars: { ALLOWED_FROM_DOMAIN: "example.com" } };
  it("the drill config has no EMAIL binding, no route, and a separate database", () => {
    const cfg = drill.drillConfig(base);
    expect(JSON.stringify(cfg)).not.toMatch(/EMAIL|send_email/);
    expect(cfg.routes).toBeUndefined();
    expect(cfg.d1_databases[0].database_id).toBe(OTHER);
  });
  it("REFUSES a config that carries an EMAIL binding or a route", () => {
    expect(() => drill.assertNoEmailBinding({ send_email: [{ name: "EMAIL" }] })).toThrow(/EMAIL/);
    expect(() => drill.assertNoEmailBinding({ routes: ["x.example/*"] })).toThrow(/route/);
  });
  it("REFUSES a Time Travel command", () => {
    expect(() => drill.assertNotTimeTravel(["d1", "time-travel", "restore", "postern"])).toThrow(/Time Travel/);
    expect(() => drill.assertNotTimeTravel(["d1", "execute", "x"])).not.toThrow();
  });
});

describe("R2 token leak scan", () => {
  it("finds a planted token and reports zero for a clean transcript (control)", () => {
    const tokens = { POSTERN_API_TOKEN: "abc123secretvalue" };
    expect(drill.leakedTokens("$ wrangler secret put POSTERN_API_TOKEN\nok", tokens)).toEqual([]);
    expect(drill.leakedTokens("oops abc123secretvalue printed", tokens)).toEqual(["POSTERN_API_TOKEN"]);
  });
});

describe("R5 sequence restore SQL", () => {
  it("emits an insert-if-missing and a never-lower update per table", () => {
    const sql: string = drill.sequenceSql({ messages: 40, audit_log: 7 });
    expect(sql).toContain("seq = MAX(seq, 40) WHERE name='messages'");
    expect(sql).toContain("seq = MAX(seq, 7) WHERE name='audit_log'");
  });
  it("REFUSES a malformed entry (no SQL injection through a name or value)", () => {
    expect(() => drill.sequenceSql({ "x'; DROP TABLE messages;--": 1 })).toThrow();
    expect(() => drill.sequenceSql({ messages: -1 })).toThrow();
    expect(() => drill.sequenceSql({ messages: 1.5 })).toThrow();
  });
});

describe("CLI refusals", () => {
  const scratch = join(process.env.HOME ?? "/nonexistent", "scratch", "drill-refusal-test");
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const script = join(__dirname, "scripts", "restore-drill.mjs");
  it("refuses a state dir inside the clone", () => {
    const r = spawnSync(process.execPath, [script, "up", "--dir", join(__dirname, "..", "drill-state"), "--local"], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/refusing/);
  });
  it("refuses up without the production database id (no write happens)", () => {
    const r = spawnSync(process.execPath, [script, "up", "--dir", scratch, "--local"], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/prod-db-id|production database id/);
  });
});
