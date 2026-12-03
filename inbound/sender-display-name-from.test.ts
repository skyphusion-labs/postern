// postern#996: a sender reads their own imported Sent copy whatever shape its From header
// has. The owner check compares the parsed address, case-insensitively; a display name or
// angle brackets are not part of the address. A different address stays out of reach.
// Real sqlite engine, through store.get and the list route.

import { describe, it, expect } from "vitest";
import * as store from "./src/store";
import { realEnv } from "./realdb";

const ME = "alice@example.com";

async function put(env: Env, ctx: ExecutionContext, id: string, from: string) {
  await store.put(
    env,
    {
      messageId: id,
      direction: "outbound",
      from,
      to: "bob@example.com",
      deliveredTo: ["bob@example.com"],
      subject: "imported sent copy",
      date: "2026-07-01T00:00:00.000Z",
      bodyText: "body",
      auth: { spf: "none", dkim: "none", dmarc: "none" },
      trusted: true,
      vectorize: false,
    } as unknown as Parameters<typeof store.put>[1],
    ctx,
  );
}

describe("a sender reads their own imported Sent copy (postern#996)", () => {
  const owned: [string, string][] = [
    ["a display name", "Alice Example <alice@example.com>"],
    ["a quoted display name, mixed case", '"Alice, A." <Alice@Example.COM>'],
    ["a bare address", "alice@example.com"],
    ["a bare address, mixed case", "Alice@Example.com"],
  ];
  for (const [label, from] of owned) {
    it(`gets the copy when From is ${label}`, async () => {
      const { env, ctx } = realEnv();
      await put(env, ctx, "m1@example.com", from);
      const got = await store.get(env, "m1@example.com", [ME]);
      expect(got?.messageId, from).toBe("m1@example.com");
      const list = await store.list(env, { viewer: ME } as never);
      expect(list.items.map((m) => m.messageId), `list ${from}`).toContain("m1@example.com");
    });
  }

  it("a different address is still 404, in either From shape", async () => {
    const { env, ctx } = realEnv();
    await put(env, ctx, "d1@example.com", "Mallory <mallory@example.com>");
    await put(env, ctx, "d2@example.com", "mallory@example.com");
    // a display name that CONTAINS the viewer's address is not the sender's address
    await put(env, ctx, "d3@example.com", "alice@example.com <mallory@example.com>");
    for (const id of ["d1@example.com", "d2@example.com", "d3@example.com"]) {
      expect(await store.get(env, id, [ME]), id).toBeNull();
    }
  });
});
