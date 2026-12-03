// A recipient's view of a sent copy, part three: the to= rule on the score-ranked modes, and
// the size of the view served. Fake env (it carries the fake Vectorize), through store.search,
// store.list and store.get with the reader scope the API edge passes.

import { describe, it, expect } from "vitest";
import * as store from "./src/store";
import { projectRfc822Size } from "./src/rfc822Project";
import { makeFakeEnv } from "./fakes";

const A = "alice@skyphusion.org"; // sender
const TO = "bob@skyphusion.org";
const CC = "carol@skyphusion.org";
const BCC = "dave@skyphusion.org";
const MID = "sent1@skyphusion.org";
const BODY = "widget plan for the quarter";

async function seed() {
  const e = makeFakeEnv({ VECTORIZE_FOR: "" });
  await store.put(
    e.env,
    {
      messageId: MID,
      direction: "outbound",
      from: A,
      to: TO,
      cc: CC,
      bcc: BCC,
      deliveredTo: [TO, CC, BCC],
      subject: "widget plan",
      date: "2026-07-01T00:00:00.000Z",
      bodyText: BODY,
      auth: { spf: "none", dkim: "none", dmarc: "none" },
      trusted: true,
      vectorize: true,
    } as unknown as Parameters<typeof store.put>[1],
    e.ctx,
  );
  await e.settle();
  return e;
}

const ids = (p: { items: { message: { messageId: string } }[] }) => p.items.map((h) => h.message.messageId);

describe("to= on the score-ranked modes follows the same Bcc rule as fts and substr", () => {
  for (const mode of ["semantic", "hybrid"] as const) {
    it(`${mode}: CONTROL, the sender and the Bcc recipient themselves get the row with to=<the Bcc address>`, async () => {
      const { env } = await seed();
      for (const viewer of [A, BCC]) {
        const r = await store.search(env, { q: "widget", mode, to: BCC, bccViewer: viewer });
        expect(ids(r), `${mode} ${viewer}`).toContain(MID);
      }
      const estate = await store.search(env, { q: "widget", mode, to: BCC });
      expect(ids(estate), `${mode} estate`).toContain(MID);
    });
    for (const viewer of [TO, CC]) {
      it(`${mode}: ${viewer} gets no row with to=<a Bcc address>`, async () => {
        const { env } = await seed();
        const r = await store.search(env, { q: "widget", mode, to: BCC, bccViewer: viewer });
        expect(ids(r), `${mode} ${viewer}`).not.toContain(MID);
        // and a To address still finds it, so the guard is not just emptying the result
        const ok = await store.search(env, { q: "widget", mode, to: CC, bccViewer: viewer });
        expect(ids(ok), `${mode} ${viewer} to=cc`).toContain(MID);
      });
    }
  }
});

describe("projectedSize is the size of the view served", () => {
  const input = {
    messageId: MID, from: A, to: TO, subject: "widget plan", date: "2026-07-01T00:00:00.000Z",
    cc: CC, bodyText: BODY, attachments: [],
  };
  it("a non-sender sees the size without the Bcc line, the sender and an estate reader the stored size", async () => {
    const { env } = await seed();
    const withBcc = await projectRfc822Size({ ...input, bcc: BCC });
    const without = await projectRfc822Size({ ...input, bcc: null });
    expect(withBcc).toBeGreaterThan(without);
    const sizes = async (viewer: string | undefined) => {
      const q = viewer === undefined ? {} : { bccViewer: viewer };
      const list = await store.list(env, { ...q, limit: 10 } as never);
      const search = await store.search(env, { q: "widget", mode: "fts", ...q });
      const got = viewer === undefined ? await store.getUnscoped(env, MID) : await store.get(env, MID, [viewer]);
      return {
        list: list.items.find((m) => m.messageId === MID)?.projectedSize,
        search: search.items.find((h) => h.message.messageId === MID)?.message.projectedSize,
        get: got?.projectedSize,
      };
    };
    expect(await sizes(A)).toEqual({ list: withBcc, search: withBcc, get: withBcc });
    expect(await sizes(undefined)).toEqual({ list: withBcc, search: withBcc, get: withBcc });
    for (const viewer of [TO, CC, BCC]) {
      expect(await sizes(viewer), viewer).toEqual({ list: without, search: without, get: without });
    }
  });
});
