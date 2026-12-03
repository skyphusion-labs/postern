// postern#1008 PR 2: personal API token management (TM-PN1203C T9, T10, D2).
// Real sqlite through the real handleApi. Mint, list, rotate and revoke are cookie + CSRF
// only; a minted value then authenticates through the PR 1 resolver.

import { describe, it, expect, vi } from "vitest";
import { handleApi } from "./src/api";
import { sha256Hex } from "./src/sendidentity";
import { SESSION_COOKIE, CSRF_COOKIE } from "./src/session";
import { MAX_LIVE_TOKENS } from "./src/humantokens";
import { realEnv, putInbound } from "./realdb";

const OPERATOR = "test-token";
const ORIGIN = "https://postern.example";
const PASSWORD = "correct-horse-battery";
const A = "alice@skyphusion.org";
const B = "bob@skyphusion.org";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Session { cookie: string; csrf: string }

async function setup() {
  const r = realEnv({
    ALLOWED_FROM_DOMAIN: "skyphusion.org",
    WEBMAIL_AUTH_BACKEND: "native",
    DEFAULT_FROM: "noreply@skyphusion.org",
    EMAIL: { async send() { return { messageId: "p" }; } },
  });
  const call = async (method: string, path: string, o: { token?: string; session?: Session; body?: unknown; noCsrf?: boolean } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    if (o.session) {
      headers.cookie = o.session.cookie;
      if (method !== "GET" && !o.noCsrf) headers["x-postern-csrf"] = o.session.csrf;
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
  const signIn = async (username: string): Promise<Session> => {
    const res = await handleApi(
      new Request(ORIGIN + "/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: PASSWORD }) }),
      r.env,
      r.ctx,
    );
    expect(res.status).toBe(200);
    const get = (name: string) => res.headers.getSetCookie().find((c) => c.startsWith(name + "="))!.split(";")[0];
    return { cookie: `${get(SESSION_COOKIE)}; ${get(CSRF_COOKIE)}`, csrf: get(CSRF_COOKIE).slice(CSRF_COOKIE.length + 1) };
  };
  const sa = await signIn(A);
  const sb = await signIn(B);
  const mint = (session: Session, body: Record<string, unknown> = {}) =>
    call("POST", "/api/tokens", { session, body: { label: "ci", password: PASSWORD, ...body } });
  return { ...r, call, signIn, sa, sb, mint };
}

describe("T9: minting", () => {
  it("returns the value once, stores only its sha256, and the value authenticates as the human", async () => {
    const s = await setup();
    const res = await s.mint(s.sa, { label: "laptop" });
    expect(res.status, res.text).toBe(201);
    const { token, item } = res.body as { token: string; item: Json };
    expect(token.startsWith("pst_")).toBe(true);
    expect(item.caps).toEqual(["read", "send"]);
    expect(item.label).toBe("laptop");
    const row = s.raw.prepare("SELECT * FROM credentials WHERE id = ?").get(item.id) as Json;
    expect(row.type).toBe("human_token");
    expect(row.lookup).toBe(await sha256Hex(token));
    expect(row.secret).toBeNull();
    expect(JSON.stringify(row)).not.toContain(token);
    // the list never carries the value or the hash
    const list = await s.call("GET", "/api/tokens", { session: s.sa });
    expect(list.text).not.toContain(token);
    expect(list.text).not.toContain(row.lookup);
    expect(list.body.items.map((i: Json) => i.id)).toEqual([item.id]);
    // and it works, as alice
    const who = await s.call("GET", "/api/whoami", { token });
    expect(who.body.identity).toBe(A);
    expect((await s.call("GET", "/api/messages", { token })).text).toContain("for-alice");
    expect((await s.call("GET", "/api/messages", { token })).text).not.toContain("for-bob");
  });

  it("the responses that carry a value are never cacheable", async () => {
    const s = await setup();
    const minted = await s.mint(s.sa);
    expect(minted.status).toBe(201);
    expect(minted.headers.get("cache-control")).toBe("no-store");
    const rot = await s.call("POST", `/api/tokens/${minted.body.item.id}/rotate`, { session: s.sa, body: { password: PASSWORD } });
    expect(rot.status).toBe(201);
    expect(rot.headers.get("cache-control")).toBe("no-store");
  });

  it("a failed password re-check writes a refused audit row with a reason and no secret; a good one writes none", async () => {
    const s = await setup();
    const principal = (s.raw.prepare("SELECT principal_id FROM credentials WHERE type = 'password' AND lookup = ?").get(A) as Json).principal_id;
    await s.call("POST", "/api/tokens", { session: s.sa, body: { label: "x", password: "guess-secret-1" } });
    const t = (await s.mint(s.sa)).body as Json;
    await s.call("POST", `/api/tokens/${t.item.id}/rotate`, { session: s.sa, body: { password: "guess-secret-2" } });
    const refused = s.raw.prepare("SELECT action, outcome, actor_kind, actor_id, detail FROM audit_log WHERE outcome = 'refused' ORDER BY id").all() as Json[];
    expect(refused.map((r) => [r.action, JSON.parse(r.detail).reason])).toEqual([["token.mint", "bad_password"], ["token.rotate", "bad_password"]]);
    for (const r of refused) {
      expect(r.actor_kind).toBe("human");
      expect(r.actor_id).toBe(principal);
      expect(JSON.stringify(r)).not.toContain("guess-secret");
    }
    // a throttled attempt is audited with its own reason
    let last = 0;
    for (let i = 0; i < 30 && last !== 429; i++) last = (await s.call("POST", "/api/tokens", { session: s.sa, body: { label: "x", password: "g" + i } })).status;
    expect(last).toBe(429);
    const reasons = (s.raw.prepare("SELECT detail FROM audit_log WHERE outcome = 'refused'").all() as Json[]).map((r) => JSON.parse(r.detail).reason);
    expect(reasons).toContain("throttled");
  });

  it("every credential type except the cookie is refused: token, door credential, static slot", async () => {
    const s = await setup();
    const { token } = (await s.mint(s.sa)).body as { token: string };
    const door = "psd_" + "z".repeat(40);
    s.raw
      .prepare("INSERT INTO credentials (id, principal_id, type, lookup, secret, caps, label, created_at, expires_at) VALUES ('crd_door1', (SELECT principal_id FROM credentials WHERE type='password' AND lookup = ?), 'door', ?, NULL, '[\"read\"]', 'd', ?, ?)")
      .run(A, await sha256Hex(door), new Date().toISOString(), new Date(Date.now() + 3600_000).toISOString());
    for (const bearer of [token, door, OPERATOR]) {
      for (const [method, path, body] of [
        ["POST", "/api/tokens", { label: "x", password: PASSWORD }],
        ["GET", "/api/tokens", undefined],
        ["DELETE", "/api/tokens", undefined],
        ["DELETE", "/api/tokens/crd_000000000000000000000000", undefined],
        ["POST", "/api/tokens/crd_000000000000000000000000/rotate", { password: PASSWORD }],
      ] as const) {
        const res = await s.call(method, path, { token: bearer, body });
        expect(res.status, `${method} ${path} ${bearer.slice(0, 4)}`).toBe(403);
        expect(res.body.error).toBe("E_SESSION_REQUIRED");
      }
    }
    expect((await s.call("GET", "/api/tokens", { session: s.sa })).status).toBe(200); // control: the cookie works
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type = 'human_token'").get() as Json).n).toBe(1);
  });

  it("needs the CSRF header on a cookie write", async () => {
    const s = await setup();
    const res = await s.call("POST", "/api/tokens", { session: s.sa, body: { label: "x", password: PASSWORD }, noCsrf: true });
    expect(res.status).toBe(403);
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type = 'human_token'").get() as Json).n).toBe(0);
  });

  it("re-checks the password: missing is 400, wrong is 401 and mints nothing, and repeated wrong guesses lock out", async () => {
    const s = await setup();
    expect((await s.call("POST", "/api/tokens", { session: s.sa, body: { label: "x" } })).status).toBe(400);
    const wrong = await s.call("POST", "/api/tokens", { session: s.sa, body: { label: "x", password: "not-the-password" } });
    expect(wrong.status).toBe(401);
    expect(wrong.text).not.toContain("pst_");
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type = 'human_token'").get() as Json).n).toBe(0);
    let last = wrong.status;
    for (let i = 0; i < 30 && last === 401; i++) {
      last = (await s.call("POST", "/api/tokens", { session: s.sa, body: { label: "x", password: "guess" + i } })).status;
    }
    expect(last, "the sign-in throttle applies to the re-check").toBe(429);
    // and while locked out even the right password is refused: no second guessing channel
    expect((await s.mint(s.sa)).status).toBe(429);
  });

  it("validates label, caps and lifetime; defaults are read+send and 90 days", async () => {
    const s = await setup();
    for (const bad of [{ label: "" }, { label: "   " }, { label: "a".repeat(65) }, { label: "bad\nlabel" }, { label: 5 }]) {
      expect((await s.mint(s.sa, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    for (const caps of [[], ["both"], ["admin"], ["imap"], ["door"], ["read", "imap"], "read", ["read", 5]]) {
      expect((await s.mint(s.sa, { caps })).status, JSON.stringify(caps)).toBe(400);
    }
    for (const expiresInDays of [0, -1, 366, 1.5, "30"]) {
      expect((await s.mint(s.sa, { expiresInDays })).status, String(expiresInDays)).toBe(400);
    }
    const def = (await s.mint(s.sa)).body.item as Json;
    expect(def.caps).toEqual(["read", "send"]); // D2: no delete unless named
    const days = (Date.parse(def.expiresAt) - Date.parse(def.createdAt)) / 86400000;
    expect(Math.round(days)).toBe(90);
    const full = (await s.mint(s.sa, { caps: ["organize", "delete", "read"], expiresInDays: 365 })).body.item as Json;
    expect(full.caps).toEqual(["read", "delete", "organize"]);
    expect(Math.round((Date.parse(full.expiresAt) - Date.parse(full.createdAt)) / 86400000)).toBe(365);
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type = 'human_token'").get() as Json).n).toBe(2);
  });

  it("holds at most 10 live tokens; revoking one frees a slot; an expired one does not count", async () => {
    const s = await setup();
    const ids: string[] = [];
    for (let i = 0; i < MAX_LIVE_TOKENS; i++) {
      const r = await s.mint(s.sa, { label: "t" + i });
      expect(r.status, r.text).toBe(201);
      ids.push(r.body.item.id);
    }
    const over = await s.mint(s.sa);
    expect(over.status).toBe(409);
    expect(over.text).not.toContain("pst_");
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type = 'human_token'").get() as Json).n).toBe(MAX_LIVE_TOKENS);
    // another account is unaffected
    expect((await s.mint(s.sb)).status).toBe(201);
    expect((await s.call("DELETE", `/api/tokens/${ids[0]}`, { session: s.sa })).status).toBe(200);
    expect((await s.mint(s.sa)).status).toBe(201);
    s.raw.prepare("UPDATE credentials SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), ids[1]);
    expect((await s.mint(s.sa)).status).toBe(201);
  });
});

describe("list, rotate, revoke: scoped to the caller's own principal", () => {
  it("another account's id is the same 404 as a missing id, for revoke and rotate, and nothing changes", async () => {
    const s = await setup();
    const mine = (await s.mint(s.sa)).body as { token: string; item: Json };
    const missing = await s.call("DELETE", "/api/tokens/crd_000000000000000000000000", { session: s.sb });
    const foreign = await s.call("DELETE", `/api/tokens/${mine.item.id}`, { session: s.sb });
    expect(foreign.status).toBe(404);
    expect(foreign.text).toBe(missing.text);
    const foreignRot = await s.call("POST", `/api/tokens/${mine.item.id}/rotate`, { session: s.sb, body: { password: PASSWORD } });
    const missingRot = await s.call("POST", "/api/tokens/crd_000000000000000000000000/rotate", { session: s.sb, body: { password: PASSWORD } });
    expect(foreignRot.status).toBe(404);
    expect(foreignRot.text).toBe(missingRot.text);
    expect((await s.call("GET", "/api/tokens", { session: s.sb })).body.items).toEqual([]);
    expect((await s.call("GET", "/api/whoami", { token: mine.token })).status).toBe(200); // still live
    // a non-token credential id (the password row) is a 404 too
    const pw = (s.raw.prepare("SELECT id FROM credentials WHERE type = 'password' AND lookup = ?").get(A) as Json).id;
    expect((await s.call("DELETE", `/api/tokens/${pw}`, { session: s.sa })).status).toBe(404);
    expect((await s.call("DELETE", "/api/tokens/not-an-id", { session: s.sa })).status).toBe(404);
  });

  it("revoke ends the token on its next request; revoke-all ends every one of the caller's, and only theirs", async () => {
    const s = await setup();
    const a1 = (await s.mint(s.sa)).body as { token: string; item: Json };
    const a2 = (await s.mint(s.sa)).body as { token: string; item: Json };
    const b1 = (await s.mint(s.sb)).body as { token: string; item: Json };
    expect((await s.call("DELETE", `/api/tokens/${a1.item.id}`, { session: s.sa })).status).toBe(200);
    expect((await s.call("GET", "/api/whoami", { token: a1.token })).status).toBe(401);
    expect((await s.call("GET", "/api/whoami", { token: a2.token })).status).toBe(200);
    expect((await s.call("DELETE", `/api/tokens/${a1.item.id}`, { session: s.sa })).status, "a repeat is a 404").toBe(404);
    const all = await s.call("DELETE", "/api/tokens", { session: s.sa });
    expect(all.status).toBe(200);
    expect(all.body.revoked).toBe(1);
    expect((await s.call("GET", "/api/whoami", { token: a2.token })).status).toBe(401);
    expect((await s.call("GET", "/api/whoami", { token: b1.token })).status).toBe(200);
  });

  it("rotate: new value, same label and caps, old value dead at once, old id not reusable", async () => {
    const s = await setup();
    const old = (await s.mint(s.sa, { label: "ci", caps: ["read", "organize"] })).body as { token: string; item: Json };
    expect((await s.call("POST", `/api/tokens/${old.item.id}/rotate`, { session: s.sa, body: {} })).status, "password required").toBe(400);
    expect((await s.call("POST", `/api/tokens/${old.item.id}/rotate`, { session: s.sa, body: { password: "wrong-one" } })).status).toBe(401);
    expect((await s.call("GET", "/api/whoami", { token: old.token })).status, "a failed rotate changes nothing").toBe(200);
    const rot = await s.call("POST", `/api/tokens/${old.item.id}/rotate`, { session: s.sa, body: { password: PASSWORD } });
    expect(rot.status, rot.text).toBe(201);
    expect(rot.body.token).not.toBe(old.token);
    expect(rot.body.item.label).toBe("ci");
    expect(rot.body.item.caps).toEqual(["read", "organize"]);
    expect((await s.call("GET", "/api/whoami", { token: old.token })).status).toBe(401);
    expect((await s.call("GET", "/api/whoami", { token: rot.body.token })).status).toBe(200);
    expect((await s.call("POST", `/api/tokens/${old.item.id}/rotate`, { session: s.sa, body: { password: PASSWORD } })).status).toBe(404);
    const list = (await s.call("GET", "/api/tokens", { session: s.sa })).body.items as Json[];
    expect(list.map((i) => i.id)).toEqual([rot.body.item.id]);
  });
});

describe("T10: audit and the password change", () => {
  it("mint, rotate, revoke and revoke-all each write an audit row naming the human, never the value", async () => {
    const s = await setup();
    const t = (await s.mint(s.sa)).body as { token: string; item: Json };
    const rot = (await s.call("POST", `/api/tokens/${t.item.id}/rotate`, { session: s.sa, body: { password: PASSWORD } })).body as Json;
    await s.call("DELETE", `/api/tokens/${rot.item.id}`, { session: s.sa });
    await s.mint(s.sa);
    await s.call("DELETE", "/api/tokens", { session: s.sa });
    const rows = s.raw.prepare("SELECT * FROM audit_log WHERE action LIKE 'token.%' ORDER BY id").all() as Json[];
    expect(rows.map((r) => r.action)).toEqual(["token.mint", "token.rotate", "token.revoke", "token.mint", "token.revoke_all"]);
    const principal = (s.raw.prepare("SELECT principal_id FROM credentials WHERE type = 'password' AND lookup = ?").get(A) as Json).principal_id;
    for (const r of rows) {
      expect(r.actor_kind).toBe("human");
      expect(r.actor_id).toBe(principal);
      expect(JSON.stringify(r)).not.toContain("pst_");
    }
  });

  it("a refusal is audited too, and a wrong id leaks nothing", async () => {
    const s = await setup();
    await s.call("DELETE", "/api/tokens/crd_000000000000000000000000", { session: s.sa });
    const rows = s.raw.prepare("SELECT outcome FROM audit_log WHERE action = 'token.revoke'").all() as Json[];
    expect(rows.map((r) => r.outcome)).toEqual(["refused"]);
  });

  it("a password change leaves tokens live, by design; revoke-all is the answer", async () => {
    const s = await setup();
    const t = (await s.mint(s.sa)).body as { token: string };
    const changed = await s.call("POST", "/api/session/password", { session: s.sa, body: { currentPassword: PASSWORD, newPassword: "a-brand-new-battery" } });
    expect(changed.status, changed.text).toBe(200);
    expect((await s.call("GET", "/api/whoami", { token: t.token })).status).toBe(200);
  });
});

describe("operator lever: POST /api/admin/revoke-tokens/{username}", () => {
  it("revokes every token of that user and nothing else; admin only", async () => {
    const s = await setup();
    const a = (await s.mint(s.sa)).body as { token: string };
    const b = (await s.mint(s.sb)).body as { token: string };
    // a user token and a session cannot reach it
    expect((await s.call("POST", `/api/admin/revoke-tokens/${A}`, { token: a.token })).status).toBe(403);
    expect((await s.call("POST", `/api/admin/revoke-tokens/${A}`, { session: s.sa })).status).toBe(403);
    expect((await s.call("GET", "/api/whoami", { token: a.token })).status).toBe(200);
    const res = await s.call("POST", `/api/admin/revoke-tokens/${A}`, { token: OPERATOR });
    expect(res.status, res.text).toBe(200);
    expect(res.body.revoked).toBe(1);
    expect((await s.call("GET", "/api/whoami", { token: a.token })).status).toBe(401);
    expect((await s.call("GET", "/api/whoami", { token: b.token })).status).toBe(200);
    // the account, its sessions and its password are untouched
    expect((await s.call("GET", "/api/whoami", { session: s.sa })).status).toBe(200);
    expect((await s.signIn(A)).cookie.length).toBeGreaterThan(0);
    expect((await s.call("POST", "/api/admin/revoke-tokens/nobody@skyphusion.org", { token: OPERATOR })).status).toBe(404);
    const audit = s.raw.prepare("SELECT actor_kind, actor_id FROM audit_log WHERE action = 'user.revoke_tokens'").all() as Json[];
    expect(audit.length).toBe(1);
    expect(audit[0].actor_id).toBe("svc_both");
  });
});

describe("#1018 follow-ups on the token routes", () => {
  it("two rotates of one token in the SAME millisecond: exactly one new token exists", async () => {
    const s = await setup();
    const t = ((await s.mint(s.sa)).body as Json).item.id as string;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date());
      const both = await Promise.all([
        s.call("POST", `/api/tokens/${t}/rotate`, { session: s.sa, body: { password: PASSWORD } }),
        s.call("POST", `/api/tokens/${t}/rotate`, { session: s.sa, body: { password: PASSWORD } }),
      ]);
      expect(both.map((r) => r.status).sort()).toEqual([201, 404]);
    } finally {
      vi.useRealTimers();
    }
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type = 'human_token' AND revoked_at IS NULL").get() as Json).n).toBe(1);
  });

  it("revoke-all and the operator revoke each write one audit row with the count, in the same batch as the revoke", async () => {
    const s = await setup();
    await s.mint(s.sa);
    await s.mint(s.sa);
    const mine = await s.call("DELETE", "/api/tokens", { session: s.sa });
    expect(mine.body.revoked).toBe(2);
    await s.mint(s.sb);
    const op = await s.call("POST", `/api/admin/revoke-tokens/${B}`, { token: OPERATOR });
    expect(op.status, op.text).toBe(200);
    expect(op.body.revoked).toBe(1);
    const rows = s.raw.prepare("SELECT action, actor_kind, actor_id, detail FROM audit_log WHERE action IN ('token.revoke_all','user.revoke_tokens') ORDER BY id").all() as Json[];
    expect(rows.map((r) => [r.action, r.actor_kind, JSON.parse(r.detail).count ?? JSON.parse(r.detail).revoked])).toEqual([
      ["token.revoke_all", "human", 2],
      ["user.revoke_tokens", "service", 1],
    ]);
  });

  it("the mint password check locks after repeated wrong passwords, and a right one is admitted once the stated Retry-After has passed", async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date());
      let last = 0;
      let retry = 0;
      for (let i = 0; i < 10 && last !== 429; i++) {
        const r = await s.call("POST", "/api/tokens", { session: s.sa, body: { label: "x", password: "wrong-" + i } });
        last = r.status;
        retry = Number(r.headers.get("retry-after"));
      }
      expect(last).toBe(429);
      expect(retry).toBeGreaterThan(0);
      expect((await s.mint(s.sa)).status, "still locked at once, even with the right password").toBe(429);
      vi.setSystemTime(new Date(Date.now() + (retry + 5) * 1000));
      expect((await s.mint(s.sa)).status, "admitted once the stated Retry-After has passed").toBe(201);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an unreadable throttle store refuses the mint with 503 and writes a refused audit row (store_unavailable)", async () => {
    const s = await setup();
    const real = s.env.DB.prepare.bind(s.env.DB);
    (s.env.DB as { prepare: unknown }).prepare = (sql: string) => {
      if (sql.includes("webmail_auth_failures")) throw new Error("D1 down");
      return real(sql);
    };
    const res = await s.mint(s.sa);
    expect(res.status).toBe(503);
    const rows = s.raw.prepare("SELECT detail FROM audit_log WHERE action = 'token.mint' AND outcome = 'refused'").all() as Json[];
    expect(rows.map((r) => JSON.parse(r.detail).reason)).toEqual(["store_unavailable"]);
  });
});
