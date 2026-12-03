// The inbound transport seam (issue #22). ingest() is a pure function of a
// normalized ParsedInbound: it owns the inbound-specific concerns (dedup key,
// body cleaning, the trust verdict, the Vectorize opt-in) and hands the
// normalized record to the store (store.ts), which is the only code that touches
// D1/R2/Vectorize. ingest() does NOT know about ForwardableEmailMessage,
// postal-mime, or forwarding -- those belong to a transport driver (the CF
// email() handler, or an out-of-Worker POST /ingest). See CONTRACT.md section 2.

import * as store from "./store";

/**
 * Normalized inbound message. Every inbound transport (CF Email Routing today,
 * postern-relay SMTP later) builds this shape and hands it to ingest().
 */
export interface ParsedInbound {
  /** Raw Message-ID without <>; ingest() stores it VERBATIM (see normalizeMessageId). */
  messageId?: string;
  from: string;
  /** The delivered-to recipient. */
  to: string;
  subject?: string;
  /** ISO date; defaults to now. */
  date?: string;
  inReplyTo?: string;
  references?: string[];
  text?: string;
  html?: string;
  attachments?: { filename?: string; mimeType?: string; content: ArrayBuffer }[];
  /**
   * SPF/DKIM/DMARC verdicts plus the authenticated domains trust aligns against the
   * header From (see isTrusted). An SMTP transport may omit them; then nothing is
   * trusted. `dkimDomains` is the `d=` of each passing signature, `dmarcFrom` the
   * header.from DMARC evaluated. `spf` is stored for display only, never for trust.
   */
  auth?: { spf?: string; dkim?: string; dmarc?: string; dkimDomains?: string[]; dmarcFrom?: string };
  // --- M8 envelope fidelity v2 (#189). All optional and wire-compatible: an older
  //     transport omits them and the store falls back to `to` / NULLs. `to` KEEPS
  //     its v1 meaning (THE delivered-to envelope recipient), so every existing
  //     driver stays correct with no change. ---
  /** Raw decoded To header; stored as to_addr when present (else falls back to `to`). */
  toHeader?: string;
  /** Raw decoded Cc header. */
  cc?: string;
  /** Raw decoded Sender header. */
  sender?: string;
  /** Raw decoded Reply-To header. */
  replyTo?: string;
  /** RFC822 wire byte size as received. */
  rawSize?: number;
}

export interface IngestResult {
  messageId: string;
  stored: boolean;
  /** A delivery of an already-stored Message-ID whose new envelope recipient was
   *  merged into delivered_to (#178), rather than a new row. */
  merged: boolean;
  threadId: string;
}

/**
 * Store one inbound message. Pure of transport: callers normalize whatever they
 * received into ParsedInbound first. ingest() owns the inbound-specific concerns
 * (body cleaning, the trust verdict, messageId normalization, the Vectorize
 * opt-in) and then hands the normalized record to the store, which is the only
 * code that touches D1/R2/Vectorize. Returns the normalized messageId, whether a
 * new row was written (false on a dedup hit), and the resolved thread id.
 */
export async function ingest(
  env: Env,
  parsed: ParsedInbound,
  ctx: ExecutionContext,
): Promise<IngestResult> {
  const fromAddr = parsed.from;
  const toAddr = parsed.to.toLowerCase();

  const spf = (parsed.auth?.spf ?? "none").toLowerCase();
  const dkim = (parsed.auth?.dkim ?? "none").toLowerCase();
  const dmarc = (parsed.auth?.dmarc ?? "none").toLowerCase();
  // Trust needs an authenticated identity ALIGNED with the header From (isTrusted).
  const trusted = isTrusted(fromAddr, {
    spf,
    dkim,
    dmarc,
    dkimDomains: parsed.auth?.dkimDomains,
    dmarcFrom: parsed.auth?.dmarcFrom,
  }, env.TRUSTED_SENDER_DOMAINS);

  // Clean body: prefer plain text, strip quoted lines and sig block.
  const rawBody = parsed.text ?? htmlToText(parsed.html ?? "");
  const bodyText = cleanBody(rawBody).slice(0, 32_000);

  // Keep the original HTML body so the webmail can render it in a sandboxed
  // iframe (#57); bodyText stays the FTS source + plain-text fallback. Stored
  // raw (the iframe sandbox is the isolation boundary, not sanitization) and
  // size-capped to bound storage / render cost on very large messages.
  const bodyHtml = parsed.html ? parsed.html.slice(0, 512_000) : null;

  // Dedup key -- the sender's Message-ID kept VERBATIM (#486), or a stable
  // fallback when the message carries none. ONE normalizer, shared with the IMAP
  // APPEND path in api.ts.
  const messageId = await normalizeMessageId(env, parsed.messageId);
  const date = messageDate(parsed.date, new Date());

  // Only index mail for addresses that opted in to crew RAG (VECTORIZE_FOR). The
  // SAME gate the #116 ws4 backfill applies (store.shouldVectorize), so live and
  // backfilled coverage match.
  const vectorize = store.shouldVectorize(store.vectorizeAllowlist(env), "inbound", [toAddr]);

  // Envelope fidelity v2 (#189): to_addr becomes the raw To HEADER (display names
  // and all) when the transport provides it, falling back to the envelope
  // recipient; delivered_to owns the envelope role via the bare recipient (toAddr).
  const toHeader = parsed.toHeader && parsed.toHeader.trim() ? parsed.toHeader : parsed.to;

  const result = await store.put(
    env,
    {
      messageId,
      direction: "inbound",
      from: fromAddr,
      to: toHeader,
      subject: parsed.subject ?? "",
      date,
      inReplyTo: parsed.inReplyTo ?? null,
      references: parsed.references,
      bodyText,
      bodyHtml,
      auth: { spf, dkim, dmarc },
      trusted,
      attachments: parsed.attachments,
      vectorize,
      // The one bare lower-cased envelope recipient this invocation delivered to;
      // merged into an existing row's delivered_to on a same-Message-ID dedup (#178).
      deliveredTo: [toAddr, ...fileAlsoUnder(toAddr, env.FILE_ALSO_UNDER)],
      cc: parsed.cc ?? null,
      sender: parsed.sender ?? null,
      replyTo: parsed.replyTo ?? null,
      // Inbound bcc_addr is structurally NULL (a Bcc that reached us was the
      // sender's secret and is not in our headers) -- never populate it here.
      wireSize: parsed.rawSize ?? null,
    },
    ctx,
  );

  return { messageId: result.messageId, stored: result.stored, merged: result.merged, threadId: result.threadId };
}

// --- Helpers ---

/**
 * Role addresses belong to a FUNCTION, not a person: nothing about `abuse@` says
 * which human reads it. Per-account mailbox views scope every folder to the viewer
 * address, so a role address with no owner lands in the store and appears in NO view
 * at all -- delivered, stored, searchable through the API, and invisible in every mail
 * client. For an abuse or security intake address, that is the whole point of
 * publishing it, missed.
 *
 * FILE_ALSO_UNDER fixes the FILING rather than the transport: a matching message is
 * recorded as delivered to the extra address TOO, so it appears in that mailbox view
 * of the SAME stored message. Nothing is copied, nothing is re-transmitted, and no
 * mail leaves the estate.
 *
 * FORMAT: `role@example.com=person@example.com,role2@example.com=person@example.com`
 *
 * DELIBERATE PROPERTIES:
 * - SINGLE HOP. The map is consulted once, against the address the message was
 *   actually delivered to; a target is never expanded again. A config saying a=b and
 *   b=c files an a-message under b only, so no chain or cycle is expressible.
 * - A SELF-MAP IS A NO-OP and duplicate targets collapse, so the delivered set can
 *   never carry the same address twice.
 * - A MALFORMED ENTRY IS SKIPPED AND LOGGED, and the valid entries still apply. This
 *   is parsed on the DELIVERY path, so throwing would turn one typo into refused mail
 *   for every recipient, which is strictly worse than the typo. The warning names the
 *   offending entry (config text, never a credential).
 * - UNSET OR EMPTY CHANGES NOTHING. An address that is not the left side of an entry
 *   files exactly as before, which is what the suite asserts as its control.
 */
export function fileAlsoUnder(recipient: string, raw: string | undefined | null): string[] {
  const bare = recipient.trim().toLowerCase();
  if (!bare || !raw) return [];
  const out: string[] = [];
  for (const chunk of raw.split(",")) {
    const entry = chunk.trim();
    if (!entry) continue;
    const eq = entry.indexOf("=");
    const from = eq > 0 ? entry.slice(0, eq).trim().toLowerCase() : "";
    const target = eq > 0 ? entry.slice(eq + 1).trim().toLowerCase() : "";
    if (!from.includes("@") || !target.includes("@")) {
      console.warn("FILE_ALSO_UNDER: ignoring malformed entry", entry);
      continue;
    }
    if (from !== bare || target === bare) continue;
    if (!out.includes(target)) out.push(target);
  }
  return out;
}

/**
 * The longest Message-ID stored verbatim, measured in UTF-8 BYTES; past it the id
 * collapses to its sha256.
 *
 * The cap is NOT a Vectorize constraint. Vector ids are
 * `sha256hex(messageId).slice(0, 56) + ".<chunk>"` (store.vectorIdsForMessage), a fixed
 * 58 chars for an id of ANY length, and the raw id rides only in vector METADATA, which
 * is never an id and is never filtered on. D1's `message_id` is TEXT with no length
 * bound. Nothing downstream of the store needed the old 64-char cutoff.
 *
 * What DOES bound the id is the R2 attachment key, `att/<messageId>/<n>-<name>`, against
 * R2's 1024-byte key limit, and R2 counts that limit in BYTES.
 *
 * NEITHER count can actually cross it, and the honest arithmetic is worth writing down:
 * 255 UTF-16 units is at most 765 UTF-8 bytes (3-byte BMP characters are one unit each;
 * astral characters are two units and four bytes, so they top out lower), which with the
 * prefix, index, and sanitized 100-char filename reaches about 873 bytes. So a
 * char-counted cap would ALSO have held. The budget is counted in bytes anyway for two
 * reasons: the guarantee becomes exact instead of resting on a 150-byte slack factor
 * that a later change to the filename cap could quietly eat, and the stored id gets a
 * hard byte bound for the D1 index. Message-IDs are ASCII by RFC 5322, so for every real
 * id the two counts are identical; the distinction only decides what happens to a
 * malformed header.
 *
 * 255 also sits far above any Message-ID observed in production -- the longest GitHub
 * thread root measured is under 100 chars, and RFC 5322 folds the whole header line at
 * 998. Past the budget we still hash, so identity and dedup survive even an absurd
 * header; that path is a documented, tested refusal rather than the invisible cliff #486
 * filed.
 */
export const MAX_STORED_MESSAGE_ID_BYTES = 255;

/** The pre-#486 cutoff, in JS string length, because that is exactly what the old code
 *  compared. Ids longer than this MAY already be stored under their sha256. */
const LEGACY_COLLAPSE_ABOVE = 64;

const TE = new TextEncoder();

/** A CR or LF inside a stored id cannot survive the RFC822 projection (#494).
 *  `rfc822Project` neutralizes both to a space before it emits the header (correct, and
 *  the reason this is NOT header injection), so an IMAP client is served an id that
 *  differs from the stored one, replies with an `In-Reply-To` that can never match it,
 *  and forks the thread. Tested on the TRIMMED form: trim() already removes leading and
 *  trailing breaks, so only an INTERIOR break can reach the header. */
const LINE_BREAK = /[\r\n]/;

/** A non-ASCII id cannot be represented in a header we are allowed to serve either
 *  (#500). RFC 6532 makes such an id LEGAL for an internationalized message, so this is
 *  a limitation of what our door can carry, not a judgement that the sender is wrong:
 *  `Message-ID` and `In-Reply-To` are structured fields, so RFC 2047 encoding them is a
 *  MUST NOT (RFC 2047 section 5), and RFC 6855 forbids sending UTF-8 to a client that
 *  has not enabled `UTF8=ACCEPT`, which our door does not offer. Measured on the live
 *  door: emitted as stored, such an id crashed the FETCH outright; ASCII-replaced to
 *  keep the wire legal, it came back `na??ve-...` and a real client's reply matched
 *  nothing. When #504 lands and the door can carry those bytes, "representable" widens
 *  and this trigger narrows on its own. */
function isAsciiId(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 127) return false;
  }
  return true;
}

/**
 * The stored FORM of an id: VERBATIM unless it cannot be represented (#486, #494, #500).
 *
 * This is the one rule, in one place, and it is PURE: no store lookup, so thread
 * resolution can apply exactly the same transform to an `in_reply_to` / `references`
 * entry before it tries to match a parent row (store.resolveThreadId). Without that,
 * collapsing an id here would simply trade one fork for another: a reply quoting the
 * sender's own raw id would no longer match the collapsed parent.
 *
 * `normalizeMessageId` layers the legacy existence check on top; that check is about
 * WHICH row an already-stored header lives in, not about what is representable.
 */
export async function representableId(stripped: string): Promise<string> {
  if (!stripped) return stripped;
  if (TE.encode(stripped).length > MAX_STORED_MESSAGE_ID_BYTES) return await sha256hex(stripped);
  if (LINE_BREAK.test(stripped)) return await sha256hex(stripped);
  if (!isAsciiId(stripped)) return await sha256hex(stripped);
  return stripped;
}

/**
 * The ONE place a Message-ID header becomes a stored id (#486). Both ingest paths (the
 * inbound transport seam here, and the IMAP APPEND import in api.ts) call it, so the two
 * cannot drift.
 *
 * WHY VERBATIM: the Message-ID is the only machine-parseable handle a sender gives us.
 * GitHub encodes `owner/repo/{issues,pull}/N@github.com` in it, and the old 64-char
 * collapse destroyed that structure for long ids with no error anywhere -- a consumer
 * keying on the structured id worked until a repo name or issue number crossed a length
 * it could not see, then silently stopped seeing new items. Keeping the header also fixes
 * THREADING for those ids: `in_reply_to` is stored raw, so a reply to a collapsed parent
 * never matched the parent row and started its own thread.
 *
 * LEGACY MERGE: a message ingested BEFORE this change already lives under its sha256. A
 * redelivery of that exact header must merge into that row (delivered_to, #178), not fork
 * a second copy under the raw id, so ids in the legacy range get one indexed existence
 * check against the hash first. A miss -- every id first seen from here on -- stores the
 * raw header. The check is scoped to ids over the old cutoff and disappears from practice
 * as those rows age out.
 */
export async function normalizeMessageId(env: Env, raw: string | undefined | null): Promise<string> {
  // `bare` is EXACTLY the string the pre-#486 code keyed on: <>-stripped, NOT trimmed.
  // The legacy lookup below must hash that string, or for a header that arrived with
  // surrounding whitespace it hashes something the old code never stored and misses the
  // very row it exists to find. What we STORE is the trimmed form, which is what
  // in_reply_to / references are compared as at thread resolution.
  const bare = (raw ?? "").replace(/[<>]/g, "");
  const stripped = bare.trim();
  if (!stripped) return crypto.randomUUID();
  if (TE.encode(stripped).length > MAX_STORED_MESSAGE_ID_BYTES) return await sha256hex(stripped);
  if (bare.length > LEGACY_COLLAPSE_ABOVE) {
    const legacy = await sha256hex(bare);
    if (await store.messageExists(env, legacy)) return legacy;
  }
  // The SAME collapse the byte budget uses, for the other two ways an id cannot be
  // represented: it cannot survive a header (#494, an interior CR/LF) or it cannot be
  // served in one at all (#500, non-ASCII). Either way the stored id is its sha256,
  // plain ASCII hex, which round-trips the projection exactly. One rule to state:
  // verbatim unless the id cannot be represented. representableId() IS that rule, and
  // thread resolution applies the identical function to the ids it matches against.
  //
  // Deliberately AFTER the legacy lookup, not folded into the budget branch above: a
  // pre-#486 row already lives under sha256(bare), and jumping the queue would fork a
  // second row for the same header instead of merging into it (#178). The legacy hash
  // is hex too, so returning it satisfies the round-trip guarantee just as well. Both
  // existing branches are left exactly as they were.
  return await representableId(stripped);
}

export async function sha256hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Split text into overlapping windows (~chunk chars, overlap chars carried over)
// on whitespace boundaries where possible. bge-base handles ~512 tokens, so a
// 1200-char window stays comfortably under the limit.
// Moved to embedtext.ts (#813) so the offline recall eval can import it with no other module.
export { chunkText } from "./embedtext";

/**
 * Extract the bare address from a From value that may carry a display name
 * (`"Cloudflare" <noreply@notify.cloudflare.com>` -> `noreply@notify.cloudflare.com`),
 * so allowlist/DMARC-style matching sees the address, not the label. `from` is now the
 * raw From HEADER (see index.ts), so trust MUST parse it; a bare address passes through
 * unchanged. `[^<>]+` (not `[^>]+`) keeps the match linear (no ReDoS on a "<"-heavy label).
 */
export function bareAddress(from: string): string {
  const angle = from.match(/<([^<>]+)>/);
  return (angle ? angle[1] : from).trim().toLowerCase();
}

/** Longest From value the trust check will parse; longer is never trusted. */
export const MAX_FROM_LENGTH = 2048;

/**
 * `from` with every quoted-string removed (backslash escapes honoured), or null when a
 * quote is unterminated. ONE linear pass: the From is attacker input, and a regex that
 * restarts its scan at every quote is polynomial on `"` followed by many `\"`.
 */
export function stripQuotedStrings(from: string): string | null {
  const out: string[] = [];
  const n = from.length;
  let start = 0;
  let i = 0;
  while (i < n) {
    if (from[i] !== '"') { i++; continue; }
    out.push(from.slice(start, i));
    let j = i + 1;
    while (j < n && from[j] !== '"') j += from[j] === "\\" ? 2 : 1;
    if (j >= n) return null; // unterminated quoted-string
    i = j + 1;
    start = i;
  }
  out.push(from.slice(start));
  return out.join("");
}

/**
 * The one address in a From value, or null when it does not hold exactly one usable
 * addr-spec. A value over MAX_FROM_LENGTH, or with an unterminated quote, is null.
 * Quoted display names are removed first (they may contain "@" or ","), then a value
 * with more than one "@" or "<" is refused: `a@evil.example, CEO <ceo@ours>` must not
 * be read as ours.
 */
export function singleFromAddress(from: string): string | null {
  if (from.length > MAX_FROM_LENGTH) return null;
  const unquoted = stripQuotedStrings(from);
  if (unquoted === null) return null;
  if ((unquoted.match(/@/g) ?? []).length !== 1) return null;
  if ((unquoted.match(/</g) ?? []).length > 1) return null;
  const addr = bareAddress(unquoted);
  return /^[^\s@<>,;:"()[\]]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(addr) ? addr : null;
}

const ATEXT = "A-Za-z0-9!#$%&'*+/=?^_`{|}~-";
const STRICT_ADDR = new RegExp("^[" + ATEXT + "]+(?:\\.[" + ATEXT + "]+)*@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+$");
// A display atom: no control character, space, NBSP, or RFC 5322 special other than ".".
const STRICT_ATOM = /^[^\u0000-\u0020\u007f\u00a0()<>[\]:;@\\,"]+$/;
// One quoted string: no control character, no angle bracket, backslash escapes honoured.
const STRICT_QUOTED = /^"(?:[^"\\\u0000-\u001f\u007f<>]|\\[^\u0000-\u001f\u007f])*"$/;

/**
 * The address of a STRICTLY shaped From, else null. Strict means exactly one of:
 *  - a bare `local@domain`, or
 *  - an optional display name (plain atoms separated by single spaces, OR one well-formed
 *    quoted string with no angle bracket inside) followed by exactly one `<local@domain>`,
 *    with nothing after the closing bracket.
 * No comment, group, semicolon, route, control character or second bracket pair. The Sent
 * import accepts only this shape, so every reader of the stored From (bareFromLower, the SQL
 * twin, postal-mime) reads the same one address. Linear; the address is lower-cased.
 */
export function strictFromAddress(from: string): string | null {
  if (from.length === 0 || from.length > MAX_FROM_LENGTH) return null;
  let addr: string;
  if (!from.endsWith(">")) {
    addr = from;
  } else {
    const lt = from.lastIndexOf("<");
    if (lt < 0) return null;
    addr = from.slice(lt + 1, -1);
    let name = from.slice(0, lt);
    if (name.length > 0) {
      if (!name.endsWith(" ")) {
        if (!name.endsWith('"')) return null; // an atom directly against the bracket is not strict
      } else {
        name = name.slice(0, -1);
      }
      if (name.startsWith('"')) {
        if (!STRICT_QUOTED.test(name)) return null;
      } else {
        if (name.length === 0) return null;
        for (const atom of name.split(" ")) if (!STRICT_ATOM.test(atom)) return null;
      }
    }
  }
  if (!STRICT_ADDR.test(addr)) return null;
  return addr.replace(/[A-Z]+/g, (c) => c.toLowerCase());
}

/** An authenticated domain aligns with the From domain when they are equal or one is a
 *  subdomain of the other. Each relation needs DNS control under the From domain or
 *  under a parent that holds it, so no public suffix list is needed. Siblings
 *  (a.example.com vs b.example.com) do not align here; DMARC pass covers them. */
export function domainsAlign(authDomain: string | undefined, fromDomain: string): boolean {
  const a = (authDomain ?? "").trim().toLowerCase();
  if (!a) return false;
  return a === fromDomain || fromDomain.endsWith("." + a) || a.endsWith("." + fromDomain);
}

export interface TrustAuth {
  spf: string;
  dkim: string;
  dmarc: string;
  dkimDomains?: string[];
  dmarcFrom?: string;
}

/**
 * Sender trust decision. `trusted` says the header From holds exactly one address, it
 * is on TRUSTED_SENDER_DOMAINS, AND one of these passed for that From domain:
 *
 *  - DMARC pass whose header.from IS the From domain, or
 *  - the FIRST DKIM verdict is pass and a passing d= aligns with the From domain.
 *
 * SPF is NOT a trust leg. The SPF entries in CF's Authentication-Results (and
 * Received-SPF) echo the HELO and MAIL FROM the sender chose, unescaped, so they cannot
 * be parsed unambiguously (see parseAuthResults). DMARC pass already covers an aligned
 * SPF pass for any domain that publishes DMARC. Cost, by design: an allowlisted domain
 * with no DMARC record and no aligned DKIM signature is never trusted.
 *
 * Also never trusted: a pass for an unrelated domain, bare verdict strings with no
 * domain, and spf=none && dkim=none.
 *
 * `allowlistEnv` is `env.TRUSTED_SENDER_DOMAINS`, read on the INGEST path, so an
 * ABSENT value must not throw (#473): absent reads exactly like the shipped "", an
 * empty allowlist, so nothing is trusted (fail closed).
 */
export function isTrusted(from: string, auth: TrustAuth, allowlistEnv: string | undefined): boolean {
  const domains = (allowlistEnv ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const addr = singleFromAddress(from);
  if (!addr) return false;
  const onAllowlist = domains.some((d) => addr === d || addr.endsWith("@" + d));
  if (!onAllowlist) return false;
  const fromDomain = addr.slice(addr.lastIndexOf("@") + 1);
  const dmarcOk = auth.dmarc === "pass" && (auth.dmarcFrom ?? "").trim().toLowerCase() === fromDomain;
  const dkimOk = auth.dkim === "pass" && (auth.dkimDomains ?? []).some((d) => domainsAlign(d, fromDomain));
  return dmarcOk || dkimOk;
}

// --- Body cleaning ---

/** RFC 5322 quoted previous text, not MCP JSON-RPC log markers (>>> / <<<). */
function isQuotedReplyLine(line: string): boolean {
  const t = line.trimStart();
  if (!t.startsWith(">")) return false;
  // MCP tools log >>> request / <<< response JSON-RPC lines; keep in stored body.
  if (/^>{3}\s*\{/.test(t) || /^<{3}\s*\{/.test(t)) return false;
  return /^>+(\s|$)/.test(t);
}

export function cleanBody(raw: string): string {
  // Strip sig block (RFC 3676 "-- \n" delimiter)
  const sigIdx = raw.indexOf("\n-- \n");
  const stripped = sigIdx !== -1 ? raw.slice(0, sigIdx) : raw;
  return stripped
    .split("\n")
    .filter((l) => !isQuotedReplyLine(l))
    .join("\n")
    .trim();
}

// The stored date of a message: its Date header when that parses to a valid
// instant, else the time it was received. postal-mime passes an unparseable Date
// header through as its raw string, so this is the one place that decides.
export function messageDate(raw: string | undefined, receivedAt: Date): string {
  const t = raw && raw.trim() ? new Date(raw).getTime() : NaN;
  return Number.isNaN(t) ? receivedAt.toISOString() : new Date(t).toISOString();
}

// Longest HTML input converted to text. The stored bodyHtml keeps the same bound
// (ingest.ts), and at most 32,000 characters of the result are kept.
export const HTML_TO_TEXT_MAX_INPUT = 512_000;

// Work counter for the converter's scans (#923). It is null except inside
// measureHtmlToTextWork, so in normal use scanIndexOf costs one null check per call.
// The running-time tests bound this count, which is the same on every run, instead of
// wall time, which machine load moves (#911, #923).
let scanWork: { chars: number } | null = null;

/** String.prototype.indexOf that, while measured, adds the characters it examined:
 *  from `from` to the end of the match, or to the end of `s` when there is none. */
export function scanIndexOf(s: string, needle: string, from: number): number {
  const r = s.indexOf(needle, from);
  if (scanWork) {
    const f = Math.min(Math.max(from, 0), s.length);
    scanWork.chars += r === -1 ? s.length - f : r + needle.length - f;
  }
  return r;
}

/** For tests: runs `fn` with the counter on and returns the characters that the
 *  converter's scans examined. */
export function measureHtmlToTextWork(fn: () => void): number {
  const prev = scanWork;
  const w = { chars: 0 };
  scanWork = w;
  try {
    fn();
  } finally {
    scanWork = prev;
  }
  return w.chars;
}

// ASCII-only lower-casing. It keeps every index aligned with the input, which
// String.prototype.toLowerCase does not promise for all of Unicode.
function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

function isWordChar(c: string | undefined): boolean {
  return c !== undefined && /[A-Za-z0-9_]/.test(c);
}

// Remove <script>...</script> and <style>...</style> blocks in one left-to-right
// pass: an opener is "<name" followed by a non-word character, up to the next ">";
// the block ends at the first "</name" followed by optional whitespace and ">". An
// opener with no end tag is left for the tag pass. Every search resumes where the
// last one stopped, so the pass is linear in the input.
function dropBlocks(src: string): string {
  const lower = asciiLower(src);
  const names = ["script", "style"];
  const closeAt: Record<string, { from: number; at: number }> = {};
  const findClose = (name: string, from: number): number => {
    const c = closeAt[name];
    if (c && from >= c.from && (c.at === -1 || from <= c.at)) return c.at;
    let p = from;
    for (;;) {
      p = scanIndexOf(lower, "</" + name, p);
      if (p === -1) break;
      const q0 = p + 2 + name.length;
      let q = q0;
      while (q < lower.length && /\s/.test(lower[q])) q++;
      if (scanWork) scanWork.chars += q - q0;
      if (lower[q] === ">") break;
      p += 1;
    }
    closeAt[name] = { from, at: p };
    return p;
  };
  let out = "";
  let i = 0;
  let gtFrom = -1;
  let gtAt = -1;
  for (;;) {
    const lt = scanIndexOf(lower, "<", i);
    if (lt === -1) break;
    const name = names.find((n) => lower.startsWith(n, lt + 1) && !isWordChar(lower[lt + 1 + n.length]));
    if (name) {
      const from = lt + 1 + name.length;
      if (!(gtAt === -1 ? gtFrom !== -1 && from >= gtFrom : from >= gtFrom && from <= gtAt)) {
        gtFrom = from;
        gtAt = scanIndexOf(lower, ">", from);
      }
      if (gtAt !== -1) {
        const close = findClose(name, gtAt + 1);
        if (close !== -1) {
          out += src.slice(i, lt);
          i = scanIndexOf(lower, ">", close) + 1;
          continue;
        }
      }
    }
    out += src.slice(i, lt + 1);
    i = lt + 1;
  }
  return out + src.slice(i);
}

// Remove every "<...>" tag (at least one character between the brackets) in one
// left-to-right pass. A "<" with no ">" after it, or directly followed by ">", is
// text. One pass leaves no tag behind: removing a tag never joins a "<" to a later
// ">" that it could not already reach.
function dropTags(src: string): string {
  let out = "";
  let i = 0;
  for (;;) {
    const lt = scanIndexOf(src, "<", i);
    if (lt === -1) return out + src.slice(i);
    const gt = scanIndexOf(src, ">", lt + 1);
    if (gt === -1) return out + src.slice(i);
    if (gt === lt + 1) {
      out += src.slice(i, gt);
      i = gt;
      continue;
    }
    out += src.slice(i, lt);
    i = gt + 1;
  }
}

export function htmlToText(html: string): string {
  // Drop <script>/<style> blocks and their contents, then turn <br> and </p> into
  // newlines, then strip the remaining tags. Each pass walks the input once, so the
  // time is linear in its length; the input is bounded first. The end-tag match
  // allows whitespace before ">" so "</script >" is removed too. Body is stored for
  // FTS and embeddings, not rendered.
  const src = html.length > HTML_TO_TEXT_MAX_INPUT ? html.slice(0, HTML_TO_TEXT_MAX_INPUT) : html;
  let out = dropBlocks(src)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p\s*>/gi, "\n");
  out = dropTags(out);

  // Decode named entities. Decode &amp; LAST so an entity revealed by an earlier
  // pass (e.g. "&amp;lt;" -> "&lt;") is not then itself re-decoded.
  out = out
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");

  return out.trim();
}
