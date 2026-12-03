// #987: the canary sender Worker. The lock is the send_email binding in wrangler.jsonc, so
// these tests read that file as well as run the handler. Every refusal has a positive control
// on the SAME handler.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error plain .mjs, no declaration file
import worker, { SUBJECT_PREFIX } from "./canary-sender/worker.mjs";
// @ts-expect-error plain .mjs, no declaration file
import { subjectFor } from "./scripts/canary.mjs";

const SECRET = "sender-secret-value-0123456789";
const NONCE = "0123456789abcdef0123456789abcdef";
const TO = "canary@skyphusion.org";
const FROM = "canary-probe@posterntesting.com";

/** The send_email binding's accepted shape, from the pinned @cloudflare/workers-types
 *  (EmailMessageBuilder / EmailAddress = { name, email }). The stub REJECTS anything else, so a
 *  call that uses the REST API's `{ address }` key goes red here instead of passing a stub that
 *  encodes the wrong assumption. Returns the problems found; empty means the real type allows it. */
function bindingShapeProblems(m: any): string[] { // eslint-disable-line @typescript-eslint/no-explicit-any
  const out: string[] = [];
  const allowed = ["to", "cc", "bcc", "from", "subject", "replyTo", "headers", "text", "html", "attachments"];
  for (const k of Object.keys(m ?? {})) if (!allowed.includes(k)) out.push(`unknown field ${k}`);
  const addr = (v: any, where: string) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (typeof v === "string") return;
    if (!v || typeof v !== "object" || typeof v.email !== "string" || typeof v.name !== "string" || Object.keys(v).sort().join() !== "email,name") out.push(`${where} must be a string or { email, name }`);
  };
  if (m?.from === undefined) out.push("from missing"); else addr(m.from, "from");
  if (typeof m?.subject !== "string") out.push("subject missing");
  if (m?.to === undefined && m?.cc === undefined && m?.bcc === undefined) out.push("no recipient");
  for (const f of ["to", "cc", "bcc"]) if (m?.[f] !== undefined) for (const v of Array.isArray(m[f]) ? m[f] : [m[f]]) addr(v, f);
  return out;
}

describe("the binding shape check (the stub's contract)", () => {
  it("accepts the shapes workers-types allows", () => {
    expect(bindingShapeProblems({ to: "a@b.example", from: { email: "c@d.example", name: "C" }, subject: "s", text: "t" })).toEqual([]);
    expect(bindingShapeProblems({ to: ["a@b.example"], from: "c@d.example", subject: "s" })).toEqual([]);
  });
  it("CONTROL: rejects the REST API key `address`, a missing name, an unknown field and a missing recipient", () => {
    expect(bindingShapeProblems({ to: "a@b.example", from: { address: "c@d.example", name: "C" }, subject: "s" }).length).toBeGreaterThan(0);
    expect(bindingShapeProblems({ to: "a@b.example", from: { email: "c@d.example" }, subject: "s" }).length).toBeGreaterThan(0);
    expect(bindingShapeProblems({ to: "a@b.example", from: "c@d.example", subject: "s", replyto: "x" }).length).toBeGreaterThan(0);
    expect(bindingShapeProblems({ from: "c@d.example", subject: "s" }).length).toBeGreaterThan(0);
  });
});

function harness(over: Record<string, unknown> = {}) {
  const sent: unknown[] = [];
  const env = {
    CANARY_SENDER_SECRET: SECRET, CANARY_TO: TO, CANARY_FROM: FROM,
    EMAIL: { send: async (m: unknown) => {
      const bad = bindingShapeProblems(m);
      if (bad.length > 0) throw new Error(`binding would reject: ${bad.join("; ")}`);
      sent.push(m); return {};
    } },
    ...over,
  };
  const call = async (init: { method?: string; path?: string; auth?: string | null; body?: unknown }) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (init.auth !== null) headers.authorization = init.auth ?? `Bearer ${SECRET}`;
    const res = await worker.fetch(new Request(`https://sender.example.workers.dev${init.path ?? "/send"}`, {
      method: init.method ?? "POST", headers,
      body: init.method === "GET" ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body ?? { nonce: NONCE }),
    }), env);
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) as { ok: boolean } };
  };
  return { sent, call, env };
}

describe("canary sender: the handler", () => {
  it("CONTROL: the right secret and a well-formed nonce sends exactly one message and answers ok", async () => {
    const h = harness();
    const r = await h.call({});
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true });
    expect(h.sent).toHaveLength(1);
    const m = h.sent[0] as { to: string; from: { email: string }; subject: string };
    expect(m.to).toBe(TO);
    expect(m.from.email).toBe(FROM);
    expect(m.subject).toBe(`postern-canary ${NONCE}`);
  });

  it("the subject is the one canary.mjs looks for", () => {
    expect(`${SUBJECT_PREFIX}${NONCE}`).toBe(subjectFor(NONCE));
  });

  it("a wrong, missing, empty or non-Bearer secret is a fixed 401 and sends nothing", async () => {
    for (const auth of ["Bearer wrong", null, "Bearer ", "Basic " + SECRET, SECRET]) {
      const h = harness();
      const r = await h.call({ auth });
      expect(r.status, String(auth)).toBe(401);
      expect(r.text).toBe('{"ok":false}');
      expect(h.sent).toHaveLength(0);
    }
  });

  it("a worker with no secret configured refuses everything, even an empty Bearer", async () => {
    for (const secret of [undefined, ""]) {
      const h = harness({ CANARY_SENDER_SECRET: secret });
      expect((await h.call({ auth: "Bearer " })).status).toBe(401);
      expect((await h.call({ auth: "Bearer undefined" })).status).toBe(401);
      expect(h.sent).toHaveLength(0);
    }
  });

  it("a malformed nonce is 400 and sends nothing", async () => {
    const bad = [undefined, "", "short", NONCE.toUpperCase(), NONCE + "0", NONCE.slice(1), "g".repeat(32), "../" + "0".repeat(29), `${NONCE}\r\nBcc: a@b.example`, 12345, null, ["x"]];
    for (const nonce of bad) {
      const h = harness();
      const r = await h.call({ body: { nonce } });
      expect(r.status, JSON.stringify(nonce)).toBe(400);
      expect(h.sent).toHaveLength(0);
    }
    for (const body of ["not json", "[]", "null", "x".repeat(300)]) {
      const h = harness();
      expect((await h.call({ body })).status, body.slice(0, 20)).toBe(400);
      expect(h.sent).toHaveLength(0);
    }
  });

  it("the caller cannot choose the recipient, sender, subject or text: extra fields are ignored", async () => {
    const h = harness();
    await h.call({ body: { nonce: NONCE, to: "victim@example.net", from: "boss@skyphusion.org", subject: "pwn", text: "pwn", bcc: "x@y.example" } });
    expect(h.sent).toHaveLength(1);
    const m = JSON.stringify(h.sent[0]);
    expect(m).not.toMatch(/victim|boss@|pwn|bcc/);
  });

  it("any other path or method is a fixed 404 and sends nothing", async () => {
    for (const [method, path] of [["GET", "/send"], ["PUT", "/send"], ["POST", "/"], ["POST", "/send/"], ["POST", "/health"]] as const) {
      const h = harness();
      const r = await h.call({ method, path });
      expect(r.status, `${method} ${path}`).toBe(404);
      expect(r.text).toBe('{"ok":false}');
      expect(h.sent).toHaveLength(0);
    }
  });

  it("a sender failure is a fixed 502 with no provider text", async () => {
    const h = harness({ EMAIL: { send: async () => { throw new Error("E_SENDER_NOT_VERIFIED for canary@skyphusion.org account abc123"); } } });
    const r = await h.call({});
    expect(r.status).toBe(502);
    expect(r.text).toBe('{"ok":false}');
  });

  it("no answer echoes the input, the secret or an address", async () => {
    const h = harness();
    for (const r of [await h.call({}), await h.call({ auth: "Bearer wrong" }), await h.call({ body: { nonce: "zzz" } })]) {
      expect(r.text).not.toMatch(/0123456789abcdef|sender-secret|@/);
    }
  });
});

/** The lock check. Returns the problems found; empty means both locks hold. */
function lockProblems(cfg: any): string[] { // eslint-disable-line @typescript-eslint/no-explicit-any
  const out: string[] = [];
  const b = cfg.send_email?.[0];
  const one = /^[^@\s*,]+@[^@\s*,]+\.[a-z]+$/i;
  if (cfg.send_email?.length !== 1 || b?.name !== "EMAIL") out.push("binding");
  if (typeof b?.destination_address !== "string" || !one.test(b.destination_address)) out.push("destination_address");
  if (b?.allowed_destination_addresses !== undefined) out.push("allowed_destination_addresses");
  if (!Array.isArray(b?.allowed_sender_addresses) || b.allowed_sender_addresses.length !== 1 || !/^[^@\s*,]+@posterntesting\.com$/.test(b.allowed_sender_addresses[0])) out.push("allowed_sender_addresses");
  if (cfg.vars?.CANARY_TO !== b?.destination_address) out.push("vars.CANARY_TO");
  if (cfg.vars?.CANARY_FROM !== b?.allowed_sender_addresses?.[0]) out.push("vars.CANARY_FROM");
  if (cfg.account_id !== undefined) out.push("account_id");
  if (cfg.routes !== undefined || cfg.route !== undefined || cfg.workers_dev !== true) out.push("exposure");
  // Any other top-level key (an `env` section with its own, unlocked send_email, a services or
  // other binding array, a second route form) is refused: only these keys may exist.
  const keys = ["$schema", "name", "main", "compatibility_date", "workers_dev", "observability", "send_email", "vars"];
  for (const k of Object.keys(cfg)) if (!keys.includes(k)) out.push(`unexpected key ${k}`);
  return out;
}

describe("canary sender: wrangler.jsonc carries both locks", () => {
  const raw = readFileSync(join(__dirname, "canary-sender", "wrangler.jsonc"), "utf8");
  const cfg = JSON.parse(raw.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n"));

  it("the committed config has both locks, vars equal to them, no account id, workers.dev only", () => {
    expect(lockProblems(cfg)).toEqual([]);
  });
  it("no secret value in the file", () => {
    expect(raw).not.toMatch(/CANARY_SENDER_SECRET["']?\s*:/);
  });
  it("CONTROL: the check goes RED on each way to widen the binding", () => {
    const b = cfg.send_email[0];
    const clone = () => JSON.parse(JSON.stringify(cfg));
    const cases: Array<[string, (c: any) => void]> = [ // eslint-disable-line @typescript-eslint/no-explicit-any
      ["second sender", (c) => c.send_email[0].allowed_sender_addresses.push("ceo@skyphusion.org")],
      ["no sender lock", (c) => { delete c.send_email[0].allowed_sender_addresses; }],
      ["sender off the test zone", (c) => { c.send_email[0].allowed_sender_addresses = ["a@skyphusion.org"]; c.vars.CANARY_FROM = "a@skyphusion.org"; }],
      ["no destination lock", (c) => { delete c.send_email[0].destination_address; }],
      ["wildcard destination", (c) => { c.send_email[0].destination_address = "*@skyphusion.org"; c.vars.CANARY_TO = "*@skyphusion.org"; }],
      ["destination list", (c) => { c.send_email[0].allowed_destination_addresses = [b.destination_address]; }],
      ["vars drift", (c) => { c.vars.CANARY_TO = "someone@else.example"; }],
      ["account id hardcoded", (c) => { c.account_id = "abc"; }],
      ["a route", (c) => { c.routes = [{ pattern: "x.example/*" }]; }],
      ["an env section with an unlocked send_email", (c) => { c.env = { staging: { send_email: [{ name: "EMAIL" }] } }; }],
      ["a services binding", (c) => { c.services = [{ binding: "X", service: "other" }]; }],
    ];
    for (const [name, mutate] of cases) {
      const c = clone();
      mutate(c);
      expect(lockProblems(c).length, name).toBeGreaterThan(0);
    }
  });
});
