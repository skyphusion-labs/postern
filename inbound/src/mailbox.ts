// The mailbox send/reply API (docs/CONTRACT.md sections 3-4, issues #26/#27).
// send()/reply() are the write half of the one structured channel:
//   validate -> resolveFrom -> generate Message-ID -> dispatch() -> store.put(outbound)
// so the sent copy lands in the same store, threaded into the conversation. The
// validation (and the ReDoS-safe address regex) mirrors the standalone send
// worker; header construction is injection-safe (CRLF rejected) so a caller
// cannot smuggle extra headers.

import * as store from "./store";
import { htmlToText, cleanBody } from "./ingest";
import { selectTransport, type OutboundMessage, type OutboundAttachment } from "./transport/index";
import { sha256Hex, type BoundIdentity } from "./sendidentity";
import * as sendrecord from "./sendrecord";
import { sanitizeHtml } from "./sanitize-html";
import { allowedFromDomain } from "./fromdomain";
import { headerNameProblem } from "./headernames";

export interface EmailAddress {
  email: string;
  name?: string;
}

/**
 * One outbound attachment on a send (#70). `content` is standard base64 (no line
 * wrapping) over JSON, mirroring the inbound ParsedInbound attachment shape; the
 * selected transport decodes it to bytes. filename/mimeType are optional and the
 * transport fills sane defaults. Same shape the relay forwards from a real MUA.
 */
export type SendAttachment = OutboundAttachment;

export interface SendRequest {
  to: string | string[];
  from?: string | EmailAddress;
  replyTo?: string | EmailAddress;
  cc?: string | string[];
  bcc?: string | string[];
  subject?: string;
  html?: string;
  text?: string;
  headers?: Record<string, string>;
  attachments?: SendAttachment[];
  /** Stored message to quote as a forward. Recipients remain caller-selected. */
  forwardMessageId?: string;
  /** #986: retry-safe send. The same key from the same credential and From reconciles to
   *  ONE send record; never to a second send. 1-128 chars of A-Z a-z 0-9 . _ : - */
  idempotencyKey?: string;
}

export interface ReplyRequest {
  /** message_id of the stored message being replied to. */
  messageId: string;
  html?: string;
  text?: string;
  /** Optional From override (must be on ALLOWED_FROM_DOMAIN); else DEFAULT_FROM. */
  from?: string | EmailAddress;
  cc?: string | string[];
  bcc?: string | string[];
  /** replyAll derives original To/Cc recipients server-side, excluding the sender. */
  mode?: "reply" | "replyAll";
  /** Append a server-built quote from stored state. */
  quoteOriginal?: boolean;
  /** Same attachments shape as send (#363): base64 over JSON, worker-authoritative caps. */
  attachments?: SendAttachment[];
  /** #986: same retry-safe key as SendRequest.idempotencyKey. */
  idempotencyKey?: string;
}

export interface SendResult {
  messageId: string;
  /** Null only when the provider accepted the send and the Sent-copy save failed
   *  (`sentCopy: false`): there is no stored thread to name (#986). */
  threadId: string | null;
  /** #986: the durable send record. GET /api/sends/{sendId} reads it. Server-minted,
   *  random; not the Message-ID and not the idempotency key. */
  sendId: string;
  /** #986: always "accepted" on a 2xx send: the provider took it. */
  state: "accepted";
  /** #986: false when the provider accepted but saving the Sent copy failed. The mail WAS
   *  sent; it is not in this mailbox's Sent folder. */
  sentCopy: boolean;
  /** #986: true when this answer is the replay of an earlier accepted send for the same key. */
  replayed: boolean;
  /** Present only on a send_as send (#740 S4): the agent identity that actually sent
   *  it, written as the RFC 5322 `Sender:` header, while `from` is the human. */
  sender?: string;
  /**
   * The From address this send actually used, after identity binding (#804).
   * A registry token's bound address wins over any caller-supplied from, and
   * this is that address: the same string stored on the outbound copy. Callers
   * thread on messageId. They learn which identity the mail went out as here.
   */
  from: string;
  providerMessageId?: string;
}

/** Thrown for caller-fixable problems; carries a stable code + HTTP status. */
export class MailboxError extends Error {
  readonly code: string;
  readonly status: number;
  /** #986: the send record this error is about, when there is one. Safe to show its owner. */
  sendId?: string;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "MailboxError";
    this.code = code;
    this.status = status;
  }
}

// Deliberately permissive address check; linear (no ReDoS): dot-free labels
// joined by literal dots, so no two adjacent quantifiers share a class.
const EMAIL_RE = /^[^@\s]+@[^@\s.]+(?:\.[^@\s.]+)+$/;
const MAX_RECIPIENTS = 50;
// Attachment limits. CF Email Sending caps a whole message (body + attachments)
// near 25 MiB and throws E_CONTENT_TOO_LARGE past it; we reject early on the
// decoded attachment total so a caller gets a clean 413 instead of a provider
// error, and bound the count so a request cannot carry thousands of tiny parts.
export const MAX_ATTACHMENTS = 20;
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
// Defense in depth against header injection: any CR/LF in a single-line field
// could smuggle extra headers or split the message. Reject outright.
const CRLF_RE = /[\r\n]/;

function rejectCRLF(label: string, value: string): void {
  if (CRLF_RE.test(value)) {
    throw new MailboxError("E_VALIDATION_ERROR", `${label} must not contain line breaks`);
  }
}

function asArray(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

function validateRecipients(label: string, list: string[]): void {
  for (const addr of list) {
    if (typeof addr !== "string" || !EMAIL_RE.test(addr.trim())) {
      throw new MailboxError("E_VALIDATION_ERROR", `invalid ${label} address`);
    }
  }
}

// The number of bytes a base64 string decodes to. atob throws on non-base64
// input, which we surface as a clean validation error (never a 500). Standard
// base64 only (no line wrapping), matching the inbound ParsedInbound shape.
function base64ByteLength(b64: string): number {
  return atob(b64).length;
}

// The decoded bytes of a validated base64 attachment, for the STORE (#470). The
// transport takes the base64 form and decodes its own copy for the wire; the store
// needs raw bytes, because store.put persists attachments exactly the way ingest
// does (metadata rows + R2 objects). Only ever called on content validateAttachments
// already ran atob over, so it cannot throw here.
function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

/**
 * Validate + normalize the attachments array (#70). Returns undefined when there
 * are none (so the no-attachment send path is byte-for-byte unchanged). Enforces
 * count, per-field CRLF safety, valid base64, and the decoded-size cap.
 */
function validateAttachments(input: unknown): OutboundAttachment[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input)) {
    throw new MailboxError("E_VALIDATION_ERROR", "attachments must be an array");
  }
  if (input.length === 0) return undefined;
  if (input.length > MAX_ATTACHMENTS) {
    throw new MailboxError("E_VALIDATION_ERROR", `too many attachments (max ${MAX_ATTACHMENTS})`);
  }

  let totalBytes = 0;
  const out: OutboundAttachment[] = [];
  for (let i = 0; i < input.length; i++) {
    const raw = input[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new MailboxError("E_VALIDATION_ERROR", `attachment ${i} must be an object`);
    }
    const a = raw as Record<string, unknown>;
    if (typeof a.content !== "string" || a.content === "") {
      throw new MailboxError("E_FIELD_MISSING", `attachment ${i} content (base64) is required`);
    }
    let byteLen: number;
    try {
      byteLen = base64ByteLength(a.content);
    } catch {
      throw new MailboxError("E_VALIDATION_ERROR", `attachment ${i} content is not valid base64`);
    }
    totalBytes += byteLen;
    if (totalBytes > MAX_ATTACHMENT_BYTES) {
      throw new MailboxError("E_PAYLOAD_TOO_LARGE", `attachments exceed ${MAX_ATTACHMENT_BYTES} bytes`, 413);
    }

    const att: OutboundAttachment = { content: a.content };
    if (a.filename !== undefined) {
      if (typeof a.filename !== "string") {
        throw new MailboxError("E_VALIDATION_ERROR", `attachment ${i} filename must be a string`);
      }
      rejectCRLF(`attachment ${i} filename`, a.filename);
      att.filename = a.filename;
    }
    if (a.mimeType !== undefined) {
      if (typeof a.mimeType !== "string") {
        throw new MailboxError("E_VALIDATION_ERROR", `attachment ${i} mimeType must be a string`);
      }
      rejectCRLF(`attachment ${i} mimeType`, a.mimeType);
      att.mimeType = a.mimeType;
    }
    out.push(att);
  }
  return out;
}

function resolveFrom(env: Env, from: SendRequest["from"], bound?: BoundIdentity): EmailAddress {
  // A per-identity send token binds the From AUTHORITATIVELY (#28): the token's
  // identity overrides any caller-supplied From, so a token cannot send as anyone
  // else. The bound address still flows through the SAME validation below (shape,
  // ALLOWED_FROM_DOMAIN, CRLF), so a misconfigured registry From fails loud, never
  // silently sends from a bad address.
  if (bound) {
    from = bound.displayName ? { email: bound.from, name: bound.displayName } : bound.from;
  }
  // No configured domain means no send is authorizable: refuse (500, operator config
  // error) before a transport is touched, never default to someone else's domain (#615).
  const allowedDomain = allowedFromDomain(env);
  if (!allowedDomain) {
    throw new MailboxError("E_INTERNAL_SERVER_ERROR", "ALLOWED_FROM_DOMAIN is not configured", 500);
  }
  const fallback = env.DEFAULT_FROM || `noreply@${allowedDomain}`;

  let email: string;
  let name: string | undefined;
  if (from === undefined) {
    email = fallback;
    name = env.DEFAULT_FROM_NAME;
  } else if (typeof from === "string") {
    email = from;
  } else {
    email = from.email;
    name = from.name;
  }

  email = (email ?? "").trim();
  if (!EMAIL_RE.test(email)) {
    throw new MailboxError("E_VALIDATION_ERROR", "invalid from address");
  }
  const domain = email.split("@")[1].toLowerCase();
  if (domain !== allowedDomain) {
    throw new MailboxError("E_SENDER_NOT_ALLOWED", `from address must be on @${allowedDomain}`, 403);
  }
  if (name !== undefined) rejectCRLF("from name", name);
  return name ? { email, name } : { email };
}

function toAddress(v: string | EmailAddress | undefined): EmailAddress | undefined {
  if (v === undefined) return undefined;
  return typeof v === "string" ? { email: v } : v;
}

// The first bare address from a raw address-list header (Reply-To / From), for
// routing a reply (#189). A display name may legally contain a comma
// ("Doe, Jane" <jane@x>), so match an angle address against the WHOLE string
// first (section 10.1: never naively split), and only a bare, angle-less header
// falls back to the first comma-token. The result flows through
// validateRecipients like any address.
function firstAddress(raw: string): string {
  // [^<>] (not [^>]) so backtracking cannot rescan overlapping spans; the
  // Reply-To/From header is sender-controlled (same ReDoS shape as alert #26).
  const angle = raw.match(/<([^<>]+)>/);
  if (angle) return angle[1].trim();
  return (raw.split(",")[0] ?? "").trim();
}

/**
 * Bare addresses from a raw address-list header, preserving first-seen order.
 * Builds the display-name "remainder" (the text outside any <...> group) by
 * slicing around the SAME match positions used to pull the angle addresses,
 * rather than a second independent regex.replace pass over the whole string:
 * two separate regex passes over attacker-controlled header text is exactly
 * the "incomplete multi-character sanitization" shape a static scanner (and a
 * crafted header) can catch out on overlapping/adjacent matches, even though
 * this value is never rendered as HTML (it only feeds EMAIL_RE below).
 */
function addresses(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const angleRe = /<([^<>]+)>/g;
  let match: RegExpExecArray | null;
  let cursor = 0;
  let remainder = "";
  while ((match = angleRe.exec(raw)) !== null) {
    out.push(match[1].trim());
    remainder += raw.slice(cursor, match.index);
    cursor = angleRe.lastIndex;
  }
  remainder += raw.slice(cursor);
  for (const part of remainder.split(",")) {
    const bare = part.trim();
    if (bare && EMAIL_RE.test(bare)) out.push(bare);
  }
  return dedupeRecipients(out);
}

function dedupeRecipients(list: string[], exclude: string[] = []): string[] {
  const seen = new Set(exclude.map((a) => a.trim().toLowerCase()));
  const out: string[] = [];
  for (const raw of list) {
    const value = raw.trim();
    const key = value.toLowerCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

function quotedText(original: store.StoredMessage, forwarded = false): string {
  const source = original.bodyText.trim() || htmlToText(original.bodyHtml ?? "").trim();
  const lines = source.split(/\r?\n/).map((line) => `> ${line}`).join("\n");
  if (forwarded) {
    return [
      "---------- Forwarded message ----------",
      `From: ${original.from}`,
      `Date: ${original.date}`,
      `Subject: ${original.subject}`,
      `To: ${original.to}`,
      original.cc ? `Cc: ${original.cc}` : "",
      "",
      source,
    ].filter((line, index) => line !== "" || index > 4).join("\n");
  }
  return `On ${original.date}, ${original.from} wrote:\n${lines}`;
}

function appendQuote(
  original: store.StoredMessage,
  html: string | undefined,
  text: string | undefined,
  forwarded = false,
): { html?: string; text?: string } {
  const quote = quotedText(original, forwarded);
  if (html !== undefined) {
    const safeQuote = escapeHtml(quote).replace(/\r?\n/g, "<br>");
    return { html: `${html}<br><br><blockquote>${safeQuote}</blockquote>`, text };
  }
  return { html, text: `${text ?? ""}\n\n${quote}`.trim() };
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// A Message-ID we generate for outbound mail so it dedups, threads, and stores
// like any received message. Domain taken from the From so it is well-formed.
function generateMessageId(fromEmail: string): string {
  const domain = fromEmail.split("@")[1] || "localhost";
  return `${crypto.randomUUID()}@${domain}`;
}

/** Body text we persist for the sent copy (FTS/threading), mirroring ingest. */
function deriveBodyText(html?: string, text?: string): string {
  const raw = text ?? htmlToText(html ?? "");
  return cleanBody(raw).slice(0, 32_000);
}


/**
 * WHOSE stored mail a write path may read when it quotes one (a reply target, a forward
 * source). Refs GHSA-49mc-vh6w-95h4.
 *
 * The estate case is the LITERAL `"estate"`, not an absent argument and not an empty
 * array, so it cannot be reached by omission: a bare address is not assignable to this
 * type, and a member scope must be written as a one-element array. Every caller therefore
 * states which of the two it is.
 *
 * `"addressing"` is the third literal: a caller that may SEND but not READ (a static
 * send-only token). It may reply to a stored message, because a reply goes to people
 * already on that thread, but nothing from the message comes back out: the target is
 * looked up only to address the reply, caller cc/bcc and quoteOriginal are refused, and a
 * forward source is not found (a forward IS the body, sent where the caller chooses).
 */
export type MessageReadScope = readonly string[] | "estate" | "addressing";

/**
 * The audit half of a quote that reaches a GRANTED address (#740 S3). `addresses` are the
 * quote-granted addresses the caller's scope was widened by. When the stored message a
 * reply or forward resolves to is reachable through one of them, `record` writes one
 * audit row BEFORE dispatch and throws if it cannot, so no audit means no send. The row
 * records an ATTEMPT: a dispatch that then fails leaves it in place.
 */
export interface QuoteAudit {
  addresses: readonly string[];
  record: (messageId: string, op: "reply" | "forward", address: string) => Promise<void>;
}

/**
 * The send_as half of a send or reply (#740 S4). `addresses` are the addresses the
 * caller's identity holds an ACTIVE `send_as` grant on. When the caller names one of
 * them as `from`, the mail goes out with From = that address and the HUMAN's display
 * name (never the caller's), Sender = the identity itself, and Reply-To = the human.
 * `displayName` looks up the human's name; `record` writes the audit row BEFORE
 * dispatch and throws if it cannot (no audit, no send).
 */
export interface SendAs {
  addresses: readonly string[];
  displayName: (address: string) => Promise<string | undefined>;
  record: (address: string, op: "send" | "reply") => Promise<void>;
}

interface Delegated {
  from: EmailAddress;
  sender: EmailAddress;
  address: string;
}

/** Resolve a send_as From, or null for an ordinary send (resolveFrom then applies). */
async function delegatedFrom(
  env: Env,
  requested: SendRequest["from"],
  identity: BoundIdentity | undefined,
  sendAs: SendAs | undefined,
): Promise<Delegated | null> {
  if (!identity || !sendAs || requested === undefined) return null;
  const email = (typeof requested === "string" ? requested : requested.email ?? "").trim().toLowerCase();
  if (!email || email === identity.from.trim().toLowerCase()) return null;
  if (!sendAs.addresses.includes(email)) return null;
  // The transport must be able to say who really sent it. Refused here, before the
  // audit row and before any dispatch, never sent without a Sender (Conrad's S4 ruling).
  if (!selectTransport(env).canSetSender) {
    throw new MailboxError(
      "E_SEND_AS_UNSUPPORTED",
      "send_as needs an outbound transport that can set the Sender header; the Cloudflare Email " +
        "Sending transport cannot (it has no Sender field or allowlisted header). Use " +
        "OUTBOUND_TRANSPORT=relay, or send as your own address",
      422,
    );
  }
  const name = await sendAs.displayName(email);
  // The same shape, domain and CRLF checks every From gets, with no bound override.
  const from = resolveFrom(env, name ? { email, name } : email, undefined);
  const sender = resolveFrom(
    env,
    identity.displayName ? { email: identity.from, name: identity.displayName } : identity.from,
    undefined,
  );
  return { from, sender, address: email };
}

/** Record the quote when the message is reachable through a granted address. */
async function auditQuote(
  env: Env,
  messageId: string,
  op: "reply" | "forward",
  audit: QuoteAudit | undefined,
): Promise<void> {
  if (!audit) return;
  for (const address of audit.addresses) {
    if (await store.messageAccessible(env, messageId, [address])) {
      await audit.record(messageId, op, address);
      return;
    }
  }
}

/**
 * Read the message a write path is about to quote, under that path's scope.
 *
 * `"estate"` means there is no bound member to scope to: a static operator/IMAP token, or
 * the same-account `MailboxService` RPC entrypoint, both of which are estate-wide by
 * construction. Anything else is a member scope and goes through the scoped reader, which
 * answers null for a message the member is not a party to. Null is then the SAME
 * E_NOT_FOUND the caller gets for an id that does not exist, so the refusal leaks nothing.
 */
async function readQuotable(
  env: Env,
  messageId: string,
  readScope: MessageReadScope,
  agentGuard?: store.AgentGuard,
): Promise<store.StoredMessage | null> {
  // An addressing-only caller quotes nothing: the answer is the plain not-found.
  if (readScope === "addressing") return null;
  // #853: a message in a human-only thread is not there for an agent, the same not-found.
  if (agentGuard && (await store.agentHidden(env, messageId, agentGuard))) return null;
  return readScope === "estate"
    ? await store.getUnscoped(env, messageId)
    : await store.get(env, messageId, readScope);
}

/**
 * Send a new message. validate -> resolveFrom -> Message-ID -> dispatch ->
 * store the sent copy (direction: outbound). Returns the stored messageId +
 * thread (a fresh thread unless headers carry In-Reply-To/References).
 */
export async function send(
  env: Env,
  req: SendRequest,
  ctx: ExecutionContext,
  identity: BoundIdentity | undefined,
  readScope: MessageReadScope,
  quoteAudit?: QuoteAudit,
  sendAs?: SendAs,
  agentGuard?: store.AgentGuard,
  caller?: SendCaller,
): Promise<SendResult> {
  if (!req || typeof req !== "object") {
    throw new MailboxError("E_VALIDATION_ERROR", "request body must be an object");
  }
  const keyIssue = sendrecord.keyProblem(req.idempotencyKey);
  if (keyIssue) throw new MailboxError("E_VALIDATION_ERROR", keyIssue);
  let original: store.StoredMessage | null = null;
  if (req.forwardMessageId !== undefined) {
    if (typeof req.forwardMessageId !== "string" || !req.forwardMessageId.trim()) {
      throw new MailboxError("E_VALIDATION_ERROR", "forwardMessageId must be a message id");
    }
    original = await readQuotable(env, req.forwardMessageId.replace(/[<>]/g, "").trim(), readScope, agentGuard);
    if (!original) throw new MailboxError("E_NOT_FOUND", "forward source message not found", 404);
  }
  if (!original && (typeof req.subject !== "string" || req.subject.trim() === "")) {
    throw new MailboxError("E_FIELD_MISSING", "subject is required");
  }
  if (req.subject !== undefined) rejectCRLF("subject", req.subject);
  if (!req.html && !req.text) {
    throw new MailboxError("E_FIELD_MISSING", "at least one of html or text is required");
  }

  const to = asArray(req.to);
  const cc = asArray(req.cc);
  const bcc = asArray(req.bcc);
  if (to.length === 0) {
    throw new MailboxError("E_FIELD_MISSING", "at least one to recipient is required");
  }
  validateRecipients("to", to);
  validateRecipients("cc", cc);
  validateRecipients("bcc", bcc);
  if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) {
    throw new MailboxError("E_TOO_MANY_RECIPIENTS", `combined to/cc/bcc exceeds ${MAX_RECIPIENTS}`);
  }

  const delegated = await delegatedFrom(env, req.from, identity, sendAs);
  const from = delegated ? delegated.from : resolveFrom(env, req.from, identity);
  const attachments = validateAttachments(req.attachments);

  let replyTo: EmailAddress | undefined;
  if (req.replyTo !== undefined) {
    replyTo = toAddress(req.replyTo);
    const replyEmail = (replyTo?.email ?? "").trim();
    if (!EMAIL_RE.test(replyEmail)) {
      throw new MailboxError("E_VALIDATION_ERROR", "invalid replyTo address");
    }
    if (replyTo?.name !== undefined) rejectCRLF("replyTo name", replyTo.name);
  }
  if (delegated) {
    // Under send_as, Reply-To is the human. A caller may set it only inside the grant.
    if (replyTo && replyTo.email.trim().toLowerCase() !== delegated.address) {
      throw new MailboxError("E_VALIDATION_ERROR", "under send_as, replyTo may only be the granted address");
    }
    replyTo = delegated.from;
  }

  const headers = validateHeaders(req.headers);
  const body = original ? appendQuote(original, req.html, req.text, true) : { html: req.html, text: req.text };
  const subject = original
    ? `Fwd: ${original.subject.replace(/^\s*(?:(?:fwd?|fw):\s*)+/i, "").trim()}`
    : req.subject!;
  rejectCRLF("subject", subject);

  // #986: claim the send record AFTER validation (a bad request cannot fill the table) and
  // BEFORE the audit rows (a replay never re-audits and never dispatches).
  const claimed = await claimSend(env, caller, req.idempotencyKey, from, delegated?.sender, to.length + cc.length + bcc.length, async () => ({
    k: "send", to, cc, bcc, from: from.email, replyTo: replyTo?.email ?? null, subject,
    html: body.html ?? null, text: body.text ?? null, headers,
    attachments: await attachmentPrints(attachments), forward: req.forwardMessageId ?? null,
  }));
  if ("replay" in claimed) return claimed.replay;
  return dispatchAndStore(env, ctx, claimed.handle, async () => {
    // #740 S3: the audit row for a forward of granted mail, written BEFORE dispatch.
    if (original) await auditQuote(env, original.messageId, "forward", quoteAudit);
    // #740 S4: the send_as audit row, also BEFORE dispatch, fail closed.
    if (delegated) await sendAs!.record(delegated.address, "send");
  }, {
    to,
    cc,
    bcc,
    from,
    sender: delegated?.sender,
    replyTo,
    subject,
    html: body.html,
    text: body.text,
    headers,
    attachments,
    inReplyTo: headers["In-Reply-To"] ?? null,
    references: parseReferences(headers["References"]),
    threadScope: threadScopeOf(readScope),
    threadGuard: agentGuard,
  });
}

/** The thread-parent scope for a send. A bound member resolves its caller-supplied
 *  In-Reply-To / References only among mail it can read. "estate" stays estate. The
 *  send-only "addressing" token keeps the whole-store lookup it has always had. */
function threadScopeOf(readScope: MessageReadScope): store.AccessScope {
  return readScope === "estate" || readScope === "addressing" ? "estate" : readScope;
}

/**
 * Reply in-thread to a stored message. Pulls the referenced message, routes the
 * reply to its sender, inherits the subject (Re:), and sets In-Reply-To +
 * References so the provider and the store both thread it correctly. The sent
 * copy is stored with the same thread_id as the original (#27).
 */
export async function reply(
  env: Env,
  req: ReplyRequest,
  ctx: ExecutionContext,
  identity: BoundIdentity | undefined,
  readScope: MessageReadScope,
  quoteAudit?: QuoteAudit,
  sendAs?: SendAs,
  agentGuard?: store.AgentGuard,
  caller?: SendCaller,
): Promise<SendResult> {
  if (!req || typeof req !== "object" || typeof req.messageId !== "string" || !req.messageId.trim()) {
    throw new MailboxError("E_FIELD_MISSING", "messageId is required");
  }
  const keyIssue = sendrecord.keyProblem(req.idempotencyKey);
  if (keyIssue) throw new MailboxError("E_VALIDATION_ERROR", keyIssue);
  if (!req.html && !req.text) {
    throw new MailboxError("E_FIELD_MISSING", "at least one of html or text is required");
  }

  // An addressing-only caller (see MessageReadScope) replies to the thread's existing
  // parties and gets nothing read back. Its extra recipients and the quote are refused
  // BEFORE the lookup, out loud (400), never silently dropped.
  const addressingOnly = readScope === "addressing";
  if (addressingOnly) {
    if (asArray(req.cc).length > 0 || asArray(req.bcc).length > 0) {
      throw new MailboxError(
        "E_VALIDATION_ERROR",
        "cc and bcc require read access: a reply from this credential goes only to the thread's existing parties",
      );
    }
    if (req.quoteOriginal) {
      throw new MailboxError("E_VALIDATION_ERROR", "quoteOriginal requires read access");
    }
  }
  const targetId = req.messageId.replace(/[<>]/g, "").trim();
  const original = addressingOnly
    ? await store.getUnscoped(env, targetId)
    : await readQuotable(env, targetId, readScope, agentGuard);
  if (!original) {
    throw new MailboxError("E_NOT_FOUND", `no stored message with id ${req.messageId}`, 404);
  }

  // Route replies from stored state, never caller input. Inbound: Reply-To or From
  // (RFC 5322 fidelity, #189). Outbound sent copy: the original To, since From is
  // us and excluding the sender would leave no recipient (smoke-staging #25).
  const delegated = await delegatedFrom(env, req.from, identity, sendAs);
  const from = delegated ? delegated.from : resolveFrom(env, req.from, identity);
  const storedField = original.direction === "outbound" ? "To" : original.replyTo ? "Reply-To" : "From";
  const primary =
    original.direction === "outbound"
      ? firstAddress(original.to)
      : firstAddress(original.replyTo ?? original.from);
  // Name the stored header. Do not repeat its text.
  if (!EMAIL_RE.test((primary ?? "").trim())) {
    throw new MailboxError("E_VALIDATION_ERROR", `invalid to address derived from the stored ${storedField}`);
  }
  const to = dedupeRecipients([primary], [from.email]);
  const derived = req.mode === "replyAll"
    ? [...addresses(original.to), ...addresses(original.cc)]
    : [];
  const cc = dedupeRecipients([...derived, ...asArray(req.cc)], [from.email, ...to]);
  const bcc = dedupeRecipients(asArray(req.bcc), [from.email, ...to, ...cc]);
  if (to.length === 0) {
    throw new MailboxError("E_VALIDATION_ERROR", "reply has no recipient after excluding sender");
  }
  validateRecipients("to", to);
  validateRecipients("cc", cc);
  validateRecipients("bcc", bcc);
  if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) {
    throw new MailboxError("E_TOO_MANY_RECIPIENTS", `combined to/cc/bcc exceeds ${MAX_RECIPIENTS}`);
  }

  const attachments = validateAttachments(req.attachments);
  const subject = original.subject.replace(/^\s*(re:\s*)+/i, "").trim();
  const replySubject = `Re: ${subject}`;
  rejectCRLF("subject", replySubject);

  // References = original's chain (if any) + the original's own id; In-Reply-To
  // = the original's id. We rebuild from stored state, not caller input, so a
  // reply cannot be pointed at an arbitrary thread.
  const inReplyTo = original.messageId;
  const references = buildReferences(original.inReplyTo, original.messageId);
  const headers: Record<string, string> = {
    "In-Reply-To": `<${inReplyTo}>`,
    References: references.map((r) => `<${r}>`).join(" "),
  };

  const body = req.quoteOriginal ? appendQuote(original, req.html, req.text) : { html: req.html, text: req.text };
  // #986: claim after validation, before the audit rows (see send()).
  const claimed = await claimSend(env, caller, req.idempotencyKey, from, delegated?.sender, to.length + cc.length + bcc.length, async () => ({
    k: "reply", target: original.messageId, mode: req.mode ?? "reply", to, cc, bcc, from: from.email,
    replyTo: delegated?.from.email ?? null, subject: replySubject, html: body.html ?? null, text: body.text ?? null,
    quote: !!req.quoteOriginal, attachments: await attachmentPrints(attachments),
  }));
  if ("replay" in claimed) return claimed.replay;
  return dispatchAndStore(env, ctx, claimed.handle, async () => {
    // #740 S3: a reply to granted mail reads it (its parties, subject and thread, and the
    // body when quoted), so it is audited BEFORE dispatch, quoted or not.
    await auditQuote(env, original.messageId, "reply", quoteAudit);
    // #740 S4: the send_as audit row, BEFORE dispatch, fail closed.
    if (delegated) await sendAs!.record(delegated.address, "reply");
  }, {
    to,
    cc,
    bcc,
    from,
    sender: delegated?.sender,
    replyTo: delegated?.from,
    subject: replySubject,
    html: body.html,
    text: body.text,
    headers,
    attachments,
    inReplyTo,
    references,
    forcedThreadId: original.threadId,
    threadScope: threadScopeOf(readScope),
    threadGuard: agentGuard,
  });
}

interface DispatchInput {
  to: string[];
  cc: string[];
  bcc: string[];
  from: EmailAddress;
  /** RFC 5322 Sender, on a send_as send only (#740 S4). */
  sender?: EmailAddress;
  replyTo?: EmailAddress;
  subject: string;
  html?: string;
  text?: string;
  headers: Record<string, string>;
  attachments?: OutboundAttachment[];
  inReplyTo: string | null;
  references: string[];
  forcedThreadId?: string;
  /** Whose mail the thread parent may come from (store.StoreInput.threadScope). */
  threadScope: store.AccessScope;
  /** #853: an agent's send never threads onto a parent in a human-only thread. */
  threadGuard?: store.AgentGuard;
}

/**
 * Who is sending, as far as the send record is concerned (#986). `credential` is a string
 * the API derives from the presented credential (runtime identity id, token hash, or the
 * session principal), never from the request. Null means there is none to name: the RPC
 * entrypoints and a session with no principal. Such a caller still gets a record, under an
 * owner nobody else shares, and cannot use an idempotency key.
 */
export interface SendCaller {
  credential: string | null;
}

interface SendHandle {
  id: string;
  messageId: string;
  attempts: number;
}

/** sha256 over each attachment, so the fingerprint is stable without holding two copies. */
async function attachmentPrints(attachments: OutboundAttachment[] | undefined): Promise<string[]> {
  return Promise.all(
    (attachments ?? []).map(async (a) => sha256Hex(`${a.filename ?? ""}\n${a.mimeType ?? ""}\n${a.content}`)),
  );
}

/**
 * Take the send record for this send, or answer from it. Fails closed: a record that
 * cannot be written throws BEFORE any dispatch. A replay of an accepted send is returned
 * as the original result; pending, unknown and a changed body are 409s. Nothing here ever
 * reaches the transport.
 */
async function claimSend(
  env: Env,
  caller: SendCaller | undefined,
  key: string | undefined,
  from: EmailAddress,
  sender: EmailAddress | undefined,
  recipientCount: number,
  fingerprintOf: () => Promise<unknown>,
): Promise<{ handle: SendHandle } | { replay: SendResult }> {
  const credential = caller?.credential ?? null;
  if (key !== undefined && credential === null) {
    throw new MailboxError("E_VALIDATION_ERROR", "idempotencyKey is not available to this credential");
  }
  const fingerprint = key === undefined ? "none" : await sha256Hex(JSON.stringify(await fingerprintOf()));
  let c: sendrecord.Claim;
  try {
    c = await sendrecord.claim(env, {
      credential,
      fromEmail: from.email,
      key,
      fingerprint,
      messageId: generateMessageId(from.email),
      recipientCount,
    });
  } catch (e) {
    // Fail closed, with a fixed answer: nothing was dispatched, so a retry is safe, and the
    // storage error text (a SQL or D1 message) is never echoed to the caller.
    console.error("send record: claim failed", e instanceof Error ? e.name : "error");
    throw new MailboxError("E_INTERNAL_SERVER_ERROR", "send record unavailable; nothing was sent", 503);
  }
  switch (c.kind) {
    case "claimed":
      return { handle: { id: c.id, messageId: c.messageId, attempts: c.attempts } };
    case "replay":
      return {
        replay: {
          messageId: c.record.messageId,
          threadId: c.record.threadId,
          from: from.email,
          ...(sender ? { sender: sender.email } : {}),
          ...(c.record.providerMessageId ? { providerMessageId: c.record.providerMessageId } : {}),
          sendId: c.record.sendId,
          state: "accepted",
          sentCopy: c.record.sentCopy,
          replayed: true,
        },
      };
    case "in_progress":
      throw Object.assign(new MailboxError("E_SEND_IN_PROGRESS", "a send with this idempotency key is still in progress; read its record", 409), { sendId: c.id });
    case "unknown":
      throw Object.assign(
        new MailboxError("E_SEND_OUTCOME_UNKNOWN", "the outcome of the send with this idempotency key is unknown; read its record, and send again only with a new idempotencyKey", 409),
        { sendId: c.id },
      );
    case "mismatch":
      throw new MailboxError("E_IDEMPOTENCY_MISMATCH", "this idempotency key was already used for a different request", 409);
  }
}

/** Best effort: the state write must never turn a send's outcome into a different error. */
async function quietly(what: string, op: () => Promise<void>): Promise<void> {
  try {
    await op();
  } catch (e) {
    console.error(`send record: ${what} write failed`, e instanceof Error ? e.name : "error");
  }
}

/** Mark a failure that happened BEFORE the provider was called (nothing left), and hand the
 *  error back carrying the record id. */
async function failBeforeDispatch(env: Env, h: SendHandle, err: unknown): Promise<unknown> {
  const { code } = sendrecord.classifyDispatchError(err);
  await quietly("failed", () => sendrecord.markOutcome(env, h.id, "failed", code));
  return withSendId(err, h.id);
}

function withSendId(err: unknown, id: string): unknown {
  if (err && typeof err === "object") (err as { sendId?: string }).sendId = id;
  return err;
}

async function dispatchAndStore(
  env: Env,
  ctx: ExecutionContext,
  h: SendHandle,
  pre: () => Promise<void>,
  d: DispatchInput,
): Promise<SendResult> {
  const messageId = h.messageId;
  let safeHtml: string | undefined;
  let transport: ReturnType<typeof selectTransport>;
  try {
    await pre();
    safeHtml = d.html === undefined ? undefined : sanitizeHtml(d.html);
    if (!d.text && !safeHtml) {
      throw new MailboxError("E_FIELD_MISSING", "message has no content after HTML sanitization");
    }
    transport = selectTransport(env);
  } catch (e) {
    // Nothing has left: a retry with the same key may take the record back.
    const err = await failBeforeDispatch(env, h, e);
    throw err;
  }
  const outbound: OutboundMessage = {
    messageId,
    to: d.to,
    from: d.from,
    subject: d.subject,
  };
  if (d.cc.length) outbound.cc = d.cc;
  if (d.bcc.length) outbound.bcc = d.bcc;
  if (d.replyTo) outbound.replyTo = d.replyTo;
  if (d.sender) outbound.sender = d.sender;
  if (safeHtml) outbound.html = safeHtml;
  if (d.text) outbound.text = d.text;
  if (d.attachments && d.attachments.length) outbound.attachments = d.attachments;
  // Stamp our generated Message-ID so the provider, the recipient, and our store
  // all agree on the id we thread by.
  const headers: Record<string, string> = { ...d.headers, "Message-ID": `<${messageId}>` };
  outbound.headers = headers;

  let providerMessageId: string | undefined;
  try {
    ({ providerMessageId } = await transport.dispatch(outbound));
  } catch (e) {
    // failed only when the refusal is CERTAIN to precede acceptance; anything else may
    // have been sent, so it is unknown and is never dispatched again from this record.
    const { state, code } = sendrecord.classifyDispatchError(e);
    await quietly(state, () => sendrecord.markOutcome(env, h.id, state, code));
    throw withSendId(e, h.id);
  }
  // The provider took it. Record that NOW, independent of the Sent-copy save below: from
  // here no path may answer 5xx, because a 5xx invites the retry that sends it twice.
  await quietly("accepted", () => sendrecord.markAccepted(env, h.id, providerMessageId));
  // Cloudflare Email Sending replaces our Message-ID with its own (transport/cf.ts strips
  // ours), so the recipient only ever sees the provider id, and their reply quotes it in
  // In-Reply-To / References. Record it on the sent copy as claimed_id: thread resolution
  // matches claimed_id, and a trusted claimant wins, so the reply joins this thread.
  const wireId = providerMessageId ? store.stripAngle(providerMessageId) : "";
  const claimedId = wireId && wireId !== messageId ? wireId : null;

  // Store the sent copy in the same store so the thread is complete (#27).
  let put: Awaited<ReturnType<typeof store.put>> | null = null;
  try {
    put = await store.put(
    env,
    {
      messageId,
      direction: "outbound",
      from: d.from.email,
      to: d.to.join(", "),
      subject: d.subject,
      date: new Date().toISOString(),
      inReplyTo: d.inReplyTo,
      references: d.references,
      threadScope: d.threadScope,
      threadGuard: d.threadGuard,
      bodyText: deriveBodyText(safeHtml, d.text),
      bodyHtml: safeHtml ?? null,
      // The sent copy carries its attachments too (#470). We handed the transport the
      // same parts above, so the RECIPIENT always had them; without this the stored
      // copy reported attachmentCount 0 and GET /api/messages/{id}/attachments/{i}
      // had nothing to serve, i.e. our own sent files were unreadable from our own
      // mailbox (webmail Sent, IMAP Sent, API). store.put writes the metadata rows +
      // R2 bytes through the SAME storeAttachments path inbound uses, so the read-back
      // contract is identical in both directions. Decoded HERE, after dispatch, rather
      // than beside the transport copy: the base64 was validated up front (so this
      // cannot fail the send), and the two decoded copies never need to be alive at
      // once, which keeps the peak byte count of a 25 MiB send where it was.
      attachments: d.attachments?.map((a) => ({
        filename: a.filename,
        mimeType: a.mimeType,
        content: base64ToArrayBuffer(a.content),
      })),
      auth: { spf: "none", dkim: "none", dmarc: "none" },
      trusted: true, // we sent it
      // Envelope fidelity v2 (#189): the sent copy carries the full recipient set
      // it was addressed to. delivered_to = to + cc + bcc, complete at insert (so
      // "mail involving X" views are complete for our own sent mail, incl. Bcc,
      // same privacy boundary as v1's stored body). cc_addr/bcc_addr = the joined
      // lists; reply_to_addr when set. sender_addr + wire_size stay NULL (we are
      // the author; CF builds the MIME, so there is no wire size to record).
      deliveredTo: [...d.to, ...d.cc, ...d.bcc].map((a) => a.toLowerCase()),
      cc: d.cc.length ? d.cc.join(", ") : null,
      bcc: d.bcc.length ? d.bcc.join(", ") : null,
      replyTo: d.replyTo ? (d.replyTo.name ? `${d.replyTo.name} <${d.replyTo.email}>` : d.replyTo.email) : null,
      // Index outbound mail + replies into the semantic store (#116 ws2): our own
      // sends carry status / decisions / answers, so a query like "what's the
      // status of the RunPod API fix?" must be able to find the reply WE wrote.
      // Outbound is always our own mail = always crew-relevant, so index it
      // unconditionally (no VECTORIZE_FOR allowlist gate, unlike inbound).
      vectorize: true,
      claimedId,
    },
    ctx,
    );
  } catch (e) {
    // #986: the provider ACCEPTED this send, so a failed Sent-copy save is not a failed send.
    // The record stays accepted with stored=0 and the response says sentCopy:false.
    console.error("sent copy save failed after provider acceptance", e instanceof Error ? e.name : "error");
  }
  if (put) {
    const saved = put;
    await quietly("stored", () => sendrecord.markStored(env, h.id, d.forcedThreadId ?? saved.threadId));
  }

  // A reply must land in the original's thread even if the parent row is the
  // very first message (its thread_id == its own id, which resolveThreadId also
  // returns). forcedThreadId is asserted only as a safety net for the reply path.
  const threadId = put ? (d.forcedThreadId ?? put.threadId) : (d.forcedThreadId ?? null);
  // `from` is the address resolveFrom settled on, the same string store.put
  // wrote to from_addr above. Reporting it is how a caller sees a substitution
  // a bound identity made (#804), instead of echoing the from they asked for.
  // Under send_as, `sender` reports the identity that really sent it (#740 S4).
  return {
    messageId,
    threadId,
    from: d.from.email,
    ...(d.sender ? { sender: d.sender.email } : {}),
    providerMessageId,
    sendId: h.id,
    state: "accepted",
    sentCopy: put !== null,
    replayed: false,
  };
}

function validateHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  if (!headers) return {};
  if (typeof headers !== "object" || Array.isArray(headers)) {
    throw new MailboxError("E_VALIDATION_ERROR", "headers must be an object");
  }
  for (const [key, value] of Object.entries(headers)) {
    // Name first: a refused name is reported as JSON so a control byte in it is never
    // echoed raw. One rule for every transport (headernames.ts).
    const problem = headerNameProblem(key);
    if (problem) {
      throw new MailboxError("E_VALIDATION_ERROR", `header ${JSON.stringify(key)} ${problem}`);
    }
    if (typeof value !== "string") {
      throw new MailboxError("E_VALIDATION_ERROR", `header ${key} must be a string`);
    }
    rejectCRLF(`header ${key}`, key);
    rejectCRLF(`header ${key}`, value);
  }
  return { ...headers };
}

function parseReferences(refs: string | undefined): string[] {
  if (!refs) return [];
  return refs
    .split(/\s+/)
    .map((r) => r.replace(/[<>]/g, "").trim())
    .filter(Boolean);
}

// References for a reply: the parent's own chain head (if it was itself a reply)
// plus the parent id, deduped, parent id last (closest).
function buildReferences(parentInReplyTo: string | null, parentId: string): string[] {
  const out: string[] = [];
  if (parentInReplyTo) {
    const p = parentInReplyTo.replace(/[<>]/g, "").trim();
    if (p) out.push(p);
  }
  if (!out.includes(parentId)) out.push(parentId);
  return out;
}
