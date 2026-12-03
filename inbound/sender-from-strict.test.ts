// postern#996: Sent import accepts only a strictly shaped From that is the caller's own address.
// Strict: a bare local@domain, or an optional display name (plain atoms, or one well-formed
// quoted string with no angle bracket inside) and exactly one <local@domain>, nothing after it.
import { describe, it, expect } from "vitest";
import PostalMime from "postal-mime";
import { handleApi } from "./src/api";
import { makeFakeEnv } from "./fakes";

const ME = "m@skyphusion.org";
const OTHER = "a@skyphusion.org";

async function importAs(identity: string, from: string, folder = "sent") {
  const { env, ctx, rows } = makeFakeEnv({ POSTERN_API_TOKEN: "both-token", POSTERN_API_TOKEN_IMAP: "imap-token" });
  const mime = [
    `From: ${from}`, "To: Friend <friend@example.com>", "Subject: s", "Message-ID: <st1@skyphusion.org>",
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
  const row = rows.find((r) => (r.claimed_id ?? r.message_id) === "st1@skyphusion.org");
  return { status: res.status, stored: row !== undefined, mime, row };
}

const REFUSED: [string, string][] = [
  ["quote inside a comment (R3)", `(")<${OTHER}>(")<${ME}>`],
  ["quoted then open paren", `"${OTHER}"(<${ME}>`],
  ["quoted then semicolon", `"${OTHER}";<${ME}>`],
  ["paren quote paren", `(")${OTHER}"<${ME}>`],
  ["trailing comment (R4)", `M <${ME}> (work)`],
  ["trailing text after bracket (R4)", `M <${ME}> x`],
  ["group (R4)", `Team:<${ME}>;`],
  ["leading comment", `(c) <${ME}>`],
  ["obs-route", `<@x.example:${ME}>`],
  ["two bracket pairs", `<${OTHER}><${ME}>`],
  ["quoted name with angle bracket", `"a <${OTHER}>" <${ME}>`],
  ["control character", `M <${ME}>\u0001`],
  ["bare with trailing text", `${ME} (work)`],
  ["atom against bracket", `M<${ME}>`],
  ["no address", "nobody"],
  // R6: strictFromAddress reads the last bracket pair, bareFromLower reads none (two "<"); only
  // the bareFromLower compare refuses these.
  ["quoted name with escaped angle brackets (R6)", `"x \\<${OTHER}\\>" <${ME}>`],
  ["quoted escaped brackets only (R6)", `"\\<${OTHER}\\>" <${ME}>`],
];

describe("Sent import: strict From shape", () => {
  for (const [label, from] of REFUSED) {
    it(`400 for ${label}`, async () => {
      const r = await importAs(ME, from);
      expect(r.stored, from).toBe(false);
      expect(r.status, from).toBe(400);
    });
  }
  it("403 E_IDENTITY_MISMATCH for a strictly shaped From that is not the caller's", async () => {
    const r = await importAs(ME, `A <${OTHER}>`);
    expect(r).toMatchObject({ status: 403, stored: false });
  });
  it("CONTROL: accepted shapes are stored", async () => {
    for (const from of [ME, `M <${ME}>`, `"M, X" <${ME.toUpperCase()}>`, `Dr. M Q <${ME}>`, `<${ME}>`, `"a\\"b" <${ME}>`]) {
      const r = await importAs(ME, from);
      expect(r, from).toMatchObject({ status: 201, stored: true });
    }
  });
});

describe("differential: whatever import accepts, postal-mime reads as the caller", () => {
  const names = ["", "M", "M Q", "Dr. M", '"M, Q"', '"a@b"', '"a\\"b"', '"x:y;z"', '"(c)"', "(c)", '"a<b>"', "M:", "M;", '"', '"a', "a\"b", "A,B", " M"];
  const locals = [ME, OTHER, "M@skyphusion.org", "m@skyphusion.org.", "m@@skyphusion.org", "m@sky phusion.org"];
  const wraps = (n: string, a: string): string[] => [
    n === "" ? a : `${n} <${a}>`, n === "" ? `<${a}>` : `${n}<${a}>`, `${n} <${a}> (w)`, `${n} <${a}>;`, `${n} <${a}> <${OTHER}>`,
    `${a} ${n}`, `${n} <${a}>${n}`, `(${n}) <${a}>`, `${n};<${a}>`, `${n}(<${a}>`,
  ];
  const values = [...new Set(names.flatMap((n) => locals.flatMap((a) => wraps(n, a))))];
  it("accepts some values and every accepted one parses to exactly the caller", async () => {
    let accepted = 0;
    for (const from of values) {
      const r = await importAs(ME, from);
      if (!r.stored) continue;
      accepted++;
      const p = await PostalMime.parse(r.mime);
      expect(p.from?.address?.toLowerCase(), from).toBe(ME);
      expect(p.from?.group, from).toBeUndefined();
    }
    expect(accepted).toBeGreaterThan(20);
  });
});

describe("archive, trash and junk use the same own-copy decision as sent", () => {
  const PRIVATE: [string, string][] = [
    ["R3 value", `(")<${OTHER}>(")<${ME}>`],
    ["quoted then open paren", `"${OTHER}"(<${ME}>`],
    ["quoted then semicolon", `"${OTHER}";<${ME}>`],
    ["paren quote paren", `(")${OTHER}"<${ME}>`],
    ["escaped brackets (R6)", `"x \\<${OTHER}\\>" <${ME}>`],
  ];
  for (const folder of ["archive", "trash", "junk"]) {
    for (const [label, from] of PRIVATE) {
      it(`${folder}: ${label} is the caller's inbound row only`, async () => {
        const r = await importAs(ME, from, folder);
        expect(r.status, from).toBe(201);
        expect(r.row?.direction, from).toBe("inbound");
        expect(r.row?.trusted, from).toBe(0);
        expect(r.row?.delivered_to, from).not.toContain("friend@example.com");
        expect(r.row?.delivered_to, from).toContain(ME);
      });
    }
    it(`${folder}: a strictly shaped own From is still an outbound copy, delivered to the importer only`, async () => {
      const r = await importAs(ME, `M <${ME}>`, folder);
      expect(r.status).toBe(201);
      expect(r.row?.direction).toBe("outbound");
      expect(r.row?.delivered_to).toBe(`,${ME},`);
    });
  }
});
