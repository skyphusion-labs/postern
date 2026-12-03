// Postern canary sender (#987). A tiny Worker that sends ONE kind of message: the inbound
// canary probe, to ONE address, from ONE address. It exists because the Cloudflare Email
// Sending API permission is account-wide (it can send as every enabled zone), and a secret
// like that in CI would be a spoofing credential. Here the lock is the send_email binding in
// wrangler.jsonc (destination_address and allowed_sender_addresses), so the worst a stolen
// CANARY_SENDER_SECRET can do is mail the canary address.
//
// One route: POST /send with {"nonce": "<32 lowercase hex>"}. Bearer secret, constant-time
// compare, fixed 401. Nothing the caller sends is echoed back; the answer is a status and a
// boolean. Any other path or method is a fixed 404. No other routes, workers.dev only.

const NONCE_RE = /^[0-9a-f]{32}$/;
export const SUBJECT_PREFIX = "postern-canary ";
const MAX_BODY_BYTES = 256;

const reply = (status, ok) =>
  new Response(JSON.stringify({ ok }), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** Constant-time string compare: hash both sides to equal length, then XOR every byte. */
async function secretMatches(given, expected) {
  if (typeof expected !== "string" || expected.length === 0) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/send" || request.method !== "POST") return reply(404, false);

    const header = request.headers.get("authorization") ?? "";
    const given = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!(await secretMatches(given, env.CANARY_SENDER_SECRET))) return reply(401, false);

    let nonce;
    try {
      const text = await request.text();
      if (text.length > MAX_BODY_BYTES) return reply(400, false);
      const body = JSON.parse(text);
      nonce = body && typeof body === "object" ? body.nonce : undefined;
    } catch {
      return reply(400, false);
    }
    if (typeof nonce !== "string" || !NONCE_RE.test(nonce)) return reply(400, false);

    try {
      await env.EMAIL.send({
        to: env.CANARY_TO,
        // The binding takes { email, name } (workers-types EmailAddress), NOT the REST API's { address }.
        from: { email: env.CANARY_FROM, name: "Postern canary" },
        subject: `${SUBJECT_PREFIX}${nonce}`,
        text: "Postern inbound canary probe. Safe to delete.",
      });
    } catch {
      return reply(502, false);
    }
    return reply(200, true);
  },
};
