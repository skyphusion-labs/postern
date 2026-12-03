// A recipient's view of a sent copy, part two: what a reader can FILTER and SEARCH on.
// The Bcc list is the sender's own. A reader other than the sender (or an estate reader)
// must not match a sent copy by an address that appears only in its Bcc list, through the
// substr search or the to= filter, on list, search (fts, substr, semantic-free) and
// countOnly. A role-queue reader keeps the queue address on every route.
// Real sqlite engine, through the real handleApi.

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
const A = "alice@skyphusion.org";
const TO = "bob@skyphusion.org";
const CC = "carol@skyphusion.org";
const BCC1 = "davebcc@skyphusion.org";
const BCC2 = "frankbcc@skyphusion.org";
const QUEUE = "abuse@skyphusion.org"; // a role queue, Bcc'd, whose member is TO

type Json = Record<string, any>;

async function setup() {
  const r = realEnv({
    WEBMAIL_AUTH_BACKEND: "native",
    DEFAULT_FROM: "agent@skyphusion.org",
    POSTERN_VIEWER_ROLES: `${QUEUE}=${TO}`,
    POSTERN_SEND_IDENTITIES: JSON.stringify({ [await sha256Hex(SENDER_TOKEN)]: { from: A } }),
    EMAIL: { async send() { return { messageId: "<prov@skyphusion.org>" }; } },
  });
  const hash = await hashSecret(PASSWORD);
  const cookies: Record<string, string> = {};
  for (const who of [A, TO, CC, BCC1, BCC2]) {
    r.raw
      .prepare("INSERT INTO smtp_credentials (username, from_addr, secret_hash, disabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)")
      .run(who, who, hash, "2026-07-26T00:00:00Z", "2026-07-26T00:00:00Z");
    const minted = await mintNativeSession(r.env, who, PASSWORD);
    if (!minted) throw new Error("session mint failed: the test would prove nothing");
    cookies[who] = `${SESSION_COOKIE}=${minted.rawId}; ${CSRF_COOKIE}=${minted.csrfToken}`;
  }
  const get = async (path: string, who: string) => {
    const headers: Record<string, string> = who === "estate" ? { authorization: `Bearer ${ESTATE}` } : { cookie: cookies[who]! };
    const res = await handleApi(new Request(ORIGIN + path, { headers }), r.env, r.ctx);
    const text = await res.text();
    return { status: res.status, text, json: (text ? JSON.parse(text) : {}) as Json };
  };
  const sent = await handleApi(
    new Request(ORIGIN + "/api/send", {
      method: "POST",
      headers: { authorization: `Bearer ${SENDER_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ to: TO, cc: CC, bcc: [BCC1, BCC2, QUEUE], subject: "plan", text: "hello all" }),
    }),
    r.env,
    r.ctx,
  );
  const out = (await sent.json()) as Json;
  expect(sent.status, JSON.stringify(out)).toBe(200);
  return { ...r, get, mid: out.messageId as string, tid: out.threadId as string };
}

const itemsOf = (j: Json): Json[] => (j.messages ?? j.items ?? j.hits ?? j.results ?? []).map((h: Json) => h.message ?? h);
const q = (s: string) => encodeURIComponent(s);

describe("B1: substr search never matches on the Bcc list for a reader who is not the sender", () => {
  it("CONTROL: the sender and an estate reader find the copy by a Bcc-only string", async () => {
    const s = await setup();
    for (const who of [A, "estate"]) {
      const r = await s.get(`/api/search?mode=substr&q=${q("davebcc")}`, who);
      expect(itemsOf(r.json).map((m) => m.messageId), who).toContain(s.mid);
    }
  });
  for (const who of [TO, CC, BCC2]) {
    it(`${who} gets no hit on a string that occurs only in the Bcc list`, async () => {
      const s = await setup();
      for (const probe of ["davebcc", "dav", "frankbcc@sky", "d"]) {
        const field = probe === "d" ? "&field=text" : "";
        const r = await s.get(`/api/search?mode=substr&q=${q(probe)}${field}`, who);
        const ids = itemsOf(r.json).map((m) => m.messageId);
        // "d" and "dav" also occur in To/Cc/body text, so only the Bcc-only probes assert absence.
        if (["davebcc", "dav", "frankbcc@sky"].includes(probe) && !(who === BCC2 && probe === "frankbcc@sky")) {
          expect(ids, `${who} probe ${probe}: ${r.text}`).not.toContain(s.mid);
        }
      }
    });
  }
  it("a To/Cc string still finds the copy for a recipient (the search is not just broken)", async () => {
    const s = await setup();
    const r = await s.get(`/api/search?mode=substr&q=${q("carol@")}`, TO);
    expect(itemsOf(r.json).map((m) => m.messageId)).toContain(s.mid);
  });
});

describe("B2: to= matches To/Cc, never another Bcc address, for a reader who is not the sender", () => {
  const routes = (addr: string) => [
    `/api/messages?to=${q(addr)}`,
    `/api/search?q=hello&to=${q(addr)}`,
    `/api/search?mode=substr&q=hello&to=${q(addr)}`,
  ];
  it("CONTROL: the sender and an estate reader get the row with to=<a Bcc address>, count 1", async () => {
    const s = await setup();
    for (const who of [A, "estate"]) {
      for (const path of routes(BCC1)) {
        const r = await s.get(path, who);
        expect(itemsOf(r.json).map((m) => m.messageId), `${who} ${path}`).toContain(s.mid);
      }
      const c = await s.get(`/api/messages?to=${q(BCC1)}&countOnly=1`, who);
      expect(c.json.total, `${who} count`).toBe(1);
    }
  });
  for (const who of [TO, CC, BCC2]) {
    it(`${who}: to=<another Bcc address> gets no row and a count of 0, on every route`, async () => {
      const s = await setup();
      for (const path of routes(BCC1)) {
        const r = await s.get(path, who);
        expect(itemsOf(r.json).map((m) => m.messageId), `${who} ${path}: ${r.text}`).not.toContain(s.mid);
        expect(r.text).not.toContain(BCC1);
      }
      const c = await s.get(`/api/messages?to=${q(BCC1)}&countOnly=1`, who);
      expect(c.json.total, `${who} count`).toBe(0);
    });
  }
  it("a Bcc recipient may filter on their OWN address, and a To/Cc recipient on a To/Cc address", async () => {
    const s = await setup();
    const own = await s.get(`/api/messages?to=${q(BCC1)}`, BCC1);
    expect(itemsOf(own.json).map((m) => m.messageId)).toContain(s.mid);
    const cc = await s.get(`/api/messages?to=${q(CC)}&countOnly=1`, TO);
    expect(cc.json.total).toBe(1);
    const other = await s.get(`/api/messages?to=${q(BCC2)}`, BCC1);
    expect(itemsOf(other.json).map((m) => m.messageId)).not.toContain(s.mid);
  });
});

describe("B3: a role-queue read keeps the queue address on deliveredTo, on every route", () => {
  it("list, search, get and thread all keep the queue, and none shows another Bcc address", async () => {
    const s = await setup();
    const id = encodeURIComponent(s.mid);
    const list = await s.get(`/api/messages?to=${q(QUEUE)}`, TO);
    const search = await s.get(`/api/search?q=hello&to=${q(QUEUE)}`, TO);
    const subs = await s.get(`/api/search?mode=substr&q=hello&to=${q(QUEUE)}`, TO);
    const one = await s.get(`/api/messages/${id}`, TO);
    const thread = await s.get(`/api/threads/${encodeURIComponent(s.tid)}`, TO);
    const mine = (j: Json) => itemsOf(j).find((m) => m.messageId === s.mid);
    for (const [name, item, res] of [
      ["list", mine(list.json), list],
      ["search fts", mine(search.json), search],
      ["search substr", mine(subs.json), subs],
      ["get", one.json.message as Json, one],
      ["thread", mine(thread.json), thread],
    ] as const) {
      expect(item, `${name}: ${res.text}`).toBeTruthy();
      expect(item!.deliveredTo, name).toContain(QUEUE);
      expect(item!.bcc ?? null, name).toBeNull();
      expect(res.text, name).not.toMatch(/davebcc|frankbcc/);
    }
  });
});
