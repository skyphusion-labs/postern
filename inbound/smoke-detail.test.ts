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

describe("describeFailure keys", () => {
  it("an object keyed by an address or id prints a placeholder, never the key", () => {
    const s = describeFailure({ status: 200, json: { "alice@secret.example": 1, "<id@x>": 2, ok: false } });
    expect(s).not.toContain("alice");
    expect(s).not.toContain("secret");
    expect(s).toContain("key_0");
    expect(s).toContain('"ok": false');
  });
});

describe("smoke.mjs fail() end to end", () => {
  it("a failing run prints the status and never the message fields the server returned", async () => {
    // The run must reach a check whose detail is a WHOLE response: /health passes, the wrong
    // token is 401, and the real-token list comes back ok:false with message fields in it.
    // (A server that answers 200 to everything stops at the wrong-token check, whose detail
    // is only { status }, so it could never see fail() print a body.)
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/health") return void res.end(JSON.stringify({ ok: true, version: "1.0.0" }));
      if (!String(req.headers.authorization).includes("Bearer t")) { res.statusCode = 401; return void res.end("{}"); }
      res.end(JSON.stringify({ ok: false, items: [{ subject: "LEAKCANARY-SUBJECT", from: "leak@canary.example" }], message: { subject: "LEAKCANARY-SUBJECT", to: "leak@canary.example" } }));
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
    expect(text).toContain("GET /api/messages with the real token is 200");
    expect(text).toContain('"status": 200');
    expect(text).toContain("<array len=1>");
    expect(text).not.toContain("LEAKCANARY");
    expect(text).not.toContain("leak@canary");
  });
});
