// The operator check on the admin-only debug routes is an allow-list (#1029 M15): the static
// `both` token passes by name, and anything else is refused, armed or not, rather than
// "anything that is not the admin slot". Real sqlite through the real handleApi.

import { describe, it, expect } from "vitest";
import { handleApi } from "./src/api";
import { handleSearchDebug } from "./src/searchdebug";
import { SESSION_COOKIE, CSRF_COOKIE } from "./src/session";
import { realEnv } from "./realdb";

const OPERATOR = "test-token";
const ADMIN = "admin-slot-token-0123456789abcdef";
const READ = "read-token-0123456789abcdef";
const DOOR = "door-slot-secret";
const ORIGIN = "https://postern.example";
const PASSWORD = "correct-horse-battery";
const A = "alice@skyphusion.org";
const Q = "/api/admin/search-debug?q=deploy";
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function setup(armed: boolean) {
  const r = realEnv({
    ALLOWED_FROM_DOMAIN: "skyphusion.org",
    WEBMAIL_AUTH_BACKEND: "native",
    POSTERN_API_TOKEN_ADMIN: ADMIN,
    POSTERN_API_TOKEN_READ: READ,
    POSTERN_API_TOKEN_DOOR: DOOR,
    ...(armed ? { SEARCH_DEBUG: "1", SEARCH_DEBUG_UNTIL: new Date(Math.floor(Date.now() / 1000) * 1000 + 3_600_000).toISOString().replace(".000Z", "Z") } : {}),
  });
  const call = async (path: string, init: { method?: string; token?: string; cookie?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (init.token) headers.authorization = `Bearer ${init.token}`;
    if (init.cookie) headers.cookie = init.cookie;
    const res = await handleApi(new Request(ORIGIN + path, { method: init.method ?? "GET", headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) }), r.env, r.ctx);
    const text = await res.text();
    return { status: res.status, text, headers: res.headers, body: (text && (res.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : {}) as Json };
  };
  expect((await call("/api/admin/users", { method: "POST", token: OPERATOR, body: { username: A, password: PASSWORD } })).status).toBe(201);
  return { ...r, call };
}

describe("search-debug: who may reach the handler", () => {
  for (const armed of [true, false]) {
    it(`${armed ? "armed" : "unarmed"}: the admin slot, a read token, a session and a door credential all get 403, never 404 or 200`, async () => {
      const s = await setup(armed);
      const signin = await s.call("/api/session", { method: "POST", body: { username: A, password: PASSWORD } });
      const get = (n: string) => signin.headers.getSetCookie().find((c) => c.startsWith(n + "="))!.split(";")[0];
      const door = await s.call("/api/door/login", { method: "POST", token: DOOR, body: { username: A, password: PASSWORD } });
      expect(door.status, door.text).toBe(200);
      const who: Record<string, { token?: string; cookie?: string }> = {
        "admin slot": { token: ADMIN },
        "read token": { token: READ },
        session: { cookie: `${get(SESSION_COOKIE)}; ${get(CSRF_COOKIE)}` },
        "door credential": { token: door.body.credential as string },
      };
      for (const [name, c] of Object.entries(who)) {
        const res = await s.call(Q, c);
        expect(res.status, name).toBe(403);
      }
      // CONTROL: the operator passes the same gate, so the 403s are the allow-list.
      expect((await s.call(Q, { token: OPERATOR })).status, "operator is not refused").not.toBe(403);
    });
  }

  it("the handler itself refuses any actor but the operator, before it reads the flag", async () => {
    for (const armed of [true, false]) {
      const s = await setup(armed);
      const url = new URL(ORIGIN + Q);
      // A credential type that does not exist today, as a future change might add one.
      const res = await handleSearchDebug(new Request(url), s.env, url, { kind: "service", id: "svc_future" }, {} as never);
      expect(res!.status, armed ? "armed" : "unarmed").toBe(403);
    }
  });
});
