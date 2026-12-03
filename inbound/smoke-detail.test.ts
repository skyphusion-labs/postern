// #987 fix-forward: smoke.mjs fail() prints status and counts only into a PUBLIC log.
import { describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
// @ts-expect-error plain .mjs, no declaration file
import { describeFailure } from "./smoke-detail.mjs";

describe("describeFailure", () => {
  it("keeps status, booleans, numbers, error codes and versions", () => {
    const out = JSON.parse(describeFailure({ status: 200, json: { ok: false, error: "E_NOT_FOUND", version: "1.18.0" }, waitedMs: 5 }));
    expect(out).toEqual({ status: 200, json: { ok: false, error: "E_NOT_FOUND", version: "1.18.0" }, waitedMs: 5 });
  });
  it("replaces message fields with lengths and arrays with counts", () => {
    const s = describeFailure({ status: 200, json: { items: [{ subject: "SECRET SUBJECT", from: "a@b.example" }, {}], message: { subject: "SECRET SUBJECT", to: "c@d.example", messageId: "<id@x>" } } });
    expect(s).not.toContain("SECRET");
    expect(s).not.toContain("example");
    expect(s).toContain("<array len=2>");
  });
  it("a bare string detail becomes a length", () => {
    expect(describeFailure("subject: SECRET")).not.toContain("SECRET");
  });
});

describe("smoke.mjs fail() end to end", () => {
  it("a failing run prints the status and never the message fields the server returned", async () => {
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, version: "1.0.0", items: [{ subject: "LEAKCANARY-SUBJECT", from: "leak@canary.example" }], message: { subject: "LEAKCANARY-SUBJECT" } }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const out: string[] = [];
    const code = await new Promise<number>((resolve) => {
      const p = spawn(process.execPath, ["smoke.mjs"], { cwd: __dirname, env: {
        PATH: process.env.PATH ?? "", POSTERN_BASE_URL: `http://127.0.0.1:${port}`, POSTERN_API_TOKEN: "t",
        POSTERN_FROM: "a@x.example", POSTERN_TO: "b@x.example" } });
      p.stdout.on("data", (d) => out.push(String(d)));
      p.stderr.on("data", (d) => out.push(String(d)));
      p.on("close", (c) => resolve(c ?? -1));
    });
    server.close();
    const text = out.join("");
    expect(code).toBe(1);
    expect(text).toContain("FAIL");
    expect(text).toContain('"status": 200');
    expect(text).not.toContain("LEAKCANARY");
    expect(text).not.toContain("leak@canary");
  });
});
