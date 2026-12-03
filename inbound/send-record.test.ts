// #986 durable send record (epic #980 section 2; threat model TM-PN1203-ERNST S1-S7).
// Real sqlite engine from schema.sql, through the real handleApi, with a controllable
// send_email stub: no fake store between the test and the SQL that ships.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { handleApi } from "./src/api";
import { send } from "./src/mailbox";
import { sha256Hex } from "./src/sendidentity";
import { realEnv } from "./realdb";

const ADMIN = "test-token"; // realdb's static both token
const ALICE = { token: "alice-token", from: "alice@skyphusion.org" };
const BOB = { token: "bob-token", from: "bob@skyphusion.org" };
const BODY = { to: "someone@example.net", subject: "Hello there", text: "the body text" };

type Json = Record<string, unknown>;
type Behaviour = "ok" | "network" | "refuse" | "hang";

async function setup() {
  const registry: Record<string, { from: string }> = {};
  for (const e of [ALICE, BOB]) registry[await sha256Hex(e.token)] = { from: e.from };
  const stub = { dispatches: 0, behaviour: "ok" as Behaviour, release: () => {} };
  const r = realEnv({
    DEFAULT_FROM: "agent@skyphusion.org",
    POSTERN_SEND_IDENTITIES: JSON.stringify(registry),
    POSTERN_API_TOKEN_READ: "read-token",
    EMAIL: {
      async send() {
        stub.dispatches++;
        // A tick, so concurrent submissions really interleave on the shared engine.
        await new Promise((res) => setTimeout(res, 1));
        if (stub.behaviour === "network") throw new Error("fetch failed: connection reset");
        if (stub.behaviour === "refuse") throw Object.assign(new Error("bad sender"), { code: "E_VALIDATION_ERROR" });
        if (stub.behaviour === "hang") await new Promise<void>((res) => (stub.release = res));
        return { messageId: `<prov-${stub.dispatches}@skyphusion.org>` };
      },
    },
  });
  const call = async (method: string, path: string, token: string, body?: Json) => {
    const res = await handleApi(
      new Request(`https://postern.example${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }),
      r.env,
      r.ctx,
    );
    const text = await res.text();
    return { status: res.status, text, json: (text ? JSON.parse(text) : {}) as Json };
  };
  const rows = () => r.raw.prepare("SELECT * FROM send_records").all() as Json[];
  return { ...r, stub, call, rows };
}

describe("#986 send record: provider acceptance then a failed Sent-copy save (S1)", () => {
  it("reads ACCEPTED, not failed: 200, sentCopy false, and a replay never dispatches again", async () => {
    const s = await setup();
    s.raw.exec(`CREATE TRIGGER boom BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const first = await s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "k-1" });
    expect(first.status, first.text).toBe(200);
    expect(first.json).toMatchObject({ ok: true, state: "accepted", sentCopy: false, threadId: null, replayed: false });
    const sendId = first.json.sendId as string;

    const read = await s.call("GET", `/api/sends/${sendId}`, ALICE.token);
    expect(read.status).toBe(200);
    expect(read.json).toMatchObject({ state: "accepted", sentCopy: false, attempts: 1 });
    expect(read.json.providerMessageId).toBe("<prov-1@skyphusion.org>");

    const replay = await s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "k-1" });
    expect(replay.status).toBe(200);
    expect(replay.json).toMatchObject({ sendId, replayed: true, state: "accepted", messageId: first.json.messageId });
    expect(s.stub.dispatches).toBe(1);
  });

  it("the happy path stores the Sent copy, and the record says so", async () => {
    const s = await setup();
    const out = await s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "k-ok" });
    expect(out.json).toMatchObject({ state: "accepted", sentCopy: true, replayed: false });
    const read = await s.call("GET", `/api/sends/${out.json.sendId}`, ALICE.token);
    expect(read.json).toMatchObject({ state: "accepted", sentCopy: true, threadId: out.json.threadId });
    expect(out.json.sendId).not.toBe(out.json.messageId);
  });
});

describe("#986 send record: concurrent submissions and retries reconcile to ONE send (S3)", () => {
  it("20 concurrent requests, one key: exactly one dispatch and one record", async () => {
    const s = await setup();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "race" })),
    );
    expect(s.stub.dispatches).toBe(1);
    expect(s.rows()).toHaveLength(1);
    const fresh = results.filter((x) => x.status === 200 && x.json.replayed === false);
    expect(fresh).toHaveLength(1);
    for (const x of results) {
      expect([200, 409]).toContain(x.status);
      if (x.status === 409) expect(x.json.error).toBe("E_SEND_IN_PROGRESS");
    }
  });

  it("two owners, the same key: both send, two records, neither sees the other", async () => {
    const s = await setup();
    const a = await s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "same" });
    const b = await s.call("POST", "/api/send", BOB.token, { ...BODY, idempotencyKey: "same" });
    expect(a.json.replayed).toBe(false);
    expect(b.json.replayed).toBe(false);
    expect(a.json.sendId).not.toBe(b.json.sendId);
    expect(s.stub.dispatches).toBe(2);
    expect(s.rows()).toHaveLength(2);
  });

  it("one credential, one key, a DIFFERENT From: a different owner (the SMTP-door shape)", async () => {
    const s = await setup();
    const a = await s.call("POST", "/api/send", ADMIN, { ...BODY, from: "u1@skyphusion.org", idempotencyKey: "door" });
    const b = await s.call("POST", "/api/send", ADMIN, { ...BODY, from: "u2@skyphusion.org", idempotencyKey: "door" });
    expect(a.json.replayed).toBe(false);
    expect(b.json.replayed).toBe(false);
    expect(s.stub.dispatches).toBe(2);
  });

  it("same owner and key with a DIFFERENT body: a fixed 409, no dispatch, the first record is not returned", async () => {
    const s = await setup();
    const first = await s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "k-diff" });
    const second = await s.call("POST", "/api/send", ALICE.token, { ...BODY, text: "another body", idempotencyKey: "k-diff" });
    expect(second.status).toBe(409);
    expect(second.json.error).toBe("E_IDEMPOTENCY_MISMATCH");
    expect(second.text).not.toContain(first.json.sendId as string);
    expect(second.text).not.toContain(first.json.messageId as string);
    expect(s.stub.dispatches).toBe(1);
  });

  it("a key whose record is older than the retention window is a new send", async () => {
    const s = await setup();
    await s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "old" });
    s.raw.exec(`UPDATE send_records SET created_at = '2020-01-01T00:00:00.000Z'`);
    const again = await s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "old" });
    expect(again.json).toMatchObject({ replayed: false, state: "accepted" });
    expect(s.stub.dispatches).toBe(2);
    expect(s.rows()).toHaveLength(1);
  });
});

describe("#986 send record: failed, unknown and the rule that unknown never re-sends (S2)", () => {
  it("a network error is UNKNOWN, the response names the record, and a replay never dispatches", async () => {
    const s = await setup();
    s.stub.behaviour = "network";
    const out = await s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "net" });
    expect(out.status).toBe(502);
    const sendId = out.json.sendId as string;
    expect(sendId).toMatch(/^snd_/);
    const read = await s.call("GET", `/api/sends/${sendId}`, ALICE.token);
    expect(read.json).toMatchObject({ state: "unknown", errorCode: "E_INTERNAL_SERVER_ERROR" });
    expect(read.text).not.toContain("connection reset"); // never the raw error text

    s.stub.behaviour = "ok";
    const replay = await s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "net" });
    expect(replay.status).toBe(409);
    expect(replay.json).toMatchObject({ error: "E_SEND_OUTCOME_UNKNOWN", sendId });
    expect(s.stub.dispatches).toBe(1);
  });

  it("a certain refusal is FAILED, and the same key re-claims it once: attempts 2, same Message-ID", async () => {
    const s = await setup();
    s.stub.behaviour = "refuse";
    const bad = await s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "ref" });
    expect(bad.status).toBe(400);
    const sendId = bad.json.sendId as string;
    expect((await s.call("GET", `/api/sends/${sendId}`, ALICE.token)).json).toMatchObject({ state: "failed", errorCode: "E_VALIDATION_ERROR" });
    const msgId = (s.rows()[0] as { message_id: string }).message_id;

    s.stub.behaviour = "ok";
    const good = await s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "ref" });
    expect(good.status).toBe(200);
    expect(good.json).toMatchObject({ sendId, messageId: msgId, state: "accepted", replayed: false });
    expect((await s.call("GET", `/api/sends/${sendId}`, ALICE.token)).json).toMatchObject({ state: "accepted", attempts: 2 });
    expect(s.stub.dispatches).toBe(2);
  });

  it("a pending record older than the bound reads UNKNOWN, and a retry is refused without dispatching", async () => {
    const s = await setup();
    s.stub.behaviour = "hang";
    const inflight = s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "stale" });
    // Wait on the event (the dispatch having started), not on a fixed sleep: under load 20 ms was
    // not always enough (#1034).
    for (let i = 0; i < 5000 && s.stub.dispatches < 1; i++) await new Promise((res) => setTimeout(res, 2));
    expect(s.stub.dispatches).toBe(1);
    const sendId = (s.rows()[0] as { id: string }).id;

    const fresh = await s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "stale" });
    expect(fresh.json.error).toBe("E_SEND_IN_PROGRESS");

    s.raw.exec(`UPDATE send_records SET updated_at = '2020-01-01T00:00:00.000Z'`);
    expect((await s.call("GET", `/api/sends/${sendId}`, ALICE.token)).json).toMatchObject({ state: "unknown", errorCode: "E_SEND_STALE" });
    const retry = await s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "stale" });
    expect(retry.json).toMatchObject({ error: "E_SEND_OUTCOME_UNKNOWN", sendId });
    expect(s.stub.dispatches).toBe(1);
    s.stub.release();
    await inflight;
  });

  it("a failure BEFORE the provider is called is FAILED, so the key is not stuck", async () => {
    const s = await setup();
    const empty = await s.call("POST", "/api/send", ALICE.token, { to: BODY.to, subject: "x", html: "<script>1</script>", idempotencyKey: "pre" });
    expect(empty.status).toBe(400);
    expect(s.stub.dispatches).toBe(0);
    expect((await s.call("GET", `/api/sends/${empty.json.sendId}`, ALICE.token)).json).toMatchObject({ state: "failed", errorCode: "E_FIELD_MISSING" });
  });

  it("fails CLOSED: a record that cannot be written means nothing is dispatched", async () => {
    const s = await setup();
    s.raw.exec(`CREATE TRIGGER nope BEFORE INSERT ON send_records BEGIN SELECT RAISE(ABORT, 'locked'); END`);
    const out = await s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: "closed" });
    expect(out.status).toBeGreaterThanOrEqual(500);
    expect(s.stub.dispatches).toBe(0);
  });
});

describe("#986 send record: the read route is owner-only (S4)", () => {
  it("another identity, a static token and an unknown id all get the SAME 404, byte for byte", async () => {
    const s = await setup();
    const mine = await s.call("POST", "/api/send", ALICE.token, { ...BODY });
    const id = mine.json.sendId as string;
    expect((await s.call("GET", `/api/sends/${id}`, ALICE.token)).status).toBe(200);
    const unknown = await s.call("GET", `/api/sends/snd_${"0".repeat(32)}`, ALICE.token);
    const asBob = await s.call("GET", `/api/sends/${id}`, BOB.token);
    const asAdmin = await s.call("GET", `/api/sends/${id}`, ADMIN);
    expect(unknown.status).toBe(404);
    expect(asBob.status).toBe(404);
    expect(asAdmin.status).toBe(404);
    expect(asBob.text).toBe(unknown.text);
    expect(asAdmin.text).toBe(unknown.text);
    for (const path of ["/api/sends", "/api/sends/", "/api/sends/%E0%A4%A", `/api/sends/${id}/x`]) {
      const r = await s.call("GET", path, ALICE.token);
      expect(r.status, path).toBe(404);
      expect(r.text, path).toBe(unknown.text);
    }
  });

  it("is gated at send scope: a read-only token is a 403", async () => {
    const s = await setup();
    expect((await s.call("GET", `/api/sends/snd_${"0".repeat(32)}`, "read-token")).status).toBe(403);
  });

  it("a keyless send still gets a readable record, and the id is not the Message-ID", async () => {
    const s = await setup();
    const out = await s.call("POST", "/api/send", ALICE.token, { ...BODY });
    const read = await s.call("GET", `/api/sends/${out.json.sendId}`, ALICE.token);
    expect(read.json).toMatchObject({ state: "accepted", messageId: out.json.messageId, recipientCount: 1 });
  });
});

describe("#986 send record: what the row holds, and what a key may be (S5, S6)", () => {
  it("holds no address, subject, body or key", async () => {
    const s = await setup();
    await s.call("POST", "/api/send", ALICE.token, { ...BODY, cc: "carol@example.net", bcc: "dave@example.net", idempotencyKey: "secret-key-value" });
    const dump = JSON.stringify(s.rows());
    for (const leak of ["someone@example.net", "carol@example.net", "dave@example.net", "Hello there", "the body text", "secret-key-value"]) {
      expect(dump, leak).not.toContain(leak);
    }
    expect(s.rows()[0]).toMatchObject({ recipient_count: 3 });
  });

  it("an oversize, CRLF or malformed key is a 400 and leaves no row", async () => {
    const s = await setup();
    for (const key of ["x".repeat(129), "a\r\nb", "has space", "", 5]) {
      const r = await s.call("POST", "/api/send", ALICE.token, { ...BODY, idempotencyKey: key } as Json);
      expect(r.status, String(key)).toBe(400);
    }
    expect(s.rows()).toHaveLength(0);
    expect(s.stub.dispatches).toBe(0);
  });

  it("the RPC path has no credential: it is recorded, but a key is refused", async () => {
    const s = await setup();
    await expect(send(s.env, { ...BODY, idempotencyKey: "rpc" }, s.ctx, undefined, "estate")).rejects.toMatchObject({ code: "E_VALIDATION_ERROR" });
    const out = await send(s.env, { ...BODY }, s.ctx, undefined, "estate");
    expect(out.state).toBe("accepted");
    expect(s.rows()).toHaveLength(1);
    // and nobody can read it back: its owner is shared with no one
    expect((await s.call("GET", `/api/sends/${out.sendId}`, ADMIN)).status).toBe(404);
  });
});

describe("#986 send record: every caller goes through it (S7)", () => {
  it("draft send twice at once: one dispatch", async () => {
    const s = await setup();
    const made = await s.call("POST", "/api/drafts", ALICE.token, { to: BODY.to, subject: "Draft", bodyText: "draft body" });
    const id = made.json.id as string;
    const both = await Promise.all([
      s.call("POST", `/api/drafts/${id}/send`, ALICE.token),
      s.call("POST", `/api/drafts/${id}/send`, ALICE.token),
    ]);
    expect(s.stub.dispatches).toBe(1);
    expect(both.filter((x) => x.status === 200).length).toBeGreaterThanOrEqual(1);
    expect(s.rows()).toHaveLength(1);
  });

  it("reply goes through the record too, with its own key", async () => {
    const s = await setup();
    const first = await s.call("POST", "/api/send", ALICE.token, { ...BODY });
    const body = { messageId: first.json.messageId as string, text: "a reply", idempotencyKey: "rep" };
    const a = await s.call("POST", "/api/reply", ALICE.token, body);
    const b = await s.call("POST", "/api/reply", ALICE.token, body);
    expect(a.status, a.text).toBe(200);
    expect(b.json).toMatchObject({ replayed: true, sendId: a.json.sendId });
    expect(s.stub.dispatches).toBe(2); // the first send + ONE reply
  });
});

describe("#986 migration 0026 matches schema.sql", () => {
  it("the table and both indexes are the same statements in both files", async () => {
    const mig = readFileSync(new URL("./migrations/0026_send_records.sql", import.meta.url), "utf8");
    const schema = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
    const stmts = (t: string) => t.slice(t.indexOf("CREATE TABLE IF NOT EXISTS send_records")).replace(/--.*$/gm, "").replace(/\s+/g, " ").trim();
    expect(stmts(schema)).toBe(stmts(mig));
  });
});
