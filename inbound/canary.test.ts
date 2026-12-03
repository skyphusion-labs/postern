// #987 inbound canary: the decision logic of scripts/canary.mjs, and the C3 guard proven
// against the REAL whoami / gate rather than a stub.
import { describe, it, expect, beforeEach } from "vitest";
// @ts-expect-error plain .mjs script, no declaration file
import * as canary from "./scripts/canary.mjs";
import { handleApi } from "./src/api";
import { makeFakeEnv } from "./fakes";
import { sha256Hex } from "./src/sendidentity";
import { resetRoleCache } from "./src/roles";

const ADDR = "canary@skyphusion.org";
const NONCE = "0123456789abcdef0123456789abcdef";
const START = Date.parse("2026-12-03T12:00:00Z");

beforeEach(() => resetRoleCache());

describe("C1 findProbe: exact nonce, inbound, received after the run start", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    subject: `postern-canary ${NONCE}`, direction: "inbound",
    receivedAt: "2026-12-03T12:00:05Z", ...over,
  });
  it("matches the real row", () => {
    expect(canary.findProbe([row()], NONCE, START)).toEqual({ ok: true, reason: "match" });
  });
  it("RED: a stale row that carries an OLD nonce does not satisfy a new run", () => {
    const old = row({ subject: "postern-canary ffffffffffffffffffffffffffffffff" });
    expect(canary.findProbe([old], NONCE, START).ok).toBe(false);
  });
  it("RED: the right nonce but received BEFORE the run start is stale", () => {
    expect(canary.findProbe([row({ receivedAt: "2026-12-03T11:59:59Z" })], NONCE, START)).toEqual({ ok: false, reason: "stale" });
  });
  it("RED: a received time equal to the start is not later than it", () => {
    expect(canary.findProbe([row({ receivedAt: "2026-12-03T12:00:00Z" })], NONCE, START).ok).toBe(false);
  });
  it("RED: includes() is not enough, the whole subject must equal", () => {
    expect(canary.findProbe([row({ subject: `Re: postern-canary ${NONCE}` })], NONCE, START).ok).toBe(false);
    expect(canary.findProbe([row({ subject: `postern-canary ${NONCE.slice(0, 31)}` })], NONCE, START).ok).toBe(false);
  });
  it("RED: an outbound row with the nonce is not an inbound delivery", () => {
    expect(canary.findProbe([row({ direction: "outbound" })], NONCE, START)).toEqual({ ok: false, reason: "wrong-direction" });
  });
  it("RED: an unparseable receivedAt never passes", () => {
    expect(canary.findProbe([row({ receivedAt: "soon" })], NONCE, START).ok).toBe(false);
  });
  it("RED: empty and junk lists", () => {
    expect(canary.findProbe([], NONCE, START).reason).toBe("no-row");
    expect(canary.findProbe(undefined, NONCE, START).reason).toBe("no-row");
  });
});

describe("nonce", () => {
  it("is 32 hex chars from 16 bytes and differs per run", () => {
    const a = canary.makeNonce();
    const b = canary.makeNonce();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });
});

describe("C1 a missing secret is RED, not a skip", () => {
  const full = Object.fromEntries(canary.REQUIRED_ENV.map((n: string) => [n, "x"]));
  it("reports names only", () => {
    expect(canary.missingEnv(full)).toEqual([]);
    for (const name of canary.REQUIRED_ENV as string[]) {
      const env = { ...full, [name]: "" };
      expect(canary.missingEnv(env)).toEqual([name]);
    }
  });
  it("run() exits 1 with one secret unset and sends nothing", async () => {
    const lines: string[] = [];
    const orig = console.log; console.log = (l: string) => { lines.push(String(l)); };
    let sent = 0;
    try {
      const env = { ...full, POSTERN_CANARY_SMTP_PASS: "" };
      const code = await canary.run(env, { get: async () => { throw new Error("no"); }, sendProbe: () => { sent++; return 0; }, sleep: async () => {}, now: () => 0 });
      expect(code).toBe(1);
    } finally { console.log = orig; }
    expect(sent).toBe(0);
    expect(lines.join("\n")).toContain("POSTERN_CANARY_SMTP_PASS");
  });
});

describe("run(): the whole decision path with injected IO", () => {
  const SECRET_TOKEN = "pstn_supersecrettokenvalue";
  const env = {
    POSTERN_CANARY_BASE_URL: "https://mail.example.com", POSTERN_CANARY_READ_TOKEN: SECRET_TOKEN,
    POSTERN_CANARY_TO: ADDR, POSTERN_CANARY_SMTP_URL: "smtps://smtp.example.net:465",
    POSTERN_CANARY_SMTP_USER: "sender-user", POSTERN_CANARY_SMTP_PASS: "sender-pass-value",
    POSTERN_CANARY_FROM: "probe@sender.example.net", POSTERN_CANARY_TIMEOUT_MS: "30", POSTERN_CANARY_POLL_MS: "1",
  };
  const goodWho = { status: 200, date: "Thu, 03 Dec 2026 12:00:00 GMT",
    json: { ok: true, identityScope: { kind: "member", addresses: [ADDR] }, capabilities: ["read"], delegations: [] } };

  async function drive(io: Record<string, unknown>) {
    const lines: string[] = [];
    const orig = console.log; console.log = (l: string) => { lines.push(String(l)); };
    let code: number;
    try { code = await canary.run(env, io); } finally { console.log = orig; }
    return { code, log: lines.join("\n") };
  }
  const clock = () => { let t = 0; return () => (t += 10); };

  it("GREEN only when a fresh matching inbound row appears", async () => {
    let nonce = "";
    const { code, log } = await drive({
      get: async (_b: string, path: string) => path.startsWith("/api/whoami") ? goodWho : {
        status: 200, json: { items: [{ subject: `postern-canary ${nonce}`, direction: "inbound", receivedAt: "2026-12-03T12:00:09Z" }] } },
      sendProbe: (_e: unknown, n: string) => { nonce = n; return 0; }, sleep: async () => {}, now: clock(),
    });
    expect(code).toBe(0);
    expect(log).toContain("canary GREEN");
  });

  it("RED, and the public log carries no address, subject, token or body on a forced failure (C4)", async () => {
    const { code, log } = await drive({
      get: async (_b: string, path: string) => path.startsWith("/api/whoami") ? goodWho : {
        status: 200, json: { items: [{ subject: "a subject someone wrote", from: "person@elsewhere.example", direction: "inbound", receivedAt: "2026-12-03T12:00:09Z" }] } },
      sendProbe: () => 0, sleep: async () => {}, now: clock(),
    });
    expect(code).toBe(1);
    expect(log).toContain("canary RED");
    for (const leak of [ADDR, "canary@", "a subject someone wrote", "person@elsewhere", SECRET_TOKEN, "sender-pass-value", "sender-user", "probe@sender", "smtp.example.net", '"subject"']) {
      expect(log, `log must not contain ${leak}`).not.toContain(leak);
    }
  });

  it("RED when the sender hands off nothing (smtp exit != 0), and it never polls", async () => {
    let listed = 0;
    const { code } = await drive({
      get: async (_b: string, path: string) => { if (path.startsWith("/api/whoami")) return goodWho; listed++; return { status: 200, json: { items: [] } }; },
      sendProbe: () => 67, sleep: async () => {}, now: clock(),
    });
    expect(code).toBe(1);
    expect(listed).toBe(0);
  });

  it("RED before sending when the reader scope is the estate (C3)", async () => {
    let sent = 0;
    const { code, log } = await drive({
      get: async () => ({ ...goodWho, json: { ...goodWho.json, identityScope: { kind: "estate" } } }),
      sendProbe: () => { sent++; return 0; }, sleep: async () => {}, now: clock(),
    });
    expect(code).toBe(1);
    expect(sent).toBe(0);
    expect(log).toContain("identity-scope-estate");
  });

  it("RED when the worker gives no usable Date header", async () => {
    const { code } = await drive({ get: async () => ({ ...goodWho, date: null }), sendProbe: () => 0, sleep: async () => {}, now: clock() });
    expect(code).toBe(1);
  });
});

describe("C3 whoamiProblem against the REAL worker", () => {
  async function envFor(readScope: string | undefined, scopes: string[]) {
    const token = "canary-read-token";
    const registry = { [await sha256Hex(token)]: { from: ADDR, scopes } };
    const { env, ctx } = makeFakeEnv({
      POSTERN_SEND_IDENTITIES: JSON.stringify(registry),
      ...(readScope ? { AGENT_READ_SCOPE: readScope } : {}),
    });
    return { env, ctx, token };
  }
  const who = async (env: Env, ctx: ExecutionContext, token: string) =>
    (await (await handleApi(new Request("https://p.example/api/whoami", { headers: { authorization: `Bearer ${token}` } }), env, ctx)).json()) as Record<string, unknown>;

  it("passes: read-only identity, AGENT_READ_SCOPE=granted", async () => {
    const { env, ctx, token } = await envFor("granted", ["read"]);
    expect(canary.whoamiProblem(await who(env, ctx, token), ADDR)).toBeNull();
  });
  it("RED control: the same identity under the unset default reads the estate and is refused", async () => {
    const { env, ctx, token } = await envFor(undefined, ["read"]);
    expect(canary.whoamiProblem(await who(env, ctx, token), ADDR)).toBe("identity-scope-estate");
  });
  it("RED control: an identity that can also send is refused", async () => {
    const { env, ctx, token } = await envFor("granted", ["read", "send"]);
    expect(canary.whoamiProblem(await who(env, ctx, token), ADDR)).toBe("capabilities-not-read-only");
  });
  it("RED control: the wrong address is refused", async () => {
    const { env, ctx, token } = await envFor("granted", ["read"]);
    expect(canary.whoamiProblem(await who(env, ctx, token), "other@skyphusion.org")).toBe("identity-scope-not-the-canary-address");
  });
  it("the read-only token gets 403 on send, organize and delete routes", async () => {
    const { env, ctx, token } = await envFor("granted", ["read"]);
    const call = (method: string, path: string, body?: unknown) => handleApi(new Request(`https://p.example${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    }), env, ctx);
    expect((await call("GET", "/api/messages")).status).toBe(200);
    expect((await call("POST", "/api/send", { to: "x@example.net", from: ADDR, subject: "s", text: "t" })).status).toBe(403);
    expect((await call("POST", "/api/messages/flags", { ids: [], seen: true })).status).toBe(403);
    expect((await call("DELETE", "/api/messages/some-id")).status).toBe(403);
  });
});

describe("message and curl config", () => {
  it("the probe carries the exact subject and a fixed body", () => {
    const m = canary.buildMessage({ from: "a@x.example", to: ADDR, nonce: NONCE });
    expect(m).toContain(`Subject: postern-canary ${NONCE}\r\n`);
  });
  it("the curl config strips quotes and newlines from values", () => {
    const c = canary.curlConfig({ url: "smtps://h:465", user: "u", pass: 'p"\nq', from: "f@x", to: "t@x", file: "/tmp/m" });
    expect(c).not.toMatch(/\nq/);
    expect(c).toContain('user = "u:pq"');
  });
});
