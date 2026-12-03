// A sign-in that verified a password must not mint a session once that password has changed.
// The verify and the insert are two steps; a password change landing between them used to leave
// a session that outlived the change (the sessions the change ended were only those that
// already existed). Real sqlite through the real handleApi, the change landing in the gap.

import { describe, it, expect } from "vitest";
import { handleApi } from "./src/api";
import { SESSION_COOKIE, CSRF_COOKIE } from "./src/session";
import { realEnv } from "./realdb";

const OPERATOR = "test-token";
const ORIGIN = "https://postern.example";
const OLD = "old-password-battery";
const NEW = "new-password-battery";
const A = "alice@skyphusion.org";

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
  expect((await call("POST", "/api/admin/users", { token: OPERATOR, body: { username: A, password: OLD } })).status).toBe(201);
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

describe("a password change landing between the verify and the session insert", () => {
  it("the sign-in does not yield a session: the old password's login is refused, and nothing is left behind", async () => {
    const s = await setup();
    const fired = holdBeforeSessionInsert(s.env as any, async () => { // eslint-disable-line @typescript-eslint/no-explicit-any
      const reset = await s.call("POST", `/api/admin/users/${A}/password`, { token: OPERATOR, body: { password: NEW } });
      expect(reset.status, reset.text).toBe(200);
    });
    const login = await s.call("POST", "/api/session", { body: { username: A, password: OLD } });
    expect(fired(), "the change really landed in the gap").toBe(true);
    expect(login.status, "no session for a password that is no longer current").toBe(401);
    expect(login.headers.getSetCookie().some((c) => c.startsWith(SESSION_COOKIE + "=") && !/Max-Age=0/.test(c))).toBe(false);
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM webmail_sessions WHERE username = ?").get(A) as Json).n).toBe(0);
  });

  it("control: with no change in the gap the same login yields a session that works", async () => {
    const s = await setup();
    const login = await s.call("POST", "/api/session", { body: { username: A, password: OLD } });
    expect(login.status, login.text).toBe(200);
    const get = (n: string) => login.headers.getSetCookie().find((c) => c.startsWith(n + "="))!.split(";")[0];
    const me = await s.call("GET", "/api/whoami", { cookie: `${get(SESSION_COOKIE)}; ${get(CSRF_COOKIE)}` });
    expect(me.status).toBe(200);
  });

  it("a rehash at sign-in is not a password change: a legacy-hash account still signs in, on the upgraded hash", async () => {
    const s = await setup();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(OLD), "PBKDF2", false, ["deriveBits"]);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 1000 }, key, 256));
    const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
    const legacy = ["pbkdf2", "1000", b64(salt), b64(bits)].join("$");
    s.raw.prepare("UPDATE smtp_credentials SET secret_hash = ? WHERE username = ?").run(legacy, A);
    const login = await s.call("POST", "/api/session", { body: { username: A, password: OLD } });
    expect(login.status, login.text).toBe(200);
    const stored = (s.raw.prepare("SELECT secret_hash FROM smtp_credentials WHERE username = ?").get(A) as Json).secret_hash as string;
    expect(stored, "the hash was upgraded in place").not.toBe(legacy);
  });
});
