// A recipient's view of a sent copy shows only what the recipient was sent: the Bcc list is
// the sender's own. Same-domain mail is stored ONCE as an outbound row (#350), so the row
// stays readable by every delivered recipient (it is their only copy); what changes is that
// the Bcc field, and Bcc addresses inside deliveredTo, are shown only to the sender and to an
// estate reader. Real sqlite engine, through the real handleApi: list, search, get, thread.

import { describe, it, expect } from "vitest";
import { handleApi } from "./src/api";
import { sha256Hex } from "./src/sendidentity";
import { mintNativeSession, SESSION_COOKIE, CSRF_COOKIE } from "./src/session";
import { hashSecret } from "./src/smtpcreds";
import { realEnv } from "./realdb";

const ORIGIN = "https://postern.example";
const PASSWORD = "hunter2hunter2";
const ESTATE = "test-token";
const SENDER_TOKEN = "alice-send-token";
const TO_TOKEN = "bob-read-token"; // a read token bound to the To recipient
const OUT_TOKEN = "erin-read-token";
const A = "alice@skyphusion.org"; // sender
const TO = "bob@skyphusion.org";
const CC = "carol@skyphusion.org";
const BCC1 = "dave@skyphusion.org";
const BCC2 = "frank@skyphusion.org";
const OUT = "erin@skyphusion.org"; // unrelated member

type Json = Record<string, any>;

async function setup() {
  const r = realEnv({
    WEBMAIL_AUTH_BACKEND: "native",
    DEFAULT_FROM: "agent@skyphusion.org",
    AGENT_READ_SCOPE: "granted",
    POSTERN_SEND_IDENTITIES: JSON.stringify({
      [await sha256Hex(SENDER_TOKEN)]: { from: A },
      [await sha256Hex(TO_TOKEN)]: { from: TO, scopes: ["read"] },
      [await sha256Hex(OUT_TOKEN)]: { from: OUT, scopes: ["read"] },
    }),
    EMAIL: { async send() { return { messageId: "<prov@skyphusion.org>" }; } },
  });
  const hash = await hashSecret(PASSWORD);
  const cookies: Record<string, string> = {};
  for (const who of [A, TO, CC, BCC1, BCC2, OUT]) {
    r.raw
      .prepare("INSERT INTO smtp_credentials (username, from_addr, secret_hash, disabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)")
      .run(who, who, hash, "2026-07-26T00:00:00Z", "2026-07-26T00:00:00Z");
    const minted = await mintNativeSession(r.env, who, PASSWORD);
    if (!minted) throw new Error("session mint failed: the test would prove nothing");
    cookies[who] = `${SESSION_COOKIE}=${minted.rawId}; ${CSRF_COOKIE}=${minted.csrfToken}`;
  }
  const get = async (path: string, who: string | "estate") => {
    const bearerOf: Record<string, string> = { estate: ESTATE, "token:to": TO_TOKEN, "token:out": OUT_TOKEN };
    const headers: Record<string, string> = bearerOf[who] ? { authorization: `Bearer ${bearerOf[who]}` } : { cookie: cookies[who]! };
    const res = await handleApi(new Request(ORIGIN + path, { headers }), r.env, r.ctx);
    const text = await res.text();
    return { status: res.status, text, json: (text ? JSON.parse(text) : {}) as Json };
  };
  const sent = await handleApi(
    new Request(ORIGIN + "/api/send", {
      method: "POST",
      headers: { authorization: `Bearer ${SENDER_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ to: TO, cc: CC, bcc: [BCC1, BCC2], subject: "plan", text: "hello all" }),
    }),
    r.env,
    r.ctx,
  );
  const out = (await sent.json()) as Json;
  expect(sent.status, JSON.stringify(out)).toBe(200);
  return { ...r, get, mid: out.messageId as string, tid: out.threadId as string };
}

/** The sent copy as every route shows it to one viewer. */
async function views(s: Awaited<ReturnType<typeof setup>>, who: string | "estate") {
  const id = encodeURIComponent(s.mid);
  const list = await s.get("/api/messages?limit=50", who);
  const search = await s.get("/api/search?q=hello", who);
  const one = await s.get(`/api/messages/${id}`, who);
  const thread = await s.get(`/api/threads/${encodeURIComponent(s.tid)}`, who);
  return {
    list,
    search,
    one,
    thread,
    listItem: (list.json.messages ?? list.json.items ?? []).find((m: Json) => m.messageId === s.mid),
    searchItem: (search.json.hits ?? search.json.items ?? search.json.results ?? []).map((h: Json) => h.message ?? h).find((m: Json) => m.messageId === s.mid),
    oneItem: one.json.message as Json | undefined,
    threadItem: (thread.json.messages ?? []).find((m: Json) => m.messageId === s.mid),
  };
}

describe("a recipient's view of a sent copy", () => {
  it("CONTROL: the sender and an estate reader see the Bcc list on every route", async () => {
    const s = await setup();
    for (const who of [A, "estate"] as const) {
      const v = await views(s, who);
      for (const item of [v.listItem, v.searchItem, v.oneItem, v.threadItem]) {
        expect(item, `${who}: the route must return the copy`).toBeTruthy();
        expect(item!.bcc, who).toContain(BCC1);
        expect(item!.bcc, who).toContain(BCC2);
        expect(item!.deliveredTo, who).toEqual(expect.arrayContaining([BCC1, BCC2]));
      }
    }
  });

  for (const who of [TO, CC]) {
    it(`${who} (To/Cc) reads the copy but never a Bcc address, on list, search, get and thread`, async () => {
      const s = await setup();
      const v = await views(s, who);
      for (const [name, item, res] of [
        ["list", v.listItem, v.list],
        ["search", v.searchItem, v.search],
        ["get", v.oneItem, v.one],
        ["thread", v.threadItem, v.thread],
      ] as const) {
        expect(item, `${name}: the recipient's only copy stays readable`).toBeTruthy();
        expect(item!.bcc ?? null, name).toBeNull();
        expect(item!.deliveredTo, name).toEqual(expect.arrayContaining([TO, CC]));
        expect(res.text, `${name} response carries no Bcc address`).not.toMatch(/dave@|frank@/);
      }
    });
  }

  it("a Bcc recipient sees the copy, their own address, and no other Bcc address", async () => {
    const s = await setup();
    const v = await views(s, BCC1);
    for (const [name, item, res] of [["list", v.listItem, v.list], ["get", v.oneItem, v.one], ["thread", v.threadItem, v.thread], ["search", v.searchItem, v.search]] as const) {
      expect(item, name).toBeTruthy();
      expect(item!.bcc ?? null, name).toBeNull();
      expect(item!.deliveredTo, name).toContain(BCC1);
      expect(res.text, name).not.toContain(BCC2);
    }
  });

  it("an unrelated member gets nothing: 404 on get, an empty list, search and thread", async () => {
    const s = await setup();
    const v = await views(s, OUT);
    expect(v.one.status).toBe(404);
    expect(v.listItem).toBeUndefined();
    expect(v.searchItem).toBeUndefined();
    expect(v.threadItem).toBeUndefined();
    for (const res of [v.list, v.search, v.one, v.thread]) expect(res.text).not.toMatch(/dave@|frank@/);
  });

  it("a read token bound to the To recipient (granted scope) gets the same view, and the unrelated token gets 404", async () => {
    const s = await setup();
    const v = await views(s, "token:to");
    for (const [name, item, res] of [["list", v.listItem, v.list], ["search", v.searchItem, v.search], ["get", v.oneItem, v.one], ["thread", v.threadItem, v.thread]] as const) {
      expect(item, name).toBeTruthy();
      expect(item!.bcc ?? null, name).toBeNull();
      expect(res.text, name).not.toMatch(/dave@|frank@/);
    }
    const o = await views(s, "token:out");
    expect(o.one.status).toBe(404);
    expect(o.listItem).toBeUndefined();
    expect(o.threadItem).toBeUndefined();
  });
});
