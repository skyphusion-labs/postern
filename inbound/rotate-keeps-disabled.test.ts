// postern#1003: rotating a credential's secret must not change its account state. A
// disabled account stays disabled across the legacy upsert; the explicit enable/disable
// path is the PATCH on /api/admin/users/{username}. Real sqlite engine (realdb.ts).

import { describe, it, expect } from "vitest";
import { handleApi } from "./src/api";
import { hashSecret } from "./src/smtpcreds";
import { principalParity } from "./src/principalmirror";
import { realEnv } from "./realdb";

const ADMIN = "admin-both-token-0123456789";
const ORIGIN = "https://postern.example";
const USER = "alice@skyphusion.org";

async function setup() {
  const r = realEnv({ ALLOWED_FROM_DOMAIN: "skyphusion.org", WEBMAIL_AUTH_BACKEND: "native", POSTERN_API_TOKEN: ADMIN, POSTERN_TRANSPORT_TOKEN: "transport-token" });
  r.raw
    .prepare("INSERT INTO smtp_credentials (username, from_addr, secret_hash, disabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)")
    .run(USER, USER, await hashSecret("original-password-1"), "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z");
  const call = (method: string, path: string, body?: unknown) =>
    handleApi(
      new Request(ORIGIN + path, {
        method,
        headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      r.env,
      r.ctx,
    );
  const fromAddr = () => (r.raw.prepare("SELECT from_addr FROM smtp_credentials WHERE username = ?").get(USER) as { from_addr: string }).from_addr;
  const relayAuth = async (secret: string) =>
    (await handleApi(
      new Request(ORIGIN + "/api/smtp-auth", {
        method: "POST",
        headers: { authorization: "Bearer transport-token", "content-type": "application/json" },
        body: JSON.stringify({ username: USER, secret }),
      }),
      r.env,
      r.ctx,
    ).then((x) => x.json())) as { ok: boolean };
  const disabled = () => (r.raw.prepare("SELECT disabled FROM smtp_credentials WHERE username = ?").get(USER) as { disabled: number }).disabled;
  return { ...r, call, disabled, fromAddr, relayAuth };
}

describe("rotating a credential keeps its disabled flag (postern#1003)", () => {
  it("disable -> rotate -> still disabled, and the new secret does not sign in", async () => {
    const s = await setup();
    expect((await s.call("PATCH", `/api/admin/users/${USER}`, { disabled: true })).status).toBe(200);
    expect(s.disabled()).toBe(1);
    const rot = await s.call("POST", "/api/admin/smtp-credentials", { username: USER, password: "rotated-password-2" });
    expect(rot.status).toBe(200);
    expect(s.disabled()).toBe(1);
    const auth = await handleApi(
      new Request(ORIGIN + "/api/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: USER, password: "rotated-password-2" }),
      }),
      s.env,
      s.ctx,
    );
    expect(auth.status).not.toBe(200);
  });

  it("the explicit path still enables: disable -> rotate -> PATCH disabled:false -> enabled", async () => {
    const s = await setup();
    await s.call("PATCH", `/api/admin/users/${USER}`, { disabled: true });
    await s.call("POST", "/api/admin/smtp-credentials", { username: USER, password: "rotated-password-2" });
    expect((await s.call("PATCH", `/api/admin/users/${USER}`, { disabled: false })).status).toBe(200);
    expect(s.disabled()).toBe(0);
  });

  it("rotating an enabled account leaves it enabled, and a new account is created enabled", async () => {
    const s = await setup();
    await s.call("POST", "/api/admin/smtp-credentials", { username: USER, password: "rotated-password-2" });
    expect(s.disabled()).toBe(0);
    const made = await s.call("POST", "/api/admin/smtp-credentials", { username: "bob@skyphusion.org", password: "bobs-password-123" });
    expect(made.status).toBe(200);
    const bob = s.raw.prepare("SELECT disabled FROM smtp_credentials WHERE username = ?").get("bob@skyphusion.org") as { disabled: number };
    expect(bob.disabled).toBe(0);
  });

  it("disable -> rotate: the relay refuses the new secret, parity shows no diff, the response says disabled", async () => {
    const s = await setup();
    await s.call("PATCH", `/api/admin/users/${USER}`, { disabled: true });
    const rot = await s.call("POST", "/api/admin/smtp-credentials", { username: USER, password: "rotated-password-2" });
    expect(await rot.json()).toMatchObject({ ok: true, username: USER, disabled: true });
    expect((await s.relayAuth("rotated-password-2")).ok).toBe(false);
    const p = await principalParity(s.env);
    expect({ agents: p.agents.diffs, humans: p.humans.diffs, orphans: p.orphans.diffs }).toEqual({ agents: 0, humans: 0, orphans: 0 });
    // CONTROL: once enabled through the explicit path, the same secret works at the relay.
    await s.call("PATCH", `/api/admin/users/${USER}`, { disabled: false });
    expect((await s.relayAuth("rotated-password-2")).ok).toBe(true);
  });

  it("a rotation that omits `from` keeps a custom stored From; one that names `from` changes it", async () => {
    const s = await setup();
    expect((await s.call("PATCH", `/api/admin/users/${USER}`, { from: "support@skyphusion.org" })).status).toBe(200);
    expect(s.fromAddr()).toBe("support@skyphusion.org");
    const rot = await s.call("POST", "/api/admin/smtp-credentials", { username: USER, password: "rotated-password-2" });
    expect(await rot.json()).toMatchObject({ ok: true, from: "support@skyphusion.org" });
    expect(s.fromAddr()).toBe("support@skyphusion.org");
    const named = await s.call("POST", "/api/admin/smtp-credentials", { username: USER, from: "sales@skyphusion.org", password: "rotated-password-3" });
    expect(await named.json()).toMatchObject({ from: "sales@skyphusion.org" });
    expect(s.fromAddr()).toBe("sales@skyphusion.org");
    // A new account with no `from` still defaults to its username.
    await s.call("POST", "/api/admin/smtp-credentials", { username: "bob@skyphusion.org", password: "bobs-password-123" });
    const bob = s.raw.prepare("SELECT from_addr FROM smtp_credentials WHERE username = ?").get("bob@skyphusion.org") as { from_addr: string };
    expect(bob.from_addr).toBe("bob@skyphusion.org");
  });
});
