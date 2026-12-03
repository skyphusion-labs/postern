// A webmail session resolves only while the address it stores is the account's current From.
// The sign-in insert checks this at write time; this is the read side, so a row that carries
// another address (from any write path, including the password rotation, whose insert runs
// after a From change that landed in its gap) is refused at resolve. Real sqlite through the
// real handleApi.

import { describe, it, expect } from "vitest";
import { handleApi } from "./src/api";
import { SESSION_COOKIE, CSRF_COOKIE } from "./src/session";
import { realEnv } from "./realdb";

const OPERATOR = "test-token";
const ORIGIN = "https://postern.example";
const PASSWORD = "password-battery-one";
const NEXT = "password-battery-two";
const A = "alice@skyphusion.org";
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

const jar = (res: { headers: Headers }) => {
  const get = (n: string) => res.headers.getSetCookie().find((c) => c.startsWith(n + "="))!.split(";")[0];
  return { cookie: `${get(SESSION_COOKIE)}; ${get(CSRF_COOKIE)}`, csrf: "" };
};

/** Run `during` once, just before the session row is written. */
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
        return { ...bound, run: async () => { fired = true; await during(); return bound.run(); } };
      },
    };
  };
  return () => fired;
}

describe("a session whose stored address is not the account's current From", () => {
  it("is refused at resolve, whichever path wrote it", async () => {
    const s = await setup();
    const login = await s.call("POST", "/api/session", { body: { username: A, password: PASSWORD } });
    expect(login.status, login.text).toBe(200);
    const c = jar(login);
    expect((await s.call("GET", "/api/whoami", { cookie: c.cookie })).status, "control: live before the change").toBe(200);
    // A From change that does not end sessions (any write path that misses endUserSessions).
    s.raw.prepare("UPDATE smtp_credentials SET from_addr = ? WHERE username = ?").run(NEW_FROM, A);
    expect((await s.call("GET", "/api/whoami", { cookie: c.cookie })).status).toBe(401);
  });

  it("password rotation: a From change landing before the new session is written leaves no usable session on the old address", async () => {
    const s = await setup();
    const login = await s.call("POST", "/api/session", { body: { username: A, password: PASSWORD } });
    const c = jar(login);
    const csrf = login.body.csrfToken as string;
    const fired = holdBeforeSessionInsert(s.env as any, async () => { // eslint-disable-line @typescript-eslint/no-explicit-any
      const patch = await s.call("PATCH", `/api/admin/users/${A}`, { token: OPERATOR, body: { from: NEW_FROM } });
      expect(patch.status, patch.text).toBe(200);
    });
    const change = await s.call("POST", "/api/session/password", { cookie: c.cookie, csrf, body: { currentPassword: PASSWORD, newPassword: NEXT } });
    expect(fired(), "the change really landed in the gap").toBe(true);
    // Unconditional, response first: the replacement session is written only while the new
    // hash and the From it read are still the stored ones (#1028), so a From change landing in
    // the gap refuses the change with NO cookie, and no session row survives.
    expect(change.status, change.text).toBe(401);
    expect(change.headers.getSetCookie(), "no replacement session is minted").toEqual([]);
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM webmail_sessions").get() as Json).n, "no session row survives").toBe(0);
    expect((await s.call("GET", "/api/whoami", { cookie: c.cookie })).status, "the old cookie is dead").toBe(401);
  });

  it("control: a session on the current address resolves, before and after a rotation", async () => {
    const s = await setup();
    const login = await s.call("POST", "/api/session", { body: { username: A, password: PASSWORD } });
    const c = jar(login);
    const change = await s.call("POST", "/api/session/password", { cookie: c.cookie, csrf: login.body.csrfToken, body: { currentPassword: PASSWORD, newPassword: NEXT } });
    expect(change.status, change.text).toBe(200);
    expect((await s.call("GET", "/api/whoami", { cookie: jar(change).cookie })).status).toBe(200);
  });
});
