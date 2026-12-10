// postern#1052: app passwords for IMAP and SMTP clients (D-ID-4; TM-PN1210-ERNST part A, M1 to
// M13, S1 to S9). Real sqlite through the real handleApi. The comment on each test names the
// threat-model item it pins.

import { describe, it, expect, vi, afterEach } from "vitest";
import { handleApi } from "./src/api";
import { sha256Hex } from "./src/sendidentity";
import { SESSION_COOKIE, CSRF_COOKIE } from "./src/session";
import { MAX_LIVE_APP_PASSWORDS, appProtocolsOf } from "./src/apppasswords";
import { realEnv, putInbound } from "./realdb";

const OPERATOR = "test-token";
const DOOR = "door-slot-secret";
const TRANSPORT = "transport-token-0123456789";
const ORIGIN = "https://postern.example";
const PASSWORD = "correct-horse-battery";
const A = "alice@skyphusion.org";
const B = "bob@skyphusion.org";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Session { cookie: string; csrf: string }

afterEach(() => vi.restoreAllMocks());

async function setup() {
  const r = realEnv({
    ALLOWED_FROM_DOMAIN: "skyphusion.org",
    WEBMAIL_AUTH_BACKEND: "native",
    DEFAULT_FROM: "noreply@skyphusion.org",
    POSTERN_API_TOKEN_DOOR: DOOR,
    POSTERN_TRANSPORT_TOKEN: TRANSPORT,
    EMAIL: { async send() { return { messageId: "p" }; } },
  });
  const call = async (method: string, path: string, o: { token?: string; session?: Session; body?: unknown } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    if (o.session) {
      headers.cookie = o.session.cookie;
      if (method !== "GET") headers["x-postern-csrf"] = o.session.csrf;
    }
    const res = await handleApi(
      new Request(ORIGIN + path, { method, headers, body: o.body === undefined || method === "GET" ? undefined : JSON.stringify(o.body) }),
      r.env,
      r.ctx,
    );
    const text = await res.text();
    const isJson = (res.headers.get("content-type") ?? "").includes("json");
    return { status: res.status, text, headers: res.headers, body: (text && isJson ? JSON.parse(text) : {}) as Json };
  };
  for (const username of [A, B]) {
    expect((await call("POST", "/api/admin/users", { token: OPERATOR, body: { username, password: PASSWORD } })).status).toBe(201);
  }
  await putInbound(r.env, r.ctx, { id: "a-1@example.com", from: "x@example.com", to: A, subject: "for-alice" });
  await putInbound(r.env, r.ctx, { id: "b-1@example.com", from: "x@example.com", to: B, subject: "for-bob" });
  const signIn = async (username: string, password = PASSWORD): Promise<Session> => {
    const res = await handleApi(
      new Request(ORIGIN + "/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password }) }),
      r.env,
      r.ctx,
    );
    expect(res.status).toBe(200);
    const get = (name: string) => res.headers.getSetCookie().find((c) => c.startsWith(name + "="))!.split(";")[0];
    return { cookie: `${get(SESSION_COOKIE)}; ${get(CSRF_COOKIE)}`, csrf: get(CSRF_COOKIE).slice(CSRF_COOKIE.length + 1) };
  };
  const sa = await signIn(A);
  const sb = await signIn(B);
  const mintRaw = (session: Session, body: Record<string, unknown> = {}) =>
    call("POST", "/api/app-passwords", { session, body: { label: "phone", password: PASSWORD, ...body } });
  const mint = async (session: Session, body: Record<string, unknown> = {}) => {
    const res = await mintRaw(session, body);
    expect(res.status, res.text).toBe(201);
    return { value: res.body.appPassword as string, id: res.body.item.id as string };
  };
  const smtpAuth = (username: string, secret: string, protocol?: unknown) =>
    call("POST", "/api/smtp-auth", { token: TRANSPORT, body: { username, secret, ...(protocol === undefined ? {} : { protocol }) } });
  // A fresh client address per call unless one is named: the per-IP throttle layer is shared
  // with the main password and is not what these tests measure.
  let ipCounter = 10;
  const doorLogin = (username: string, password: string, clientIp = "203.0.113." + ++ipCounter) =>
    call("POST", "/api/door/login", { token: DOOR, body: { username, password, clientIp } });
  const principalOf = (u: string) => (r.raw.prepare("SELECT principal_id FROM credentials WHERE type='password' AND lookup = ?").get(u) as Json).principal_id as string;
  const failuresOf = (key: string) => (r.raw.prepare("SELECT failures FROM webmail_auth_failures WHERE scope_key = ?").get(key) as Json | undefined)?.failures as number | undefined;
  return { ...r, call, signIn, sa, sb, mintRaw, mint, smtpAuth, doorLogin, principalOf, failuresOf };
}
type S = Awaited<ReturnType<typeof setup>>;

const WRONG = "psa_" + "x".repeat(32);

describe("mint and list", () => {
  it("M9 returns the value once, in one body; the row holds only the sha256; the list never carries it", async () => {
    const s = await setup();
    const res = await s.mintRaw(s.sa, { label: "iPhone", protocols: ["imap", "smtp"] });
    expect(res.status, res.text).toBe(201);
    const value = res.body.appPassword as string;
    expect(value.startsWith("psa_")).toBe(true);
    expect(value.length).toBe(4 + 32); // 24 random bytes, base64url
    expect(res.headers.get("cache-control")).toBe("no-store");
    const row = s.raw.prepare("SELECT * FROM credentials WHERE id = ?").get(res.body.item.id) as Json;
    expect(row.type).toBe("app_password");
    expect(row.lookup).toBe(await sha256Hex(value));
    expect(row.secret).toBeNull();
    expect(row.principal_id).toBe(s.principalOf(A));
    expect(JSON.parse(row.protocols)).toEqual(["imap", "smtp"]);
    expect(JSON.stringify(row)).not.toContain(value);
    const list = await s.call("GET", "/api/app-passwords", { session: s.sa });
    expect(list.status).toBe(200);
    expect(list.text).not.toContain(value);
    expect(list.text).not.toContain(row.lookup);
    expect(list.body.items).toEqual([{ id: row.id, label: "iPhone", protocols: ["imap", "smtp"], createdAt: row.created_at, lastUsedAt: null }]);
    // the other human sees none of it
    expect((await s.call("GET", "/api/app-passwords", { session: s.sb })).body.items).toEqual([]);
  });

  it("M9 any Bearer is refused on every route; the door slot reaches nothing here", async () => {
    const s = await setup();
    const token = ((await s.call("POST", "/api/tokens", { session: s.sa, body: { label: "t", password: PASSWORD } })).body as Json).token as string;
    const door = ((await s.doorLogin(A, PASSWORD)).body as Json).credential as string;
    for (const bearer of [token, door, OPERATOR, DOOR, TRANSPORT]) {
      for (const [method, path] of [["POST", "/api/app-passwords"], ["GET", "/api/app-passwords"], ["DELETE", "/api/app-passwords"], ["DELETE", "/api/app-passwords/crd_" + "0".repeat(24)]] as const) {
        const res = await s.call(method, path, { token: bearer, body: method === "POST" ? { label: "x", password: PASSWORD } : undefined });
        expect(res.status, `${method} ${path} as ${bearer.slice(0, 4)}`).not.toBeLessThan(400);
        expect(res.text).not.toContain("appPassword");
      }
    }
    expect(s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type = 'app_password'").get()).toEqual({ n: 0 });
  });

  it("M9 a wrong password refuses the mint and counts on the sign-in throttle (five, then 429)", async () => {
    const s = await setup();
    for (let i = 0; i < 5; i++) expect((await s.mintRaw(s.sa, { password: "wrong-" + i })).status).toBe(401);
    expect((await s.mintRaw(s.sa)).status).toBe(429); // the right password, now locked out
    expect(s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type = 'app_password'").get()).toEqual({ n: 0 });
  });

  it("M9 the cap is inside the insert: two mints at cap minus one leave exactly the cap", async () => {
    const s = await setup();
    for (let i = 0; i < MAX_LIVE_APP_PASSWORDS - 1; i++) await s.mint(s.sa, { label: "d" + i });
    const both = await Promise.all([s.mintRaw(s.sa, { label: "r1" }), s.mintRaw(s.sa, { label: "r2" })]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type = 'app_password' AND revoked_at IS NULL").get() as Json).n).toBe(MAX_LIVE_APP_PASSWORDS);
    expect((await s.mintRaw(s.sa)).status).toBe(409);
  });

  it("validates the label and the protocols; a bad request mints nothing", async () => {
    const s = await setup();
    for (const body of [{ label: "" }, { label: "x".repeat(65) }, { label: "a\nb" }, { label: 5 }, { protocols: [] }, { protocols: ["imap", "pop3"] }, { protocols: "imap" }, { protocols: [5] }]) {
      const res = await s.mintRaw(s.sa, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await s.mintRaw(s.sa, { password: undefined })).status).toBe(400);
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type = 'app_password'").get() as Json).n).toBe(0);
    // default protocols are both
    expect((await s.mintRaw(s.sa)).body.item.protocols).toEqual(["imap", "smtp"]);
  });

  it("S9 only a human principal's row ever authenticates (an agent principal's row does not)", async () => {
    const s = await setup();
    const value = "psa_" + "a".repeat(32);
    s.raw.prepare("INSERT INTO credentials (id, principal_id, type, lookup, secret, caps, protocols, label, created_at) VALUES ('crd_" + "1".repeat(24) + "', 'svc_both', 'app_password', ?, NULL, '[]', '[\"imap\",\"smtp\"]', 'x', '2026-01-01T00:00:00.000Z')").run(await sha256Hex(value));
    for (const u of [A, "svc_both", ""]) {
      expect((await s.smtpAuth(u || A, value, "smtp")).body).toEqual({ ok: false, error: "E_AUTH_FAILED" });
    }
  });
});

describe("M1 and M2: an app password is not a webmail password, a Bearer, or a re-check", () => {
  it("webmail sign-in answers like a wrong password and makes no session row", async () => {
    const s = await setup();
    const { value } = await s.mint(s.sa);
    const sessions = () => (s.raw.prepare("SELECT COUNT(*) AS n FROM webmail_sessions").get() as Json).n;
    const before = sessions();
    const post = (password: string) => handleApi(new Request(ORIGIN + "/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: A, password }) }), s.env, s.ctx);
    const wrong = await post("not-the-password-at-all");
    const app = await post(value);
    expect(app.status).toBe(wrong.status);
    expect(await app.text()).toBe(await wrong.text());
    expect(app.headers.getSetCookie()).toEqual([]);
    expect(sessions()).toBe(before);
  });

  it("token mint, app password mint and change password refuse an app password in the password field", async () => {
    const s = await setup();
    const { value } = await s.mint(s.sa);
    expect((await s.call("POST", "/api/tokens", { session: s.sa, body: { label: "t", password: value } })).status).toBe(401);
    expect((await s.mintRaw(s.sa, { password: value })).status).toBe(401);
    const change = await s.call("POST", "/api/session/password", { session: s.sa, body: { currentPassword: value, newPassword: "a-brand-new-password-1" } });
    expect(change.status).toBe(401);
    expect((await s.signIn(A)).cookie).toBeTruthy(); // the main password is unchanged
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type = 'human_token'").get() as Json).n).toBe(0);
  });

  it("is never a Bearer: 401 on a read route, refused on the mint route", async () => {
    const s = await setup();
    const { value } = await s.mint(s.sa);
    expect((await s.call("GET", "/api/messages", { token: value })).status).toBe(401);
    expect((await s.call("GET", "/api/whoami", { token: value })).status).toBe(401);
    const mint = await s.call("POST", "/api/app-passwords", { token: value, body: { label: "x", password: PASSWORD } });
    expect([401, 403]).toContain(mint.status);
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type = 'app_password'").get() as Json).n).toBe(1);
  });
});

describe("sign-in per protocol (M3, M4)", () => {
  it("accepts per `protocols`, on both routes, and nothing else (the full matrix)", async () => {
    const s = await setup();
    const sets: Record<string, string[]> = { imapOnly: ["imap"], smtpOnly: ["smtp"], both: ["imap", "smtp"] };
    for (const [name, protocols] of Object.entries(sets)) {
      const { value } = await s.mint(s.sa, { label: name, protocols });
      // SMTP route, as the relay sends it
      for (const claim of ["smtp", "imap", undefined, "IMAP", "", "imap,smtp", 5, null, "pop3"]) {
        const res = await s.smtpAuth(A, value, claim);
        const expectOk = (claim === "smtp" || claim === "imap") && protocols.includes(claim as string);
        expect(res.body, `${name} claims ${String(claim)}`).toEqual(expectOk ? { ok: true, from: A } : { ok: false, error: "E_AUTH_FAILED" });
        s.raw.prepare("DELETE FROM webmail_auth_failures").run(); // keep the matrix clear of the lock
      }
      // door login: the protocol is always imap
      const door = await s.doorLogin(A, value);
      expect(door.body.ok === true, `${name} door`).toBe(protocols.includes("imap"));
      if (!protocols.includes("imap")) expect(door.body).toEqual({ ok: false });
      s.raw.prepare("DELETE FROM webmail_auth_failures").run();
    }
  });

  it("M3 NULL, empty, malformed or unknown stored protocols mean none, never all", async () => {
    const s = await setup();
    const principal = s.principalOf(A);
    const cases: Array<string | null> = [null, "", "[]", "garbage", '"imap"', '{"imap":true}', '["pop3"]', "[5]"];
    for (const [i, protocols] of cases.entries()) {
      const value = "psa_" + String(i).padStart(32, "q");
      s.raw.prepare("INSERT INTO credentials (id, principal_id, type, lookup, secret, caps, protocols, label, created_at) VALUES (?, ?, 'app_password', ?, NULL, '[]', ?, 'x', '2026-01-01T00:00:00.000Z')")
        .run("crd_" + String(i).padStart(24, "0"), principal, await sha256Hex(value), protocols);
      expect(appProtocolsOf(protocols)).toEqual([]);
      for (const claim of ["imap", "smtp"]) expect((await s.smtpAuth(A, value, claim)).body.ok, `${protocols} ${claim}`).toBe(false);
      expect((await s.doorLogin(A, value)).body.ok).toBe(false);
      s.raw.prepare("DELETE FROM webmail_auth_failures").run();
    }
  });

  it("the main password keeps working on both routes, with and without a protocol", async () => {
    const s = await setup();
    await s.mint(s.sa);
    for (const claim of [undefined, "imap", "smtp", "nonsense"]) expect((await s.smtpAuth(A, PASSWORD, claim)).body).toEqual({ ok: true, from: A });
    expect((await s.doorLogin(A, PASSWORD)).body.ok).toBe(true);
  });

  it("M4 account A's app password with account B's username fails on both routes and counts as a failure", async () => {
    const s = await setup();
    const { value } = await s.mint(s.sa, { protocols: ["imap", "smtp"] });
    expect((await s.smtpAuth(B, value, "smtp")).body).toEqual({ ok: false, error: "E_AUTH_FAILED" });
    expect((await s.doorLogin(B, value)).body).toEqual({ ok: false });
    expect(s.failuresOf("p:" + B)).toBe(2);
    expect(s.failuresOf("p:" + A)).toBeUndefined();
    // with A's own username it answers A's address, and a door credential that reads A's mail only
    expect((await s.smtpAuth(A, value, "smtp")).body).toEqual({ ok: true, from: A });
    const door = await s.doorLogin(A, value);
    expect(door.body.identity.from).toBe(A);
    const mail = await s.call("GET", "/api/messages", { token: door.body.credential });
    expect(mail.text).toContain("for-alice");
    expect(mail.text).not.toContain("for-bob");
    expect((await s.call("GET", "/api/messages/b-1@example.com", { token: door.body.credential })).status).toBe(404);
  });

  it("a username is matched normalized (case and spaces), as for the main password", async () => {
    const s = await setup();
    const { value } = await s.mint(s.sa);
    expect((await s.smtpAuth("  ALICE@Skyphusion.org ", value, "smtp")).body).toEqual({ ok: true, from: A });
  });
});

describe("M5: every use reads live state", () => {
  it("a revoked app password fails on its next use; the main password and the other app passwords still work", async () => {
    const s = await setup();
    const one = await s.mint(s.sa, { label: "one" });
    const two = await s.mint(s.sa, { label: "two" });
    expect((await s.smtpAuth(A, one.value, "smtp")).body.ok).toBe(true);
    const del = await s.call("DELETE", "/api/app-passwords/" + one.id, { session: s.sa });
    expect(del.status, del.text).toBe(200);
    expect((await s.smtpAuth(A, one.value, "smtp")).body).toEqual({ ok: false, error: "E_AUTH_FAILED" });
    expect((await s.doorLogin(A, one.value)).body).toEqual({ ok: false });
    expect((await s.smtpAuth(A, two.value, "smtp")).body.ok).toBe(true);
    expect((await s.doorLogin(A, two.value)).body.ok).toBe(true);
    expect((await s.smtpAuth(A, PASSWORD, "smtp")).body.ok).toBe(true);
    expect((await s.call("GET", "/api/app-passwords", { session: s.sa })).body.items.map((i: Json) => i.label)).toEqual(["two"]);
  });

  it("a disabled account, a deleted account and a deleted-and-recreated username all fail", async () => {
    const s = await setup();
    const a = await s.mint(s.sa);
    const b = await s.mint(s.sb);
    expect((await s.call("PATCH", "/api/admin/users/" + B, { token: OPERATOR, body: { disabled: true } })).status).toBe(200);
    expect((await s.smtpAuth(B, b.value, "smtp")).body.ok).toBe(false);
    expect((await s.doorLogin(B, b.value)).body.ok).toBe(false);
    expect((await s.call("PATCH", "/api/admin/users/" + B, { token: OPERATOR, body: { disabled: false } })).status).toBe(200);
    expect((await s.smtpAuth(B, b.value, "smtp")).body.ok).toBe(true);
    // deleted
    expect((await s.call("DELETE", "/api/admin/users/" + A, { token: OPERATOR })).status).toBe(200);
    expect((await s.smtpAuth(A, a.value, "smtp")).body.ok).toBe(false);
    expect((await s.doorLogin(A, a.value)).body.ok).toBe(false);
    // the same username created again is a NEW principal; the old value fails for it
    expect((await s.call("POST", "/api/admin/users", { token: OPERATOR, body: { username: A, password: PASSWORD } })).status).toBe(201);
    expect((await s.smtpAuth(A, a.value, "smtp")).body.ok).toBe(false);
    expect((await s.doorLogin(A, a.value)).body.ok).toBe(false);
    expect((await s.smtpAuth(A, PASSWORD, "smtp")).body.ok).toBe(true);
  });
});

describe("M6: a revoke ends the door credentials that came from the app password", () => {
  it("revoke one: its psd_ stops on the next call; the main-password door credential stays", async () => {
    const s = await setup();
    const one = await s.mint(s.sa, { label: "one" });
    const two = await s.mint(s.sa, { label: "two" });
    const viaOne = (await s.doorLogin(A, one.value)).body.credential as string;
    const viaTwo = (await s.doorLogin(A, two.value)).body.credential as string;
    const viaPw = (await s.doorLogin(A, PASSWORD)).body.credential as string;
    for (const c of [viaOne, viaTwo, viaPw]) expect((await s.call("GET", "/api/whoami", { token: c })).status).toBe(200);
    expect((await s.call("DELETE", "/api/app-passwords/" + one.id, { session: s.sa })).status).toBe(200);
    expect((await s.call("GET", "/api/whoami", { token: viaOne })).status).toBe(401);
    expect((await s.call("GET", "/api/whoami", { token: viaTwo })).status).toBe(200);
    expect((await s.call("GET", "/api/whoami", { token: viaPw })).status).toBe(200);
  });

  it("revoke all, and the operator revoke-all, end every app-derived door credential and only those", async () => {
    for (const how of ["self", "operator"] as const) {
      const s = await setup();
      const one = await s.mint(s.sa);
      const viaApp = (await s.doorLogin(A, one.value)).body.credential as string;
      const viaPw = (await s.doorLogin(A, PASSWORD)).body.credential as string;
      const token = ((await s.call("POST", "/api/tokens", { session: s.sa, body: { label: "t", password: PASSWORD } })).body as Json).token as string;
      const other = await s.mint(s.sb);
      const otherDoor = (await s.doorLogin(B, other.value)).body.credential as string;
      const res = how === "self"
        ? await s.call("DELETE", "/api/app-passwords", { session: s.sa })
        : await s.call("POST", "/api/admin/revoke-app-passwords/" + A, { token: OPERATOR });
      expect(res.status, res.text).toBe(200);
      expect(res.body.revoked).toBe(1);
      expect((await s.call("GET", "/api/whoami", { token: viaApp })).status, how).toBe(401);
      expect((await s.call("GET", "/api/whoami", { token: viaPw })).status, how).toBe(200);
      expect((await s.call("GET", "/api/whoami", { token })).status, how).toBe(200); // M10: tokens untouched
      expect((await s.call("GET", "/api/whoami", { token: otherDoor })).status, how).toBe(200); // another principal untouched
      expect((await s.smtpAuth(B, other.value, "smtp")).body.ok, how).toBe(true);
      expect((await s.signIn(A)).cookie, how).toBeTruthy(); // password and sessions untouched
    }
  });

  it("a revoke that lands between the verify and the insert mints no door credential", async () => {
    const s = await setup();
    const one = await s.mint(s.sa);
    const realBatch = s.env.DB.batch.bind(s.env.DB);
    let armed = true;
    (s.env.DB as { batch: unknown }).batch = async (stmts: unknown[]) => {
      if (armed) {
        armed = false; // the first batch of the login is the door credential write
        s.raw.prepare("UPDATE credentials SET revoked_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(one.id);
      }
      return (realBatch as (x: unknown[]) => Promise<unknown>)(stmts);
    };
    const res = await s.doorLogin(A, one.value);
    expect(res.body).toEqual({ ok: false });
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type = 'door'").get() as Json).n).toBe(0);
  });
});

describe("M7 and S1: its own throttle key", () => {
  it("M7 four wrong main attempts, one good app sign-in, one more wrong attempt: locked, as after five in a row (both routes)", async () => {
    for (const route of ["smtp-auth", "door-login"] as const) {
      const s = await setup();
      const { value } = await s.mint(s.sa);
      const main = (pw: string) => (route === "smtp-auth" ? s.smtpAuth(A, pw, "smtp") : s.doorLogin(A, pw));
      const app = () => (route === "smtp-auth" ? s.smtpAuth(A, value, "smtp") : s.doorLogin(A, value));
      for (let i = 0; i < 4; i++) await main("wrong-main-" + i);
      expect((await app()).body.ok, route).toBe(true);
      await main("wrong-main-4");
      expect(s.failuresOf("a:" + A), route).toBe(5);
      const locked = await main(PASSWORD);
      expect(route === "smtp-auth" ? locked.body.error : locked.status, route).toBe(route === "smtp-auth" ? "E_AUTH_THROTTLED" : 429);
    }
  });

  it("S1 a locked main password does not stop the app password, and wrong app passwords never lock the main password", async () => {
    for (const route of ["smtp-auth", "door-login"] as const) {
      const s = await setup();
      const { value } = await s.mint(s.sa);
      const main = (pw: string) => (route === "smtp-auth" ? s.smtpAuth(A, pw, "smtp") : s.doorLogin(A, pw));
      const app = (v: string) => (route === "smtp-auth" ? s.smtpAuth(A, v, "smtp") : s.doorLogin(A, v));
      for (let i = 0; i < 5; i++) await main("wrong-main-" + i);
      expect((await main(PASSWORD)).body.ok, route).not.toBe(true); // locked
      expect((await app(value)).body.ok, route).toBe(true); // the phone keeps working
      // and the other way round, on a fresh account state
      const t = await setup();
      const v2 = (await t.mint(t.sa)).value;
      for (let i = 0; i < 8; i++) await (route === "smtp-auth" ? t.smtpAuth(A, WRONG, "smtp") : t.doorLogin(A, WRONG));
      expect(t.failuresOf("a:" + A), route).toBeUndefined();
      expect((await (route === "smtp-auth" ? t.smtpAuth(A, PASSWORD, "smtp") : t.doorLogin(A, PASSWORD))).body.ok, route).toBe(true);
      expect((await t.signIn(A)).cookie).toBeTruthy(); // webmail too
      void v2;
    }
  });

  it("an app password success clears only its own key", async () => {
    const s = await setup();
    const { value } = await s.mint(s.sa);
    await s.smtpAuth(A, WRONG, "smtp");
    await s.smtpAuth(A, "wrong-main", "smtp");
    expect(s.failuresOf("p:" + A)).toBe(1);
    expect(s.failuresOf("a:" + A)).toBe(1);
    expect((await s.smtpAuth(A, value, "smtp")).body.ok).toBe(true);
    expect(s.failuresOf("p:" + A)).toBeUndefined();
    expect(s.failuresOf("a:" + A)).toBe(1);
  });
});

describe("M8: one answer for every refusal", () => {
  it("wrong value, wrong user, wrong protocol, revoked and disabled are byte for byte the same, on both routes", async () => {
    const s = await setup();
    const good = await s.mint(s.sa, { protocols: ["imap"] });
    const gone = await s.mint(s.sa, { label: "gone" });
    await s.call("DELETE", "/api/app-passwords/" + gone.id, { session: s.sa });
    const forB = await s.mint(s.sb);
    await s.call("PATCH", "/api/admin/users/" + B, { token: OPERATOR, body: { disabled: true } });
    const smtp = [
      await s.smtpAuth(A, WRONG, "imap"),
      await s.smtpAuth("nobody@skyphusion.org", good.value, "imap"),
      await s.smtpAuth(A, good.value, "smtp"), // protocols allow imap only
      await s.smtpAuth(A, gone.value, "imap"),
      await s.smtpAuth(B, forB.value, "imap"),
    ];
    s.raw.prepare("DELETE FROM webmail_auth_failures").run(); // three failures on one key per route: keep clear of the lock
    const door = [
      await s.doorLogin(A, WRONG),
      await s.doorLogin("nobody@skyphusion.org", good.value),
      await s.doorLogin(A, (await s.mint(s.sa, { protocols: ["smtp"] })).value),
      await s.doorLogin(A, gone.value),
      await s.doorLogin(B, forB.value),
    ];
    for (const set of [smtp, door]) {
      expect(new Set(set.map((r) => r.status + "|" + r.text)).size).toBe(1);
      expect(set[0].body.ok).toBe(false);
    }
    expect(smtp[0].body).toEqual({ ok: false, error: "E_AUTH_FAILED" });
    expect(door[0].body).toEqual({ ok: false });
  });
});

describe("M10: routes reach the caller's own app password rows and nothing else", () => {
  it("another principal's id is the same 404 as a missing one, and changes nothing", async () => {
    const s = await setup();
    const a = await s.mint(s.sa);
    const missing = await s.call("DELETE", "/api/app-passwords/crd_" + "9".repeat(24), { session: s.sb });
    const cross = await s.call("DELETE", "/api/app-passwords/" + a.id, { session: s.sb });
    expect(cross.status).toBe(404);
    expect(cross.text).toBe(missing.text);
    expect(s.raw.prepare("SELECT revoked_at FROM credentials WHERE id = ?").get(a.id)).toEqual({ revoked_at: null });
    expect((await s.call("DELETE", "/api/app-passwords/not-an-id", { session: s.sa })).status).toBe(404);
  });

  it("the token routes cannot end an app password, and the app password routes cannot end a token or a door credential", async () => {
    const s = await setup();
    const a = await s.mint(s.sa);
    const tok = (await s.call("POST", "/api/tokens", { session: s.sa, body: { label: "t", password: PASSWORD } })).body as Json;
    const door = (await s.doorLogin(A, PASSWORD)).body.credential as string;
    const doorId = (s.raw.prepare("SELECT id FROM credentials WHERE type = 'door'").get() as Json).id as string;
    expect((await s.call("DELETE", "/api/tokens/" + a.id, { session: s.sa })).status).toBe(404);
    expect((await s.call("POST", "/api/tokens/" + a.id + "/rotate", { session: s.sa, body: { password: PASSWORD } })).status).toBe(404);
    expect((await s.call("DELETE", "/api/app-passwords/" + tok.item.id, { session: s.sa })).status).toBe(404);
    expect((await s.call("DELETE", "/api/app-passwords/" + doorId, { session: s.sa })).status).toBe(404);
    const pwId = (s.raw.prepare("SELECT id FROM credentials WHERE type = 'password' AND lookup = ?").get(A) as Json).id as string;
    expect((await s.call("DELETE", "/api/app-passwords/" + pwId, { session: s.sa })).status).toBe(404);
    expect((await s.call("GET", "/api/whoami", { token: tok.token })).status).toBe(200);
    expect((await s.call("GET", "/api/whoami", { token: door })).status).toBe(200);
    expect((await s.smtpAuth(A, PASSWORD, "smtp")).body.ok).toBe(true);
    expect((await s.smtpAuth(A, a.value, "smtp")).body.ok).toBe(true);
    // the token operator lever does not touch app passwords
    expect((await s.call("POST", "/api/admin/revoke-tokens/" + A, { token: OPERATOR })).status).toBe(200);
    expect((await s.smtpAuth(A, a.value, "smtp")).body.ok).toBe(true);
  });
});

describe("M11: audit", () => {
  it("mint, revoke, revoke all and the operator revoke all write one row each, with ids and labels and never the value or the hash", async () => {
    const s = await setup();
    const one = await s.mint(s.sa, { label: "laptop", protocols: ["smtp"] });
    const two = await s.mint(s.sa, { label: "tablet" });
    await s.call("DELETE", "/api/app-passwords/" + one.id, { session: s.sa });
    await s.call("DELETE", "/api/app-passwords", { session: s.sa });
    const three = await s.mint(s.sa, { label: "x" });
    await s.call("POST", "/api/admin/revoke-app-passwords/" + A, { token: OPERATOR });
    const rows = s.raw.prepare("SELECT * FROM audit_log WHERE action LIKE 'app_password.%' OR action = 'user.revoke_app_passwords' ORDER BY id").all() as Json[];
    expect(rows.map((r) => r.action)).toEqual(["app_password.mint", "app_password.mint", "app_password.revoke", "app_password.revoke_all", "app_password.mint", "user.revoke_app_passwords"]);
    expect(rows.every((r) => r.outcome === "ok")).toBe(true);
    expect(rows[0].actor_kind).toBe("human");
    expect(rows[0].actor_id).toBe(s.principalOf(A));
    expect(rows[0].target_id).toBe(one.id);
    expect(JSON.parse(rows[0].detail)).toEqual({ label: "laptop", protocols: ["smtp"] });
    expect(JSON.parse(rows[3].detail).count).toBe(1); // two minted, one revoked first
    expect(JSON.parse(rows[5].detail).count).toBe(1);
    expect(rows[5].actor_id).toBe("svc_both");
    const dump = JSON.stringify(rows);
    for (const v of [one.value, two.value, three.value, await sha256Hex(one.value), await sha256Hex(two.value), await sha256Hex(three.value)]) expect(dump).not.toContain(v);
  });

  it("a refused password re-check writes a row with the reason code only", async () => {
    const s = await setup();
    await s.mintRaw(s.sa, { password: "a-wrong-guess-here" });
    const rows = s.raw.prepare("SELECT outcome, detail FROM audit_log WHERE action = 'app_password.mint'").all() as Json[];
    expect(rows).toEqual([{ outcome: "refused", detail: JSON.stringify({ reason: "bad_password" }) }]);
  });

  it("a forced audit failure rolls the write back (mint and revoke)", async () => {
    const s = await setup();
    const one = await s.mint(s.sa);
    s.raw.exec("CREATE TRIGGER no_audit BEFORE INSERT ON audit_log WHEN NEW.action LIKE 'app_password.%' AND NEW.outcome = 'ok' BEGIN SELECT RAISE(ABORT, 'audit down'); END");
    const failed = await s.mintRaw(s.sa, { label: "two" });
    expect(failed.status).toBeGreaterThanOrEqual(400);
    expect(failed.body.ok).toBe(false);
    expect(failed.text).not.toContain("appPassword");
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type = 'app_password'").get() as Json).n).toBe(1);
    expect((await s.call("DELETE", "/api/app-passwords/" + one.id, { session: s.sa })).status).toBeGreaterThanOrEqual(400);
    expect(s.raw.prepare("SELECT revoked_at FROM credentials WHERE id = ?").get(one.id)).toEqual({ revoked_at: null });
  });

  it("S3 a door login by app password names the app password in the audit detail", async () => {
    const s = await setup();
    const one = await s.mint(s.sa);
    await s.doorLogin(A, one.value);
    const row = s.raw.prepare("SELECT detail FROM audit_log WHERE action = 'door.login' AND outcome = 'ok'").get() as Json;
    expect(JSON.parse(row.detail)).toEqual({ appPassword: one.id });
  });
});

describe("M12: the value is in one response body and nowhere else", () => {
  it("not in the console, any other response, or the audit log, on good and bad paths of both routes", async () => {
    const s = await setup();
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const mintRes = await s.mintRaw(s.sa);
    const value = mintRes.body.appPassword as string;
    expect(mintRes.text).toContain(value); // the one place
    const others = [
      await s.smtpAuth(A, value, "smtp"), await s.smtpAuth(A, value, "imap"), await s.smtpAuth(A, value), await s.smtpAuth(B, value, "smtp"),
      await s.doorLogin(A, value), await s.doorLogin(B, value), await s.doorLogin(A, value + "x"),
      await s.call("GET", "/api/app-passwords", { session: s.sa }),
      await s.call("POST", "/api/session", { body: { username: A, password: value } }),
      await s.call("GET", "/api/messages", { token: value }),
      await s.call("POST", "/api/tokens", { session: s.sa, body: { label: "t", password: value } }),
      await s.mintRaw(s.sa, { password: value }),
    ];
    const hash = await sha256Hex(value);
    for (const r of others) {
      expect(r.text).not.toContain(value);
      expect(r.text).not.toContain(hash);
    }
    const logged = JSON.stringify(spies.flatMap((sp) => sp.mock.calls));
    expect(logged).not.toContain(value);
    expect(logged).not.toContain(hash);
    const audit = JSON.stringify(s.raw.prepare("SELECT * FROM audit_log").all());
    expect(audit).not.toContain(value);
    expect(audit).not.toContain(hash);
    const failures = JSON.stringify(s.raw.prepare("SELECT * FROM webmail_auth_failures").all());
    expect(failures).not.toContain(value);
  });
});

describe("S6: last_used_at is written at most once a minute", () => {
  it("a second sign-in inside the minute does not move it", async () => {
    const s = await setup();
    const one = await s.mint(s.sa);
    expect(s.raw.prepare("SELECT last_used_at FROM credentials WHERE id = ?").get(one.id)).toEqual({ last_used_at: null });
    await s.smtpAuth(A, one.value, "smtp");
    const first = (s.raw.prepare("SELECT last_used_at FROM credentials WHERE id = ?").get(one.id) as Json).last_used_at as string;
    expect(first).toBeTruthy();
    await new Promise((r) => setTimeout(r, 15));
    await s.smtpAuth(A, one.value, "smtp");
    expect((s.raw.prepare("SELECT last_used_at FROM credentials WHERE id = ?").get(one.id) as Json).last_used_at).toBe(first);
  });
});

describe("M13: the settings panel", () => {
  it("the page code treats the label as text and keeps the value out of storage and innerHTML", async () => {
    const { WEBMAIL_HTML } = await import("./src/webmail");
    const start = WEBMAIL_HTML.indexOf("// --- App passwords (#1052)");
    expect(start).toBeGreaterThan(0);
    const end = WEBMAIL_HTML.indexOf("// --- end app passwords", start);
    expect(end).toBeGreaterThan(start);
    const code = WEBMAIL_HTML.slice(start, end);
    expect(code).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    expect(code).not.toMatch(/localStorage|sessionStorage/);
    expect(code).toContain('text: it.label');
    expect(code).toContain("/api/app-passwords");
  });
});
