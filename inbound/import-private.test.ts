// An imported message is visible to its importer only (postern#1001). An import is a copy of
// the importer's own history; it was not delivered through this instance. Real sqlite engine,
// through the real handleApi: every reader surface (single read, list, search in both modes,
// thread, folder counts) is read as every local address named on the message.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { handleApi } from "./src/api";
import { ingest } from "./src/ingest";
import * as store from "./src/store";
import { sha256Hex } from "./src/sendidentity";
import { mintNativeSession, SESSION_COOKIE, CSRF_COOKIE } from "./src/session";
import { hashSecret } from "./src/smtpcreds";
import { realEnv } from "./realdb";

const ORIGIN = "https://postern.example";
const PASSWORD = "hunter2hunter2";
const IMAP_TOKEN = "imap-token";
const SEND_TOKEN = "alice-send-token";
const A = "alice@skyphusion.org";
const B = "bob@skyphusion.org";
const C = "carol@skyphusion.org";
const D = "dave@skyphusion.org";
const USERS = [A, B, C, D];

type Json = Record<string, any>;

async function setup(extra: Record<string, unknown> = {}) {
  const r = realEnv({
    ...extra,
    WEBMAIL_AUTH_BACKEND: "native",
    DEFAULT_FROM: "agent@skyphusion.org",
    POSTERN_API_TOKEN_IMAP: IMAP_TOKEN,
    POSTERN_SEND_IDENTITIES: JSON.stringify({ [await sha256Hex(SEND_TOKEN)]: { from: A } }),
    EMAIL: { async send() { return { messageId: "<prov@skyphusion.org>" }; } },
  });
  const hash = await hashSecret(PASSWORD);
  const cookies: Record<string, string> = {};
  for (const who of USERS) {
    r.raw
      .prepare("INSERT INTO smtp_credentials (username, from_addr, secret_hash, disabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)")
      .run(who, who, hash, "2026-07-26T00:00:00Z", "2026-07-26T00:00:00Z");
    const minted = await mintNativeSession(r.env, who, PASSWORD);
    if (!minted) throw new Error("session mint failed: the test would prove nothing");
    cookies[who] = `${SESSION_COOKIE}=${minted.rawId}; ${CSRF_COOKIE}=${minted.csrfToken}`;
  }
  const call = async (path: string, init: RequestInit) => {
    const res = await handleApi(new Request(ORIGIN + path, init), r.env, r.ctx);
    const text = await res.text();
    return { status: res.status, text, json: (text ? JSON.parse(text) : {}) as Json };
  };
  const get = (path: string, who: string) => call(path, { headers: { cookie: cookies[who]! } });
  const mime = (o: { id: string; from: string; to?: string; cc?: string; bcc?: string; subject?: string; body?: string; irt?: string; html?: boolean; att?: boolean }) => {
    const lines = [`From: ${o.from}`, `To: ${o.to ?? B}`];
    if (o.cc) lines.push(`Cc: ${o.cc}`);
    if (o.bcc) lines.push(`Bcc: ${o.bcc}`);
    lines.push(`Subject: ${o.subject ?? "quarterly plan"}`, `Message-ID: <${o.id}>`, "Date: Sat, 18 Jul 2026 00:00:00 +0000");
    if (o.irt) lines.push(`In-Reply-To: <${o.irt}>`);
    if (!o.att) {
      lines.push(`Content-Type: ${o.html ? "text/html" : "text/plain"}; charset=utf-8`, "", o.body ?? "zebra hello");
      return lines.join("\r\n");
    }
    lines.push('Content-Type: multipart/mixed; boundary="b1"', "", "--b1", "Content-Type: text/html; charset=utf-8", "", `<p>${o.body ?? "zebra hello"}</p>`,
      "--b1", 'Content-Type: text/plain; name="a.txt"', 'Content-Disposition: attachment; filename="a.txt"', "", "attachment-bytes", "--b1--");
    return lines.join("\r\n");
  };
  const doImport = (importer: string, folder: string, rawMime: string) =>
    call("/api/imap/import", {
      method: "POST",
      headers: { authorization: `Bearer ${IMAP_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ identity: importer, folder, rawMime: btoa(rawMime) }),
    });
  const rows = (id: string) =>
    r.raw.prepare("SELECT message_id, claimed_id, direction, trusted, delivered_to, mailbox, flagged, body_html, imported_by, thread_id FROM messages WHERE message_id = ? OR claimed_id = ? ORDER BY id").all(id, id) as Json[];
  const seenFor = (id: string) => r.raw.prepare("SELECT recipient FROM message_seen_by WHERE message_id = ?").all(id) as Json[];
  return { ...r, call, get, mime, doImport, rows, seenFor };
}
type S = Awaited<ReturnType<typeof setup>>;

/** Every surface one viewer reads, for the message under `id` (its row id) and `q`. */
async function surfaces(s: S, who: string, id: string, tid: string, q = "zebra") {
  const enc = encodeURIComponent(id);
  const one = await s.get(`/api/messages/${enc}`, who);
  const list = await s.get("/api/messages?limit=100", who);
  const fts = await s.get(`/api/search?q=${q}&mode=fts`, who);
  const sub = await s.get(`/api/search?q=${q}&mode=substr`, who);
  const thread = await s.get(`/api/threads/${encodeURIComponent(tid)}`, who);
  const folders = await s.get("/api/folders", who);
  const ids = (j: Json) =>
    JSON.stringify(j.json).includes(id);
  const counted = (folders.json.folders ?? []).reduce(
    (n: number, f: Json) => n + (f.count as number) + (f.unread as number), 0);
  return { one, list, fts, sub, thread, folders, ids, counted };
}

async function expectNothing(s: S, who: string, id: string, tid: string, label = who) {
  const v = await surfaces(s, who, id, tid);
  expect(v.one.status, `${label}: single read`).toBe(404);
  expect(v.ids(v.list), `${label}: list`).toBe(false);
  expect(v.ids(v.fts), `${label}: fts search`).toBe(false);
  expect(v.ids(v.sub), `${label}: substr search`).toBe(false);
  expect(v.thread.json.messages ?? [], `${label}: thread`).toEqual([]);
  expect(v.counted, `${label}: folder counts`).toBe(0);
}

async function expectReads(s: S, who: string, id: string, tid: string) {
  const v = await surfaces(s, who, id, tid);
  expect(v.one.status, `${who}: single read`).toBe(200);
  expect(v.ids(v.list), `${who}: list`).toBe(true);
  return v;
}

const rowId = (res: Json) => res.json.messageId as string;
const tidOf = (res: Json) => res.json.threadId as string;

describe("an imported message is visible to its importer only (postern#1001)", () => {
  it("T1 / A1: a Sent import with local To, Cc and Bcc is read by the importer only, delivered to the importer only", async () => {
    const s = await setup();
    const res = await s.doImport(A, "sent", s.mime({ id: "t1@x", from: A, to: B, cc: C, bcc: D }));
    expect(res.status, res.text).toBe(201);
    const id = rowId(res);
    const tid = tidOf(res);
    for (const who of [B, C, D]) await expectNothing(s, who, id, tid);
    const v = await expectReads(s, A, id, tid);
    expect(v.one.json.message.to).toContain(B);
    expect(v.one.json.message.cc).toContain(C);
    expect(v.one.json.message.bcc).toContain(D);
    expect(v.one.json.message.mailbox ?? "sent").toBe("sent");
    expect(s.rows(id)[0].delivered_to).toBe(`,${A},`);
  });

  for (const folder of ["archive", "trash", "junk"]) {
    it(`A1: an import into ${folder} with the importer's own From is delivered to the importer only`, async () => {
      const s = await setup();
      const res = await s.doImport(A, folder, s.mime({ id: `a1-${folder}@x`, from: A, to: B, cc: C }));
      expect(res.status, res.text).toBe(201);
      for (const who of [B, C]) await expectNothing(s, who, rowId(res), tidOf(res));
      expect(s.rows(rowId(res))[0].delivered_to).toBe(`,${A},`);
    });
  }

  it("T2: a display-name From that holds the importer's address gives the same result", async () => {
    const s = await setup();
    const res = await s.doImport(A, "archive", s.mime({ id: "t2@x", from: `Alice Example <${A}>`, to: B, cc: C }));
    expect(res.status, res.text).toBe(201);
    for (const who of [B, C]) await expectNothing(s, who, rowId(res), tidOf(res));
    expect(s.rows(rowId(res))[0].delivered_to).toBe(`,${A},`);
  });

  it("T3 / A2: no unread mark is written for any other address, including a quoted display name holding a second local address", async () => {
    const s = await setup();
    const res = await s.doImport(A, "sent", s.mime({ id: "t3@x", from: A, to: B, cc: C, bcc: D }));
    expect(s.seenFor(rowId(res)).filter((r) => r.recipient !== A)).toEqual([]);
    const q = await s.doImport(A, "sent", s.mime({ id: "t3q@x", from: A, to: `"${C}" <${B}>`, subject: "quoted name" }));
    expect(q.status, q.text).toBe(201);
    expect(s.seenFor(rowId(q)).filter((r) => r.recipient !== A)).toEqual([]);
    await expectNothing(s, C, rowId(q), tidOf(q));
    await expectNothing(s, B, rowId(q), tidOf(q));
  });

  it("A1: an empty or NULL delivered set never falls back to the To header (the row is written as exactly the importer)", async () => {
    const s = await setup();
    const res = await s.doImport(A, "sent", s.mime({ id: "a1null@x", from: A, to: B }));
    const row = s.rows(rowId(res))[0];
    expect(row.delivered_to).toBe(`,${A},`);
    expect(row.imported_by).toBe(A);
  });

  it("T4 / A3: a Sent copy of a message sent through Postern adds nobody to the stored row", async () => {
    const s = await setup();
    const sent = await s.call("/api/send", {
      method: "POST",
      headers: { authorization: `Bearer ${SEND_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ to: B, subject: "quarterly plan", text: "zebra hello" }),
    });
    expect(sent.status, sent.text).toBe(200);
    const sid = sent.json.messageId as string;
    const before = s.rows(sid)[0];
    const res = await s.doImport(A, "sent", s.mime({ id: sid, from: A, to: B, cc: C }));
    expect(res.status, res.text).toBe(201);
    await expectNothing(s, C, rowId(res), tidOf(res));
    await expectNothing(s, C, sid, sent.json.threadId);
    const after = s.rows(sid).find((r) => r.message_id === sid)!;
    expect(after.delivered_to).toBe(before.delivered_to);
    expect(after.imported_by).toBeNull();
    expect((await s.get(`/api/messages/${encodeURIComponent(sid)}`, B)).status).toBe(200);
  });

  for (const folder of ["trash", "archive", "junk"]) {
    it(`T5 / A4: an import into ${folder} of a copy of a message stored for another user changes that row nothing`, async () => {
      const s = await setup();
      const stored = await ingest(s.env, { messageId: "t5@x", from: A, to: B, subject: "quarterly plan", text: "zebra hello" }, s.ctx);
      const before = s.rows(stored.messageId)[0];
      const res = await s.doImport(A, folder, s.mime({ id: "t5@x", from: A, to: B }));
      expect(res.status, res.text).toBe(201);
      expect(rowId(res)).not.toBe(stored.messageId);
      const after = s.rows(stored.messageId).find((r) => r.message_id === stored.messageId)!;
      expect(after.mailbox).toBe(before.mailbox);
      expect(after.flagged).toBe(before.flagged);
      expect(after.delivered_to).toBe(before.delivered_to);
      expect(after.imported_by).toBeNull();
      expect((await s.get(`/api/messages/${encodeURIComponent(stored.messageId)}`, B)).status).toBe(200);
      // Asked by the header id, the importer gets their own import, never the other user's row.
      const byHeader = await s.get(`/api/messages/${encodeURIComponent(stored.messageId)}`, A);
      expect(byHeader.json.message?.messageId).toBe(rowId(res));
      expect((await s.get(`/api/messages/${encodeURIComponent(rowId(res))}`, A)).status).toBe(200);
      expect((await s.get(`/api/messages/${encodeURIComponent(rowId(res))}`, B)).status).toBe(404);
    });
  }

  it("T6 / A5: import first, then real delivery: the recipient gets a row built from the delivered bytes, in the Inbox", async () => {
    const s = await setup();
    const imp = await s.doImport(A, "archive", s.mime({ id: "t6@x", from: `Mallory <${C}>`, to: B, html: true, att: true, body: "imported-html" }));
    expect(imp.status, imp.text).toBe(201);
    const impRow = s.rows(rowId(imp))[0];
    const delivered = await ingest(s.env, { messageId: "t6@x", from: `Mallory <${C}>`, to: B, subject: "quarterly plan", text: "zebra hello", html: "<p>delivered-html</p>" }, s.ctx);
    expect(delivered.messageId).not.toBe(rowId(imp));
    const mine = await s.get(`/api/messages/${encodeURIComponent(delivered.messageId)}`, B);
    expect(mine.status, mine.text).toBe(200);
    expect(mine.text).toContain("delivered-html");
    expect(mine.text).not.toContain("imported-html");
    expect(mine.json.message.attachments ?? []).toEqual([]);
    expect(mine.json.message.mailbox ?? null).toBeNull();
    expect((await s.get(`/api/messages/${encodeURIComponent(rowId(imp))}`, B)).status).toBe(404);
    const impAfter = s.rows(rowId(imp)).find((r) => r.message_id === rowId(imp))!;
    expect(impAfter.delivered_to).toBe(impRow.delivered_to);
    expect(impAfter.mailbox).toBe("archive");
  });

  it("T7 / A5: import first (importer's From, Sent), then a real delivery with the same Message-ID is an inbound row with the trust it earned", async () => {
    const s = await setup();
    const imp = await s.doImport(A, "sent", s.mime({ id: "t7@x", from: A, to: B }));
    const delivered = await ingest(s.env, { messageId: "t7@x", from: A, to: B, subject: "quarterly plan", text: "zebra hello" }, s.ctx);
    const row = s.rows(delivered.messageId).find((r) => r.message_id === delivered.messageId)!;
    expect(delivered.messageId).not.toBe(rowId(imp));
    expect(row.direction).toBe("inbound");
    expect(row.trusted).toBe(0);
    expect(row.imported_by).toBeNull();
    expect((await s.get(`/api/messages/${encodeURIComponent(delivered.messageId)}`, B)).status).toBe(200);
  });

  it("A5: real delivery first, then an import: each local recipient sees the message only if it reached them", async () => {
    const s = await setup();
    const delivered = await ingest(s.env, { messageId: "ord2@x", from: C, to: B, subject: "quarterly plan", text: "zebra hello" }, s.ctx);
    const imp = await s.doImport(A, "archive", s.mime({ id: "ord2@x", from: C, to: B }));
    expect((await s.get(`/api/messages/${encodeURIComponent(delivered.messageId)}`, B)).status).toBe(200);
    expect((await s.get(`/api/messages/${encodeURIComponent(delivered.messageId)}`, A)).json.message?.messageId).toBe(rowId(imp));
    expect((await s.get(`/api/messages/${encodeURIComponent(rowId(imp))}`, A)).status).toBe(200);
    expect((await s.get(`/api/messages/${encodeURIComponent(rowId(imp))}`, B)).status).toBe(404);
  });

  it("T8 / A6: a Sent import that reuses another user's Message-ID never becomes the thread parent of a reply to that user", async () => {
    const control = await setup();
    const m0 = await ingest(control.env, { messageId: "t8@x", from: D, to: B, subject: "quarterly plan", text: "zebra hello" }, control.ctx);
    const reply0 = await ingest(control.env, { messageId: "t8r@x", from: D, to: B, subject: "Re: quarterly plan", text: "reply", inReplyTo: "<t8@x>" }, control.ctx);
    expect(reply0.threadId).toBe(m0.threadId);

    const s = await setup();
    const m = await ingest(s.env, { messageId: "t8@x", from: D, to: B, subject: "quarterly plan", text: "zebra hello" }, s.ctx);
    const imp = await s.doImport(A, "sent", s.mime({ id: "t8@x", from: A, to: C, subject: "other thing", body: "other content" }));
    expect(imp.status, imp.text).toBe(201);
    const reply = await ingest(s.env, { messageId: "t8r@x", from: D, to: B, subject: "Re: quarterly plan", text: "reply", inReplyTo: "<t8@x>" }, s.ctx);
    expect(reply.threadId).toBe(m.threadId);
    expect(reply.threadId).not.toBe(tidOf(imp));
  });

  it("T9: an import replying to a message only another user can read does not take that thread", async () => {
    const s = await setup();
    const m = await ingest(s.env, { messageId: "t9@x", from: D, to: B, subject: "quarterly plan", text: "zebra hello" }, s.ctx);
    const imp = await s.doImport(A, "archive", s.mime({ id: "t9i@x", from: D, to: A, irt: "t9@x" }));
    expect(imp.status, imp.text).toBe(201);
    expect(tidOf(imp)).not.toBe(m.threadId);
  });

  it("T10 / A7: the same import twice is a no-op: one row, same id", async () => {
    const s = await setup();
    const raw = s.mime({ id: "t10@x", from: A, to: B });
    const one = await s.doImport(A, "sent", raw);
    const two = await s.doImport(A, "sent", raw);
    expect(one.status).toBe(201);
    expect(two.status).toBe(200);
    expect(two.json.stored).toBe(false);
    expect(rowId(two)).toBe(rowId(one));
    expect(s.raw.prepare("SELECT count(*) AS n FROM messages").get()).toEqual({ n: 1 });
  });

  it("T11: two users importing the same raw message each read only their own row", async () => {
    const s = await setup();
    const raw = s.mime({ id: "t11@x", from: C, to: A, subject: "newsletter" });
    const a = await s.doImport(A, "archive", raw);
    const b = await s.doImport(B, "archive", raw);
    const c = await s.doImport(D, "archive", raw);
    expect(new Set([rowId(a), rowId(b), rowId(c)]).size).toBe(3);
    for (const [who, mine, others] of [[A, rowId(a), [rowId(b), rowId(c)]], [B, rowId(b), [rowId(a), rowId(c)]], [D, rowId(c), [rowId(a), rowId(b)]]] as const) {
      expect((await s.get(`/api/messages/${encodeURIComponent(mine)}`, who)).status).toBe(200);
      for (const o of others) expect((await s.get(`/api/messages/${encodeURIComponent(o)}`, who)).status).toBe(404);
    }
  });

  it("T12: a send through Postern to a local address still reaches that recipient, unread", async () => {
    const s = await setup();
    const sent = await s.call("/api/send", {
      method: "POST",
      headers: { authorization: `Bearer ${SEND_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ to: B, subject: "quarterly plan", text: "zebra hello" }),
    });
    expect(sent.status, sent.text).toBe(200);
    const id = sent.json.messageId as string;
    const mine = await s.get(`/api/messages/${encodeURIComponent(id)}`, B);
    expect(mine.status).toBe(200);
    expect(s.seenFor(id).map((r) => r.recipient)).toContain(B);
  });

  it("T12: one SMTP delivery to two local recipients is still one row that both read (#178)", async () => {
    const s = await setup();
    const first = await ingest(s.env, { messageId: "t12m@x", from: D, to: B, subject: "quarterly plan", text: "zebra hello" }, s.ctx);
    const second = await ingest(s.env, { messageId: "t12m@x", from: D, to: C, subject: "quarterly plan", text: "zebra hello" }, s.ctx);
    expect(second.messageId).toBe(first.messageId);
    expect((await s.get(`/api/messages/${encodeURIComponent(first.messageId)}`, B)).status).toBe(200);
    expect((await s.get(`/api/messages/${encodeURIComponent(first.messageId)}`, C)).status).toBe(200);
  });

  it("T12 / A8: the strict From rule still refuses a Sent import (400 and 403)", async () => {
    const s = await setup();
    expect((await s.doImport(A, "sent", s.mime({ id: "r1@x", from: `${A}, ${B}` }))).status).toBe(400);
    expect((await s.doImport(A, "sent", s.mime({ id: "r2@x", from: B }))).status).toBe(403);
  });
});

const HERE = dirname(fileURLToPath(import.meta.url));

describe("an import never takes the header Message-ID (postern#1001)", () => {
  for (const [label, folder, from] of [["archive, same content", "archive", D], ["sent, own From", "sent", A]] as const) {
    it(`import first (${label}), then the real delivery, then a reply: the reply joins the recipient's message`, async () => {
      const s = await setup();
      const imp = await s.doImport(A, folder, s.mime({ id: "r1@x", from, to: B }));
      expect(imp.status, imp.text).toBe(201);
      expect(rowId(imp)).not.toBe("r1@x");
      expect(s.rows(rowId(imp))[0]!.claimed_id).toBe("r1@x");
      const m = await ingest(s.env, { messageId: "r1@x", from: D, to: B, subject: "quarterly plan", text: "zebra hello" }, s.ctx);
      expect(m.messageId).toBe("r1@x");
      const reply = await ingest(s.env, { messageId: "r1r@x", from: D, to: B, subject: "Re: quarterly plan", text: "reply", inReplyTo: "<r1@x>" }, s.ctx);
      expect(reply.threadId).toBe(m.threadId);
    });
  }

  it("control, no import: the delivery, then a reply, joins the recipient's thread", async () => {
    const s = await setup();
    const m = await ingest(s.env, { messageId: "r1c@x", from: D, to: B, subject: "quarterly plan", text: "zebra hello" }, s.ctx);
    const reply = await ingest(s.env, { messageId: "r1cr@x", from: D, to: B, subject: "Re: quarterly plan", text: "reply", inReplyTo: "<r1c@x>" }, s.ctx);
    expect(reply.threadId).toBe(m.threadId);
  });

  it("two imports first, then the real delivery: the delivery is stored and the recipient reads it", async () => {
    const t = await setup();
    await t.doImport(A, "archive", t.mime({ id: "r2@x", from: D, to: A, subject: "x", body: "y" }));
    const twin = await ingest(t.env, { messageId: "r2@x", from: D, to: B, subject: "quarterly plan", text: "zebra hello" }, t.ctx);
    const s = await setup();
    const one = await s.doImport(A, "archive", s.mime({ id: "r2@x", from: D, to: A, subject: "x", body: "y" }));
    const two = await s.doImport(A, "archive", s.mime({ id: twin.messageId, from: D, to: A, subject: "x2", body: "y2" }));
    expect(one.status, one.text).toBe(201);
    expect(two.status, two.text).toBe(201);
    const stored = await ingest(s.env, { messageId: "r2@x", from: D, to: B, subject: "quarterly plan", text: "zebra hello" }, s.ctx);
    expect(stored.stored).toBe(true);
    expect((await s.get(`/api/messages/${encodeURIComponent(stored.messageId)}`, B)).status).toBe(200);
  });

  it("an imported two-message conversation still threads for its importer, and for nobody else", async () => {
    const s = await setup();
    const first = await s.doImport(A, "archive", s.mime({ id: "c1@x", from: D, to: A, subject: "plan", body: "zebra one" }));
    const second = await s.doImport(A, "archive", s.mime({ id: "c2@x", from: A, to: D, subject: "Re: plan", body: "zebra two", irt: "c1@x" }));
    expect(tidOf(second)).toBe(tidOf(first));
    const thread = await s.get(`/api/threads/${encodeURIComponent(tidOf(first))}`, A);
    expect((thread.json.messages ?? []).length).toBe(2);
    expect((await s.get(`/api/threads/${encodeURIComponent(tidOf(first))}`, B)).json.messages ?? []).toEqual([]);
  });

  it("the door finds an import by its header id for its importer only; a repeat import is 200 with the same id", async () => {
    const s = await setup();
    const raw = s.mime({ id: "d1@x", from: D, to: A, subject: "plan", body: "zebra one" });
    const one = await s.doImport(A, "archive", raw);
    expect(one.status, one.text).toBe(201);
    const found = await s.get(`/api/messages/${encodeURIComponent("d1@x")}`, A);
    expect(found.status, found.text).toBe(200);
    expect(found.json.message.messageId).toBe(rowId(one));
    expect((await s.get(`/api/messages/${encodeURIComponent("d1@x")}`, B)).status).toBe(404);
    const two = await s.doImport(A, "archive", raw);
    expect(two.status).toBe(200);
    expect(rowId(two)).toBe(rowId(one));
    expect(s.raw.prepare("SELECT count(*) AS n FROM messages").get()).toEqual({ n: 1 });
  });

  it("a delivery to a role address that meets an identical import never adds the role owner to the import", async () => {
    const s = await setup({ FILE_ALSO_UNDER: `abuse@skyphusion.org=${B}` });
    const imp = await s.doImport(A, "archive", s.mime({ id: "m1@x", from: D, to: A, subject: "quarterly plan", body: "zebra hello" }));
    expect(imp.status, imp.text).toBe(201);
    const before = s.rows(rowId(imp)).find((r) => r.message_id === rowId(imp))!.delivered_to;
    const d = await ingest(s.env, { messageId: rowId(imp), from: D, to: "abuse@skyphusion.org", subject: "quarterly plan", text: "zebra hello" }, s.ctx);
    expect(d.messageId).not.toBe(rowId(imp));
    const after = s.rows(rowId(imp)).find((r) => r.message_id === rowId(imp))!.delivered_to;
    expect(after).toBe(before);
    expect((await s.get(`/api/messages/${encodeURIComponent(rowId(imp))}`, B)).status).toBe(404);
  });

  it("an imported Sent copy seeds no unread mark for any recipient", async () => {
    const s = await setup({ ALLOWED_FROM_DOMAIN: "skyphusion.org" });
    const put = await store.put(s.env, {
      messageId: "seed@x", direction: "outbound", from: A, to: B, subject: "plan", date: "Sat, 18 Jul 2026 00:00:00 +0000",
      bodyText: "zebra hello", auth: { spf: "none", dkim: "none", dmarc: "none" }, trusted: true,
      deliveredTo: [A, B], importedBy: A,
    }, s.ctx);
    expect(put.stored).toBe(true);
    expect(s.seenFor(put.messageId)).toEqual([]);
  });
});

describe("migration 0027 matches schema.sql", () => {
  const SCHEMA = readFileSync(join(HERE, "schema.sql"), "utf8");
  const MIGRATION = readFileSync(join(HERE, "migrations", "0027_imported_by.sql"), "utf8");
  // The schema before 0027: the same file without the imported_by column and its index.
  const BEFORE = SCHEMA.replace(/,\n(?:\s*--[^\n]*\n)*\s*imported_by\s+TEXT\n\);/, "\n);").replace(/^CREATE INDEX IF NOT EXISTS idx_imported_by[^\n]*\n/m, "");
  const shape = (db: DatabaseSync) => [
    db.prepare("PRAGMA table_info(messages)").all(),
    db.prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name = 'messages' AND type = 'index' ORDER BY name").all(),
  ];
  it("the pre-0027 schema differs, so this comparison can fail", () => {
    expect(BEFORE).not.toBe(SCHEMA);
    const before = new DatabaseSync(":memory:");
    before.exec(BEFORE);
    const sch = new DatabaseSync(":memory:");
    sch.exec(SCHEMA);
    expect(shape(before)).not.toEqual(shape(sch));
  });
  it("applied to the pre-0027 schema yields the column and index schema.sql declares", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(BEFORE);
    db.exec(MIGRATION);
    const sch = new DatabaseSync(":memory:");
    sch.exec(SCHEMA);
    expect(shape(db)).toEqual(shape(sch));
  });
});
