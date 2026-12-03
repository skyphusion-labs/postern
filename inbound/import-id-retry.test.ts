// postern#1005: an import whose derived id is already held by a row of another origin is
// re-derived with a counter, instead of being refused for good. Real sqlite engine,
// through the real handleApi, same harness shape as import-private.test.ts.

import { describe, it, expect } from "vitest";
import { handleApi } from "./src/api";
import { realEnv } from "./realdb";

const ORIGIN = "https://postern.example";
const IMAP_TOKEN = "imap-token";
const A = "alice@skyphusion.org";
const B = "bob@skyphusion.org";

type Json = Record<string, any>;

function setup() {
  const r = realEnv({
    WEBMAIL_AUTH_BACKEND: "native",
    DEFAULT_FROM: "agent@skyphusion.org",
    POSTERN_API_TOKEN_IMAP: IMAP_TOKEN,
  });
  const mime = (id: string) =>
    [`From: ${A}`, `To: ${B}`, "Subject: quarterly plan", `Message-ID: <${id}>`, "Date: Sat, 18 Jul 2026 00:00:00 +0000",
      "Content-Type: text/plain; charset=utf-8", "", "zebra hello"].join("\r\n");
  const doImport = async (importer: string, rawMime: string) => {
    const res = await handleApi(
      new Request(ORIGIN + "/api/imap/import", {
        method: "POST",
        headers: { authorization: `Bearer ${IMAP_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ identity: importer, folder: "sent", rawMime: btoa(rawMime) }),
      }),
      r.env,
      r.ctx,
    );
    const text = await res.text();
    return { status: res.status, text, json: (text ? JSON.parse(text) : {}) as Json };
  };
  return { ...r, mime, doImport };
}

describe("an import whose derived id is held by another row (postern#1005)", () => {
  it("is stored under a re-derived id (201), and a repeat is a no-op on that same id (200)", async () => {
    const s = setup();
    // First import stores a row under the derived id D0.
    const first = await s.doImport(A, s.mime("held@x"));
    expect(first.status, first.text).toBe(201);
    const d0 = first.json.messageId as string;
    // Make D0 held by a row of ANOTHER origin: hand it to a different importer.
    s.raw.prepare("UPDATE messages SET imported_by = ? WHERE message_id = ?").run(B, d0);

    const second = await s.doImport(A, s.mime("held@x"));
    expect(second.status, second.text).toBe(201);
    const d1 = second.json.messageId as string;
    expect(d1).not.toBe(d0);

    const third = await s.doImport(A, s.mime("held@x"));
    expect(third.status, third.text).toBe(200);
    expect(third.json.messageId).toBe(d1);

    // The foreign row is untouched, and A has exactly one row of its own.
    const foreign = s.raw.prepare("SELECT imported_by FROM messages WHERE message_id = ?").get(d0) as Json;
    expect(foreign.imported_by).toBe(B);
    const mine = s.raw.prepare("SELECT COUNT(*) AS n FROM messages WHERE imported_by = ?").get(A) as Json;
    expect(mine.n).toBe(1);
  });

  it("an ordinary repeat import (no collision) is still a 200 on the first-derived id", async () => {
    const s = setup();
    const first = await s.doImport(A, s.mime("plain@x"));
    expect(first.status, first.text).toBe(201);
    const again = await s.doImport(A, s.mime("plain@x"));
    expect(again.status, again.text).toBe(200);
    expect(again.json.messageId).toBe(first.json.messageId);
  });
});
