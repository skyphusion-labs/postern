// A sign-in binds the session to the account's From address read at verify time. An operator
// From change landing between the verify and the session insert used to leave a session bound
// to the previous address (the change only ended sessions that already existed). The insert now
// also requires the stored address to be the one the sign-in read. Real sqlite through the real
// handleApi, the change landing in the gap.

import { describe, it, expect } from "vitest";
import { handleApi } from "./src/api";
import { SESSION_COOKIE, CSRF_COOKIE } from "./src/session";
import { realEnv } from "./realdb";

const OPERATOR = "test-token";
const ORIGIN = "https://postern.example";
const PASSWORD = "password-battery-one";
const A = "alice@skyphusion.org";
const OLD_FROM = "alice@skyphusion.org";
const NEW_FROM = "alice.new@skyphusion.org";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function setup() {
  const r = realEnv({
    ALLOWED_FROM_DOMAIN: "skyphusion.org",
    WEBMAIL_AUTH_BACKEND: "native",
    DEFAULT_FROM: "noreply@skyphusion.org",
    EMAIL: { async send() { return { messageId: "p" }; } },
  });
  const call = async (method: string, path: string, o: { cookie?: string; csrf?: string; token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    if (o.cookie) headers.cookie = o.cookie;
    if (o.csrf && method !== "GET") headers["x-postern-csrf"] = o.csrf;
    const res = await handleApi(new Request(ORIGIN + path, { method, headers, body: o.body === undefined || method === "GET" ? undefined : JSON.stringify(o.body) }), r.env, r.ctx);
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, body: (text && (res.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : {}) as Json };
  };
  expect((await call("POST", "/api/admin/users", { token: OPERATOR, body: { username: A, password: PASSWORD } })).status).toBe(201);
  return { ...r, call };
}

/** Run `during` once, just before the session row is written (after the password was verified). */
function holdBeforeSessionInsert(env: { DB: any }, during: () => Promise<void>) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const real = env.DB.prepare.bind(env.DB);
  let fired = false;
  env.DB.prepare = (sql: string) => {
    const stmt = real(sql);
    if (fired || !sql.includes("INSERT INTO webmail_sessions")) return stmt;
    return {
      ...stmt,
      bind: (...args: unknown[]) => {
        const bound = stmt.bind(...args);
        return {
          ...bound,
          run: async () => {
            fired = true;
            await during();
            return bound.run();
          },
        };
      },
    };
  };
  return () => fired;
}

const cookies = (login: { headers: Headers }) => {
  const get = (n: string) => login.headers.getSetCookie().find((c) => c.startsWith(n + "="))!.split(";")[0];
  return `${get(SESSION_COOKIE)}; ${get(CSRF_COOKIE)}`;
};

describe("a From change landing between the verify and the session insert", () => {
  it("the sign-in does not yield a session bound to the previous address, and nothing is left behind", async () => {
    const s = await setup();
    const fired = holdBeforeSessionInsert(s.env as any, async () => { // eslint-disable-line @typescript-eslint/no-explicit-any
      const patch = await s.call("PATCH", `/api/admin/users/${A}`, { token: OPERATOR, body: { from: NEW_FROM } });
      expect(patch.status, patch.text).toBe(200);
    });
    const login = await s.call("POST", "/api/session", { body: { username: A, password: PASSWORD } });
    expect(fired(), "the change really landed in the gap").toBe(true);
    expect(login.status, "no session bound to an address that is no longer the account's").toBe(401);
    expect(login.headers.getSetCookie().some((c) => c.startsWith(SESSION_COOKIE + "=") && !/Max-Age=0/.test(c))).toBe(false);
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM webmail_sessions WHERE username = ?").get(A) as Json).n).toBe(0);
  });

  it("control: with no change in the gap the session is bound to the account's address", async () => {
    const s = await setup();
    const login = await s.call("POST", "/api/session", { body: { username: A, password: PASSWORD } });
    expect(login.status, login.text).toBe(200);
    const me = await s.call("GET", "/api/whoami", { cookie: cookies(login) });
    expect(me.status).toBe(200);
    expect(me.text).toContain(OLD_FROM);
  });

  it("control: a sign-in after the From change is bound to the NEW address", async () => {
    const s = await setup();
    expect((await s.call("PATCH", `/api/admin/users/${A}`, { token: OPERATOR, body: { from: NEW_FROM } })).status).toBe(200);
    const login = await s.call("POST", "/api/session", { body: { username: A, password: PASSWORD } });
    expect(login.status, login.text).toBe(200);
    const me = await s.call("GET", "/api/whoami", { cookie: cookies(login) });
    expect(me.status).toBe(200);
    expect(me.text).toContain(NEW_FROM);
    expect(me.text).not.toContain(OLD_FROM);
  });
});
