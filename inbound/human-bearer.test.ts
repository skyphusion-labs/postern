// postern#1008 PR 1: a HUMAN's bearer value (personal API token `pst_`, IMAP door
// credential `psd_`) resolves to a human principal, and the Worker enforces the human's own
// scope on it (threat model TM-PN1203C T1 to T6, T15, D1). Real sqlite engine from
// schema.sql, through the real handleApi, with AGENT_READ_SCOPE UNSET (where T1 bites:
// every non-cookie Bearer with a bound identity is otherwise an estate reader).
//
// The mint routes are a later PR, so these tests write credential rows directly, shaped
// exactly as the mint will write them (sha256 lookup, caps JSON, no secret).

import { describe, it, expect } from "vitest";
import { handleApi } from "./src/api";
import { sha256Hex } from "./src/sendidentity";
import { SESSION_COOKIE, CSRF_COOKIE } from "./src/session";
import { resolveHumanBearer, DOOR_IDLE_MS } from "./src/humancred";
import { realEnv, putInbound } from "./realdb";

const OPERATOR = "test-token"; // realdb's static both token
const ORIGIN = "https://postern.example";
const PASSWORD = "correct-horse-battery";
const A = "alice@skyphusion.org";
const B = "bob@skyphusion.org";
const A_MSG = "a-1@example.com";
const B_MSG = "b-1@example.com";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Session { cookie: string; csrf: string }

let counter = 0;
const tokenValue = () => `pst_${(++counter).toString().padStart(8, "0")}${"x".repeat(32)}`;
const doorValue = () => `psd_${(++counter).toString().padStart(8, "0")}${"y".repeat(32)}`;

async function setup(extra: Record<string, unknown> = {}) {
  const r = realEnv({
    ALLOWED_FROM_DOMAIN: "skyphusion.org",
    WEBMAIL_AUTH_BACKEND: "native",
    DEFAULT_FROM: "noreply@skyphusion.org",
    EMAIL: { async send() { return { messageId: "p" }; } },
    ...extra,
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
    return { status: res.status, text, body: (text && isJson ? JSON.parse(text) : {}) as Json };
  };
  for (const username of [A, B]) {
    expect((await call("POST", "/api/admin/users", { token: OPERATOR, body: { username, password: PASSWORD } })).status).toBe(201);
  }
  await putInbound(r.env, r.ctx, { id: A_MSG, from: "x@example.com", to: A, subject: "for-alice zebraquartz", body: "aterm" });
  await putInbound(r.env, r.ctx, { id: B_MSG, from: "x@example.com", to: B, subject: "for-bob zebraquartz", body: "bterm" });

  const principalOf = (user: string) =>
    (r.raw.prepare("SELECT principal_id FROM credentials WHERE type = 'password' AND lookup = ? AND revoked_at IS NULL").get(user) as Json).principal_id as string;
  let n = 0;
  const mint = async (
    user: string,
    o: { value?: string; type?: "human_token" | "door"; caps?: unknown; expiresAt?: string | null; createdAt?: string; lastUsedAt?: string | null; principalId?: string } = {},
  ) => {
    const type = o.type ?? "human_token";
    const value = o.value ?? (type === "door" ? doorValue() : tokenValue());
    const id = `crd_test_${++n}`;
    r.raw
      .prepare(
        "INSERT INTO credentials (id, principal_id, type, lookup, secret, caps, label, created_at, last_used_at, expires_at, revoked_at) " +
          "VALUES (?, ?, ?, ?, NULL, ?, 'test', ?, ?, ?, NULL)",
      )
      .run(
        id,
        o.principalId ?? principalOf(user),
        type,
        await sha256Hex(value),
        typeof o.caps === "string" ? o.caps : JSON.stringify(o.caps ?? ["read", "send"]),
        o.createdAt ?? new Date().toISOString(),
        o.lastUsedAt ?? null,
        o.expiresAt === undefined ? new Date(Date.now() + 86400000).toISOString() : o.expiresAt,
      );
    return { value, id };
  };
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
  return { ...r, call, mint, signIn, principalOf };
}

const subjects = (b: Json) => (b.items ?? []).map((i: Json) => i.subject ?? i.message?.subject);

describe("T1: a human bearer reads its own mailbox only, with AGENT_READ_SCOPE unset", () => {
  for (const cred of ["human_token", "door"] as const) {
    it(`${cred}: own mail reads; the other account's ids, list, search, thread and attachment are absent`, async () => {
      const s = await setup();
      const { value } = await s.mint(A, { type: cred, caps: ["read", "send"] });
      // positive controls on the SAME credential
      expect((await s.call("GET", `/api/messages/${A_MSG}`, { token: value })).status).toBe(200);
      expect(subjects((await s.call("GET", "/api/messages", { token: value })).body)).toEqual(["for-alice zebraquartz"]);
      expect(JSON.stringify((await s.call("GET", "/api/search?q=zebraquartz", { token: value })).body)).toContain("for-alice");

      const theirs = await s.call("GET", `/api/messages/${B_MSG}`, { token: value });
      const absent = await s.call("GET", "/api/messages/never-existed@x", { token: value });
      expect(theirs.status).toBe(404);
      expect(theirs.text, "indistinguishable from an id that does not exist").toBe(absent.text);
      const asked = await s.call("GET", `/api/messages?to=${encodeURIComponent(B)}`, { token: value });
      expect(JSON.stringify(asked.body)).not.toContain("for-bob");
      expect(JSON.stringify((await s.call("GET", "/api/search?q=zebraquartz", { token: value })).body)).not.toContain("for-bob");
      expect(JSON.stringify((await s.call("GET", "/api/search?q=bterm&mode=substr", { token: value })).body)).not.toContain("for-bob");
      expect((await s.call("GET", `/api/threads/${encodeURIComponent(B_MSG)}`, { token: value })).body.messages ?? []).toEqual([]);
      const whoami = (await s.call("GET", "/api/whoami", { token: value })).body;
      expect(whoami.identity).toBe(A);
      expect(whoami.identityScope).toEqual({ kind: "member", addresses: [A] });
      expect(whoami.via).toBe(cred === "door" ? "door" : "token");
    });
  }

  it("CONTROL: a registry agent token on the same Worker still reads the estate, so the unset flag does bite", async () => {
    const reg = "registry-agent-token";
    const s = await setup({ POSTERN_SEND_IDENTITIES: JSON.stringify({ [await sha256Hex(reg)]: { from: "agent@skyphusion.org", scopes: ["read"] } }) });
    expect(subjects((await s.call("GET", "/api/messages", { token: reg })).body).sort()).toEqual(["for-alice zebraquartz", "for-bob zebraquartz"]);
    expect((await s.call("GET", `/api/messages/${B_MSG}`, { token: reg })).status).toBe(200);
  });

  it("the cookie session of the same account answers identically (parity)", async () => {
    const s = await setup();
    const { value } = await s.mint(A);
    const session = await s.signIn(A);
    const viaCookie = await s.call("GET", "/api/messages", { session });
    const viaToken = await s.call("GET", "/api/messages", { token: value });
    expect(subjects(viaToken.body)).toEqual(subjects(viaCookie.body));
  });
});

describe("T2: delete is narrowed to the human's own trashed mail", () => {
  it("another account's id is 404, own mail outside the trash is the 409 refusal, own trashed mail deletes", async () => {
    const s = await setup();
    const { value } = await s.mint(A, { caps: ["read", "send", "delete"] });
    const other = await s.call("DELETE", `/api/messages/${B_MSG}`, { token: value });
    const absent = await s.call("DELETE", "/api/messages/never-existed@x", { token: value });
    expect(other.status).toBe(404);
    expect(other.text).toBe(absent.text);
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM messages WHERE message_id = ?").get(B_MSG) as Json).n).toBe(1);

    const notTrashed = await s.call("DELETE", `/api/messages/${A_MSG}`, { token: value });
    expect(notTrashed.status).toBe(409);
    expect(notTrashed.body.error).toBe("E_NOT_IN_TRASH");

    s.raw.prepare("UPDATE messages SET mailbox = 'trash' WHERE message_id = ?").run(A_MSG);
    expect((await s.call("DELETE", `/api/messages/${A_MSG}`, { token: value })).status).toBe(200);
  });

  it("a token minted without delete cannot delete at all (403)", async () => {
    const s = await setup();
    const { value } = await s.mint(A, { caps: ["read", "send"] });
    expect((await s.call("DELETE", `/api/messages/${A_MSG}`, { token: value })).status).toBe(403);
  });
});

describe("T3: a bearer is not a cookie", () => {
  it("self-service and password change refuse a human bearer; a write needs no CSRF", async () => {
    const s = await setup();
    const { value } = await s.mint(A, { caps: ["read", "send", "organize"] });
    const audit = await s.call("GET", "/api/audit/mine", { token: value });
    expect(audit.status).toBe(403);
    expect(audit.body.error).toBe("E_SESSION_REQUIRED");
    expect((await s.call("GET", "/api/delegations/mine", { token: value })).status).toBe(403);
    expect([401, 403]).toContain((await s.call("POST", "/api/session/password", { token: value, body: { currentPassword: PASSWORD, newPassword: "another-battery-staple" } })).status);
    // CONTROL: the cookie session of the same account reaches self-service
    expect((await s.call("GET", "/api/audit/mine", { session: await s.signIn(A) })).status).toBe(200);
    // no CSRF header on a Bearer write
    const draft = await s.call("POST", "/api/drafts", { token: value, body: { to: "x@example.com", subject: "d", body: "d" } });
    expect(draft.status, draft.text).toBeLessThan(300);
  });
});

describe("T4: the cap ceiling holds at resolve, even for a hand-edited row", () => {
  for (const caps of [["both"], ["imap"], ["admin"], ["door"]]) {
    it(`caps ${JSON.stringify(caps)} resolve to nothing`, async () => {
      const s = await setup();
      const { value } = await s.mint(A, { caps });
      expect((await s.call("GET", "/api/whoami", { token: value })).status).toBe(401);
    });
  }
  it("caps beyond the ceiling are dropped, the rest kept, and no admin route opens", async () => {
    const s = await setup();
    const { value } = await s.mint(A, { caps: ["both", "imap", "admin", "read"] });
    const who = await s.call("GET", "/api/whoami", { token: value });
    expect(who.status).toBe(200);
    expect(who.body.capabilities).toEqual(["read"]);
    expect((await s.call("GET", "/api/admin/users", { token: value })).status).toBe(403);
    expect((await s.call("POST", "/api/imap/import", { token: value, body: { identity: B, folder: "archive", rawMime: "AAAA" } })).status).toBe(403);
  });
  it("malformed or non-array caps resolve to nothing", async () => {
    const s = await setup();
    for (const caps of ["not json", "\"read\"", "{\"read\":true}", "[]"]) {
      const { value } = await s.mint(A, { caps });
      expect((await s.call("GET", "/api/whoami", { token: value })).status, caps).toBe(401);
    }
  });
  it("a door credential holds the session set whatever its stored caps say", async () => {
    const s = await setup();
    const { value } = await s.mint(A, { type: "door", caps: ["read"] });
    expect((await s.call("GET", "/api/whoami", { token: value })).body.capabilities).toEqual(["read", "send", "delete", "organize"]);
  });
});

describe("T5: the lookup is human-only", () => {
  it("a value stored as an agent api_token never resolves as a human, whatever its prefix", async () => {
    const s = await setup();
    const minted = await s.call("POST", "/api/admin/identities", { token: OPERATOR, body: { from: "agent@skyphusion.org", scopes: ["read"] } });
    expect(minted.status, minted.text).toBe(201);
    const agent = minted.body as { token: string; id: string };
    // CONTROL: the runtime agent still resolves as an agent
    expect((await s.call("GET", "/api/whoami", { token: agent.token })).body.identity).toBe("agent@skyphusion.org");
    // a human-looking value planted under the agent's principal and an agent credential type
    const planted = tokenValue();
    s.raw.prepare("INSERT INTO credentials (id, principal_id, type, lookup, secret, caps, label, created_at) VALUES ('crd_plant', ?, 'api_token', ?, NULL, '[\"read\"]', 'p', ?)")
      .run(agent.id, await sha256Hex(planted), new Date().toISOString());
    expect((await s.call("GET", "/api/whoami", { token: planted })).status).toBe(401);
    // and a human_token row pointed at the agent's (non-human) principal does not resolve
    const viaAgent = await s.mint(A, { principalId: agent.id });
    expect((await s.call("GET", "/api/whoami", { token: viaAgent.value })).status).toBe(401);
  });

  it("a principal that is not a human never resolves, even with a live password credential and a token row", async () => {
    const s = await setup();
    const { value } = await s.mint(A);
    expect((await s.call("GET", "/api/whoami", { token: value })).status).toBe(200);
    s.raw.prepare("UPDATE principals SET kind = 'agent' WHERE id = ?").run(s.principalOf(A));
    expect((await s.call("GET", "/api/whoami", { token: value })).status).toBe(401);
  });

  it("an agent revoked in agent_identities stays 401 even with a live mirror row", async () => {
    const s = await setup();
    const minted = await s.call("POST", "/api/admin/identities", { token: OPERATOR, body: { from: "agent@skyphusion.org", scopes: ["read"] } });
    const agent = minted.body as { token: string; id: string };
    expect((await s.call("DELETE", `/api/admin/identities/${agent.id}`, { token: OPERATOR })).status).toBe(200);
    s.raw.prepare("UPDATE credentials SET revoked_at = NULL WHERE principal_id = ?").run(agent.id); // a stale, live mirror row
    expect((await s.call("GET", "/api/whoami", { token: agent.token })).status).toBe(401);
  });

  it("static slots and registry tokens resolve exactly as before a human token exists", async () => {
    const reg = "registry-agent-token";
    const s = await setup({ POSTERN_SEND_IDENTITIES: JSON.stringify({ [await sha256Hex(reg)]: { from: "agent@skyphusion.org", scopes: ["read", "send"] } }) });
    const before = [(await s.call("GET", "/api/whoami", { token: OPERATOR })).body, (await s.call("GET", "/api/whoami", { token: reg })).body];
    await s.mint(A);
    const after = [(await s.call("GET", "/api/whoami", { token: OPERATOR })).body, (await s.call("GET", "/api/whoami", { token: reg })).body];
    expect(after).toEqual(before);
  });

  it("a store read failure is a 503, never a 401", async () => {
    const s = await setup();
    const { value } = await s.mint(A);
    const real = s.env.DB.prepare.bind(s.env.DB);
    (s.env.DB as { prepare: unknown }).prepare = (sql: string) => {
      if (sql.includes("FROM credentials c ") && sql.includes("JOIN principals p")) throw new Error("D1 down");
      return real(sql);
    };
    expect((await s.call("GET", "/api/whoami", { token: value })).status).toBe(503);
  });
});

describe("T6: the mailbox is the live account's From", () => {
  it("a From change moves the credential to the new mailbox on the next request", async () => {
    const s = await setup();
    const A2 = "alice2@skyphusion.org";
    await putInbound(s.env, s.ctx, { id: "a2-1@example.com", from: "x@example.com", to: A2, subject: "for-alice-two", body: "a2term" });
    const { value } = await s.mint(A);
    expect(subjects((await s.call("GET", "/api/messages", { token: value })).body)).toEqual(["for-alice zebraquartz"]);
    expect((await s.call("PATCH", `/api/admin/users/${A}`, { token: OPERATOR, body: { from: A2 } })).status).toBe(200);
    expect(subjects((await s.call("GET", "/api/messages", { token: value })).body)).toEqual(["for-alice-two"]);
    expect((await s.call("GET", `/api/messages/${A_MSG}`, { token: value })).status).toBe(404);
    expect((await s.call("GET", "/api/whoami", { token: value })).body.identity).toBe(A2);
  });
  it("the live account row decides: disabled there alone is 401, and enabling it again restores the credential", async () => {
    const s = await setup();
    const { value } = await s.mint(A);
    s.raw.prepare("UPDATE smtp_credentials SET disabled = 1 WHERE username = ?").run(A);
    expect((await s.call("GET", "/api/whoami", { token: value })).status).toBe(401);
    s.raw.prepare("UPDATE smtp_credentials SET disabled = 0 WHERE username = ?").run(A);
    expect((await s.call("GET", "/api/whoami", { token: value })).status).toBe(200);
  });
  it("an account whose From is off the allowed domain is 401", async () => {
    const s = await setup();
    const { value } = await s.mint(A);
    s.raw.prepare("UPDATE smtp_credentials SET from_addr = 'alice@elsewhere.example' WHERE username = ?").run(A);
    expect((await s.call("GET", "/api/whoami", { token: value })).status).toBe(401);
  });
});

describe("revocation and lifetime are read on every request", () => {
  it("revoked, expired, disabled user, deleted user, and the off switch each end it on the next request", async () => {
    const s = await setup();
    const live = async (v: string) => (await s.call("GET", "/api/whoami", { token: v })).status;

    const t1 = (await s.mint(A)).value;
    expect(await live(t1)).toBe(200);
    s.raw.prepare("UPDATE credentials SET revoked_at = ? WHERE lookup = ?").run(new Date().toISOString(), await sha256Hex(t1));
    expect(await live(t1)).toBe(401);

    const expired = (await s.mint(A, { expiresAt: new Date(Date.now() - 1000).toISOString() })).value;
    expect(await live(expired)).toBe(401);
    const noExpiry = (await s.mint(A, { expiresAt: null })).value;
    expect(await live(noExpiry)).toBe(200);

    const t2 = (await s.mint(B)).value;
    expect(await live(t2)).toBe(200);
    expect((await s.call("PATCH", `/api/admin/users/${B}`, { token: OPERATOR, body: { disabled: true } })).status).toBe(200);
    expect(await live(t2)).toBe(401);
    expect((await s.call("PATCH", `/api/admin/users/${B}`, { token: OPERATOR, body: { disabled: false } })).status).toBe(200);
    expect(await live(t2)).toBe(200);
    expect((await s.call("DELETE", `/api/admin/users/${B}`, { token: OPERATOR })).status).toBe(200);
    expect(await live(t2)).toBe(401);

    const off = await setup({ WEBMAIL_AUTH_BACKEND: "off" });
    const t3 = (await off.mint(A)).value;
    expect(await (async () => (await off.call("GET", "/api/whoami", { token: t3 })).status)()).toBe(401);
  });

  it("a password change leaves a token live, by design (T10)", async () => {
    const s = await setup();
    const { value } = await s.mint(A);
    const session = await s.signIn(A);
    const changed = await s.call("POST", "/api/session/password", { session, body: { currentPassword: PASSWORD, newPassword: "a-brand-new-battery" } });
    expect(changed.status, changed.text).toBe(200);
    expect((await s.call("GET", "/api/whoami", { token: value })).status).toBe(200);
  });

  it("a door credential ends at its idle limit and its absolute limit, and a value of the wrong prefix never resolves", async () => {
    const s = await setup();
    const now = Date.now();
    const fresh = await s.mint(A, { type: "door" });
    expect((await s.call("GET", "/api/whoami", { token: fresh.value })).status).toBe(200);
    const idle = await s.mint(A, { type: "door", createdAt: new Date(now - 3600_000).toISOString(), lastUsedAt: new Date(now - DOOR_IDLE_MS - 1000).toISOString() });
    expect((await s.call("GET", "/api/whoami", { token: idle.value })).status).toBe(401);
    const old = await s.mint(A, { type: "door", createdAt: new Date(now - 25 * 3600_000).toISOString(), lastUsedAt: new Date(now).toISOString() });
    expect((await s.call("GET", "/api/whoami", { token: old.value })).status).toBe(401);
    // a door value stored under the token type (or the reverse) is never found
    const crossed = doorValue();
    await s.mint(A, { type: "human_token", value: crossed });
    expect((await s.call("GET", "/api/whoami", { token: crossed })).status).toBe(401);
    const hit = await resolveHumanBearer(s.env, "pst_unknown", "skyphusion.org");
    expect(hit).toBeNull();
    expect(await resolveHumanBearer(s.env, "not-a-human-value", "skyphusion.org")).toBeNull();
  });
});

describe("T15: every human credential is a distinct send-record owner", () => {
  it("two tokens of one account resolve to distinct credential ids, and a value is its own credential", async () => {
    const s = await setup();
    const t1 = await s.mint(A);
    const t2 = await s.mint(A);
    const h1 = await resolveHumanBearer(s.env, t1.value, "skyphusion.org");
    const h2 = await resolveHumanBearer(s.env, t2.value, "skyphusion.org");
    expect(h1?.credentialId).toBe(t1.id);
    expect(h2?.credentialId).toBe(t2.id);
    expect(h1?.credentialId).not.toBe(h2?.credentialId);
  });
});

describe("D1: a human token honours a human-only thread; the cookie and the door login do not", () => {
  it("the owner marks a thread human-only: the token loses it, the cookie session and a door credential keep it", async () => {
    const s = await setup();
    const owner = await s.signIn(A);
    const token = (await s.mint(A)).value;
    const door = (await s.mint(A, { type: "door" })).value;
    expect((await s.call("GET", `/api/messages/${A_MSG}`, { token })).status).toBe(200);
    const threadId = (s.raw.prepare("SELECT COALESCE(thread_id, message_id) AS t FROM messages WHERE message_id = ?").get(A_MSG) as Json).t as string;
    const marked = await s.call("POST", "/api/delegations/mine/exclusions", { session: owner, body: { threadId } });
    expect(marked.status, marked.text).toBeLessThan(300);

    expect((await s.call("GET", `/api/messages/${A_MSG}`, { token })).status).toBe(404);
    expect(subjects((await s.call("GET", "/api/messages", { token })).body)).toEqual([]);
    expect((await s.call("GET", `/api/messages/${A_MSG}`, { session: owner })).status).toBe(200);
    expect((await s.call("GET", `/api/messages/${A_MSG}`, { token: door })).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------
// #1018: the test and parity follow-ups from the #1015 review.

describe("T15 (through the route): a send record belongs to ONE credential", () => {
  it("the sending token reads it; another account's token and the same account's other token get the missing-id body", async () => {
    const s = await setup();
    const t1 = (await s.mint(A)).value;
    const t2 = (await s.mint(A)).value;
    const bTok = (await s.mint(B)).value;
    const sent = await s.call("POST", "/api/send", { token: t1, body: { to: "someone@example.net", subject: "hello", text: "body", idempotencyKey: "k-t15" } });
    expect(sent.status, sent.text).toBeLessThan(300);
    const sendId = sent.body.sendId as string;
    expect(sendId).toBeTruthy();
    const missing = await s.call("GET", "/api/sends/snd_does_not_exist", { token: bTok });
    expect((await s.call("GET", `/api/sends/${sendId}`, { token: t1 })).status, "the owner").toBe(200);
    const other = await s.call("GET", `/api/sends/${sendId}`, { token: bTok });
    expect(other.status).toBe(404);
    expect(other.text, "another account: the same body as a missing id").toBe(missing.text);
    const sibling = await s.call("GET", `/api/sends/${sendId}`, { token: t2 });
    expect(sibling.status, "the same account's OTHER token is a different owner").toBe(404);
    expect(sibling.text).toBe(missing.text);
  });
});

describe("T5: each layer of the resolver join stands on its own", () => {
  it("a disabled PRINCIPAL with the account row still enabled is 401, and re-enabling restores it", async () => {
    const s = await setup();
    const { value } = await s.mint(A);
    expect((await s.call("GET", "/api/whoami", { token: value })).status).toBe(200);
    s.raw.prepare("UPDATE principals SET disabled_at = ? WHERE id = ?").run(new Date().toISOString(), s.principalOf(A));
    expect((s.raw.prepare("SELECT disabled FROM smtp_credentials WHERE username = ?").get(A) as Json).disabled, "the account row is still enabled").toBe(0);
    expect((await s.call("GET", "/api/whoami", { token: value })).status).toBe(401);
    s.raw.prepare("UPDATE principals SET disabled_at = NULL WHERE id = ?").run(s.principalOf(A));
    expect((await s.call("GET", "/api/whoami", { token: value })).status).toBe(200);
  });

  it("a revoked PASSWORD credential with the account row present is 401", async () => {
    const s = await setup();
    const { value } = await s.mint(A);
    expect((await s.call("GET", "/api/whoami", { token: value })).status).toBe(200);
    s.raw.prepare("UPDATE credentials SET revoked_at = ? WHERE type = 'password' AND lookup = ?").run(new Date().toISOString(), A);
    expect((s.raw.prepare("SELECT COUNT(*) AS n FROM smtp_credentials WHERE username = ? AND disabled = 0").get(A) as Json).n, "the account row is present and enabled").toBe(1);
    expect((await s.call("GET", "/api/whoami", { token: value })).status).toBe(401);
  });
});

describe("row 12: the role rail on /api/folders is the member's own, for every human credential", () => {
  it("a member's token and door credential see the same queues as the member's cookie; a non-member sees none", async () => {
    const s = await setup({ POSTERN_VIEWER_ROLES: `support@skyphusion.org=${A}+${B}` });
    await putInbound(s.env, s.ctx, { id: "q-1@example.com", from: "x@example.com", to: "support@skyphusion.org", subject: "queue mail" });
    const cookie = await s.call("GET", "/api/folders", { session: await s.signIn(A) });
    const token = await s.call("GET", "/api/folders", { token: (await s.mint(A)).value });
    const door = await s.call("GET", "/api/folders", { token: (await s.mint(A, { type: "door" })).value });
    expect(cookie.status).toBe(200);
    expect(JSON.stringify(cookie.body.identityScope), "the queue is on the rail at all").toContain("support@skyphusion.org");
    for (const r of [token, door]) {
      expect(r.status).toBe(200);
      expect(r.body.identityScope).toEqual(cookie.body.identityScope);
      expect(r.body.folders).toEqual(cookie.body.folders);
    }
    // a non-member sees no queue
    s.raw.prepare("UPDATE smtp_credentials SET from_addr = ? WHERE username = ?").run("carol@skyphusion.org", B);
    const carol = await s.call("GET", "/api/folders", { token: (await s.mint(B)).value });
    expect(JSON.stringify(carol.body)).not.toContain("support@skyphusion.org");
  });
});

describe("row 20: a token finds its own import by header id while any human-only mark exists", () => {
  const mime = ["From: x@example.com", `To: ${A}`, "Subject: my import", "Message-ID: <imp-1@example.com>", "Date: Sat, 18 Jul 2026 00:00:00 +0000", "Content-Type: text/plain; charset=utf-8", "", "imported body"].join("\r\n");

  it("found by header id and by stored id with an unrelated mark present; hidden on both once its own thread is marked; the cookie still sees it", async () => {
    const s = await setup({ POSTERN_API_TOKEN_IMAP: "imap-slot" });
    const token = (await s.mint(A)).value;
    const owner = await s.signIn(A);
    const imp = await s.call("POST", "/api/imap/import", { token: "imap-slot", body: { identity: A, folder: "archive", rawMime: btoa(mime) } });
    expect(imp.status, imp.text).toBeLessThan(300);
    const stored = (s.raw.prepare("SELECT message_id, COALESCE(thread_id, message_id) AS t FROM messages WHERE imported_by = ?").get(A) as Json);
    expect(stored.message_id).not.toBe("imp-1@example.com"); // the derived id: the header id is only a claim
    expect((await s.call("GET", "/api/messages/imp-1@example.com", { token })).status, "no mark yet").toBe(200);

    // any mark anywhere turns the guard on for a personal token: mark the OTHER thread
    const otherThread = (s.raw.prepare("SELECT COALESCE(thread_id, message_id) AS t FROM messages WHERE message_id = ?").get(A_MSG) as Json).t as string;
    expect((await s.call("POST", "/api/delegations/mine/exclusions", { session: owner, body: { threadId: otherThread } })).status).toBeLessThan(300);
    expect((await s.call("GET", "/api/messages/imp-1@example.com", { token })).status, "the import is found by header id with a mark elsewhere").toBe(200);
    expect((await s.call("GET", `/api/messages/${encodeURIComponent(stored.message_id as string)}`, { token })).status).toBe(200);

    // now mark the import's own thread: hidden on both, like any other marked mail
    expect((await s.call("POST", "/api/delegations/mine/exclusions", { session: owner, body: { threadId: stored.t } })).status).toBeLessThan(300);
    expect((await s.call("GET", "/api/messages/imp-1@example.com", { token })).status).toBe(404);
    expect((await s.call("GET", `/api/messages/${encodeURIComponent(stored.message_id as string)}`, { token })).status).toBe(404);
    expect((await s.call("GET", "/api/messages/imp-1@example.com", { session: owner })).status, "the human in the browser still sees it").toBe(200);
  });
});

describe("T10: the change-password response says how many tokens stay live", () => {
  it("counts the account's own live tokens, not expired, revoked or another account's", async () => {
    const s = await setup();
    await s.mint(A);
    await s.mint(A);
    await s.mint(A, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    const gone = await s.mint(A);
    s.raw.prepare("UPDATE credentials SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), gone.id);
    await s.mint(B);
    const res = await s.call("POST", "/api/session/password", { session: await s.signIn(A), body: { currentPassword: PASSWORD, newPassword: "a-brand-new-battery" } });
    expect(res.status, res.text).toBe(200);
    expect(res.body.tokensLive).toBe(2);
  });
});
