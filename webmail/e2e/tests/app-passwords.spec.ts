/**
 * Settings: app passwords for IMAP and SMTP clients (#1052, TM-PN1210 M13). Session mode only.
 * The label is user text and renders as text; the new value is shown once, held only in the page
 * while the dialog is open, kept out of storage, and gone from the page after Done, after
 * closing Settings and after sign out. The password field is cleared after the request.
 * Served under the real CSP.
 */
import { test, expect, type Page, type Route, type Request } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const HTML = readFileSync(resolve(__dirname, "../../index.html"), "utf8");
const CSP = (readFileSync(resolve(__dirname, "../../../inbound/src/webmail.ts"), "utf8")
  .match(/^export const WEBMAIL_CSP = "([^"]+)";$/m) || [])[1];
const CSRF = "csrf-abc";
const HOSTILE = "<img src=x onerror=\"window.__pwn=1\">";
const VALUE = "psa_AbCdEfGhIjKlMnOpQrStUvWxYz012345";

function server(opts: { routes?: "present" | "absent"; mintStatus?: number } = {}) {
  const items: Array<Record<string, unknown>> = [
    { id: "crd_1", label: HOSTILE, protocols: ["imap"], createdAt: "2026-12-01T10:00:00.000Z", lastUsedAt: null },
  ];
  const writes: Array<{ method: string; path: string; body: unknown; csrf?: string }> = [];
  const json = (route: Route, body: unknown, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  async function handle(route: Route, req: Request) {
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    if (path === "/webmail") {
      return route.fulfill({ status: 200, headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": CSP! }, body: HTML });
    }
    if (path === "/api/session" && method === "DELETE") return json(route, { ok: true });
    if (path === "/api/session" && method === "GET") {
      return json(route, { ok: true, identity: { from: "me@skyphusion.org", displayName: "Me" }, capabilities: ["read", "send"], csrfToken: CSRF, authBackend: "native" });
    }
    if (path.startsWith("/api/app-passwords")) {
      if (opts.routes === "absent") return json(route, { ok: false, error: "E_NOT_FOUND", message: "not found" }, 404);
      if (path === "/api/app-passwords" && method === "GET") return json(route, { ok: true, items, max: 10 });
      if (path === "/api/app-passwords" && method === "POST") {
        const body = JSON.parse(req.postData() || "{}");
        writes.push({ method, path, body, csrf: req.headers()["x-postern-csrf"] });
        if (opts.mintStatus && opts.mintStatus !== 201) return json(route, { ok: false, error: "E_AUTH_FAILED" }, opts.mintStatus);
        items.unshift({ id: "crd_2", label: body.label, protocols: body.protocols, createdAt: "2026-12-10T10:00:00.000Z", lastUsedAt: null });
        return json(route, { ok: true, appPassword: VALUE, item: items[0] }, 201);
      }
      const del = path.match(/^\/api\/app-passwords\/([^/]+)$/);
      if (del && method === "DELETE") {
        writes.push({ method, path, body: null, csrf: req.headers()["x-postern-csrf"] });
        const i = items.findIndex((x) => x.id === decodeURIComponent(del[1]));
        if (i !== -1) items.splice(i, 1);
        return json(route, { ok: true, revoked: del[1] });
      }
    }
    if (path.startsWith("/api/delegations/") || path.startsWith("/api/audit/")) return json(route, { ok: true, items: [], cursor: null });
    if (path === "/api/folders") return json(route, { ok: true, folders: [{ id: "inbox", label: "Inbox", count: 0, unread: 0 }] });
    if (path === "/api/messages") return json(route, { ok: true, items: [], cursor: null });
    return json(route, { ok: true });
  }
  return { handle, writes };
}

async function open(page: Page, s: ReturnType<typeof server>) {
  const violations: string[] = [];
  page.on("console", (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) violations.push(m.text()); });
  await page.context().addCookies([{ name: "__Host-postern_csrf", value: CSRF, url: "https://postern.test/" }]);
  await page.route("https://postern.test/**", (route) => s.handle(route, route.request()));
  await page.goto("https://postern.test/webmail");
  await expect(page.locator("#app")).toBeVisible();
  return violations;
}
async function openSettings(page: Page) {
  await page.locator("#settingsBtn").click();
  await expect(page.locator("#settingsPanel")).toBeVisible();
}
// Every node, attribute value and storage entry that holds the value.
async function whereIsTheValue(page: Page): Promise<string[]> {
  return page.evaluate((v) => {
    const hits: string[] = [];
    const walk = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ALL);
    for (let n = walk.currentNode as Node | null; n; n = walk.nextNode()) {
      if (n.nodeType === Node.TEXT_NODE && (n.nodeValue || "").includes(v)) hits.push("text in <" + ((n.parentElement && n.parentElement.id) || n.parentElement?.tagName) + ">");
      if (n.nodeType === Node.ELEMENT_NODE) {
        const e = n as Element;
        for (const a of Array.from(e.attributes)) if (a.value.includes(v)) hits.push("attribute " + a.name);
        if ((e as HTMLInputElement).value && String((e as HTMLInputElement).value).includes(v)) hits.push("input value");
      }
    }
    for (const store of [localStorage, sessionStorage]) {
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i)!;
        if (k.includes(v) || (store.getItem(k) || "").includes(v)) hits.push("storage " + k);
      }
    }
    return hits;
  }, VALUE);
}

test.describe("app passwords (#1052)", () => {
  test("M13 a hostile label shows as text and runs nothing", async ({ page }) => {
    const s = server();
    const violations = await open(page, s);
    await openSettings(page);
    const item = page.locator("#appList li");
    await expect(item).toHaveCount(1);
    await expect(item.locator(".grant-who")).toHaveText(HOSTILE);
    await expect(item).toContainText("Signs in to IMAP");
    expect(await page.evaluate(() => (window as unknown as { __pwn?: number }).__pwn)).toBeUndefined();
    expect(await page.locator("#appList img").count()).toBe(0);
    expect(violations).toEqual([]);
  });

  test("makes one with the CSRF header, shows the value once, and the page keeps it nowhere else", async ({ page }) => {
    const s = server();
    await open(page, s);
    await openSettings(page);
    await page.locator("#appLabel").fill("iPhone Mail");
    await page.locator("#appProto_smtp").uncheck();
    await page.locator("#appPw").fill("my-main-password");
    await page.locator("#appSubmit").click();
    await expect(page.locator("#appValue")).toHaveText(VALUE);
    expect(s.writes).toEqual([{ method: "POST", path: "/api/app-passwords", body: { label: "iPhone Mail", protocols: ["imap"], password: "my-main-password" }, csrf: CSRF }]);
    // the password field is cleared after the request
    await expect(page.locator("#appPw")).toHaveValue("");
    expect(await whereIsTheValue(page)).toEqual(["text in <appValue>"]);
    await expect(page.locator("#appList li")).toHaveCount(2);
    // Done removes it from the page
    await page.locator("#appDone").click();
    await expect(page.locator("#appShown")).toBeHidden();
    expect(await whereIsTheValue(page)).toEqual([]);
  });

  test("M13 closing Settings and signing out also remove the value", async ({ page }) => {
    const s = server();
    await open(page, s);
    await openSettings(page);
    await page.locator("#appLabel").fill("laptop");
    await page.locator("#appPw").fill("my-main-password");
    await page.locator("#appSubmit").click();
    await expect(page.locator("#appValue")).toHaveText(VALUE);
    await page.keyboard.press("Escape");
    await expect(page.locator("#settingsPanel")).toBeHidden();
    expect(await whereIsTheValue(page)).toEqual([]);
    await openSettings(page);
    await page.locator("#appLabel").fill("desktop");
    await page.locator("#appPw").fill("my-main-password");
    await page.locator("#appSubmit").click();
    await expect(page.locator("#appValue")).toHaveText(VALUE);
    await page.locator("#logout").click();
    await expect(page.locator("#signin")).toBeVisible();
    expect(await whereIsTheValue(page)).toEqual([]);
  });

  test("a wrong password shows plain wording, clears the field and shows no value", async ({ page }) => {
    const s = server({ mintStatus: 401 });
    await open(page, s);
    await openSettings(page);
    await page.locator("#appLabel").fill("tablet");
    await page.locator("#appPw").fill("wrong");
    await page.locator("#appSubmit").click();
    await expect(page.locator("#appErr")).toHaveText("The password is not correct.");
    await expect(page.locator("#appPw")).toHaveValue("");
    await expect(page.locator("#appShown")).toBeHidden();
  });

  test("a missing name, no protocol and no password are caught before any request", async ({ page }) => {
    const s = server();
    await open(page, s);
    await openSettings(page);
    await page.locator("#appSubmit").click();
    await expect(page.locator("#appErr")).toHaveText("Give it a name.");
    await page.locator("#appLabel").fill("x");
    await page.locator("#appProto_imap").uncheck();
    await page.locator("#appProto_smtp").uncheck();
    await page.locator("#appSubmit").click();
    await expect(page.locator("#appErr")).toHaveText("Choose IMAP, SMTP or both.");
    await page.locator("#appProto_imap").check();
    await page.locator("#appSubmit").click();
    await expect(page.locator("#appErr")).toHaveText("Enter your current password.");
    expect(s.writes).toEqual([]);
  });

  test("removing takes two clicks and sends DELETE with the CSRF header", async ({ page }) => {
    const s = server();
    await open(page, s);
    await openSettings(page);
    const btn = page.locator("#appList li button.revoke");
    await btn.click();
    await expect(btn).toHaveText("Confirm: remove");
    expect(s.writes).toEqual([]);
    await btn.click();
    await expect(page.locator("#appList li")).toHaveCount(0);
    expect(s.writes).toEqual([{ method: "DELETE", path: "/api/app-passwords/crd_1", body: null, csrf: CSRF }]);
    await expect(page.locator("#appEmpty")).toBeVisible();
  });

  test("a server without the routes hides the section", async ({ page }) => {
    const s = server({ routes: "absent" });
    await open(page, s);
    await openSettings(page);
    await expect(page.locator("#appSection")).toBeHidden();
  });
});
