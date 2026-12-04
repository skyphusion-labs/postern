// #963 (a), the second decision row: mode=semantic adds keyword hits for mail the vector
// index has not processed yet (describe().processedUpToDatetime vs the ledger's upserted_ms).
// M16 of the pn1203d threat model: the added hits go through the SAME viewer scope as the
// vector hits (two-member test), and a member never sees the index's processing point.
// Real sqlite store; Vectorize is an in-memory fake whose processing point the test moves.
import { describe, it, expect } from "vitest";
import * as store from "./src/store";
import { realEnv, AUTH } from "./realdb";

const ALICE = "alice@skyphusion.org";
const BOB = "bob@skyphusion.org";
const DIM = 32;
function embed(text: string): number[] {
  const v = new Array(DIM).fill(0);
  for (const w of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let h = 2166136261;
    for (const ch of w) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    v[h % DIM] += 1;
  }
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}
const cos = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

function fakeVectorize() {
  const stored = new Map<string, { id: string; values: number[]; metadata: any; mutation: number }>();
  let next = 0;
  let processed = { mutation: 0, at: 1 };
  let describes = 0;
  const api = {
    async upsert(vs: Array<{ id: string; values: number[]; metadata: any }>) {
      next += 1;
      for (const v of vs) stored.set(v.id, { ...v, mutation: next });
      return { mutationId: `00000000-0000-4000-8000-${String(next).padStart(12, "0")}` };
    },
    async query(q: number[], opts: { topK: number }) {
      const matches = [...stored.values()]
        .filter((v) => v.mutation <= processed.mutation)
        .map((v) => ({ id: v.id, score: cos(q, v.values), metadata: v.metadata }))
        .sort((a, b) => b.score - a.score)
        .slice(0, opts.topK);
      return { matches };
    },
    async deleteByIds() { return {}; },
    async describe() {
      describes += 1;
      return { vectorCount: stored.size, dimensions: DIM, processedUpToDatetime: processed.at, processedUpToMutation: `00000000-0000-4000-8000-${String(processed.mutation).padStart(12, "0")}` };
    },
    async getByIds(ids: string[]) { return ids.filter((id) => stored.has(id)).map((id) => stored.get(id)!); },
  };
  return {
    api,
    describes: () => describes,
    processAll() { processed = { mutation: next, at: Date.now() + 1 }; },
    processNone() { processed = { mutation: 0, at: 1 }; },
    // The vectors are queryable but the processing point is still old: such mail is BOTH a
    // vector hit and a fresh-keyword candidate (the dedupe case).
    processVectorsOnly() { processed = { mutation: next, at: 1 }; },
  };
}

async function setup() {
  const v = fakeVectorize();
  const AI = { async run(_m: string, i: { text: string[] }) { return { data: i.text.map(embed) }; } };
  const r = realEnv({ AI, VECTORIZE: v.api });
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as unknown as ExecutionContext;
  const put = async (id: string, to: string, subject: string, body: string) => {
    await store.put(r.env, { messageId: id, direction: "inbound", from: "sender@x.example", to, subject, date: new Date().toISOString(), bodyText: body, auth: AUTH, trusted: false, deliveredTo: [to], vectorize: true }, ctx);
    await Promise.all(pending.splice(0));
  };
  const find = (viewer: string, q = "zebra migration") => store.search(r.env, { q, mode: "semantic", viewer, limit: 10 });
  return { ...r, v, put, find };
}

const ids = (p: { items: Array<{ message: { messageId: string } }> }) => p.items.map((h) => h.message.messageId).sort();

describe("semantic search adds keyword hits for mail the index has not processed (#963 a)", () => {
  it("THE CASE: unprocessed mail is found, flagged indexPending, with no score", async () => {
    const s = await setup();
    await s.put("a1@x", ALICE, "Zebra migration plan", "the zebra migration plan is ready");
    s.v.processNone();
    const p = await s.find(ALICE);
    expect(ids(p)).toEqual(["a1@x"]);
    expect(p.items[0].indexPending).toBe(true);
    expect(p.items[0].score).toBeUndefined();
  });

  it("once the index has processed it, the hit is the semantic one: scored, not flagged, not duplicated", async () => {
    const s = await setup();
    await s.put("a1@x", ALICE, "Zebra migration plan", "the zebra migration plan is ready");
    s.v.processAll();
    const p = await s.find(ALICE);
    expect(ids(p)).toEqual(["a1@x"]);
    expect(p.items[0].indexPending).toBeUndefined();
    expect(typeof p.items[0].score).toBe("number");
  });

  it("M16, TWO MEMBERS: the added hits obey the viewer scope; neither sees the other's unprocessed mail", async () => {
    const s = await setup();
    await s.put("a1@x", ALICE, "Zebra migration plan", "the zebra migration plan is ready");
    await s.put("b1@x", BOB, "Zebra migration budget", "the zebra migration budget is private");
    s.v.processNone();
    const a = await s.find(ALICE);
    const b = await s.find(BOB);
    expect(ids(a)).toEqual(["a1@x"]);
    expect(ids(b)).toEqual(["b1@x"]);
    expect(JSON.stringify(a)).not.toContain("b1@x");
    expect(JSON.stringify(b)).not.toContain("a1@x");
    // CONTROL: the estate read (no viewer) sees both, so the scope above is what hid them.
    expect(ids(await store.search(s.env, { q: "zebra migration", mode: "semantic", limit: 10 }))).toEqual(["a1@x", "b1@x"]);
  });

  it("M16: a member with no unprocessed mail of their own learns nothing about the index or others' mail", async () => {
    const s = await setup();
    await s.put("b1@x", BOB, "Zebra migration budget", "the zebra migration budget is private");
    s.v.processNone();
    const a = await s.find(ALICE);
    expect(a.items).toEqual([]);
    // No flag, no timestamp, no processing point anywhere in the answer.
    expect(Object.keys(a).sort()).toEqual(Object.keys(await s.find(ALICE, "nothing matches this at all")).sort());
    expect(JSON.stringify(a)).not.toMatch(/processed|indexPending|\d{12,}/);
  });

  it("M16: the page never carries the processing point, even when it adds hits", async () => {
    const s = await setup();
    await s.put("a1@x", ALICE, "Zebra migration plan", "the zebra migration plan is ready");
    s.v.processNone();
    const p = await s.find(ALICE);
    expect(JSON.stringify(p)).not.toMatch(/processedUpTo|processedUpToMs|upserted/);
    expect(typeof p.items[0].indexPending).toBe("boolean");
    // The EXACT key set of the page and of each hit: any added field (a processing point under
    // any name) fails here, which a name list or a digit regex cannot promise.
    expect(Object.keys(p).sort()).toEqual(["complete", "cursor", "items"]);
    expect(Object.keys(p.items[0]).sort()).toEqual(["indexPending", "message"]);
    expect(JSON.stringify(p)).not.toMatch(/\d{12,}/);
  });

  it("the other scope filters apply too: a mailbox the caller did not ask for is not added", async () => {
    const s = await setup();
    await s.put("a1@x", ALICE, "Zebra migration plan", "the zebra migration plan is ready");
    s.v.processNone();
    const p = await store.search(s.env, { q: "zebra migration", mode: "semantic", viewer: ALICE, mailbox: "trash", limit: 10 });
    expect(p.items).toEqual([]);
  });

  it("describe() is cached: three searches make one call", async () => {
    const s = await setup();
    await s.put("a1@x", ALICE, "Zebra migration plan", "the zebra migration plan is ready");
    s.v.processNone();
    const before = s.v.describes();
    await s.find(ALICE);
    await s.find(ALICE);
    await s.find(BOB);
    expect(s.v.describes() - before).toBe(1);
  });

  it("limit still bounds the answer, and a truncation is stated", async () => {
    const s = await setup();
    for (let i = 0; i < 6; i++) await s.put(`a${i}@x`, ALICE, "Zebra migration plan", `the zebra migration plan number ${i}`);
    s.v.processNone();
    const p = await store.search(s.env, { q: "zebra migration", mode: "semantic", viewer: ALICE, limit: 4 });
    expect(p.items.length).toBeLessThanOrEqual(4);
    expect(p.complete).toBe(false);
    expect(p.degraded).toMatch(/not processed/);
  });

  it("default mode (fts) is unchanged: no flag, no describe() call", async () => {
    const s = await setup();
    await s.put("a1@x", ALICE, "Zebra migration plan", "the zebra migration plan is ready");
    s.v.processNone();
    const before = s.v.describes();
    const p = await store.search(s.env, { q: "zebra migration", viewer: ALICE, limit: 10 });
    expect(ids(p)).toEqual(["a1@x"]);
    expect(p.items[0].indexPending).toBeUndefined();
    expect(s.v.describes()).toBe(before);
  });

  it("a binding with no processing point (legacy) adds nothing", async () => {
    const s = await setup();
    (s.v.api as any).describe = async () => ({ vectorsCount: 1 });
    await s.put("a1@x", ALICE, "Zebra migration plan", "the zebra migration plan is ready");
    s.v.processNone();
    expect((await s.find(ALICE)).items).toEqual([]);
  });

  // ernst REV-PN1203D-1033 #1: the cap counts only rows the CALLER may see.
  const many = async (s: Awaited<ReturnType<typeof setup>>, n: number) => {
    for (let i = 0; i < n; i++) await s.put(`bob${i}@x`, BOB, "Zebra migration budget", `the zebra migration budget line ${i}`);
  };
  it("the cap oracle: Alice with no match reads the same complete whether Bob has 50 or 51 fresh matches", async () => {
    const at50 = await setup();
    await many(at50, 50);
    at50.v.processNone();
    const a50 = await at50.find(ALICE);
    const at51 = await setup();
    await many(at51, 51);
    at51.v.processNone();
    const a51 = await at51.find(ALICE);
    expect([a50.items.length, a50.complete]).toEqual([0, true]);
    expect([a51.items.length, a51.complete]).toEqual([0, true]);
    expect(a51).toEqual(a50);
  });

  it("Alice's own fresh hit survives 50 newer fresh matches of Bob's, and the page says complete", async () => {
    const s = await setup();
    await s.put("a1@x", ALICE, "Zebra migration plan", "the zebra migration plan is ready");
    await many(s, 51);
    s.v.processNone();
    const p = await s.find(ALICE);
    expect(ids(p)).toEqual(["a1@x"]);
    expect(p.complete).toBe(true);
  });

  // ernst REV-PN1203D-1033 #3: the agent guard (#853) applies to the fresh pass.
  it("a message hidden from a guarded agent is not added, though unprocessed and matching", async () => {
    const s = await setup();
    await s.put("a1@x", ALICE, "Zebra migration plan", "the zebra migration plan is ready");
    s.v.processNone();
    const guard = { agent: "agent-x", held: [] as string[] };
    const open = await store.search(s.env, { q: "zebra migration", mode: "semantic", viewer: ALICE, limit: 10, agentGuard: guard });
    expect(ids(open)).toEqual(["a1@x"]); // CONTROL: no mark, the guard hides nothing
    const row = s.raw.prepare("SELECT message_id, thread_id FROM messages WHERE message_id = 'a1@x'").get() as { message_id: string; thread_id: string | null };
    s.raw.prepare("INSERT INTO delegation_exclusions (id, thread_id, address, created_by, created_at) VALUES ('x1', ?, ?, 'p', '2026-01-01T00:00:00.000Z')").run(row.thread_id ?? row.message_id, ALICE);
    const hidden = await store.search(s.env, { q: "zebra migration", mode: "semantic", viewer: ALICE, limit: 10, agentGuard: guard });
    expect(hidden.items).toEqual([]);
  });

  it("a failing candidate query degrades the page, it does not fail the search", async () => {
    const s = await setup();
    await s.put("a1@x", ALICE, "Zebra migration plan", "the zebra migration plan is ready");
    s.v.processNone();
    s.raw.exec("DROP INDEX IF EXISTS idx_vector_ledger_upserted; ALTER TABLE vector_ledger RENAME TO vector_ledger_gone");
    const p = await s.find(ALICE);
    expect(p.complete).toBe(false);
    expect(p.degraded).toMatch(/keyword pass/);
  });

  // The SQL half of the guard (REV2): 51 marked fresh matches must not push the cap, so the
  // guarded agent reads [] AND complete=true. With only the SQL guard removed the cap counts
  // the hidden rows (the hydrate gate still hides them) and complete turns false.
  it("51 marked fresh matches: a guarded agent reads an empty, complete page", async () => {
    const s = await setup();
    for (let i = 0; i < 51; i++) await s.put(`m${i}@x`, ALICE, "Zebra migration plan", `the zebra migration plan ${i}`);
    for (const r of s.raw.prepare("SELECT message_id, thread_id FROM messages").all() as Array<{ message_id: string; thread_id: string | null }>)
      s.raw.prepare("INSERT INTO delegation_exclusions (id, thread_id, address, created_by, created_at) VALUES (?, ?, ?, 'p', '2026-01-01T00:00:00.000Z')").run(`x-${r.message_id}`, r.thread_id ?? r.message_id, ALICE);
    s.v.processNone();
    const p = await store.search(s.env, { q: "zebra migration", mode: "semantic", viewer: ALICE, limit: 10, agentGuard: { agent: "agent-x", held: [] } });
    expect([p.items.length, p.complete]).toEqual([0, true]);
  });
});

// postern#1035 (REV2-PN1203D-1033): each clause of the fresh-mail candidate SQL, the cap on the
// caller's own rows and the dedupe, pinned ONE BY ONE. The inSemanticScope gate re-filters the
// hydrated rows, so a missing SQL clause is invisible in the items alone; it shows only in the
// cap. Every clause test therefore plants 51 NEWER decoys that exactly that clause excludes and
// one OLDER wanted row: with the clause the wanted row is the whole answer and the page is
// complete; without it the decoys fill the 50-row cap and push the wanted row out.
describe("fresh-mail candidate SQL: one pin per clause (postern#1035)", () => {
  const wanted = async (s: Awaited<ReturnType<typeof setup>>) => s.put("w@x", ALICE, "Zebra migration plan", "the zebra migration plan is ready");
  const decoys = async (s: Awaited<ReturnType<typeof setup>>, subject = "Zebra migration plan", body = "the zebra migration plan") => {
    for (let i = 0; i < 51; i++) await s.put(`d${i}@x`, ALICE, subject, `${body} ${i}`);
  };
  const expectWantedOnly = (p: Awaited<ReturnType<typeof store.search>>) => {
    expect(ids(p)).toEqual(["w@x"]);
    expect(p.complete).not.toBe(false);
    expect(p.items.every((h) => (h as { indexPending?: boolean }).indexPending === true)).toBe(true);
  };

  it("from: the sender filter is in the SQL", async () => {
    const s = await setup();
    await wanted(s);
    await decoys(s);
    s.raw.exec("UPDATE messages SET from_addr = 'other@x.example' WHERE message_id LIKE 'd%'");
    s.v.processNone();
    expectWantedOnly(await store.search(s.env, { q: "zebra migration", mode: "semantic", viewer: ALICE, from: "sender@x.example", limit: 10 }));
  });

  it("direction: the stored-direction filter is in the SQL", async () => {
    const s = await setup();
    await wanted(s);
    await decoys(s);
    s.raw.exec("UPDATE messages SET direction = 'outbound' WHERE message_id LIKE 'd%'");
    s.v.processNone();
    expectWantedOnly(await store.search(s.env, { q: "zebra migration", mode: "semantic", viewer: ALICE, direction: "inbound", limit: 10 }));
  });

  it("mailbox: the placement filter is in the SQL", async () => {
    const s = await setup();
    await wanted(s);
    await decoys(s);
    s.raw.exec("UPDATE messages SET mailbox = 'trash' WHERE message_id LIKE 'd%'");
    s.v.processNone();
    expectWantedOnly(await s.find(ALICE));
  });

  it("before: the date range is in the SQL", async () => {
    const s = await setup();
    await wanted(s);
    await decoys(s);
    s.raw.exec("UPDATE messages SET date = '2026-06-01T00:00:00.000Z' WHERE message_id LIKE 'd%'");
    s.raw.exec("UPDATE messages SET date = '2026-01-01T00:00:00.000Z' WHERE message_id = 'w@x'");
    s.v.processNone();
    expectWantedOnly(await store.search(s.env, { q: "zebra migration", mode: "semantic", viewer: ALICE, before: "2026-02-01T00:00:00.000Z", limit: 10 }));
  });

  it("hasAttachment: the attachment filter is in the SQL", async () => {
    const s = await setup();
    await wanted(s);
    await decoys(s);
    s.raw.exec("INSERT INTO attachments (message_id, filename, mime, size, r2_key) VALUES ('w@x', 'a.txt', 'text/plain', 1, 'k')");
    s.v.processNone();
    expectWantedOnly(await store.search(s.env, { q: "zebra migration", mode: "semantic", viewer: ALICE, hasAttachment: true, limit: 10 }));
  });

  it("seen: the seen filter is in the SQL", async () => {
    const s = await setup();
    await wanted(s);
    await decoys(s);
    s.raw.exec("UPDATE messages SET seen = 1 WHERE message_id LIKE 'd%'");
    s.v.processNone();
    expectWantedOnly(await store.search(s.env, { q: "zebra migration", mode: "semantic", viewer: ALICE, seen: false, limit: 10 }));
  });

  it("bcc: a Bcc-only address is not a recipient the caller may filter on, in the SQL", async () => {
    const s = await setup();
    await wanted(s);
    await decoys(s);
    s.raw.exec(`UPDATE messages SET to_addr = 'z@x.example', cc_addr = NULL, bcc_addr = '${ALICE}' WHERE message_id LIKE 'd%'`);
    s.v.processNone();
    expectWantedOnly(await store.search(s.env, { q: "zebra migration", mode: "semantic", viewer: ALICE, to: ALICE, bccViewer: "carol@skyphusion.org", limit: 10 }));
  });

  it("MATCH: only rows that match the query are candidates", async () => {
    const s = await setup();
    await wanted(s);
    await decoys(s, "Quarterly lunch menu", "sandwiches and soup");
    s.v.processNone();
    expectWantedOnly(await s.find(ALICE));
  });

  it("ledger: mail the index has already processed is not a candidate", async () => {
    const s = await setup();
    await decoys(s);
    s.raw.exec("UPDATE messages SET date = '2026-06-01T00:00:00.000Z' WHERE message_id LIKE 'd%'");
    s.v.processAll();
    await new Promise((r) => setTimeout(r, 10));
    await wanted(s);
    s.raw.exec("UPDATE messages SET date = '2026-01-01T00:00:00.000Z' WHERE message_id = 'w@x'");
    const p = await s.find(ALICE);
    const pending = p.items.filter((h) => (h as { indexPending?: boolean }).indexPending === true).map((h) => h.message.messageId);
    expect(pending).toEqual(["w@x"]);
  });

  it("cap: 50 of the caller's own fresh rows are all returned and the page is complete", async () => {
    const s = await setup();
    for (let i = 0; i < 50; i++) await s.put(`m${i}@x`, ALICE, "Zebra migration plan", `the zebra migration plan ${i}`);
    s.v.processNone();
    const p = await store.search(s.env, { q: "zebra migration", mode: "semantic", viewer: ALICE, limit: 200 });
    expect(p.items.length).toBe(50);
    expect(p.complete).not.toBe(false);
  });

  it("cap: a 51st own row is left off, the NEWEST 50 are kept, and the page says it is not complete", async () => {
    const s = await setup();
    for (let i = 0; i < 51; i++) await s.put(`m${i}@x`, ALICE, "Zebra migration plan", `the zebra migration plan ${i}`);
    s.v.processNone();
    const p = await store.search(s.env, { q: "zebra migration", mode: "semantic", viewer: ALICE, limit: 200 });
    expect(p.items.length).toBe(50);
    expect(ids(p)).not.toContain("m0@x");
    expect(ids(p)).toContain("m50@x");
    expect(p.complete).toBe(false);
  });

  it("dedupe: a message that is both a vector hit and a fresh candidate appears once, as the semantic hit", async () => {
    const s = await setup();
    await s.put("a1@x", ALICE, "Zebra migration plan", "the zebra migration plan is ready");
    s.v.processVectorsOnly();
    const p = await s.find(ALICE);
    expect(p.items.map((h) => h.message.messageId)).toEqual(["a1@x"]);
    expect((p.items[0] as { indexPending?: boolean }).indexPending).not.toBe(true);
  });
});
