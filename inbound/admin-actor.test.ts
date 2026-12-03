// adminActorOf (#1029 M15): the operator is the static `both` token, by name. Anything else is
// svc_unrecognized, so a handler that allow-lists svc_both refuses a credential type added later.

import { describe, it, expect } from "vitest";
import { adminActorOf, type AuthResolution } from "./src/api";

const r = (o: Partial<AuthResolution>) => ({ scope: "read", ...o }) as AuthResolution;

describe("adminActorOf", () => {
  it("names the two credentials that reach an admin route", () => {
    expect(adminActorOf(r({ scope: "both" })).id).toBe("svc_both");
    expect(adminActorOf(r({ scope: "admin" })).id).toBe("svc_admin");
  });
  it("names nothing else the operator", () => {
    for (const [what, res] of Object.entries({
      "both with caps (a runtime or registry identity)": r({ scope: "both", caps: ["read", "admin"] }),
      "admin with caps": r({ scope: "admin", caps: ["admin"] }),
      "a read scope carrying an admin cap": r({ scope: "read", caps: ["admin"] }),
      "a session": r({ scope: "read", viaSession: true, caps: ["read"] }),
      "a session that claims both": r({ scope: "both", viaSession: true }),
      "a read token": r({ scope: "read" }),
      "a send token": r({ scope: "send" }),
    })) {
      expect(adminActorOf(res).id, what).toBe("svc_unrecognized");
    }
  });
});
