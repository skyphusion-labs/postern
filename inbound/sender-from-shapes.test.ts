// postern#996 follow-up: the sender comparison and the Sent import agree on what a From
// header's address is. The SQL form (fromAddrSql) and the JS form (bareFromLower) are one
// rule run on the same inputs; a value the rule cannot read as exactly one mailbox matches
// nobody; and the Sent import accepts only a From whose single parsed address is the caller's.

import { describe, it, expect } from "vitest";
import * as store from "./src/store";
import { handleApi } from "./src/api";
import { realEnv } from "./realdb";
import { makeFakeEnv } from "./fakes";

const ME = "alice@example.com";
const ALICE_LOCAL = "alice@skyphusion.org";
const NUL = String.fromCharCode(0);

describe("one rule in SQL and JS", () => {
  const inputs = [
    "alice@example.com",
    "Alice <alice@example.com>",
    "ALICE@Example.COM",
    "  alice@example.com  ",
    "\talice@example.com\n",
    " alice@example.com ",
    "Alice < alice@example.com >",
    "Alice <\talice@example.com >",
    '"A, B" <alice@example.com>',
    "<alice@example.com>",
    "<alice@example.com><mallory@example.com>",
    "Alice <alice@example.com> <mallory@example.com>",
    "alice@example.com (x <mallory@example.com>)",
    "<alice@example.com>" + NUL + "<mallory@example.com>",
    "alice@example.com" + NUL,
    "Alice >alice@example.com<",
    "",
    "no address at all",
  ];
  it("agrees on every input", () => {
    const { raw } = realEnv();
    const rows = inputs.map((v) => {
      const sql = (raw.prepare(`SELECT ${store.fromAddrSql("t.v")} AS a FROM (SELECT ? AS v) t`).get(v) as { a: string }).a;
      return { v: JSON.stringify(v), sql, js: store.bareFromLower(v) };
    });
    for (const r of rows) expect(r.sql, r.v).toBe(r.js);
    // and the rule is not the identity function: a display name and a NUL case both change the answer
    const by = (v: string) => rows.find((r) => r.v === JSON.stringify(v))!;
    expect(by("Alice <alice@example.com>").js).toBe(ME);
    expect(by(" alice@example.com ").js).toBe(ME);
    expect(by("<alice@example.com>" + NUL + "<mallory@example.com>").js).toBe("");
    expect(by("<alice@example.com><mallory@example.com>").js).toBe("");
  });
});

describe("a stored From that is not exactly one mailbox is nobody's Sent copy", () => {
  it("a NUL-split or two-bracket From does not reach the first address's owner", async () => {
    const { env, ctx } = realEnv();
    const put = (id: string, from: string) =>
      store.put(
        env,
        {
          messageId: id, direction: "outbound", from, to: "bob@example.com", deliveredTo: ["bob@example.com"],
          subject: "s", date: "2026-07-01T00:00:00.000Z", bodyText: "b",
          auth: { spf: "none", dkim: "none", dmarc: "none" }, trusted: true, vectorize: false,
        } as unknown as Parameters<typeof store.put>[1],
        ctx,
      );
    await put("ok@example.com", "Alice <alice@example.com>");
    await put("nul@example.com", "<alice@example.com>" + NUL + "<mallory@example.com>");
    await put("two@example.com", "<alice@example.com><mallory@example.com>");
    expect((await store.get(env, "ok@example.com", [ME]))?.messageId).toBe("ok@example.com");
    for (const id of ["nul@example.com", "two@example.com"]) {
      expect(await store.get(env, id, [ME]), id).toBeNull();
    }
    const list = await store.list(env, { viewer: ME } as never);
    expect(list.items.map((m) => m.messageId).sort()).toEqual(["ok@example.com"]);
  });
});

describe("the Sent import accepts only the caller's own From", () => {
  const MAL = "mallory@skyphusion.org";
  async function importAs(identity: string, from: string, folder = "sent") {
    const { env, ctx, rows } = makeFakeEnv({ POSTERN_API_TOKEN: "both-token", POSTERN_API_TOKEN_IMAP: "imap-token" });
    const mime = [
      `From: ${from}`, "To: Friend <friend@example.com>", "Subject: s", "Message-ID: <imp1@skyphusion.org>",
      "Date: Sat, 18 Jul 2026 00:00:00 +0000", "Content-Type: text/plain; charset=utf-8", "", "body", "",
    ].join("\r\n");
    const res = await handleApi(
      new Request("https://postern.example/api/imap/import", {
        method: "POST",
        headers: { authorization: "Bearer imap-token", "content-type": "application/json" },
        body: JSON.stringify({ identity, folder, rawMime: btoa(mime) }),
      }),
      env,
      ctx,
    );
    return { status: res.status, stored: rows.some((r) => (r.claimed_id ?? r.message_id) === "imp1@skyphusion.org") };
  }
  it("CONTROL: the caller's own From is accepted, bare or with a display name or quoted name", async () => {
    for (const from of [MAL, "Mallory <mallory@skyphusion.org>", '"Mallory, M." <MALLORY@skyphusion.org>']) {
      const r = await importAs(MAL, from);
      expect(r, from).toEqual({ status: 201, stored: true });
    }
  });
  const shapes: [string, string][] = [
    ["a comment wrapped around a second address", "alice@skyphusion.org (c <mallory@skyphusion.org>)"],
    ["a quoted string holding the caller's address", '"mallory@skyphusion.org" <alice@skyphusion.org>'],
    ["two addresses", "alice@skyphusion.org, mallory@skyphusion.org"],
    ["a group", "Team: alice@skyphusion.org, mallory@skyphusion.org;"],
    ["two bracket pairs", "<alice@skyphusion.org><mallory@skyphusion.org>"],
  ];
  for (const [label, from] of shapes) {
    it(`refuses ${label}`, async () => {
      const r = await importAs(MAL, from);
      expect(r.stored, from).toBe(false);
      expect(r.status, from).toBeGreaterThanOrEqual(400);
      expect(r.status, from).toBeLessThan(500);
    });
  }
  it("refuses a control character in From with 400", async () => {
    const r = await importAs(MAL, "<alice@skyphusion.org>" + NUL + "<mallory@skyphusion.org>");
    expect(r).toEqual({ status: 400, stored: false });
  });
  it("a single well-formed address that is not the caller's stays refused", async () => {
    const r = await importAs(MAL, "Alice <alice@skyphusion.org>");
    expect(r.stored).toBe(false);
    expect(r.status).toBe(403);
  });
});
