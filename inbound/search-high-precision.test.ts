// #963 (b): `ann-miss`. Vectorize scores approximately unless a query sets `returnValues: true`
// (high-precision scoring, developers.cloudflare.com/vectorize/best-practices/query-vectors),
// and the approximate score can push a vector whose exact cosine ranks high out of the topK.
// The fake below models that: without returnValues it drops the best exact match (as production
// did for two measured golds). With returnValues it answers exactly.
import { describe, it, expect } from "vitest";
import * as store from "./src/store";
import { ingest } from "./src/ingest";
import { makeFakeEnv } from "./fakes";

const VIEWER = "conrad@skyphusion.org";
type Opts = { topK?: number; returnValues?: boolean; returnMetadata?: string };

async function world() {
  const { env, ctx, settle } = makeFakeEnv({ VECTORIZE_FOR: "" });
  for (const [id, text] of [
    ["gold@example.com", "quarterly budget forecast spreadsheet"],
    ["other1@example.com", "lunch tacos food"],
    ["other2@example.com", "holiday travel plans"],
  ]) {
    await ingest(env, { messageId: id, from: "alice@example.com", to: VIEWER, subject: "s", text, date: "2026-01-10T00:00:00.000Z" }, ctx);
  }
  await settle();
  const real = (env as any).VECTORIZE.query.bind((env as any).VECTORIZE);
  const calls: Opts[] = [];
  (env as any).VECTORIZE.query = async (vec: number[], opts: Opts) => {
    calls.push(opts);
    const res = await real(vec, opts);
    if (opts.returnValues === true) return res;
    return { matches: res.matches.filter((m: any) => m.metadata?.message_id !== "gold@example.com") };
  };
  return { env, calls };
}

describe("semantic search queries Vectorize with high-precision scoring (#963 b)", () => {
  it("finds the vector that approximate scoring drops", async () => {
    const { env } = await world();
    const res = await store.search(env, { q: "quarterly budget forecast spreadsheet", mode: "semantic", limit: 5 });
    expect(res.items.map((h) => h.message.messageId)).toContain("gold@example.com");
  });

  it("sets returnValues:true, keeps returnMetadata all, and never asks past the documented topK of 50", async () => {
    const { env, calls } = await world();
    await store.search(env, { q: "budget", mode: "semantic", limit: 5, after: "2026-01-01T00:00:00.000Z" });
    await store.search(env, { q: "budget", mode: "semantic", limit: 100 });
    expect(calls.length).toBe(2);
    for (const c of calls) {
      expect(c.returnValues).toBe(true);
      expect(c.returnMetadata).toBe("all");
      expect(c.topK).toBeLessThanOrEqual(50);
    }
  });

  it("CONTROL: the fake does drop the gold without returnValues (the instrument can go red)", async () => {
    const { env } = await world();
    const vec = (await store.embedQuery(env, "quarterly budget forecast spreadsheet"))!;
    const res = (await (env as any).VECTORIZE.query(vec, { topK: 50, returnMetadata: "all" })) as { matches: any[] };
    expect(res.matches.map((m) => m.metadata?.message_id)).not.toContain("gold@example.com");
  });
});
