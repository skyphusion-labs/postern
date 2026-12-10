// postern#1008 PR 3: the IMAP door password login, the `door` slot, door logout and the
// human POST /api/import (TM-PN1203C T7, T8, T11 to T14, Q1 to Q3). Real sqlite through the
// real handleApi.

import { describe, it, expect, vi } from "vitest";
import { handleApi } from "./src/api";
import { sha256Hex } from "./src/sendidentity";
import { SESSION_COOKIE, CSRF_COOKIE } from "./src/session";
import { MAX_LIVE_DOOR_CREDENTIALS, MAX_DOOR_LOGINS_PER_MINUTE } from "./src/doorlogin";
import { DOOR_IN_USE_WINDOW_MS } from "./src/humancred";
import { pbkdf2Iterations } from "./src/smtpcreds";
import { realEnv, putInbound } from "./realdb";

const OPERATOR = "test-token";
const DOOR = "door-slot-secret";
const ORIGIN = "https://postern.example";
const PASSWORD = "correct-horse-battery";
const A = "alice@skyphusion.org";
const B = "bob@skyphusion.org";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function setup(extra: Record<string, unknown> = {}) {
  const r = realEnv({
    ALLOWED_FROM_DOMAIN: "skyphusion.org",
    WEBMAIL_AUTH_BACKEND: "native",
    DEFAULT_FROM: "noreply@skyphusion.org",
    POSTERN_API_TOKEN_DOOR: DOOR,
    EMAIL: { async send() { return { messageId: "p" }; } },
    ...extra,
  });
  const call = async (method: string, path: string, o: { token?: string; session?: { cookie: string; csrf: string }; body?: unknown } = {}) => {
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
  const login = (username: string, password: string, clientIp?: string, token = DOOR) =>
    call("POST", "/api/door/login", { token, body: { username, password, ...(clientIp ? { clientIp } : {}) } });
  const doorFor = async (username: string) => {
    const res = await login(username, PASSWORD, "203.0.113.9");
    expect(res.status, res.text).toBe(200);
    return res.body.credential as string;
  };
  const signIn = async (username: string) => {
    const res = await handleApi(
      new Request(ORIGIN + "/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: PASSWORD }) }),
      r.env,
      r.ctx,
    );
    const get = (name: string) => res.headers.getSetCookie().find((c) => c.startsWith(name + "="))!.split(";")[0];
    return { cookie: `${get(SESSION_COOKIE)}; ${get(CSRF_COOKIE)}`, csrf: get(CSRF_COOKIE).slice(CSRF_COOKIE.length + 1) };
  };
  const principalOf = (u: string) => (r.raw.prepare("SELECT principal_id FROM credentials WHERE type='password' AND lookup = ?").get(u) as Json).principal_id as string;
  const doorRows = (u: string) => r.raw.prepare("SELECT * FROM credentials WHERE type = 'door' AND principal_id = ? ORDER BY created_at, id").all(principalOf(u)) as Json[];
  return { ...r, call, login, doorFor, signIn, principalOf, doorRows };
}

describe("the door slot", () => {
  it("reaches the login and NOTHING else: no mail, no whoami, no admin, no tokens", async () => {
    const s = await setup();
    expect((await s.login(A, PASSWORD)).status).toBe(200);
    for (const [method, path] of [
      ["GET", "/api/messages"], ["GET", "/api/whoami"], ["GET", "/api/folders"], ["POST", "/api/send"],
      ["GET", "/api/admin/users"], ["POST", "/api/imap/import"], ["GET", "/api/imap/roles"], ["POST", "/api/import"],
      ["POST", "/api/door/logout"], ["GET", "/api/tokens"],
    ] as const) {
      const res = await s.call(method, path, { token: DOOR, body: method === "POST" ? {} : undefined });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it("the operator `both` token still reaches the login (as it satisfies every route); no other credential does", async () => {
    const s = await setup();
    expect((await s.login(A, PASSWORD, undefined, OPERATOR)).status).toBe(200);
    const human = await s.doorFor(A);
    const reg = "registry-agent-token";
    const s2 = await setup({ POSTERN_SEND_IDENTITIES: JSON.stringify({ [await sha256Hex(reg)]: { from: "agent@skyphusion.org", scopes: ["read", "send"] } }) });
    for (const [s0, token] of [[s, human], [s2, reg]] as const) {
      expect((await s0.login(A, PASSWORD, undefined, token)).status).toBe(403);
    }
    // wrong slot values, and a read or imap static slot
    expect((await s.login(A, PASSWORD, undefined, "nope")).status).toBe(401);
    const s3 = await setup({ POSTERN_API_TOKEN_READ: "read-slot", POSTERN_API_TOKEN_IMAP: "imap-slot" });
    expect((await s3.login(A, PASSWORD, undefined, "read-slot")).status).toBe(403);
    expect((await s3.login(A, PASSWORD, undefined, "imap-slot")).status).toBe(403);
  });

  it("with the slot unset, door login answers 401 to everyone", async () => {
    const s = await setup({ POSTERN_API_TOKEN_DOOR: undefined });
    expect((await s.login(A, PASSWORD, undefined, "anything")).status).toBe(401);
  });
});

describe("T7: login mints a door credential that acts as that human only", () => {
  it("returns the credential once; the row holds a hash, no secret and no password; it reads own mail only", async () => {
    const s = await setup();
    const res = await s.login(A, PASSWORD, "203.0.113.9");
    expect(res.status, res.text).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.identity.from).toBe(A);
    expect(res.body.expiresIn).toBe(1800);
    const cred = res.body.credential as string;
    expect(cred.startsWith("psd_")).toBe(true);
    expect(res.text).not.toContain(PASSWORD);
    const rows = s.doorRows(A);
    expect(rows.length).toBe(1);
    expect(rows[0].lookup).toBe(await sha256Hex(cred));
    expect(rows[0].secret).toBeNull();
    expect(JSON.stringify(rows[0])).not.toContain(cred);
    expect(JSON.stringify(rows[0])).not.toContain(PASSWORD);
    const who = await s.call("GET", "/api/whoami", { token: cred });
    expect(who.body.identity).toBe(A);
    expect(who.body.via).toBe("door");
    const mail = await s.call("GET", "/api/messages", { token: cred });
    expect(mail.text).toContain("for-alice");
    expect(mail.text).not.toContain("for-bob");
    expect((await s.call("GET", "/api/messages/b-1@example.com", { token: cred })).status).toBe(404);
  });

  it("a door credential is never a key to another account, to admin, to the imap routes, or to token management", async () => {
    const s = await setup();
    const cred = await s.doorFor(A);
    for (const [method, path, body] of [
      ["GET", "/api/admin/users", undefined],
      ["POST", "/api/imap/import", { identity: B, folder: "archive", rawMime: "AAAA" }],
      ["GET", "/api/imap/drafts?identity=" + B, undefined],
      ["POST", "/api/door/login", { username: B, password: PASSWORD }],
      ["POST", "/api/tokens", { label: "x", password: PASSWORD }],
      ["GET", "/api/tokens", undefined],
    ] as const) {
      expect((await s.call(method, path, { token: cred, body })).status, `${method} ${path}`).toBe(403);
    }
  });
});

describe("T8, T11, T12: a bad login is indistinguishable, and throttled like webmail", () => {
  it("wrong password, unknown user and disabled user answer the same 200 {ok:false}", async () => {
    const s = await setup();
    s.raw.prepare("UPDATE smtp_credentials SET disabled = 1 WHERE username = ?").run(B);
    const answers = [];
    for (const [u, p] of [[A, "wrong-password-x"], ["ghost@skyphusion.org", PASSWORD], [B, PASSWORD]] as const) {
      const res = await s.login(u, p, "203.0.113.5");
      answers.push([res.status, res.text, [...res.headers.keys()].sort().join(",")]);
    }
    expect(answers[0]).toEqual([200, '{"ok":false}', answers[0][2]]);
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    expect(s.doorRows(A).length + s.doorRows(B).length).toBe(0);
  });

  it("repeated wrong passwords lock the account (429 with Retry-After), the right password is then refused, and nothing is minted", async () => {
    const s = await setup();
    let last = 200;
    let retry: string | null = null;
    for (let i = 0; i < 12 && last !== 429; i++) {
      const res = await s.login(A, "guess-" + i, "203.0.113." + (10 + i));
      last = res.status;
      retry = res.headers.get("retry-after");
    }
    expect(last).toBe(429);
    expect(Number(retry)).toBeGreaterThan(0);
    const right = await s.login(A, PASSWORD, "203.0.113.200");
    expect(right.status).toBe(429);
    expect(s.doorRows(A).length).toBe(0);
    // the other account is unaffected
    expect((await s.login(B, PASSWORD, "203.0.113.201")).status).toBe(200);
  });

  it("the per-IP layer keys on the relayed clientIp: one address spraying many accounts is locked, another address is not", async () => {
    const s = await setup();
    let last = 200;
    for (let i = 0; i < 40 && last !== 429; i++) last = (await s.login(`ghost${i}@skyphusion.org`, "guess", "198.51.100.7")).status;
    expect(last).toBe(429);
    expect((await s.login(A, PASSWORD, "198.51.100.7")).status, "the sprayed address is locked for a real user too").toBe(429);
    expect((await s.login(A, PASSWORD, "198.51.100.8")).status, "control: another address").toBe(200);
  });

  it("a valid credential never spends the password budget", async () => {
    const s = await setup();
    const cred = await s.doorFor(A);
    for (let i = 0; i < 20; i++) expect((await s.call("GET", "/api/whoami", { token: cred })).status).toBe(200);
    expect((await s.login(A, PASSWORD, "203.0.113.77")).status).toBe(200);
  });

  it("a malformed request is a 400, spends nothing, and a throttle-store outage is a 503 never a 200", async () => {
    const s = await setup();
    expect((await s.call("POST", "/api/door/login", { token: DOOR, body: { username: A } })).status).toBe(400);
    expect((await s.call("POST", "/api/door/login", { token: DOOR, body: { password: PASSWORD } })).status).toBe(400);
    const real = s.env.DB.prepare.bind(s.env.DB);
    (s.env.DB as { prepare: unknown }).prepare = (sql: string) => {
      if (sql.includes("webmail_auth_failures")) throw new Error("D1 down");
      return real(sql);
    };
    const res = await s.login(A, PASSWORD, "203.0.113.5");
    expect(res.status).toBe(503);
    expect(res.text).not.toContain("psd_");
  });
});

describe("Q3: the off switch", () => {
  it("backend off refuses door login with nothing minted, and kills a credential minted before", async () => {
    const s = await setup();
    const cred = await s.doorFor(A);
    (s.env as unknown as Record<string, unknown>).WEBMAIL_AUTH_BACKEND = "off";
    const res = await s.login(A, PASSWORD, "203.0.113.5");
    expect(res.status).toBe(403);
    expect(res.text).not.toContain("psd_");
    expect((await s.call("GET", "/api/whoami", { token: cred })).status).toBe(401);
    (s.env as unknown as Record<string, unknown>).WEBMAIL_AUTH_BACKEND = "native";
    expect((await s.call("GET", "/api/whoami", { token: cred })).status).toBe(200);
  });
});

describe("T14: legacy hash rows verify and re-hash on the first good door login", () => {
  it("a low-iteration pbkdf2 row logs in, is upgraded, and a wrong password changes nothing", async () => {
    const s = await setup();
    const weak = await (async () => {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(PASSWORD), "PBKDF2", false, ["deriveBits"]);
      const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 1 }, key, 256));
      const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
      return `pbkdf2$1$${b64(salt)}$${b64(bits)}`;
    })();
    s.raw.prepare("UPDATE smtp_credentials SET secret_hash = ? WHERE username = ?").run(weak, A);
    expect((await s.login(A, "wrong-password-x", "203.0.113.5")).body.ok).toBe(false);
    expect((s.raw.prepare("SELECT secret_hash FROM smtp_credentials WHERE username = ?").get(A) as Json).secret_hash).toBe(weak);
    expect((await s.login(A, PASSWORD, "203.0.113.5")).body.ok).toBe(true);
    expect(String((s.raw.prepare("SELECT secret_hash FROM smtp_credentials WHERE username = ?").get(A) as Json).secret_hash)).toMatch(new RegExp("^pbkdf2-sha512\\$" + pbkdf2Iterations() + "\\$"));
  });
});

describe("T13: pruning and the live cap", () => {
  it("each login prunes this principal's dead rows; another principal's rows are untouched", async () => {
    const s = await setup();
    await s.doorFor(B);
    const bBefore = s.doorRows(B).length;
    const old = new Date(Date.now() - 3 * 86400000).toISOString();
    const insert = s.raw.prepare("INSERT INTO credentials (id, principal_id, type, lookup, secret, caps, label, created_at, last_used_at, expires_at, revoked_at) VALUES (?, ?, 'door', ?, NULL, '[\"read\"]', 'x', ?, ?, ?, ?)");
    insert.run("crd_dead_expired", s.principalOf(A), "h1", old, old, old, null);
    insert.run("crd_dead_revoked", s.principalOf(A), "h2", new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + 3600_000).toISOString(), old);
    insert.run("crd_dead_idle", s.principalOf(A), "h3", new Date(Date.now() - 3600_000).toISOString(), new Date(Date.now() - 3600_000).toISOString(), new Date(Date.now() + 3600_000).toISOString(), null);
    insert.run("crd_dead_b", s.principalOf(B), "h4", old, old, old, null);
    await s.doorFor(A);
    const ids = s.doorRows(A).map((r) => r.id);
    expect(ids).not.toContain("crd_dead_expired");
    expect(ids).not.toContain("crd_dead_revoked");
    expect(ids).not.toContain("crd_dead_idle");
    expect(s.doorRows(B).map((r) => r.id)).toContain("crd_dead_b");
    expect(s.doorRows(B).length).toBe(bBefore + 1);
  });

  it("at the cap an IDLE credential is evicted (least recently used first); the newest works, another principal is unaffected", async () => {
    const s = await setup();
    const bCred = await s.doorFor(B);
    const creds: string[] = [];
    for (let i = 0; i < MAX_LIVE_DOOR_CREDENTIALS; i++) creds.push(await s.doorFor(A));
    // every one has sat idle for longer than the in-use window, least recently used = creds[0]
    const rows = s.doorRows(A);
    rows.forEach((r, i) => {
      const t = new Date(Date.now() - (DOOR_IN_USE_WINDOW_MS + 60_000) - (rows.length - i) * 1000).toISOString();
      s.raw.prepare("UPDATE credentials SET last_used_at = ? WHERE id = ?").run(t, r.id);
    });
    const newest = await s.doorFor(A);
    const live = (s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type='door' AND principal_id = ? AND revoked_at IS NULL").get(s.principalOf(A)) as Json).n;
    expect(live).toBe(MAX_LIVE_DOOR_CREDENTIALS);
    expect((await s.call("GET", "/api/whoami", { token: creds[0] })).status, "the least recently used idle one was revoked").toBe(401);
    expect((await s.call("GET", "/api/whoami", { token: creds[1] })).status, "only as many as needed").toBe(200);
    expect((await s.call("GET", "/api/whoami", { token: newest })).status).toBe(200);
    expect((await s.call("GET", "/api/whoami", { token: bCred })).status).toBe(200);
  });
});

// postern#1037 (TM-PN1203E-ERNST M1, M2, M3, M5, S1 to S3): at the cap a login evicts only idle
// credentials and is REFUSED when every one is in use, instead of revoking a live connection
// whose door then logs in again and evicts the next one.
describe("#1037: a full account refuses instead of churning", () => {
  const fill = async (s: Awaited<ReturnType<typeof setup>>, usedAgoMs = 1000, user = A) => {
    const creds: string[] = [];
    for (let i = 0; i < MAX_LIVE_DOOR_CREDENTIALS; i++) creds.push(await s.doorFor(user));
    const t = new Date(Date.now() - usedAgoMs).toISOString();
    s.raw.prepare("UPDATE credentials SET last_used_at = ? WHERE type = 'door' AND principal_id = ?").run(t, s.principalOf(user));
    return creds;
  };
  const liveCount = (s: Awaited<ReturnType<typeof setup>>) =>
    (s.raw.prepare("SELECT COUNT(*) AS n FROM credentials WHERE type='door' AND principal_id = ? AND revoked_at IS NULL").get(s.principalOf(A)) as Json).n as number;
  const rows = (s: Awaited<ReturnType<typeof setup>>, outcome: string) =>
    (s.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'door.login' AND outcome = ? AND target_id = ?").get(outcome, s.principalOf(A)) as Json).n as number;

  it("S1: every credential in use: the correct password is refused with E_DOOR_LIMIT, nothing minted, nothing revoked", async () => {
    const s = await setup();
    const creds = await fill(s);
    const res = await s.login(A, PASSWORD, "203.0.113.9");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toBe("E_DOOR_LIMIT");
    expect(res.body.credential).toBeUndefined();
    expect(liveCount(s)).toBe(MAX_LIVE_DOOR_CREDENTIALS);
    for (const c of creds) expect((await s.call("GET", "/api/whoami", { token: c })).status).toBe(200);
  });

  it("M1: the limit is answered only after the password verified: a wrong password on a full account is the plain {ok:false} and is counted", async () => {
    const s = await setup();
    await fill(s);
    const wrong = await s.login(A, "wrong-password", "203.0.113.9");
    expect(wrong.status).toBe(200);
    expect(wrong.body).toEqual({ ok: false });
    // counted: the account locks after repeated wrong guesses, as on a non-full account
    let last = 200;
    for (let i = 0; i < 12 && last !== 429; i++) last = (await s.login(A, "guess-" + i, "203.0.113." + (20 + i))).status;
    expect(last).toBe(429);
    // an unknown user on someone else's full account says nothing about it either
    expect((await s.login("nobody@skyphusion.org", "x", "203.0.113.99")).body).toEqual({ ok: false });
  });

  it("M2a: cap+1 connections all in use, many retry rounds: bounded logins and audit rows, no live credential revoked", async () => {
    const s = await setup();
    const creds = await fill(s);
    for (let round = 0; round < 10; round++) {
      for (let k = 0; k < 3; k++) expect((await s.login(A, PASSWORD, "203.0.113.9")).body.error).toBe("E_DOOR_LIMIT");
      for (const c of creds) await s.call("GET", "/api/whoami", { token: c }); // the door ticks
    }
    expect(liveCount(s)).toBe(MAX_LIVE_DOOR_CREDENTIALS);
    expect(rows(s, "ok")).toBe(MAX_LIVE_DOOR_CREDENTIALS);
    expect(rows(s, "refused")).toBe(1);
    for (const c of creds) expect((await s.call("GET", "/api/whoami", { token: c })).status).toBe(200);
  });

  it("M2b: cap+5 logins at once never leave more than the cap live", async () => {
    const s = await setup();
    const results = await Promise.all(Array.from({ length: MAX_LIVE_DOOR_CREDENTIALS + 5 }, () => s.login(A, PASSWORD, "203.0.113.9")));
    expect(liveCount(s)).toBeLessThanOrEqual(MAX_LIVE_DOOR_CREDENTIALS);
    expect(results.filter((r) => r.body.ok === true).length).toBe(liveCount(s));
  });

  it("M3: a credential last used 89 s ago is IN USE: login cap+1 revokes nothing", async () => {
    const s = await setup();
    await fill(s, 89_000);
    expect((await s.login(A, PASSWORD, "203.0.113.9")).body.error).toBe("E_DOOR_LIMIT");
    expect(liveCount(s)).toBe(MAX_LIVE_DOOR_CREDENTIALS);
  });

  it("M3 CONTROL: one idle for longer than the window is evicted and the login succeeds", async () => {
    const s = await setup();
    await fill(s, 1000);
    const oldest = s.doorRows(A)[0].id as string;
    s.raw.prepare("UPDATE credentials SET last_used_at = ? WHERE id = ?").run(new Date(Date.now() - DOOR_IN_USE_WINDOW_MS - 5000).toISOString(), oldest);
    const res = await s.login(A, PASSWORD, "203.0.113.9");
    expect(res.body.ok, res.text).toBe(true);
    expect((s.raw.prepare("SELECT revoked_at FROM credentials WHERE id = ?").get(oldest) as Json).revoked_at).not.toBeNull();
    expect(liveCount(s)).toBe(MAX_LIVE_DOOR_CREDENTIALS);
  });

  it("M5: the way out: a password change frees every slot and the new password logs in at once", async () => {
    const s = await setup();
    await fill(s);
    expect((await s.login(A, PASSWORD, "203.0.113.9")).body.error).toBe("E_DOOR_LIMIT");
    const changed = await s.call("POST", "/api/session/password", { session: await s.signIn(A), body: { currentPassword: PASSWORD, newPassword: "a-brand-new-battery" } });
    expect(changed.status, changed.text).toBe(200);
    expect(liveCount(s)).toBe(0);
    const res = await s.login(A, "a-brand-new-battery", "203.0.113.9");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(typeof res.body.credential).toBe("string");
  });

  it("S2: 50 refused logins in a minute write at most one audit row", async () => {
    const s = await setup();
    await fill(s);
    for (let i = 0; i < 50; i++) expect((await s.login(A, PASSWORD, "203.0.113.9")).body.error).toBe("E_DOOR_LIMIT");
    expect(rows(s, "refused")).toBe(1);
    // after the window a new refusal is recorded again
    s.raw.prepare("UPDATE audit_log SET at = ? WHERE outcome = 'refused'").run(new Date(Date.now() - 11 * 60_000).toISOString());
    await s.login(A, PASSWORD, "203.0.113.9");
    expect(rows(s, "refused")).toBe(2);
  });

  // ernst REV-PN1203E-1043 W13: the limit answer is not a wrong password. Six refusals (past the
  // lockout threshold of 5) leave the account unlocked: once a slot is free the login is 200.
  it("W13: refused logins never count toward the account lockout", async () => {
    const s = await setup();
    await fill(s);
    for (let i = 0; i < 6; i++) expect((await s.login(A, PASSWORD, "203.0.113.9")).body.error).toBe("E_DOOR_LIMIT");
    s.raw.prepare("UPDATE credentials SET revoked_at = ? WHERE id = (SELECT id FROM credentials WHERE type = 'door' AND principal_id = ? ORDER BY id LIMIT 1)").run(new Date().toISOString(), s.principalOf(A));
    const res = await s.login(A, PASSWORD, "203.0.113.9");
    expect(res.status, res.text).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  // W9: the refusal audit throttle is per principal. B refused inside A's 10 minutes writes its own row.
  it("W9: a second account's refusal inside the window is recorded too", async () => {
    const s = await setup();
    await fill(s);
    await fill(s, 1000, B);
    expect((await s.login(A, PASSWORD, "203.0.113.9")).body.error).toBe("E_DOOR_LIMIT");
    expect((await s.login(B, PASSWORD, "203.0.113.10")).body.error).toBe("E_DOOR_LIMIT");
    expect(rows(s, "refused")).toBe(1);
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'door.login' AND outcome = 'refused' AND target_id = ?").get(s.principalOf(B)) as Json).n).toBe(1);
  });

  it("S3: the login past the per-minute limit is throttled and writes no row (a login/logout loop is bounded)", async () => {
    const s = await setup();
    for (let i = 0; i < MAX_DOOR_LOGINS_PER_MINUTE; i++) {
      const r = await s.login(A, PASSWORD, "203.0.113.9");
      expect(r.body.ok, `login ${i}: ${r.text}`).toBe(true);
      s.raw.prepare("UPDATE credentials SET revoked_at = ? WHERE type = 'door' AND principal_id = ?").run(new Date().toISOString(), s.principalOf(A)); // the logout
    }
    const before = rows(s, "ok");
    const over = await s.login(A, PASSWORD, "203.0.113.9");
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).not.toBeNull();
    // #1044 L1: its own code, so the door can tell it from the sign-in throttle (E_RATE_LIMITED)
    expect(over.body.error).toBe("E_LOGIN_LIMIT");
    // #1044 L1/L3: a WRONG password at the same moment never gets that code (no oracle)
    const wrong = await s.login(A, "not the password", "203.0.113.9");
    expect(wrong.status).toBe(200);
    expect(wrong.body).toEqual({ ok: false });
    expect(rows(s, "ok")).toBe(before);
    expect(liveCount(s)).toBe(0);
    // another principal is unaffected
    expect((await s.login(B, PASSWORD, "203.0.113.9")).body.ok).toBe(true);
  });
});

describe("logout", () => {
  it("a door credential revokes itself; a token, a cookie and the slot are refused", async () => {
    const s = await setup();
    const cred = await s.doorFor(A);
    const other = await s.doorFor(A);
    const token = ((await s.call("POST", "/api/tokens", { session: await s.signIn(A), body: { label: "t", password: PASSWORD } })).body as Json).token as string;
    expect((await s.call("POST", "/api/door/logout", { token })).status).toBe(403);
    expect((await s.call("POST", "/api/door/logout", { session: await s.signIn(A) })).status).toBe(403);
    expect((await s.call("POST", "/api/door/logout", { token: DOOR })).status).toBe(403);
    expect((await s.call("GET", "/api/whoami", { token })).status).toBe(200);
    expect((await s.call("POST", "/api/door/logout", { token: cred })).status).toBe(200);
    expect((await s.call("GET", "/api/whoami", { token: cred })).status).toBe(401);
    expect((await s.call("GET", "/api/whoami", { token: other })).status, "only itself").toBe(200);
    expect((await s.call("POST", "/api/door/logout", { token: cred })).status).toBe(401);
  });
});

describe("POST /api/import: the human edition of the IMAP APPEND", () => {
  const mime = (to: string) => ["From: x@example.com", `To: ${to}`, "Subject: appended", "Message-ID: <app-1@example.com>", "Date: Sat, 18 Jul 2026 00:00:00 +0000", "Content-Type: text/plain; charset=utf-8", "", "appended body"].join("\r\n");

  it("a door credential files a private copy as itself; a body identity of someone else is 403; the other account never sees it", async () => {
    const s = await setup();
    const cred = await s.doorFor(A);
    const bCred = await s.doorFor(B);
    const body = { folder: "archive", rawMime: btoa(mime(A)) };
    const forged = await s.call("POST", "/api/import", { token: cred, body: { ...body, identity: B } });
    expect(forged.status).toBe(403);
    expect(forged.body.error).toBe("E_IDENTITY_MISMATCH");
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM messages WHERE subject = 'appended'").get() as Json).n).toBe(0);
    const ok = await s.call("POST", "/api/import", { token: cred, body });
    expect(ok.status, ok.text).toBeLessThan(300);
    const row = s.raw.prepare("SELECT imported_by FROM messages WHERE subject = 'appended'").get() as Json;
    expect(row.imported_by).toBe(A);
    expect((await s.call("GET", "/api/messages?limit=100&mailbox=archive", { token: cred })).text).toContain("appended");
    expect((await s.call("GET", "/api/messages?limit=100&mailbox=archive", { token: bCred })).text).not.toContain("appended");
    // the same identity named explicitly is accepted
    expect((await s.call("POST", "/api/import", { token: cred, body: { ...body, identity: A.toUpperCase() } })).status).toBeLessThan(300);
  });

  it("refused for a static token (no identity), the door slot, and a personal token without organize; allowed with organize", async () => {
    const s = await setup();
    const body = { folder: "archive", rawMime: btoa(mime(A)) };
    expect((await s.call("POST", "/api/import", { token: OPERATOR, body })).status).toBe(403);
    expect((await s.call("POST", "/api/import", { token: DOOR, body })).status).toBe(403);
    const session = await s.signIn(A);
    const plain = ((await s.call("POST", "/api/tokens", { session, body: { label: "p", password: PASSWORD } })).body as Json).token as string;
    expect((await s.call("POST", "/api/import", { token: plain, body })).status).toBe(403);
    const org = ((await s.call("POST", "/api/tokens", { session, body: { label: "o", caps: ["read", "organize"], password: PASSWORD } })).body as Json).token as string;
    expect((await s.call("POST", "/api/import", { token: org, body })).status).toBeLessThan(300);
  });

  it("an agent credential with a bound identity is refused: this route is for humans", async () => {
    const reg = "registry-agent-token";
    const s = await setup({ POSTERN_SEND_IDENTITIES: JSON.stringify({ [await sha256Hex(reg)]: { from: "agent@skyphusion.org", scopes: ["read", "organize"] } }) });
    const res = await s.call("POST", "/api/import", { token: reg, body: { folder: "archive", rawMime: btoa(mime("agent@skyphusion.org")) } });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("E_IDENTITY_REQUIRED");
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM messages WHERE subject = 'appended'").get() as Json).n).toBe(0);
  });

  it("the legacy /api/imap/import is unchanged: it still needs the imap slot and asserts identity in the body", async () => {
    const s = await setup({ POSTERN_API_TOKEN_IMAP: "imap-slot" });
    const res = await s.call("POST", "/api/imap/import", { token: "imap-slot", body: { identity: A, folder: "archive", rawMime: btoa(mime(A)) } });
    expect(res.status, res.text).toBeLessThan(300);
    expect((await s.call("POST", "/api/imap/import", { token: await s.doorFor(A), body: { identity: A, folder: "archive", rawMime: btoa(mime(A)) } })).status).toBe(403);
  });
});

describe("secrets stay out of the log", () => {
  it("neither a password nor a credential reaches console output on a good or bad login", async () => {
    const s = await setup();
    const spies = (["log", "warn", "error", "info"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const good = await s.login(A, PASSWORD, "203.0.113.5");
    await s.login(A, "wrong-password-x", "203.0.113.5");
    const seen = JSON.stringify(spies.flatMap((sp) => sp.mock.calls));
    spies.forEach((sp) => sp.mockRestore());
    expect(seen).not.toContain(PASSWORD);
    expect(seen).not.toContain("wrong-password-x");
    expect(seen).not.toContain(good.body.credential);
  });
});

describe("T8: door credentials end wherever a session ends (all six endUserSessions sites)", () => {
  const live = async (s: Awaited<ReturnType<typeof setup>>, cred: string) => (await s.call("GET", "/api/whoami", { token: cred })).status;

  it("1. the user's own password change", async () => {
    const s = await setup();
    const cred = await s.doorFor(A);
    const other = await s.doorFor(B);
    const token = ((await s.call("POST", "/api/tokens", { session: await s.signIn(A), body: { label: "t", password: PASSWORD } })).body as Json).token as string;
    expect(await live(s, cred)).toBe(200);
    const changed = await s.call("POST", "/api/session/password", { session: await s.signIn(A), body: { currentPassword: PASSWORD, newPassword: "a-brand-new-battery" } });
    expect(changed.status, changed.text).toBe(200);
    expect(await live(s, cred)).toBe(401);
    expect(await live(s, other), "another account is untouched").toBe(200);
    expect(await live(s, token), "a personal token stays live on a password change, by design (T10)").toBe(200);
  });

  it("2. the operator password reset", async () => {
    const s = await setup();
    const cred = await s.doorFor(A);
    const reset = await s.call("POST", `/api/admin/users/${A}/password`, { token: OPERATOR, body: { password: "an-operator-chosen-battery" } });
    expect(reset.status, reset.text).toBe(200);
    expect(await live(s, cred)).toBe(401);
  });

  it("3. a From change (the credential must not follow the account to its new address)", async () => {
    const s = await setup();
    const cred = await s.doorFor(A);
    expect((await s.call("PATCH", `/api/admin/users/${A}`, { token: OPERATOR, body: { from: "alice2@skyphusion.org" } })).status).toBe(200);
    expect(await live(s, cred)).toBe(401);
  });

  it("4. disable, and it stays dead after the account is enabled again (not merely hidden while disabled)", async () => {
    const s = await setup();
    const cred = await s.doorFor(A);
    expect((await s.call("PATCH", `/api/admin/users/${A}`, { token: OPERATOR, body: { disabled: true } })).status).toBe(200);
    expect(await live(s, cred)).toBe(401);
    expect((await s.call("PATCH", `/api/admin/users/${A}`, { token: OPERATOR, body: { disabled: false } })).status).toBe(200);
    expect(await live(s, cred)).toBe(401);
  });

  it("5. delete, and a recreated account of the same name does not inherit it", async () => {
    const s = await setup();
    const cred = await s.doorFor(A);
    expect((await s.call("DELETE", `/api/admin/users/${A}`, { token: OPERATOR })).status).toBe(200);
    expect((await s.call("POST", "/api/admin/users", { token: OPERATOR, body: { username: A, password: PASSWORD } })).status).toBe(201);
    expect(await live(s, cred)).toBe(401);
    expect((await s.login(A, PASSWORD, "203.0.113.9")).body.ok, "control: a fresh login works").toBe(true);
  });

  it("6. the legacy rotate and the legacy delete", async () => {
    const s = await setup();
    const c1 = await s.doorFor(A);
    const rot = await s.call("POST", "/api/admin/smtp-credentials", { token: OPERATOR, body: { username: A, password: "legacy-rotated-battery" } });
    expect(rot.status, rot.text).toBeLessThan(300);
    expect(await live(s, c1)).toBe(401);
    const c2 = await s.doorFor(B);
    expect((await s.call("DELETE", `/api/admin/smtp-credentials/${B}`, { token: OPERATOR })).status).toBeLessThan(300);
    expect((await s.call("POST", "/api/admin/users", { token: OPERATOR, body: { username: B, password: PASSWORD } })).status).toBe(201);
    expect(await live(s, c2)).toBe(401);
  });
});

describe("T12: the lockout is the designed one (fixed clock)", () => {
  it("five wrong passwords lock for the stated time, then the next attempt is admitted; the stated Retry-After is true", async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
      let last = 200;
      let retry = 0;
      for (let i = 0; i < 8 && last !== 429; i++) {
        const res = await s.login(A, "wrong-" + i, "203.0.113.50");
        last = res.status;
        retry = Number(res.headers.get("retry-after"));
      }
      expect(last).toBe(429);
      expect(retry).toBeGreaterThan(0);
      expect(retry).toBeLessThanOrEqual(3600);
      expect((await s.login(A, PASSWORD, "203.0.113.50")).status, "still locked at once").toBe(429);
      vi.setSystemTime(new Date(Date.now() + (retry + 5) * 1000));
      const after = await s.login(A, PASSWORD, "203.0.113.50");
      expect(after.status, "admitted once the stated Retry-After has passed").toBe(200);
      expect(after.body.ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("T12: a verifier outage and a hostile clientIp", () => {
  it("a verifier error releases its reservation: repeated outages never lock the user out", async () => {
    const s = await setup();
    const real = s.env.DB.prepare.bind(s.env.DB);
    let down = true;
    (s.env.DB as { prepare: unknown }).prepare = (sql: string) => {
      if (down && sql.includes("FROM smtp_credentials")) throw new Error("D1 down");
      return real(sql);
    };
    for (let i = 0; i < 10; i++) {
      try {
        await s.login(A, PASSWORD, "203.0.113.60");
      } catch {
        /* an infra error surfaces as a thrown or 5xx response; either way it must not be counted */
      }
    }
    down = false;
    const ok = await s.login(A, PASSWORD, "203.0.113.60");
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.ok).toBe(true);
  });

  it("clientIp is validated: garbage never becomes a throttle key, a real address does", async () => {
    const s = await setup();
    let n = 0;
    for (const bad of ["x".repeat(300), "not an ip\nwith newline", "203.0.113.5; DROP TABLE", "a:b:c:zz", "1"]) {
      await s.login(`ghost${n++}@skyphusion.org`, "wrong", bad);
    }
    await s.login(`ghost${n++}@skyphusion.org`, "wrong", "203.0.113.77");
    const keys = (s.raw.prepare("SELECT scope_key FROM webmail_auth_failures").all() as Json[]).map((r) => r.scope_key as string);
    expect(keys.filter((k) => k.startsWith("i:"))).toEqual(["i:203.0.113.77"]);
  });
});

describe("W1: a human credential never carries imap scope", () => {
  it("not at mint, not at resolve, and the imap routes stay out of reach of a door credential and a token", async () => {
    const s = await setup();
    const session = await s.signIn(A);
    for (const caps of [["imap"], ["read", "imap"], ["both"], ["admin"], ["door"]]) {
      expect((await s.call("POST", "/api/tokens", { session, body: { label: "x", caps, password: PASSWORD } })).status, JSON.stringify(caps)).toBe(400);
    }
    // a hand-written row with imap caps resolves to nothing, and imap routes refuse every human credential
    const door = await s.doorFor(A);
    const handwritten = "pst_" + "h".repeat(40);
    s.raw
      .prepare("INSERT INTO credentials (id, principal_id, type, lookup, secret, caps, label, created_at, expires_at) VALUES ('crd_hw', ?, 'human_token', ?, NULL, '[\"imap\"]', 'hw', ?, ?)")
      .run(s.principalOf(A), await sha256Hex(handwritten), new Date().toISOString(), new Date(Date.now() + 3600_000).toISOString());
    expect((await s.call("GET", "/api/whoami", { token: handwritten })).status).toBe(401);
    const good = ((await s.call("POST", "/api/tokens", { session, body: { label: "g", password: PASSWORD } })).body as Json).token as string;
    for (const cred of [door, good]) {
      for (const [method, path, body] of [
        ["GET", "/api/imap/roles", undefined],
        ["GET", "/api/imap/drafts?identity=" + B, undefined],
        ["POST", "/api/imap/import", { identity: B, folder: "archive", rawMime: "AAAA" }],
      ] as const) {
        expect((await s.call(method, path, { token: cred, body })).status, `${method} ${path}`).toBe(403);
      }
    }
  });
});

describe("audit rows for door login and logout", () => {
  it("login writes one ok row naming the door slot and the principal; logout one naming the human; no secret in either; a bad login writes none", async () => {
    const s = await setup();
    await s.login(A, "wrong", "203.0.113.5");
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE 'door.%'").get() as Json).n).toBe(0);
    const res = await s.login(A, PASSWORD, "203.0.113.5");
    const cred = res.body.credential as string;
    await s.call("POST", "/api/door/logout", { token: cred });
    const rows = s.raw.prepare("SELECT action, outcome, actor_kind, actor_id, target_kind, target_id, detail FROM audit_log WHERE action LIKE 'door.%' ORDER BY id").all() as Json[];
    expect(rows.map((r) => r.action)).toEqual(["door.login", "door.logout"]);
    expect([rows[0].actor_kind, rows[0].actor_id, rows[0].target_id]).toEqual(["service", "svc_door", s.principalOf(A)]);
    expect([rows[1].actor_kind, rows[1].actor_id]).toEqual(["human", s.principalOf(A)]);
    expect(JSON.stringify(rows)).not.toContain(cred);
    expect(JSON.stringify(rows)).not.toContain(PASSWORD);
    expect(JSON.stringify(rows)).not.toContain("203.0.113.5");
  });
});

describe("a password change landing between the verify and the credential insert", () => {
  const hold = (s: Awaited<ReturnType<typeof setup>>, during: () => Promise<void>) => {
    const real = s.env.DB.batch.bind(s.env.DB);
    let fired = false;
    (s.env.DB as { batch: unknown }).batch = async (stmts: unknown[]) => {
      if (!fired) {
        fired = true;
        await during();
      }
      return real(stmts as never);
    };
    return () => fired;
  };

  it("mints no credential: the login answers as a wrong password and no door row exists", async () => {
    const s = await setup();
    const fired = hold(s, async () => {
      const reset = await s.call("POST", `/api/admin/users/${A}/password`, { token: OPERATOR, body: { password: "an-operator-chosen-battery" } });
      expect(reset.status, reset.text).toBe(200);
    });
    const res = await s.login(A, PASSWORD, "203.0.113.9");
    expect(fired()).toBe(true);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: false }); // exactly a wrong password: no E_DOOR_LIMIT in the gap (W6)
    expect(s.doorRows(A).filter((r) => r.revoked_at === null)).toHaveLength(0);
  });

  it("a disable in the gap mints none either", async () => {
    const s = await setup();
    hold(s, async () => {
      expect((await s.call("PATCH", `/api/admin/users/${A}`, { token: OPERATOR, body: { disabled: true } })).status).toBe(200);
    });
    const res = await s.login(A, PASSWORD, "203.0.113.9");
    expect(res.body.ok).toBe(false);
    expect(s.doorRows(A).filter((r) => r.revoked_at === null)).toHaveLength(0);
  });
});
