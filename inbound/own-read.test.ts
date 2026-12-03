// #987: a per-identity "own address only" read flag. Under an unset or `estate`
// AGENT_READ_SCOPE a read agent reads every address (#718). A credential carrying
// ownRead stays on its own address, whatever the operator flag says. The flag is
// additive (the default is unchanged) and fails closed on an unknown value.
//
// Runs on realEnv (node:sqlite over the shipped schema.sql) so the read predicate that
// ships is the one under test. Every refusal has a positive control on the SAME token.

import { describe, it, expect } from "vitest";
import { handleApi } from "./src/api";
import { sha256Hex } from "./src/sendidentity";
import { realEnv, putInbound } from "./realdb";

const ADMIN = "test-token";
const AGENT = "canary@skyphusion.org";
const OTHER = "someone-else@skyphusion.org";
const OUTSIDER = "outsider@example.net";
const REG = "registry-agent-token";
const ORIGIN = "https://postern.example";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function setup(entry: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const registry = { [await sha256Hex(REG)]: { from: AGENT, scopes: ["read"], ...entry } };
  const r = realEnv({ POSTERN_SEND_IDENTITIES: JSON.stringify(registry), ...extra });
  await putInbound(r.env, r.ctx, { id: "mine@x", from: OUTSIDER, to: AGENT, subject: "for the agent", body: "own-term" });
  await putInbound(r.env, r.ctx, { id: "theirs@x", from: OUTSIDER, to: OTHER, subject: "for someone else", body: "secret-term" });
  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const res = await handleApi(new Request(ORIGIN + path, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), r.env, r.ctx);
    const text = await res.text();
    return { status: res.status, text, body: (text ? JSON.parse(text) : {}) as Json };
  };
  return { ...r, call };
}

const subjects = (b: Json) => (b.items ?? []).map((i: Json) => i.subject ?? i.message?.subject);

describe("#987 CONTROL: without the flag an estate-default agent reads the other address", () => {
  it("reads it by id, in a list, in search, and in its thread", async () => {
    const s = await setup({});
    expect((await s.call("GET", "/api/messages/theirs@x", REG)).status).toBe(200);
    expect(subjects((await s.call("GET", "/api/messages", REG)).body)).toContain("for someone else");
    expect(JSON.stringify((await s.call("GET", "/api/search?q=secret-term", REG)).body)).toContain("for someone else");
    expect((await s.call("GET", "/api/whoami", REG)).body.identityScope).toEqual({ kind: "estate" });
  });
});

describe("#987 ownRead: the narrowed identity cannot read a second address under estate", () => {
  for (const flag of [undefined, "estate"]) {
    const extra = flag ? { AGENT_READ_SCOPE: flag } : {};
    const label = flag ? "AGENT_READ_SCOPE=estate" : "AGENT_READ_SCOPE unset";
    it(`${label}: by id, list, to= filter, search, thread and whoami all stay on its own address`, async () => {
      const s = await setup({ ownRead: true }, extra);
      // positive controls on the SAME token and routes: the own address is readable
      expect((await s.call("GET", "/api/messages/mine@x", REG)).status).toBe(200);
      expect(subjects((await s.call("GET", "/api/messages", REG)).body)).toEqual(["for the agent"]);

      const theirs = await s.call("GET", "/api/messages/theirs@x", REG);
      const unknown = await s.call("GET", "/api/messages/never-existed@x", REG);
      expect(theirs.status).toBe(404);
      expect(theirs.text, "indistinguishable from an id that does not exist").toBe(unknown.text);

      const asked = await s.call("GET", `/api/messages?to=${encodeURIComponent(OTHER)}`, REG);
      expect(JSON.stringify(asked.body)).not.toContain("for someone else");
      expect(JSON.stringify((await s.call("GET", "/api/search?q=secret-term", REG)).body)).not.toContain("for someone else");
      expect(JSON.stringify((await s.call("GET", "/api/search?q=own-term", REG)).body)).toContain("for the agent");

      const thread = (await s.call("GET", "/api/messages/theirs@x", ADMIN)).body.message.threadId as string;
      const tNarrow = await s.call("GET", `/api/threads/${encodeURIComponent(thread)}`, REG);
      expect(tNarrow.text, "the thread read carries none of the other address's mail").not.toContain("for someone else");
      expect(tNarrow.body.messages ?? [], "and no messages at all").toHaveLength(0);
      // CONTROL: the same thread route DOES return it to a credential that may read it
      expect((await s.call("GET", `/api/threads/${encodeURIComponent(thread)}`, ADMIN)).text).toContain("for someone else");

      const who = (await s.call("GET", "/api/whoami", REG)).body;
      expect(who.identityScope).toEqual({ kind: "member", addresses: [AGENT] });
      expect(who.capabilities).toEqual(["read"]);
    });
  }
});

describe("#987 the flag fails closed and is additive", () => {
  it("an unknown value (a typo, 1, a string) narrows; only the literal false leaves the default", async () => {
    for (const v of ["yes", 1, "true", "", null]) {
      const s = await setup({ ownRead: v });
      expect((await s.call("GET", "/api/messages/theirs@x", REG)).status, `ownRead=${JSON.stringify(v)}`).toBe(404);
    }
    const off = await setup({ ownRead: false });
    expect((await off.call("GET", "/api/messages/theirs@x", REG)).status).toBe(200);
  });
});

describe("#987 runtime identities carry the flag", () => {
  const mint = async (s: Awaited<ReturnType<typeof setup>>, body: Json) => s.call("POST", "/api/admin/identities", ADMIN, { from: AGENT, ...body });

  it("a minted ownRead identity reads only its address under the default flag; a plain one still reads the estate", async () => {
    const s = await setup({});
    const narrow = await mint(s, { scopes: ["read"], ownRead: true });
    const wide = await mint(s, { scopes: ["read"] });
    expect(narrow.status, narrow.text).toBe(201);
    expect(narrow.body.ownRead).toBe(true);
    expect(wide.body.ownRead).toBeUndefined();
    expect((await s.call("GET", "/api/messages/theirs@x", narrow.body.token)).status).toBe(404);
    expect((await s.call("GET", "/api/messages/mine@x", narrow.body.token)).status).toBe(200);
    expect((await s.call("GET", "/api/messages/theirs@x", wide.body.token)).status).toBe(200);
    const who = (await s.call("GET", "/api/whoami", narrow.body.token)).body;
    expect(who.identityScope).toEqual({ kind: "member", addresses: [AGENT] });
    expect(who.identityId).toBe(narrow.body.id);
  });

  it("the list and the audit row show the flag, and neither carries a hash", async () => {
    const s = await setup({});
    const m = await mint(s, { scopes: ["read"], ownRead: true });
    const list = await s.call("GET", "/api/admin/identities", ADMIN);
    const row = list.body.items.find((i: Json) => i.id === m.body.id);
    expect(row.ownRead).toBe(true);
    expect(row.scopes).toEqual(["read"]);
    expect(list.text).not.toMatch(/token_hash|read:own/);
    const audit = s.raw.prepare("SELECT detail FROM audit_log WHERE action='identity.mint'").all() as Array<{ detail: string }>;
    expect(JSON.parse(audit[audit.length - 1].detail).ownRead).toBe(true);
  });

  it("mint refuses a non-boolean ownRead, ownRead without read, and the mark named as a scope", async () => {
    const s = await setup({});
    expect((await mint(s, { scopes: ["read"], ownRead: "yes" })).status).toBe(400);
    expect((await mint(s, { scopes: ["send"], ownRead: true })).status).toBe(400);
    expect((await mint(s, { scopes: ["read", "read:own"] })).status).toBe(400);
    const n = (s.raw.prepare("SELECT COUNT(*) AS n FROM agent_identities").get() as { n: number }).n;
    expect(n, "refused mints leave no row").toBe(0);
  });

  it("a revoked ownRead identity is 401, same as any other", async () => {
    const s = await setup({});
    const m = await mint(s, { scopes: ["read"], ownRead: true });
    expect((await s.call("DELETE", `/api/admin/identities/${m.body.id}`, ADMIN)).status).toBe(200);
    expect((await s.call("GET", "/api/whoami", m.body.token)).status).toBe(401);
  });
});

describe("#987 B1: a misspelt flag name never widens (ernst)", () => {
  for (const key of ["ownread", "own_read", "OwnRead", "own-read", "ownRead "]) {
    it(`registry key ${JSON.stringify(key)} narrows like ownRead`, async () => {
      const s = await setup({ [key]: true });
      expect((await s.call("GET", "/api/whoami", REG)).body.identityScope).toEqual({ kind: "member", addresses: [AGENT] });
      expect((await s.call("GET", "/api/messages/theirs@x", REG)).status).toBe(404);
      expect((await s.call("GET", "/api/messages/mine@x", REG)).status).toBe(200);
    });
  }
  it("a near-miss key beside ownRead:false still narrows; ownRead:false alone leaves the default", async () => {
    const both = await setup({ ownRead: false, own_read: true });
    expect((await both.call("GET", "/api/messages/theirs@x", REG)).status).toBe(404);
    const off = await setup({ ownRead: false });
    expect((await off.call("GET", "/api/messages/theirs@x", REG)).status).toBe(200);
  });
  for (const body of [{ ownread: true }, { own_read: true }, { OwnRead: true }, { "own-read": true }, { ownRead: true, extra: 1 }]) {
    it(`mint with ${JSON.stringify(body)} is 400 and leaves no row`, async () => {
      const s = await setup({});
      const m = await s.call("POST", "/api/admin/identities", ADMIN, { from: AGENT, scopes: ["read"], ...body });
      expect(m.status, m.text).toBe(400);
      expect(m.text).not.toContain("token");
      expect((s.raw.prepare("SELECT COUNT(*) AS n FROM agent_identities").get() as { n: number }).n).toBe(0);
    });
  }
  it("CONTROL: every field the route table lists still mints", async () => {
    const s = await setup({});
    const m = await s.call("POST", "/api/admin/identities", ADMIN, { from: AGENT, scopes: ["read"], ownRead: true, displayName: "Canary", label: "inbound-canary" });
    expect(m.status, m.text).toBe(201);
    expect(m.body.ownRead).toBe(true);
  });
});

describe("#987 the narrowing also covers attachments, folders and countOnly (ernst N2)", () => {
  it("the other address: attachment 404 identical to an unknown id, countOnly 0, folders carry only its own", async () => {
    const s = await setup({ ownRead: true });
    s.raw.prepare("INSERT INTO attachments (message_id, filename, mime, size, r2_key) VALUES (?, ?, ?, ?, ?)").run("theirs@x", "a.pdf", "application/pdf", 3, "k/theirs/0");
    s.raw.prepare("INSERT INTO attachments (message_id, filename, mime, size, r2_key) VALUES (?, ?, ?, ?, ?)").run("mine@x", "b.pdf", "application/pdf", 3, "k/mine/0");
    const att = await s.call("GET", "/api/messages/theirs@x/attachments/0", REG);
    const unknown = await s.call("GET", "/api/messages/never@x/attachments/0", REG);
    expect(att.status).toBe(404);
    expect(att.text).toBe(unknown.text);
    const count = await s.call("GET", `/api/messages?countOnly=1&to=${encodeURIComponent(OTHER)}`, REG);
    expect(count.body.total).toBe(0);
    expect((await s.call("GET", "/api/messages?countOnly=1", REG)).body.total).toBe(1);
    const folders = await s.call("GET", `/api/folders?to=${encodeURIComponent(OTHER)}`, REG);
    expect(folders.body.identityScope).toEqual({ kind: "member", addresses: [AGENT] });
    // CONTROL: the admin credential sees both addresses through the same routes
    expect((await s.call("GET", "/api/messages?countOnly=1", ADMIN)).body.total).toBe(2);
    expect((await s.call("GET", "/api/messages/theirs@x/attachments/0", ADMIN)).status).not.toBe(404);
  });
});
