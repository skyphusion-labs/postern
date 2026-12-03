// Log hygiene for inbound/smoke.mjs (#987). This repository is PUBLIC, so every Actions
// log is public. The smoke's fail() used to print whole API responses as JSON, and a
// response can carry message fields (subject, addresses, ids). describeFailure() is an
// ALLOWLIST projection of a failure detail: numbers and booleans pass, a string passes
// only when it is a fixed worker error code (E_...) or a semver-looking version, an
// array becomes its length, and every other string becomes its length. A key is printed
// only when it is a known structural name (KEYS below); any other key, which could be an
// address or an id, prints as key_<n>. Values that could be mail content are never printed.
//
// Pure, no I/O: it is unit-tested in smoke-detail.test.ts.

const CODE_RE = /^E_[A-Z0-9_]{1,64}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,32})?$/;
const MAX_DEPTH = 3;
const KEYS = new Set(["status", "ok", "error", "code", "version", "json", "items", "total", "count", "message",
  "messages", "waitedMs", "got", "direction", "identityScope", "kind", "capabilities", "detail", "field", "hint"]);

function project(value, depth) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (CODE_RE.test(value) || VERSION_RE.test(value)) return value;
    return `<string len=${value.length}>`;
  }
  if (Array.isArray(value)) return `<array len=${value.length}>`;
  if (Buffer.isBuffer(value)) return `<bytes len=${value.length}>`;
  if (typeof value === "object") {
    if (depth >= MAX_DEPTH) return "<object>";
    const out = {};
    let n = 0;
    for (const [k, v] of Object.entries(value)) out[KEYS.has(k) ? k : `key_${n++}`] = project(v, depth + 1);
    return out;
  }
  return `<${typeof value}>`;
}

/** The text fail() prints for `detail`: status and counts only, never message fields. */
export function describeFailure(detail) {
  return JSON.stringify(project(detail, 0), null, 2);
}
