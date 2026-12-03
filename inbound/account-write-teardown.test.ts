// #1028: an account write and the end of that user's sessions and door credentials are ONE
// batch. If the teardown cannot be written, the account write must not land either; before
// this, the write committed first and a failing teardown left the old session and door
// credential live on a changed account. Real sqlite through the real handleApi; the fault
// is injected on the teardown statement only, so everything else is the shipped path.

import { describe, it, expect } from "vitest";
import { handleApi } from "./src/api";
import { realEnv } from "./realdb";

const OPERATOR = "test-token";
const ORIGIN = "https://postern.example";
const PASSWORD = "password-battery-one";
const NEXT = "password-battery-two";
const A = "alice@skyphusion.org";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function setup() {
  const r = realEnv({
    ALLOWED_FROM_DOMAIN: "skyphusion.org",
    WEBMAIL_AUTH_BACKEND: "native",
    POSTERN_API_TOKEN_DOOR: "door-slot-secret",
    DEFAULT_FROM: "noreply@skyphusion.org",
    EMAIL: { async send() { return { messageId: "p" }; } },
  });
  const call = async (method: string, path: string, o: { cookie?: string; csrf?: string; token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    if (o.cookie) headers.cookie = o.cookie;
    if (o.csrf && method !== "GET") headers["x-postern-csrf"] = o.csrf;
    try {
      const res = await handleApi(new Request(ORIGIN + path, { method, headers, body: o.body === undefined || method === "GET" ? undefined : JSON.stringify(o.body) }), r.env, r.ctx);
      const text = await res.text();
      return { status: res.status, headers: res.headers, text, body: (text && (res.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : {}) as Json, threw: false };
    } catch {
      return { status: 500, headers: new Headers(), text: "", body: {} as Json, threw: true };
    }
  };
  expect((await call("POST", "/api/admin/users", { token: OPERATOR, body: { username: A, password: PASSWORD } })).status).toBe(201);
  const login = await call("POST", "/api/session", { body: { username: A, password: PASSWORD } });
  expect(login.status, login.text).toBe(200);
  // One live door credential for the account, so every "stands" assertion has one to lose.
  const door = await call("POST", "/api/door/login", { token: "door-slot-secret", body: { username: A, password: PASSWORD } });
  expect(door.status, door.text).toBe(200);
  const get = (n: string) => login.headers.getSetCookie().find((c) => c.startsWith(n + "="))!.split(";")[0];
  const cookie = `${get("__Host-postern_session") ?? get("postern_session")}; ${get("__Host-postern_csrf") ?? get("postern_csrf")}`;
  return { ...r, call, cookie, csrf: login.body.csrfToken as string };
}

/** From now on the teardown (the session delete) cannot be executed. Nothing else changes. */
function breakTeardown(env: { DB: any }) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const real = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql: string) => {
    const stmt = real(sql);
    if (!sql.startsWith("DELETE FROM webmail_sessions WHERE (username")) return stmt;
    const boom = () => { throw new Error("teardown unavailable"); };
    return { ...stmt, bind: (...a: unknown[]) => ({ ...stmt.bind(...a), run: boom, batchRun: boom }) };
  };
}

const account = (s: Awaited<ReturnType<typeof setup>>) => ({
  row: s.raw.prepare("SELECT from_addr, secret_hash, disabled FROM smtp_credentials WHERE username = ?").get(A) as Json | undefined,
  sessions: (s.raw.prepare("SELECT COUNT(*) AS n FROM webmail_sessions").get() as Json).n,
  // Door credentials that are still live (setup mints one).
  door: (s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type = 'door' AND revoked_at IS NULL").get() as Json).n,
});

describe("#1028: the account write and the teardown are one batch", () => {
  it("control: with the teardown healthy, a From change lands and ends the session", async () => {
    const s = await setup();
    const patch = await s.call("PATCH", `/api/admin/users/${A}`, { token: OPERATOR, body: { from: "alice.new@skyphusion.org" } });
    expect(patch.status, patch.text).toBe(200);
    expect(patch.body.sessionsEnded).toBe(1);
    expect(account(s).row!.from_addr).toBe("alice.new@skyphusion.org");
    expect(account(s).sessions).toBe(0);
  });

  it("a From change", async () => {
    const s = await setup();
    const before = account(s);
    breakTeardown(s.env as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    const patch = await s.call("PATCH", `/api/admin/users/${A}`, { token: OPERATOR, body: { from: "alice.new@skyphusion.org" } });
    expect(patch.status, "the request fails").toBeGreaterThanOrEqual(500);
    expect(account(s), "and the account is untouched").toEqual(before);
  });

  it("a disable", async () => {
    const s = await setup();
    const before = account(s);
    breakTeardown(s.env as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    const patch = await s.call("PATCH", `/api/admin/users/${A}`, { token: OPERATOR, body: { disabled: true } });
    expect(patch.status).toBeGreaterThanOrEqual(500);
    expect(account(s)).toEqual(before);
  });

  it("an operator password reset", async () => {
    const s = await setup();
    const before = account(s);
    breakTeardown(s.env as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    const reset = await s.call("POST", `/api/admin/users/${A}/password`, { token: OPERATOR, body: { password: NEXT } });
    expect(reset.status).toBeGreaterThanOrEqual(500);
    expect(account(s)).toEqual(before);
  });

  it("a delete", async () => {
    const s = await setup();
    const before = account(s);
    breakTeardown(s.env as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    const del = await s.call("DELETE", `/api/admin/users/${A}`, { token: OPERATOR });
    expect(del.status).toBeGreaterThanOrEqual(500);
    expect(account(s), "the account is still there").toEqual(before);
  });

  it("the legacy rotate and the legacy delete", async () => {
    const s = await setup();
    const before = account(s);
    breakTeardown(s.env as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    const rot = await s.call("POST", "/api/admin/smtp-credentials", { token: OPERATOR, body: { username: A, password: NEXT + "-legacy" } });
    expect(rot.status).toBeGreaterThanOrEqual(500);
    expect(account(s)).toEqual(before);
    const del = await s.call("DELETE", `/api/admin/smtp-credentials/${A}`, { token: OPERATOR });
    expect(del.status).toBeGreaterThanOrEqual(500);
    expect(account(s)).toEqual(before);
  });

  it("the user's own password change", async () => {
    const s = await setup();
    const before = account(s);
    breakTeardown(s.env as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    const change = await s.call("POST", "/api/session/password", { cookie: s.cookie, csrf: s.csrf, body: { currentPassword: PASSWORD, newPassword: NEXT } });
    expect(change.status).toBeGreaterThanOrEqual(500);
    expect(account(s)).toEqual(before);
  });

  it("a password change that loses its compare-and-set ends nothing", async () => {
    const s = await setup();
    // Another door session of the same user, which must survive a change that did not land.
    const second = await s.call("POST", "/api/session", { body: { username: A, password: PASSWORD } });
    expect(second.status).toBe(200);
    const real = s.env.DB.prepare.bind(s.env.DB);
    let raced = false;
    (s.env.DB as any).prepare = (sql: string) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      // An operator reset lands just before the user's compare-and-set statement is built.
      if (!raced && sql.startsWith("UPDATE smtp_credentials SET secret_hash = ?, updated_at = ? WHERE username = ? AND secret_hash = ?")) {
        raced = true;
        s.raw.prepare("UPDATE smtp_credentials SET secret_hash = 'pbkdf2$other' WHERE username = ?").run(A);
      }
      return real(sql);
    };
    const change = await s.call("POST", "/api/session/password", { cookie: s.cookie, csrf: s.csrf, body: { currentPassword: PASSWORD, newPassword: NEXT } });
    expect(raced, "the reset really landed in the gap").toBe(true);
    expect(change.status).toBe(401);
    const left = (s.raw.prepare("SELECT COUNT(*) AS n FROM webmail_sessions").get() as Json).n;
    expect(left, "the lost change ended no session").toBe(2);
  });

  // --- what must end NOTHING (M7) ---

  it("a name change, an enable and a From set to its current value end no session", async () => {
    const s = await setup();
    expect(account(s).sessions).toBe(1);
    for (const body of [{ displayName: "Alice" }, { disabled: false }, { from: A }]) {
      const patch = await s.call("PATCH", `/api/admin/users/${A}`, { token: OPERATOR, body });
      expect(patch.status, patch.text).toBe(200);
      expect(patch.body.sessionsEnded, JSON.stringify(body)).toBe(0);
      expect(account(s).sessions, JSON.stringify(body)).toBe(1);
    }
  });

  it("the hash upgrade on sign-in ends no session", async () => {
    const s = await setup();
    // Make the stored hash a legacy-form one, so the next sign-in re-hashes it.
    const legacy = async () => {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const key = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 1000, hash: "SHA-256" }, await crypto.subtle.importKey("raw", new TextEncoder().encode(PASSWORD), "PBKDF2", false, ["deriveBits"]), 256);
      const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
      return ["pbkdf2", "1000", b64(salt), b64(new Uint8Array(key))].join("$");
    };
    s.raw.prepare("UPDATE smtp_credentials SET secret_hash = ? WHERE username = ?").run(await legacy(), A);
    const before = account(s).row!.secret_hash;
    const second = await s.call("POST", "/api/session", { body: { username: A, password: PASSWORD } });
    expect(second.status, second.text).toBe(200);
    expect(account(s).row!.secret_hash, "the sign-in really re-hashed").not.toBe(before);
    expect(account(s).sessions, "the first session and the new one both stand").toBe(2);
  });

  // --- the gaps between a read and a write ---

  it("a password reset landing between the change and its replacement session leaves no session", async () => {
    const s = await setup();
    const real = s.env.DB.prepare.bind(s.env.DB);
    let fired = false;
    (s.env.DB as any).prepare = (sql: string) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      const stmt = real(sql);
      if (fired || !sql.includes("INSERT INTO webmail_sessions")) return stmt;
      return { ...stmt, bind: (...a: unknown[]) => { const b = stmt.bind(...a); return { ...b, run: async () => { fired = true; const r = await s.call("POST", `/api/admin/users/${A}/password`, { token: OPERATOR, body: { password: "an-operator-chosen-battery" } }); expect(r.status, r.text).toBe(200); return b.run(); } }; } };
    };
    const change = await s.call("POST", "/api/session/password", { cookie: s.cookie, csrf: s.csrf, body: { currentPassword: PASSWORD, newPassword: NEXT } });
    expect(fired, "the reset really landed in the gap").toBe(true);
    expect(change.status, change.text).toBe(401);
    expect(account(s).sessions, "no session outlives the reset").toBe(0);
  });

  it("a user created and signed in between the legacy rotate's read and its write is torn down by it", async () => {
    const s = await setup();
    const B = "bob@skyphusion.org";
    const real = s.env.DB.batch.bind(s.env.DB);
    let fired = false;
    (s.env.DB as any).batch = async (st: unknown[]) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      if (!fired) {
        fired = true;
        expect((await s.call("POST", "/api/admin/users", { token: OPERATOR, body: { username: B, password: PASSWORD } })).status).toBe(201);
        expect((await s.call("POST", "/api/session", { body: { username: B, password: PASSWORD } })).status).toBe(200);
      }
      return real(st as never);
    };
    const rot = await s.call("POST", "/api/admin/smtp-credentials", { token: OPERATOR, body: { username: B, password: "legacy-rotated-battery" } });
    expect(fired).toBe(true);
    expect(rot.status, rot.text).toBeLessThan(300);
    const left = (s.raw.prepare("SELECT COUNT(*) AS n FROM webmail_sessions WHERE username = ?").get(B) as Json).n;
    expect(left, "the rotation ended the session that appeared in its gap").toBe(0);
  });

  // --- the door credential, asserted on the ROW (a deleted account's credential fails to
  //     resolve anyway, so a resolve test cannot see whether the row was revoked) ---

  it("a delete and a legacy delete revoke the account's door credential rows", async () => {
    for (const del of [
      (s: Awaited<ReturnType<typeof setup>>) => s.call("DELETE", `/api/admin/users/${A}`, { token: OPERATOR }),
      (s: Awaited<ReturnType<typeof setup>>) => s.call("DELETE", `/api/admin/smtp-credentials/${A}`, { token: OPERATOR }),
    ]) {
      const s = await setup();
      expect(account(s).door, "control: one live door credential before").toBe(1);
      expect((await del(s)).status).toBe(200);
      expect(account(s).door, "no door row of the account is left unrevoked").toBe(0);
      expect(account(s).sessions).toBe(0);
    }
  });

  // --- ONE batch at every site: the WRITE (or a mirror statement) failing must leave the
  //     sessions and the door credential standing. Breaking the teardown cannot show this at
  //     the sites where the teardown runs first: it stops the write by order alone. ---

  const sites: Array<[string, (s: Awaited<ReturnType<typeof setup>>) => Promise<{ status: number }>]> = [
    ["From change", (s) => s.call("PATCH", `/api/admin/users/${A}`, { token: OPERATOR, body: { from: "alice.new@skyphusion.org" } })],
    ["disable", (s) => s.call("PATCH", `/api/admin/users/${A}`, { token: OPERATOR, body: { disabled: true } })],
    ["operator reset", (s) => s.call("POST", `/api/admin/users/${A}/password`, { token: OPERATOR, body: { password: NEXT } })],
    ["delete", (s) => s.call("DELETE", `/api/admin/users/${A}`, { token: OPERATOR })],
    ["legacy rotate", (s) => s.call("POST", "/api/admin/smtp-credentials", { token: OPERATOR, body: { username: A, password: NEXT + "-legacy" } })],
    ["legacy delete", (s) => s.call("DELETE", `/api/admin/smtp-credentials/${A}`, { token: OPERATOR })],
    ["own password change", (s) => s.call("POST", "/api/session/password", { cookie: s.cookie, csrf: s.csrf, body: { currentPassword: PASSWORD, newPassword: NEXT } })],
  ];
  const faults: Array<[string, RegExp]> = [
    ["the account write", /^(UPDATE smtp_credentials SET|DELETE FROM smtp_credentials|INSERT INTO smtp_credentials)/],
    ["a mirror statement", /^INSERT OR IGNORE INTO principal_addresses/],
  ];
  for (const [site, run] of sites) {
    for (const [what, re] of faults) {
      it(`${site}: ${what} failing leaves the sessions and the door credential standing`, async () => {
        const s = await setup();
        const before = account(s);
        expect(before.sessions).toBeGreaterThan(0);
        expect(before.door).toBeGreaterThan(0);
        const real = s.env.DB.prepare.bind(s.env.DB);
        let hit = false;
        (s.env.DB as any).prepare = (sql: string) => { // eslint-disable-line @typescript-eslint/no-explicit-any
          const stmt = real(sql);
          if (!re.test(sql)) return stmt;
          const boom = () => { hit = true; throw new Error("write unavailable"); };
          return { ...stmt, bind: (...a: unknown[]) => ({ ...stmt.bind(...a), run: boom, batchRun: boom }) };
        };
        const res = await run(s);
        expect(hit, "the fault was really reached").toBe(true);
        expect(res.status).toBeGreaterThanOrEqual(500);
        expect(account(s), "nothing moved: not the account, not the sessions, not the door credential").toEqual(before);
      });
    }
  }

  it("the caller's own old session rides in the batch: if it cannot be ended the password change does not land", async () => {
    const s = await setup();
    const before = account(s);
    const real = s.env.DB.prepare.bind(s.env.DB);
    let hit = false;
    (s.env.DB as any).prepare = (sql: string) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      const stmt = real(sql);
      if (!sql.startsWith("DELETE FROM webmail_sessions WHERE id_hash = ?")) return stmt;
      const boom = () => { hit = true; throw new Error("unavailable"); };
      return { ...stmt, bind: (...a: unknown[]) => ({ ...stmt.bind(...a), run: boom, batchRun: boom }) };
    };
    const change = await s.call("POST", "/api/session/password", { cookie: s.cookie, csrf: s.csrf, body: { currentPassword: PASSWORD, newPassword: NEXT } });
    expect(hit).toBe(true);
    expect(change.status).toBeGreaterThanOrEqual(500);
    expect(account(s)).toEqual(before);
  });
});
