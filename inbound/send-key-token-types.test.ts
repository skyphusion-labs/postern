// The SMTP door's send token can be any credential type the relay docs allow (#993, TM S2):
// the static operator token, or a registry send identity. Every one must carry a credential
// the send record can key on, so a keyed door send is never a 400 (a permanent 550 on all mail).

import { describe, it, expect } from "vitest";
import { handleApi } from "./src/api";
import { sha256Hex } from "./src/sendidentity";
import { realEnv } from "./realdb";

const OPERATOR = "test-token"; // realdb's static both token
const IDENT = { token: "door-send-identity-token", from: "door@skyphusion.org" };
const BODY = { to: "someone@example.net", subject: "Hello there", text: "the body text", idempotencyKey: "smtp1:" + "a".repeat(64) };

describe("an idempotencyKey from the door is accepted for every send token type", () => {
  for (const [name, token] of [["static operator token", OPERATOR], ["registry send identity", IDENT.token]] as const) {
    it(name, async () => {
      const r = realEnv({
        DEFAULT_FROM: "agent@skyphusion.org",
        POSTERN_SEND_IDENTITIES: JSON.stringify({ [await sha256Hex(IDENT.token)]: { from: IDENT.from } }),
        EMAIL: { async send() { return { messageId: "<p@skyphusion.org>" }; } },
      });
      const post = async () => {
        const res = await handleApi(
          new Request("https://postern.example/api/send", {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify(BODY),
          }),
          r.env,
          r.ctx,
        );
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
      };
      const first = await post();
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const again = await post();
      expect(again.status).toBe(200);
      expect(again.body.replayed, "the resend is the recorded outcome").toBe(true);
    });
  }
});
