// postern#996: a sender whose sent copy carries a display name in From still sees their own
// Bcc list and still passes the to= rule. The sender check on every Bcc route reads the parsed
// address, the same rule as the access check. Fake env (it carries the fake Vectorize).

import { describe, it, expect } from "vitest";
import * as store from "./src/store";
import { makeFakeEnv } from "./fakes";
import { realEnv } from "./realdb";

const A = "alice@skyphusion.org";
const TO = "bob@skyphusion.org";
const BCC = "dave@skyphusion.org";
const MID = "named@skyphusion.org";

// real = the real sqlite engine (SQL routes); otherwise the fake env with its fake Vectorize
// (the score-ranked modes).
async function seed(from: string, real = false) {
  const e = real ? { ...realEnv(), settle: async () => {} } : makeFakeEnv({ VECTORIZE_FOR: "" });
  await store.put(
    e.env,
    {
      messageId: MID, direction: "outbound", from, to: TO, bcc: BCC, deliveredTo: [TO, BCC],
      subject: "widget plan", date: "2026-07-01T00:00:00.000Z", bodyText: "widget plan",
      auth: { spf: "none", dkim: "none", dmarc: "none" }, trusted: true, vectorize: !real,
    } as unknown as Parameters<typeof store.put>[1],
    e.ctx,
  );
  await e.settle();
  return e;
}
const ids = (p: { items: { message: { messageId: string } }[] }) => p.items.map((h) => h.message.messageId);

for (const from of ["Alice Example <alice@skyphusion.org>", '"Alice, A." <ALICE@Skyphusion.org>', A]) {
  describe(`sender ${JSON.stringify(from)} sees their own Bcc`, () => {
    it("get, list and search show the Bcc list, and to=<the Bcc address> finds the copy (SQL routes)", async () => {
      const { env } = await seed(from, true);
      const got = await store.get(env, MID, [A]);
      expect(got?.bcc, "get").toBe(BCC);
      const list = await store.list(env, { bccViewer: A, limit: 10 } as never);
      expect(list.items.find((m) => m.messageId === MID)?.bcc, "list").toBe(BCC);
      const sub = await store.search(env, { q: "dave", mode: "substr", field: "text", bccViewer: A });
      expect(ids(sub), "substr on the Bcc list").toContain(MID);
      expect(sub.items[0]?.message.bcc, "search view").toBe(BCC);
      for (const mode of ["fts", "substr"] as const) {
        const r = await store.search(env, { q: "widget", mode, to: BCC, bccViewer: A });
        expect(ids(r), `to= ${mode}`).toContain(MID);
      }
      const n = await store.list(env, { to: BCC, bccViewer: A, limit: 10 } as never);
      expect(n.items.map((m) => m.messageId), "list to=").toContain(MID);
    });
    it("to=<the Bcc address> finds the copy on the score-ranked modes", async () => {
      const { env } = await seed(from);
      for (const mode of ["semantic", "hybrid"] as const) {
        const r = await store.search(env, { q: "widget", mode, to: BCC, bccViewer: A });
        expect(ids(r), `to= ${mode}`).toContain(MID);
      }
    });
    it("CONTROL: a To recipient still sees no Bcc and cannot filter on it", async () => {
      const { env } = await seed(from);
      const got = await store.get(env, MID, [TO]);
      expect(got?.bcc ?? null).toBeNull();
      for (const mode of ["fts", "semantic", "hybrid"] as const) {
        const r = await store.search(env, { q: "widget", mode, to: BCC, bccViewer: TO });
        expect(ids(r), `to= ${mode}`).not.toContain(MID);
      }
      const real = (await seed(from, true)).env;
      const sub = await store.search(real, { q: "dave", mode: "substr", field: "text", bccViewer: TO });
      expect(ids(sub)).not.toContain(MID);
      const ctl = await store.search(real, { q: "dave", mode: "substr", field: "text", bccViewer: A });
      expect(ids(ctl), "the same probe finds it for the sender").toContain(MID);
    });
  });
}
