// #986 review fixes (PR 990): a keyless draft send from a session with no principal, a draft
// delete that fails after the provider accepted, relay statuses that are not certain refusals,
// and retention enforced on read. Real sqlite engine, through the real handleApi.

import { describe, it, expect, vi, afterEach } from "vitest";
import { handleApi } from "./src/api";
import { SESSION_COOKIE, CSRF_COOKIE } from "./src/session";
import { sha256Hex } from "./src/sendidentity";
import { realEnv } from "./realdb";

const ORIGIN = "https://postern.example";
const HUMAN = "conrad@skyphusion.org";
const PASSWORD = "correct-horse-battery";
const ALICE = { token: "alice-token", from: "alice@skyphusion.org" };
const BODY = { to: "someone@example.net", subject: "Hello there", text: "the body text" };
type Json = Record<string, unknown>;

afterEach(() => vi.unstubAllGlobals());

async function sessionDraftSend(nullPrincipal: boolean) {
  let dispatches = 0;
  const r = realEnv({
    WEBMAIL_AUTH_BACKEND: "native",
    DEFAULT_FROM: "noreply@skyphusion.org",
    EMAIL: { async send() { dispatches++; return { messageId: "<p@skyphusion.org>" }; } },
  });
  const made = await handleApi(new Request(ORIGIN + "/api/admin/users", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer test-token" }, body: JSON.stringify({ username: HUMAN, password: PASSWORD }) }), r.env, r.ctx);
  expect(made.status).toBe(201);
  const res = await handleApi(new Request(ORIGIN + "/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: HUMAN, password: PASSWORD }) }), r.env, r.ctx);
  expect(res.status).toBe(200);
  const get = (n: string) => res.headers.getSetCookie().find((c) => c.startsWith(n + "="))!.split(";")[0];
  const headers = { "content-type": "application/json", cookie: `${get(SESSION_COOKIE)}; ${get(CSRF_COOKIE)}`, "x-postern-csrf": get(CSRF_COOKIE).slice(CSRF_COOKIE.length + 1) };
  if (nullPrincipal) {
    const ch = r.raw.prepare("UPDATE webmail_sessions SET principal_id = NULL").run();
    expect(Number(ch.changes)).toBe(1);
  }
  const call = async (method: string, path: string, body?: unknown) => {
    const x = await handleApi(new Request(ORIGIN + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), r.env, r.ctx);
    return { status: x.status, text: await x.text() };
  };
  const draft = await call("POST", "/api/drafts", { to: "someone@example.net", subject: "Draft", bodyText: "draft body" });
  expect(draft.status, draft.text).toBe(201);
  const id = JSON.parse(draft.text).id as string;
  const sent = await call("POST", `/api/drafts/${id}/send`);
  return { sent, dispatches: () => dispatches };
}

async function setup(extra: Record<string, unknown> = {}) {
  const registry: Record<string, { from: string }> = { [await sha256Hex(ALICE.token)]: { from: ALICE.from } };
  const r = realEnv({
    DEFAULT_FROM: "agent@skyphusion.org",
    POSTERN_SEND_IDENTITIES: JSON.stringify(registry),
    EMAIL: { async send() { stub.dispatches++; return { messageId: `<prov-${stub.dispatches}@skyphusion.org>` }; } },
    ...extra,
  });
  const stub = { dispatches: 0 };
  const call = async (method: string, path: string, body?: Json) => {
    const res = await handleApi(new Request(`${ORIGIN}${path}`, { method, headers: { authorization: `Bearer ${ALICE.token}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined }), r.env, r.ctx);
    const text = await res.text();
    return { status: res.status, text, json: (text ? JSON.parse(text) : {}) as Json };
  };
  const rows = () => r.raw.prepare("SELECT * FROM send_records").all() as Json[];
  return { ...r, stub, call, rows };
}

describe("#986 B1: a draft send from a session with no principal", () => {
  it("CONTROL: a session WITH a principal sends its draft", async () => {
    const o = await sessionDraftSend(false);
    expect(o.sent.status, o.sent.text).toBe(200);
    expect(o.dispatches()).toBe(1);
  });
  it("a session with a NULL principal sends its draft, keyless, one dispatch", async () => {
    const o = await sessionDraftSend(true);
    expect(o.sent.status, o.sent.text).toBe(200);
    expect(o.dispatches()).toBe(1);
  });
});

describe("#986 B2: the draft delete is best-effort after the provider accepted", () => {
  it("a failing delete is logged, the answer is 200 with sendId, nothing is dispatched twice", async () => {
    const s = await setup();
    const made = await s.call("POST", "/api/drafts", { to: BODY.to, subject: "Draft", bodyText: "draft body" });
    const id = made.json.id as string;
    s.raw.exec(`CREATE TRIGGER nodel BEFORE DELETE ON drafts BEGIN SELECT RAISE(ABORT, 'locked'); END`);
    const first = await s.call("POST", `/api/drafts/${id}/send`);
    expect(first.status, first.text).toBe(200);
    expect(typeof first.json.sendId).toBe("string");
    const second = await s.call("POST", `/api/drafts/${id}/send`);
    expect(s.stub.dispatches, "never a second dispatch").toBe(1);
    expect(second.status, second.text).toBeLessThan(500);
  });
});

describe("#986 B3: only 400, 401 and 413 from the relay are certain refusals", () => {
  for (const status of [403, 404, 408, 409, 422, 429]) {
    it(`relay ${status} is unknown: the same key is not dispatched again`, async () => {
      const s = await setup({ OUTBOUND_TRANSPORT: "relay", RELAY_DISPATCH_URL: "https://relay.example/dispatch", POSTERN_TRANSPORT_TOKEN: "tt" });
      let fetches = 0;
      vi.stubGlobal("fetch", async () => { fetches++; return new Response("no", { status }); });
      await s.call("POST", "/api/send", { ...BODY, idempotencyKey: "r-1" });
      expect(s.rows()[0]?.state).toBe("unknown");
      const again = await s.call("POST", "/api/send", { ...BODY, idempotencyKey: "r-1" });
      expect(again.status).toBe(409);
      expect(fetches).toBe(1);
    });
  }
  for (const status of [400, 401, 413]) {
    it(`CONTROL: relay ${status} stays a certain refusal (failed)`, async () => {
      const s = await setup({ OUTBOUND_TRANSPORT: "relay", RELAY_DISPATCH_URL: "https://relay.example/dispatch", POSTERN_TRANSPORT_TOKEN: "tt" });
      vi.stubGlobal("fetch", async () => new Response("no", { status }));
      await s.call("POST", "/api/send", { ...BODY, idempotencyKey: "r-2" });
      expect(s.rows()[0]?.state).toBe("failed");
    });
  }
});

describe("#986 N1: retention is enforced on read", () => {
  it("a record older than 14 days reads 404, a fresh one reads 200", async () => {
    const s = await setup();
    const out = await s.call("POST", "/api/send", { ...BODY });
    const id = out.json.sendId as string;
    expect((await s.call("GET", `/api/sends/${id}`)).status).toBe(200);
    s.raw.prepare("UPDATE send_records SET created_at = ?, updated_at = ?").run("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    expect((await s.call("GET", `/api/sends/${id}`)).status).toBe(404);
  });
});
