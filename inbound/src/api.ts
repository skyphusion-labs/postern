// The mailbox HTTP API (docs/CONTRACT.md section 4). The write half (send/reply,
// #26) and just enough of the read half to make M2 verifiable end to end
// (get one message, get a thread). The full M1 read surface (list/search/
// pagination, #24/#25) attaches to the same store next.
//
// Token-gated, constant-time compared. The default posture is egalitarian: one
// mailbox token (POSTERN_API_TOKEN) sends AND receives. Optionally an operator can
// provision per-function scoped tokens (#85) to bound a leaked credential's blast
// radius: POSTERN_API_TOKEN_READ reaches only the read door (GET messages/search/
// threads/attachments), POSTERN_API_TOKEN_SEND only the write door (POST send/
// reply). The unscoped POSTERN_API_TOKEN stays a `both` token, so with only it set
// the whole surface behaves exactly as before. Credential-admin routes are the
// most privileged and are reachable ONLY by a `both` token.

import PostalMime from "postal-mime";
import * as store from "./store";
import { cleanBody, htmlToText, ingest, messageDate, normalizeMessageId, strictFromAddress, type ParsedInbound } from "./ingest";
import { toArrayBuffer } from "./headers";
import {
  send,
  reply,
  MailboxError,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  type SendAttachment,
  type SendRequest,
  type ReplyRequest,
  type MessageReadScope,
  type QuoteAudit,
  type SendAs,
  type SendCaller,
} from "./mailbox";
import { serveWebmail } from "./webmail";
import { authenticate } from "./smtpcreds";
import { handleCredentialDelete, handleCredentialUpsert, handleUserAdmin } from "./useradmin";
import { handleSetup } from "./setup";
import { accountKeys, clearFailures, gateAttempt, recordFailure, releaseAttempt } from "./auththrottle";
import {
  IdentityStoreUnavailable,
  handleAdminIdentities,
  handleAudit,
  resolveRuntimeIdentity,
} from "./agentidentities";
import {
  activeDelegations,
  agentReadScope,
  ORGANIZE_AUDIT_ACTION,
  QUOTE_AUDIT_ACTION,
  SEND_AS_AUDIT_ACTION,
  handleAdminDelegations,
  noDelegations,
  type AgentDelegations,
} from "./delegations";
import { parseRegistry, resolveRegistryIdentity, sha256Hex, type Scope, type TokenResolution } from "./sendidentity";
import { readForCredential } from "./sendrecord";
import { agentAudit, agentMessageAudit, auditStatement, OPERATOR_ACTOR, type AuditActor } from "./adminkit";
import { backfillPrincipals } from "./principals";
import { handleAdminPrincipals } from "./principaladmin";
import { handleSearchDebug } from "./searchdebug";
import { parityGate, principalParity, readMisses } from "./principalmirror";
import { handleSelfService } from "./selfservice";
// The route table is DATA (#417): ONE declaration that the scope gate below derives
// from and that every non-TypeScript seam reads as contracts/api-*.json. This used to
// be an if-chain further down this file, which is precisely the knowledge every client
// had to re-derive by reading this source once and then never re-check.
import { ROUTE_SCOPES, requiredScope, scopeSatisfies, type RouteScope } from "./routes";
import { resolveHumanBearer } from "./humancred";
import { handleTokens } from "./humantokens";
import { handleAppPasswords, isAppPasswordValue, smtpAuthAppPassword } from "./apppasswords";
import { handleDoorLogin, handleDoorLogout } from "./doorlogin";
import {
  handleSession,
  resolveSession,
  verifyCsrf,
  sessionCookieValue,
  webmailAuthBackend,
} from "./session";
import { roleMap, rolesForViewer } from "./roles";
import { readBodyCapped, readBytesCapped, PayloadTooLargeError } from "./body";
import { handleMobileconfig } from "./mobileconfig";
import { allowedFromDomain } from "./fromdomain";
import { handleMtaSts } from "./mtasts";
import { VERSION } from "./version";

// Failure codes that represent a transient upstream condition (the transport /
// provider) rather than a bad request; mapped to 502 so callers can retry.
const RETRYABLE = new Set(["E_RATE_LIMIT_EXCEEDED", "E_DELIVERY_FAILED", "E_INTERNAL_SERVER_ERROR"]);

// Cap the JSON body so a single request cannot exhaust worker memory. CF Email
// Sending caps a message near 25 MiB; bound a little above so a max-size message
// still passes.
const MAX_BODY_BYTES = 30 * 1024 * 1024;

// The DECODED size an /api/imap/import APPEND may carry (#493). Checked BEFORE
// PostalMime parses, so what the parser can be handed is bounded by a stated
// number instead of by 4/3 of the JSON body cap. Sized to refuse nothing that can
// reach this handler today: rawMime rides inside the JSON body (bounded by
// MAX_BODY_BYTES) and base64 spends 4 bytes per 3, so the largest payload that can
// arrive at all already decodes to about 22.5 MiB. 22 MiB sits just under that,
// which also keeps the guard REACHABLE -- a request that clears the body cap can
// still cross it -- so the refusal is provable through the real handler instead of
// being dead code. Raising the APPEND ceiling means moving MAX_BODY_BYTES and this
// together, in that order.
export const MAX_IMPORT_MIME_BYTES = 22 * 1024 * 1024;

export async function handleApi(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  // Demo SEO host: apex/www.posternonline.com always 301 to demo.
  //
  // There is NO account separation here, and an earlier version of this comment
  // claimed one ("separate CF account from production"). posternonline.com and
  // skyphusion.org are the same Cloudflare account, and the demo Worker `postern`
  // and `skyphusion-email-inbound` both live in it. Treat them as ONE blast radius:
  // a comment that invents a boundary is worse than one that says nothing, because
  // the next reader sizes the damage from it.
  //
  // The demo's account and D1/R2/Vectorize ids live in inbound/wrangler.demo.jsonc,
  // which is gitignored operator config, so it is absent from a fresh clone by
  // design and no id belongs in this file either.
  if (request.method === "GET" || request.method === "HEAD") {
    const apexRedirect = redirectApexToDemo(url);
    if (apexRedirect) return apexRedirect;
  }

  // Uptime probe. Only /health is the probe surface; keep / as a human landing
  // (SEO + demo root) that points at webmail without dumping JSON at browsers.
  // HEAD matches GET status/headers (no body) so uptime bots that HEAD do not 404.
  if ((request.method === "GET" || request.method === "HEAD") && path === "/health") {
    if (request.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return json({ ok: true, service: "postern", version: VERSION });
  }
  if ((request.method === "GET" || request.method === "HEAD") && path === "/") {
    if (request.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "public, max-age=300",
          "x-content-type-options": "nosniff",
        },
      });
    }
    return serveDemoLanding(url);
  }

  // Demo SEO surface (#579): scoped to the posternonline.com zone (apex or any
  // subdomain), so a self-hoster following DEPLOY.md on their own mail domain
  // never serves a robots.txt/sitemap.xml advertising OUR demo's URLs. Outside
  // the zone both routes fall through to the ordinary not_found path below,
  // restoring exactly what a self-hosted deploy served before this gate.
  if ((request.method === "GET" || request.method === "HEAD") && path === "/robots.txt" &&
      isPosternonlineZone(url.hostname)) {
    return serveRobotsTxt(request.method === "HEAD");
  }
  if ((request.method === "GET" || request.method === "HEAD") && path === "/sitemap.xml" &&
      isPosternonlineZone(url.hostname)) {
    return serveSitemap(request.method === "HEAD");
  }

  // The webmail door (compose/reply/read, the human browser door, complementing the IMAP proxy).
  // Public: the page carries no secret; the operator enters their API origin +
  // token client-side and it is used only for the token-gated /api calls below.
  if (request.method === "GET" && (path === "/webmail" || path === "/webmail/")) {
    return serveWebmail();
  }

  // MTA-STS policy (#197, RFC 8461), served on the mta-sts.<domain> host. ANONYMOUS
  // by design: senders fetch it over HTTPS with NO auth, so it is handled BEFORE the
  // token gate and must never be token-gated. Dark by default -- returns 404 unless
  // MTA_STS_MODE is configured (see docs/MTA-STS.md). The route is wired to the
  // mta-sts host in the supervised deploy window, not in this worker's default routes.
  if (request.method === "GET" && path === "/.well-known/mta-sts.txt") {
    return handleMtaSts(request, env);
  }

  // SMTP submission auth check (#68). Gated by the TRANSPORT token, NOT the
  // mailbox API token: the submission relay is an infra seam, not an API client
  // (CONTRACT section 5/9). Handled before the API-token gate below so the relay
  // never needs the mailbox API token to validate a login.
  if (request.method === "POST" && path === "/api/smtp-auth") {
    return handleSmtpAuth(request, env);
  }

  // Webmail session endpoints (#351): sign in / whoami / sign out / refresh. Same-
  // origin and NOT Bearer-gated (login carries no token), so handled BEFORE the token
  // gate, mirroring /api/smtp-auth. handleSession owns CSRF for its state-changing
  // verbs. It returns null only for a path it does not own (guarded here already).
  if (path === "/api/session" || path === "/api/session/refresh" || path === "/api/session/password") {
    // #429: this dispatch sits BEFORE the try/catch that wraps every gated route, so an
    // unexpected throw here (a genuine D1 outage inside mintNativeSession, past the
    // fail-closed throttle answer) escaped route-level error mapping entirely and
    // surfaced as an unmapped runtime failure. Give the session path the same envelope.
    //
    // The #409 fail-closed answers are RESPONSES, not throws: an unreadable throttle
    // store returns 503 E_AUTH_UNAVAILABLE and a rejected credential returns 401, and
    // both return straight through this block untouched. What is caught here is only
    // what would otherwise have escaped, which is why wrapping cannot swallow them.
    let sres: Response | null;
    try {
      sres = await handleSession(request, env);
    } catch (err) {
      return preGateErrorResponse(err, "session", "session unavailable");
    }
    if (sres) return sres;
  }

  // First-run setup (#791, contract 1.10.7): creates the first user of an empty deploy
  // and signs them in. Pre-gate like /api/session: it carries its own auth (the
  // POSTERN_SETUP_TOKEN secret) and answers 404 unless armed.
  if (path === "/api/setup") {
    try {
      return await handleSetup(request, env);
    } catch (err) {
      return preGateErrorResponse(err, "setup", "setup unavailable");
    }
  }

  // The out-of-Worker inbound driver (CONTRACT section 2, #22/#29): POST /ingest
  // accepts a ParsedInbound JSON body from a transport that does NOT run inside CF
  // Email Routing (postern-relay's SMTP intake). It sits OUTSIDE /api/, gated by
  // the TRANSPORT token (an infra seam, not the mailbox API token), so it is
  // handled before the API-token gate below -- mirroring /api/smtp-auth. No
  // forward() here: forwarding is in-Worker only (it needs the live
  // ForwardableEmailMessage; section 2). A non-POST is a clean 405.
  if (path === "/ingest") {
    if (request.method !== "POST") {
      return json({ ok: false, error: "method_not_allowed", message: "POST only" }, 405);
    }
    return handleIngest(request, env, ctx);
  }

  // Everything under /api (and the back-compat /send alias) requires a token.
  const isApi = path === "/send" || path.startsWith("/api/");
  if (!isApi) return json({ ok: false, error: "not_found" }, 404);

  // Resolve the presented bearer to its scope (read / send / both), then authorize
  // per route/method (#85). An absent or unknown token is 401; a known token used
  // outside its scope is 403. With only POSTERN_API_TOKEN set it resolves to `both`
  // and every route is permitted, exactly as before this change.
  let resolution: AuthResolution | null;
  try {
    resolution = await resolveToken(request, env);
  } catch (err) {
    // The runtime identity table could not be read (#801). 503, never 401: a client that
    // reads 401 as "revoked" would throw away a live credential during a D1 outage.
    if (err instanceof IdentityStoreUnavailable) {
      return new Response(
        JSON.stringify({ ok: false, error: "E_AUTH_UNAVAILABLE", message: "credential store temporarily unavailable" }),
        { status: 503, headers: { "content-type": "application/json", "retry-after": "30" } },
      );
    }
    throw err;
  }
  if (resolution === null) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  // A session-authed state-changing request must carry a valid CSRF token (double-
  // submit + session binding, contract 1.6). Bearer-authed requests are unaffected (a
  // token is not ambient the way a cookie is). Reads are cookie+SameSite protected.
  if (resolution.viaSession && isStateChanging(request.method)) {
    if (!resolution.csrfHash || !(await verifyCsrf(request, resolution.csrfHash))) {
      return json({ ok: false, error: "E_CSRF", message: "missing or invalid CSRF token" }, 403);
    }
  }
  const need = requiredScope(request.method, path);
  if (need !== null && !authorize(resolution, need)) {
    return json({ ok: false, error: "forbidden", message: `requires ${need} scope` }, 403);
  }

  try {
    // --- write: send ---
    if (request.method === "POST" && (path === "/api/send" || path === "/send")) {
      const body = await readJson<SendRequest>(request);
      const q = await quoteScope(env, resolution);
      const result = await send(env, body, ctx, resolution.identity, q.scope, q.audit, await sendAsOf(env, resolution), await agentGuardOf(env, resolution, q.scope), callerOf(resolution));
      return json({ ok: true, ...result });
    }

    // --- write: reply ---
    if (request.method === "POST" && path === "/api/reply") {
      const body = await readJson<ReplyRequest>(request);
      const q = await quoteScope(env, resolution);
      const result = await reply(env, body, ctx, resolution.identity, q.scope, q.audit, await sendAsOf(env, resolution), await agentGuardOf(env, resolution, q.scope), callerOf(resolution));
      return json({ ok: true, ...result });
    }

    // --- read-state: mark messages (un)read (#seen) ---
    // POST /api/messages/seen { ids: string[], seen: boolean } -> { updated }. This
    // backs the IMAP \Seen flag (the door STOREs it) and a webmail "mark read", so a
    // human can tell new mail from mail already read. It is an `organize`-scoped route
    // (#685, see requiredScope): it CHANGES stored state, so it needs its own grant
    // rather than riding on `read`. The IMAP door presents its `imap` token for this.
    // Idempotent; unknown ids are skipped.
    if (request.method === "POST" && path === "/api/messages/seen") {
      const body = await readJson<{ ids?: unknown; seen?: unknown; for?: unknown }>(request);
      if (!Array.isArray(body.ids) || !body.ids.every((x) => typeof x === "string")) {
        return json({ ok: false, error: "E_VALIDATION_ERROR", message: "ids must be an array of message ids" }, 400);
      }
      if (typeof body.seen !== "boolean") {
        return json({ ok: false, error: "E_FIELD_MISSING", message: "seen (boolean) is required" }, 400);
      }
      // Optional per-recipient scope (#350): `for` a bare address makes the mark a
      // per-recipient override (message_seen_by), never touching the row-level
      // messages.seen; omitted = legacy estate behavior, unchanged. Validated as a
      // bare address so a malformed value is a clean 400, not a silent no-op.
      let forRecipient: string | undefined;
      if (body.for !== undefined && body.for !== null) {
        if (typeof body.for !== "string" || !EMAIL_RE.test(body.for.trim())) {
          return json({ ok: false, error: "E_VALIDATION_ERROR", message: "for must be a bare email address" }, 400);
        }
        forRecipient = body.for.trim().toLowerCase();
      }
      // Viewer binding under bound-identity auth (#410 / #544). Under a session or ANY
      // registry or runtime identity, whatever its other caps, the viewer is the BOUND
      // identity, never a caller-supplied address: cannot write another account read-state
      // override (`for: someone-else@`) nor flip ROW-LEVEL messages.seen estate-wide by
      // omitting `for`. A mismatched explicit `for` is refused rather than silently rewritten.
      //
      // Static estate Bearer tokens (POSTERN_API_TOKEN / _READ / IMAP door) are
      // UNTOUCHED: they stay estate-scoped and may pass `for` (#350/#357), and they now
      // say so with the literal instead of by omitting an argument.
      let scope: store.AccessScope = "estate";
      let audit: store.OrganizeAudit | undefined;
      const boundMember = boundWriteMember(resolution);
      if (boundMember) {
        const bound = boundMember.trim().toLowerCase();
        if (forRecipient && forRecipient !== bound) {
          // #740 S2: the one exception. An address this identity holds an ACTIVE organize
          // grant on may be named, and the mark is THAT address's read state, written on
          // that address's mail only and audited in the same batch. Anything else is the
          // same 403 as before.
          if (!(await delegationsOf(env, resolution)).organize.includes(forRecipient)) {
            return json(
              { ok: false, error: "E_FORBIDDEN", message: "for must match the session identity" },
              403,
            );
          }
          scope = [forRecipient];
          audit = organizeAudit(env, resolution, [forRecipient], { op: "seen", seen: body.seen, for: forRecipient });
          // #853: hidden ids are skipped like unknown ones, judged on THIS write's reach.
          body.ids = await store.withoutHidden(env, body.ids as string[], await agentGuardOf(env, resolution, scope));
          const updated = await store.setSeen(env, body.ids as string[], body.seen, scope, forRecipient, audit);
          return json({ ok: true, updated });
        }
        forRecipient = bound;
        // Reachability is the SET (identity plus its role queues, #425) so a member can
        // mark queue mail read; the override written is still keyed to the ONE person
        // above. Widening what you may touch is not widening whose state you write.
        //
        // DELIBERATELY the bound member and its role queues, NOT `readAccessScope` (#718).
        // This is a WRITE path, and the ruling widened READ. An agent credential may read
        // mail addressed to a human and still may not mark it read, which is the #404
        // ruling holding: whose state you may write did not change. It is built from the
        // bound identity directly, not from `sessionReadScope`, because that one binds only
        // a READ-capable identity, and a write scope must not depend on whether the caller
        // may also read.
        scope = [bound, ...rolesForViewer(env, bound)];
      }
      // #853: hidden ids are skipped like unknown ones, judged on THIS write's reach.
      body.ids = await store.withoutHidden(env, body.ids as string[], await agentGuardOf(env, resolution, scope));
      const updated = await store.setSeen(env, body.ids as string[], body.seen, scope, forRecipient);
      return json({ ok: true, updated });
    }

    if (request.method === "POST" && path === "/api/messages/flags") {
      const body = await readJson<{ ids?: unknown; set?: unknown }>(request);
      if (!Array.isArray(body.ids) || !body.ids.every((x) => typeof x === "string")) {
        return json({ ok: false, error: "E_VALIDATION_ERROR", message: "ids must be an array of message ids" }, 400);
      }
      if (!body.set || typeof body.set !== "object" || Array.isArray(body.set)) {
        return json({ ok: false, error: "E_VALIDATION_ERROR", message: "set must be an object" }, 400);
      }
      const raw = body.set as Record<string, unknown>;
      if ((raw.flagged !== undefined && typeof raw.flagged !== "boolean") ||
          (raw.answered !== undefined && typeof raw.answered !== "boolean") ||
          (raw.flagged === undefined && raw.answered === undefined)) {
        return json({ ok: false, error: "E_VALIDATION_ERROR", message: "set requires boolean flagged and/or answered" }, 400);
      }
      // Bound identity: only touch own mail, plus (#740 S2) the mail of addresses it holds
      // an organize grant on, each such message audited in the same batch as the write.
      // Static estate tokens name `"estate"` and keep IMAP/operator behavior.
      const flagSet = { flagged: raw.flagged as boolean | undefined, answered: raw.answered as boolean | undefined };
      const flagWrite = await organizeWriteScope(env, resolution, { op: "flags", set: flagSet });
      // #853: hidden ids are skipped like unknown ones, judged on THIS write's reach.
      body.ids = await store.withoutHidden(env, body.ids as string[], await agentGuardOf(env, resolution, flagWrite.scope));
      const updated = await store.setFlags(env, body.ids as string[], flagSet, flagWrite.scope, flagWrite.audit);
      return json({ ok: true, updated });
    }

    if (request.method === "POST" && path === "/api/messages/move") {
      const body = await readJson<{ ids?: unknown; mailbox?: unknown }>(request);
      if (!Array.isArray(body.ids) || !body.ids.every((x) => typeof x === "string")) {
        return json({ ok: false, error: "E_VALIDATION_ERROR", message: "ids must be an array of message ids" }, 400);
      }
      if (body.mailbox !== null && body.mailbox !== "archive" && body.mailbox !== "trash" && body.mailbox !== "junk") {
        return json({ ok: false, error: "E_VALIDATION_ERROR", message: "mailbox must be archive, trash, junk, or null" }, 400);
      }
      // Same scope rule as flags (#740 S2): own mail plus organize-granted addresses, audited.
      const moveWrite = await organizeWriteScope(env, resolution, { op: "move", mailbox: body.mailbox });
      // #853: hidden ids are skipped like unknown ones, judged on THIS write's reach.
      body.ids = await store.withoutHidden(env, body.ids as string[], await agentGuardOf(env, resolution, moveWrite.scope));
      const updated = await store.moveMessages(env, body.ids as string[], body.mailbox, moveWrite.scope, moveWrite.audit);
      return json({ ok: true, updated });
    }

    // --- admin: provision / rotate an SMTP submission credential (#68) ---
    // Operator action, gated by a `both`-scoped mailbox token (this block is past
    // the scope check above). Mints or rotates a per-user submission credential and
    // returns the secret ONCE; only the PBKDF2 hash is stored.
    if (request.method === "POST" && path === "/api/admin/smtp-credentials") {
      return await handleCredentialUpsert(request, env);
    }

    // --- admin: backfill / re-embed the mailbox into Vectorize (#116 ws4) ---
    // Operator action (both-scoped). Processes ONE keyset page per call and returns
    // a cursor; a thin runner loops until done. Idempotent (deterministic vector
    // ids overwrite), so safe to resume/repeat; dryRun counts the cost first.
    if (request.method === "POST" && path === "/api/admin/reindex") {
      return await handleReindex(request, env);
    }

    // --- admin: reproject / projected_size backfill (#507) ---
    // A PROJECTION_VERSION bump invalidates every cached size at once and nothing
    // refills them, so without this sweep the IMAP door hydrates a whole message for
    // every RFC822.SIZE on pre-existing mail. Idempotent, one keyset page per call.
    if (request.method === "POST" && path === "/api/admin/reproject") {
      return await handleReproject(request, env);
    }

    // --- admin: reconcile / orphan-vector audit (#134, READ-ONLY) ---
    // Operator action (both-scoped). Enumerates the EXPECTED vector id set from D1
    // and diffs it against the live index to report the orphan count + a sampled
    // cause (a vs b). Vectorize has no list API, so the orphan SET is sampled, not
    // fully enumerable. NEVER deletes: the prune is a separate, Conrad-supervised step.
    if (request.method === "POST" && path === "/api/admin/reconcile") {
      return await handleReconcile(request, env);
    }

    // --- admin: raw Vectorize ranking for one query (#950, OFF unless SEARCH_DEBUG=1 and SEARCH_DEBUG_UNTIL is a valid time at most 2h ahead) ---
    // Operator measurement only: ids and scores, never mail content. See searchdebug.ts.
    if (request.method === "GET" && path === "/api/admin/search-debug") {
      // The SAME defaults /api/search applies, passed in so the two cannot drift.
      const dres = await handleSearchDebug(request, env, url, adminActorOf(resolution), {
        collapse: SEMANTIC_COLLAPSE_DEFAULT,
        collapseThreads: SEMANTIC_THREAD_COLLAPSE_DEFAULT,
        familyCap: HYBRID_FAMILY_CAP_DEFAULT,
      });
      if (dres) return dres;
    }

    // --- admin: revoke an SMTP submission credential (an alias of the user delete) ---
    const credMatch =
      request.method === "DELETE" ? /^\/api\/admin\/smtp-credentials\/(.+)$/.exec(path) : null;
    if (credMatch) {
      return await handleCredentialDelete(env, credMatch[1]);
    }

    // --- runtime agent identities (#801) ---
    // Operator mint / list / revoke and the audit log, all under `admin`. Each handler
    // serves ONLY the methods its routes.ts rows declare and returns null otherwise,
    // because a method with no row has no scope gate in front of it.
    if (path === "/api/admin/identities" || path.startsWith("/api/admin/identities/")) {
      const ires = await handleAdminIdentities(request, env, url, adminActorOf(resolution));
      if (ires) return ires;
    }
    // #740 S1: delegation grants, operator only, store and routes with no behaviour change.
    if (path === "/api/admin/delegations" || path.startsWith("/api/admin/delegations/")) {
      const dres = await handleAdminDelegations(request, env, url, adminActorOf(resolution));
      if (dres) return dres;
    }
    if (path === "/api/admin/audit") {
      const ares = await handleAudit(request, env, url);
      if (ares) return ares;
    }
    // #854 M2: does every old-table row agree with its principal and credential?
    if (request.method === "GET" && path === "/api/admin/principals/parity") {
      const report = await principalParity(env);
      const misses = await readMisses(env);
      // #854: a parity that compared nothing is "unmeasured", never a pass, and it names the
      // identity sources it cannot see, so a zero has a reason: env-registry agents (D-ID-8:
      // no principal ids) and a webmail backend other than native (no smtp_credentials rows).
      const outOfScope = {
        registryAgents: parseRegistry(env.POSTERN_SEND_IDENTITIES).size,
        webmailAuthBackend: (env.WEBMAIL_AUTH_BACKEND ?? "").trim() || "off",
      };
      const parity = { ...report, readMisses: misses, ...parityGate(report, misses), outOfScope };
      await auditStatement(env, new Date().toISOString(), {
        action: "principals.parity",
        outcome: "ok",
        detail: {
          agentDiffs: parity.agents.diffs,
          humanDiffs: parity.humans.diffs,
          orphans: parity.orphans.diffs,
          agentReadMisses: parity.readMisses.agent,
          humanReadMisses: parity.readMisses.human,
          gate: parity.gate,
        },
      }).run();
      return json({ ok: true, ...parity });
    }
    // #740 S5: the human's own delegation and audit trail (webmail session only).
    if (
      path === "/api/audit/mine" ||
      path === "/api/delegations/mine" ||
      path === "/api/delegations/mine/grantees" ||
      // #853: human-only threads, same door.
      path === "/api/delegations/mine/exclusions" ||
      path.startsWith("/api/delegations/mine/exclusions/") ||
      path.startsWith("/api/delegations/mine/")
    ) {
      const sres = await handleSelfService(request, env, url, resolution);
      if (sres) return sres;
    }
    // #1008: personal API tokens. Cookie + CSRF only; the handler refuses any Bearer.
    if (path === "/api/tokens" || path.startsWith("/api/tokens/")) {
      const tres = await handleTokens(request, env, url, resolution);
      if (tres) return tres;
    }
    // #1052: app passwords for IMAP and SMTP clients. Cookie + CSRF only, like the tokens.
    if (path === "/api/app-passwords" || path.startsWith("/api/app-passwords/")) {
      const ares = await handleAppPasswords(request, env, url, resolution);
      if (ares) return ares;
    }
    // #854 M1: the principal backfill. Operator only, POST only (its one route row).
    if (request.method === "POST" && path === "/api/admin/principals/backfill") {
      const report = await backfillPrincipals(env);
      const actor = adminActorOf(resolution);
      await auditStatement(env, new Date().toISOString(), {
        action: "principals.backfill",
        outcome: "ok",
        detail: {
          services: report.services.added,
          agentsAdded: report.agents.added,
          agentsSynced: report.agents.synced,
          humansAdded: report.humans.added,
          humansSynced: report.humans.synced,
          orphansRevoked: report.humans.orphansRevoked,
          addressConflicts: report.addressConflicts.length,
        },
      }, undefined, actor).run();
      return json({ ok: true, ...report });
    }
    // #854 M3a: the read-only principal view (list, show). After parity and backfill,
    // which share the prefix and are matched above.
    if (path === "/api/admin/principals" || path.startsWith("/api/admin/principals/")) {
      const pres = await handleAdminPrincipals(request, env, url, adminActorOf(resolution));
      if (pres) return pres;
    }

    // --- admin: human user management (#790, contract 1.10.4) ---
    // Operator routes past the scope gate above, so only `both` reaches them. List,
    // create (never overwrites), show, PATCH (disable / displayName / from), reset
    // password, delete. Writes that change sign-in end the user's sessions.
    if (path === "/api/admin/users" || path.startsWith("/api/admin/users/") || path.startsWith("/api/admin/revoke-tokens/") || path.startsWith("/api/admin/revoke-app-passwords/")) {
      const ures = await handleUserAdmin(request, env, url);
      if (ures) return ures;
    }

    // --- read: per-user Apple .mobileconfig profile (#187, iOS Mail one-tap setup) ---
    // Read-scoped: the profile bakes in NO password (iOS prompts on install), so it
    // emits no secret. Non-GET is a clean 405 (a valid token reaches here; an
    // unauthenticated request is 401 at the token gate above, auth before method).
    if (path === "/api/mobileconfig") {
      if (request.method !== "GET") {
        return json({ ok: false, error: "method_not_allowed", message: "GET only" }, 405);
      }
      return handleMobileconfig(request, env);
    }

    // --- read: who am I, and what scope am I being answered under (#650) ---
    //
    // An agent holding a Bearer token could not ask this. `identityScope` was reported
    // only as a SIDE EFFECT of spending a /api/messages or /api/search query, so a caller
    // learned its own scope only after it had already chosen the query, and /api/session
    // resolves the session COOKIE, so a token holder got 401 from the one whoami that
    // existed. An agent that cannot tell an identity-scoped view from an estate one cannot
    // interpret its own empty page: "not in the estate" and "not in your slice" are
    // different facts that call for opposite next actions, and a human reads the webmail
    // UI and simply knows.
    //
    // EVERY field here is derived from the resolution THE GATE ITSELF used, a few lines
    // above. `capabilities` asks `authorize()` about each ROUTE_SCOPES value instead of
    // re-deriving what a token may do, and `identityScope` is `readScopeReport`, the same
    // projection the two read routes emit. A second computation of either fact could drift
    // from the gate, and a whoami that drifts is worse than silence: a caller has no way
    // to find out it was lied to.
    if (request.method === "GET" && path === "/api/whoami") {
      const member = boundReadMember(resolution);
      const estateReader = agentEstateRead(env, resolution);
      // #740 S2: the active grants this identity holds, from the same lookup the read and
      // organize paths use. Empty for anything that is not a runtime agent identity.
      const held = await delegationsOf(env, resolution);
      return json({
        ok: true,
        // The bound address, or null for a static estate token. `null` is the ANSWER --
        // "this credential is not bound to an identity" -- never an omitted field, so a
        // caller never has to read absence as a value.
        identity: member ?? null,
        // The stable id of a RUNTIME agent identity (#801), the one its own revoke and the
        // audit log name; null for a static token, an env-registry entry, or a session.
        identityId: resolution.identityId ?? null,
        // `role` is null BY CONSTRUCTION: a role view exists only when a read NAMES a
        // queue with to=, and this route takes no parameters. So this is the scope a BARE
        // read gets, which is the one a caller cannot work out for itself.
        // #718: an agent credential reads the estate, so it says so here too. `identity`
        // above stays the bound address, because that is still true and is still the From
        // the send routes force; what widened is the READ, and only the read field moves.
        // A whoami that kept claiming `member` while list returned the estate would be the
        // #717 defect inverted: a caller lied to about its own scope, with no second source
        // to check it against.
        identityScope: estateReader ? { kind: "estate" } : readScopeReport(member, null),
        // The queues this identity may ALSO read by naming to=<queue>, from the same
        // membership map `sessionReadScope` composes the read predicate from. Reporting
        // identityScope alone would assert a NARROWER reach than the route actually
        // grants, which is the same completeness defect in the opposite direction.
        // EMPTY for an estate reader: the queues add no reach to a caller that already
        // reads every address, and listing them would imply they were special.
        roleQueues: estateReader ? [] : member ? rolesForViewer(env, member) : [],
        // #740 S2: the human addresses this identity holds an ACTIVE grant on, and what each
        // allows. Under AGENT_READ_SCOPE=granted an agent reads one of these by naming it as
        // to=, the same way it names a role queue; under estate it already reads them. The
        // organize power applies under either setting. Empty means none, never "unknown".
        delegations: held.grants.map((g) => ({ id: g.id, address: g.address, powers: g.powers })),
        // What the gate will honour, asked of the gate. An `imap` token reports
        // ["imap","organize"] here because scopeSatisfies grants organize to imap (#685),
        // which a naive echo of the token's own name would get wrong.
        capabilities: ROUTE_SCOPES.filter((scope) => authorize(resolution, scope)),
        via: resolution.viaSession ? "session" : resolution.humanCred === "door" ? "door" : resolution.humanCred === "token" ? "token" : "bearer",
      });
    }

    // --- read: list / filter ---
    if (request.method === "GET" && (path === "/api/messages" || path === "/api/messages/")) {
      // `readViewer`, not `sessionViewer` (#718): an agent credential resolves to no forced
      // viewer and so reads the estate, down the same path the static operator token uses.
      // Under AGENT_READ_SCOPE=granted it resolves to its own address instead (#740 S2).
      const boundIdentity = readViewer(env, resolution);
      const role = roleReadScope(env, boundIdentity, url.searchParams);
      // #740 S2: a to= naming an address this agent holds a grant on reads THAT address's
      // mailbox, as its owner would. A role view wins first, so nothing about one changes;
      // every other to= falls through to the bound identity untouched.
      const sessionIdentity = (role ? null : await delegatedView(env, resolution, url.searchParams)) ?? boundIdentity;
      const query = parseListQuery(url, sessionIdentity);
      // Validated BEFORE the query runs, so a bogus projection costs no D1 read.
      const fields = parseFields(url.searchParams);
      // countOnly (#648), mirroring POST /api/admin/reproject's own countOnly (#520):
      // answer "how many match this" without paging the result. Until now that question
      // was only answerable by paging the WHOLE result and counting, which is the payload
      // problem that made #631 unanswerable, and it is also the cheapest way for a caller
      // to decide whether to spend a real query at all.
      const countOnly = parseCountOnly(url.searchParams);
      if (countOnly instanceof Response) return countOnly;
      if (role) applyRoleScope(query, role, sessionIdentity as string);
      else if (sessionIdentity) query.viewer = sessionIdentity;
      if (sessionIdentity) query.bccViewer = sessionIdentity;
      if (role) query.bccRole = role;
      // #853: set before the count AND the rows, so neither sees a human-only thread.
      query.agentGuard = await readGuardOf(env, resolution, url.searchParams.get("to"));
      if (countOnly) {
        // AFTER the scope application above, deliberately: the count runs on the SAME
        // `query` object the rows would have been read from, so it cannot report a number
        // outside the caller's access scope. A count that ignored scope would be a
        // disclosure channel, telling an identity-scoped caller how much mail exists
        // outside its own slice.
        const total = await store.countList(env, query);
        // No items and no cursor: both describe a page, and this describes the match set.
        // `identityScope` stays, because it is what makes the number interpretable --
        // "0" means a different thing under a member scope than under an estate one.
        return json({ ok: true, identityScope: readScopeReport(sessionIdentity, role), total });
      }
      const page = await store.list(env, query);
      // Projection is a RESPONSE narrowing (#646) and touches nothing else: the row set,
      // the cursor, and identityScope are byte-identical to an unprojected read, so a
      // caller can page a projected survey and then fetch the bodies it decided it wants.
      const items = fields ? page.items.map((m) => store.projectSummary(m, fields)) : page.items;
      return json({
        ok: true,
        identityScope: readScopeReport(sessionIdentity, role),
        ...page,
        items,
      });
    }

    // --- operator: the parsed role-membership map (#425) ---
    // CONFIG, not mail: which addresses are queues and who is on them. Since #438 this
    // map is the SINGLE source (the door reads it through /api/imap/roles rather than
    // parsing a mirror var), so this route is no longer a drift-diff surface; it is the
    // operator read of the one map, which is what makes a membership question answerable
    // without shelling into a container. `both`-scoped like the other operator routes, so
    // a webmail session can never reach it. An unusable config reports an EMPTY map,
    // exactly what every read path serves, so this can never claim a membership the
    // mailbox is not honoring.
    if (request.method === "GET" && path === "/api/roles") {
      return json({ ok: true, roles: roleProjection(env) });
    }

    if (request.method === "GET" && path === "/api/folders") {
      // Viewer for unread counts: ANY bound identity wins (a session, or a
      // per-identity send token), and an unbound BYO read token (IMAP / operator) may
      // pass ?to= the same way list/search do (#350/#352). The per-identity-token case
      // is what makes this boundViewer and not sessionViewer; see both helpers.
      // An agent credential takes no bound viewer here either (#718). The rail MUST agree
      // with what a list would return -- that equivalence is the reason these counts are
      // server-side at all -- so an estate reader whose folder counts were still pinned to
      // its own address would report unread totals its own list route contradicts.
      // #740 S2: under AGENT_READ_SCOPE=granted, ?to= naming a granted address counts THAT
      // mailbox, the same view the list route serves for the same to=.
      const estateRail = agentEstateRead(env, resolution);
      const delegatedRail = estateRail ? null : await delegatedView(env, resolution, url.searchParams);
      const bound = estateRail ? undefined : (delegatedRail ?? boundViewer(resolution));
      const viewer = bound ?? url.searchParams.get("to") ?? undefined;
      // Role queues are enumerated ONLY for a bound session (#425). A static token is
      // estate-scoped already and reads role mail through its own door, so handing it a
      // role rail would add a concept without adding reach. This response is a
      // convenience projection, never the authorization: every role read is checked
      // again at its own route against the same membership map.
      const roles = resolution.viaSession || isHuman(resolution) ? rolesForViewer(env, viewer) : [];
      // The unread counts are narrowed by the SAME bound identity the mail routes use, so
      // they carry the same scope statement (#717). `boundViewer`, never the caller's own
      // `to=`: this field reports what the SERVER imposed, and a caller's filter is a fact
      // the caller already holds.
      const foldersScope = bound ? [bound, ...roles] : undefined;
      return json({
        ok: true,
        identityScope: scopeReportOf(foldersScope),
        folders: await store.folders(env, viewer, roles, await readGuardOf(env, resolution, url.searchParams.get("to"))),
      });
    }

    // Dedicated IMAP-service write seam. The `imap` token authenticates the door;
    // the door asserts the already-authenticated account identity explicitly.
    if (path === "/api/imap/drafts" || path.startsWith("/api/imap/drafts/")) {
      return await handleImapDrafts(request, url, path, env);
    }
    if (request.method === "POST" && path === "/api/imap/import") {
      return await handleImapImport(request, env, ctx);
    }
    // #1008: the human edition, for a credential with a bound identity (the IMAP door acting as
    // the user, or a token). The identity is the credential's own, never a body field.
    if (request.method === "POST" && path === "/api/import") {
      const own = resolution.identity?.from;
      if (!own || !isHuman(resolution)) {
        throw new MailboxError("E_IDENTITY_REQUIRED", "import needs a human credential with a bound identity", 403);
      }
      return await handleImapImport(request, env, ctx, own.trim().toLowerCase());
    }
    // #1008: the IMAP door's password login and logout.
    if (request.method === "POST" && path === "/api/door/login") return await handleDoorLogin(request, env);
    if (request.method === "POST" && path === "/api/door/logout") return await handleDoorLogout(env, resolution);

    // --- the IMAP door reads MEMBERSHIP from here (#438) ---
    // The door used to parse its own POSTERN_IMAP_VIEWER_ROLES, a verbatim mirror of
    // POSTERN_VIEWER_ROLES, so one fact was configured twice and the two could disagree
    // about who is on a queue. The Worker map is now the only source and the door reads
    // it per login. Gated on the least-privilege `imap` door token, not `admin`: a proxy
    // should not need credential-provisioning and estate-delete power to learn a
    // membership. An unusable config projects an EMPTY map here just as it does on every
    // read path, so the door inherits the whole-map refusal by construction instead of
    // re-implementing it and drifting.
    if (request.method === "GET" && path === "/api/imap/roles") {
      return json({ ok: true, roles: roleProjection(env) });
    }

    // #986: read one send record. Owner-only: a record this credential did not make, an id
    // that does not exist and anything malformed all answer the SAME 404 body, so the route
    // is no oracle for another caller's ids. No list and no estate-wide read.
    if (request.method === "GET" && (path === "/api/sends" || path.startsWith("/api/sends/"))) {
      const notFound = () => json({ ok: false, error: "E_NOT_FOUND", message: "send record not found" }, 404);
      const rest = path.slice("/api/sends/".length);
      if (path === "/api/sends" || rest === "" || rest.includes("/")) return notFound();
      let id: string;
      try {
        id = decodeURIComponent(rest);
      } catch {
        return notFound();
      }
      const record = await readForCredential(env, id, callerOf(resolution).credential);
      return record ? json({ ok: true, ...record }) : notFound();
    }

    // Server-side drafts are identity-owned. Static operator tokens are deliberately
    // insufficient because no trustworthy owner can be derived from them.
    if (path === "/api/drafts" || path.startsWith("/api/drafts/")) {
      const identity = resolution.identity?.from;
      if (!identity) throw new MailboxError("E_IDENTITY_REQUIRED", "drafts require a bound identity", 403);
      const suffix = path.slice("/api/drafts".length);
      if (request.method === "GET" && suffix === "") {
        return json({ ok: true, drafts: await store.listDrafts(env, identity) });
      }
      if (request.method === "POST" && suffix === "") {
        const input = draftInput(await readJson<Record<string, unknown>>(request));
        const id = crypto.randomUUID();
        const result = await store.putDraft(env, id, identity, input);
        return json({ ok: true, id, draft: result.draft }, 201);
      }
      const sendMatch = /^\/([^/]+)\/send$/.exec(suffix);
      if (request.method === "POST" && sendMatch) {
        const id = decodeURIComponent(sendMatch[1]);
        const draft = await store.getDraft(env, id, identity);
        if (!draft) return json({ ok: false, error: "E_NOT_FOUND", message: "draft not found" }, 404);
        const staged = await store.loadDraftAttachments(env, id, identity);
        const attachments: SendAttachment[] = staged.map((attachment) => ({
          content: arrayBufferToBase64(attachment.content),
          ...(attachment.filename ? { filename: attachment.filename } : {}),
          ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
        }));
        // #740 S3: the same quote scope and audit the send and reply routes use.
        const draftQuote = await quoteScope(env, resolution);
        // A key needs a credential to own it. A session with no principal has none, so its
        // draft sends keyless, as it did before the send record existed (#986).
        const draftKey = callerOf(resolution).credential === null ? {} : { idempotencyKey: `draft:${id}:${draft.updatedAt}` };
        let result;
        if ((draft.composeMode === "reply" || draft.composeMode === "replyAll") && draft.sourceMessageId) {
          result = await reply(env, {
            messageId: draft.sourceMessageId,
            mode: draft.composeMode,
            ...draftKey,
            quoteOriginal: true,
            text: draft.bodyText ?? undefined,
            html: draft.bodyHtml ?? undefined,
            bcc: draft.bcc ? splitRecipientInput(draft.bcc) : undefined,
            attachments,
          }, ctx, resolution.identity, draftQuote.scope, draftQuote.audit, undefined, await agentGuardOf(env, resolution, draftQuote.scope), callerOf(resolution));
        } else {
          if (!draft.to) throw new MailboxError("E_FIELD_MISSING", "draft recipient required");
          result = await send(env, {
            to: splitRecipientInput(draft.to),
            cc: draft.cc ? splitRecipientInput(draft.cc) : undefined,
            bcc: draft.bcc ? splitRecipientInput(draft.bcc) : undefined,
            subject: draft.subject ?? "",
            ...draftKey,
            text: draft.bodyText ?? undefined,
            html: draft.bodyHtml ?? undefined,
            attachments,
            ...(draft.composeMode === "forward" && draft.sourceMessageId
              ? { forwardMessageId: draft.sourceMessageId }
              : {}),
          }, ctx, resolution.identity, draftQuote.scope, draftQuote.audit, undefined, await agentGuardOf(env, resolution, draftQuote.scope), callerOf(resolution));
        }
        // Delete only after dispatch + sent-copy storage succeeds. Every validation,
        // transport, or storage failure leaves the draft and staged bytes retryable.
        // The provider has already accepted, so a failed delete must not turn into an error
        // answer: log it and still return the sendId (#986).
        try {
          await store.deleteDraft(env, id, identity);
        } catch (e) {
          console.error("draft send: delete after dispatch failed", e instanceof Error ? e.name : "error");
        }
        return json({ ok: true, ...result });
      }
      const attachmentListMatch = /^\/([^/]+)\/attachments$/.exec(suffix);
      if (attachmentListMatch) {
        const id = decodeURIComponent(attachmentListMatch[1]);
        if (!(await store.getDraft(env, id, identity))) {
          return json({ ok: false, error: "E_NOT_FOUND", message: "draft not found" }, 404);
        }
        if (request.method === "GET") {
          return json({ ok: true, attachments: await store.listDraftAttachments(env, id, identity) });
        }
        if (request.method === "POST") {
          const usage = await store.draftAttachmentUsage(env, id, identity);
          if (usage.count >= MAX_ATTACHMENTS) {
            throw new MailboxError("E_VALIDATION_ERROR", `too many attachments (max ${MAX_ATTACHMENTS})`);
          }
          let content: ArrayBuffer;
          try {
            content = await readBytesCapped(request, MAX_ATTACHMENT_BYTES);
          } catch (error) {
            if (error instanceof PayloadTooLargeError) {
              throw new MailboxError("E_PAYLOAD_TOO_LARGE", "attachment exceeds 25 MiB", 413);
            }
            throw error;
          }
          if (content.byteLength === 0) throw new MailboxError("E_FIELD_MISSING", "attachment body is required");
          if (usage.bytes + content.byteLength > MAX_ATTACHMENT_BYTES) {
            throw new MailboxError("E_PAYLOAD_TOO_LARGE", "draft attachments exceed 25 MiB", 413);
          }
          const rawName = request.headers.get("x-postern-filename") ?? "";
          const filename = decodeHeaderValue(rawName, "filename");
          const mime = (request.headers.get("content-type") || "application/octet-stream").split(";")[0].trim();
          if (/[\r\n]/.test(filename) || /[\r\n]/.test(mime)) {
            throw new MailboxError("E_VALIDATION_ERROR", "attachment metadata contains line breaks");
          }
          const attachment = await store.putDraftAttachment(env, id, identity, {
            ...(filename ? { filename } : {}),
            mime,
            content,
          });
          const committedUsage = await store.draftAttachmentUsage(env, id, identity);
          if (committedUsage.count > MAX_ATTACHMENTS || committedUsage.bytes > MAX_ATTACHMENT_BYTES) {
            await store.deleteDraftAttachment(env, id, identity, attachment.id);
            throw new MailboxError(
              "E_PAYLOAD_TOO_LARGE",
              committedUsage.count > MAX_ATTACHMENTS
                ? `too many attachments (max ${MAX_ATTACHMENTS})`
                : "draft attachments exceed 25 MiB",
              413,
            );
          }
          return json({ ok: true, attachment }, 201);
        }
      }
      const attachmentItemMatch = /^\/([^/]+)\/attachments\/([^/]+)$/.exec(suffix);
      if (request.method === "DELETE" && attachmentItemMatch) {
        const id = decodeURIComponent(attachmentItemMatch[1]);
        const attachmentId = decodeURIComponent(attachmentItemMatch[2]);
        const deleted = await store.deleteDraftAttachment(env, id, identity, attachmentId);
        return deleted
          ? json({ ok: true, deleted: attachmentId })
          : json({ ok: false, error: "E_NOT_FOUND", message: "draft attachment not found" }, 404);
      }
      const itemMatch = /^\/([^/]+)$/.exec(suffix);
      if (itemMatch) {
        const id = decodeURIComponent(itemMatch[1]);
        if (request.method === "GET") {
          const draft = await store.getDraft(env, id, identity);
          return draft
            ? json({ ok: true, draft })
            : json({ ok: false, error: "E_NOT_FOUND", message: "draft not found" }, 404);
        }
        if (request.method === "PUT") {
          // IDOR boundary (#355): a bound identity must not create-or-overwrite a
          // draft id owned by someone else. Mirror the IMAP PUT check (403) so
          // both doors share the same ownership gate; putDraft also refuses.
          const owner = await store.getDraftOwner(env, id);
          if (owner !== null && owner !== identity.toLowerCase()) {
            return json({ ok: false, error: "E_FORBIDDEN", message: "draft belongs to another identity" }, 403);
          }
          const body = await readJson<Record<string, unknown>>(request);
          const result = await store.putDraft(
            env,
            id,
            identity,
            draftInput(body),
            typeof body.updatedAt === "string" ? body.updatedAt : undefined,
          );
          return result.conflict
            ? json({ ok: false, error: "E_CONFLICT", current: result.draft }, 409)
            : json({ ok: true, draft: result.draft });
        }
        if (request.method === "DELETE") {
          const deleted = await store.deleteDraft(env, id, identity);
          return deleted
            ? json({ ok: true, deleted: id })
            : json({ ok: false, error: "E_NOT_FOUND", message: "draft not found" }, 404);
        }
      }
    }

    // --- read: search ---
    if (request.method === "GET" && path === "/api/search") {
      const q = (url.searchParams.get("q") ?? "").trim();
      if (!q) return json({ ok: false, error: "E_FIELD_MISSING", message: "q is required" }, 400);
      const modeParam = url.searchParams.get("mode") ?? undefined;
      // Optional direction filter (#128): validate strictly (inbound|outbound), so
      // a typo is a clean 400 rather than a silently-ignored filter.
      const dirParam = url.searchParams.get("direction");
      if (dirParam !== null && dirParam !== "inbound" && dirParam !== "outbound") {
        return json(
          { ok: false, error: "E_VALIDATION_ERROR", message: "direction must be inbound or outbound" },
          400,
        );
      }
      // Optional field selector (#212, substr): which column(s) the substring
      // matches. Validated strictly; ignored by the non-substr modes.
      const fieldParam = url.searchParams.get("field");
      if (fieldParam !== null && fieldParam !== "subject" && fieldParam !== "body" && fieldParam !== "text") {
        return json(
          { ok: false, error: "E_VALIDATION_ERROR", message: "field must be subject, body, or text" },
          400,
        );
      }
      // Was `searchParams.get("after") ?? undefined`, with NO validation and no
      // canonicalization: that is defects 2 and 3 in parseDateBound's list, and it is why
      // this route now uses the same parser /api/messages does instead of its own read.
      const after = parseDateBound(url.searchParams.get("after"), "after");
      const before = parseDateBound(url.searchParams.get("before"), "before");
      const hasAttParam = url.searchParams.get("hasAttachment");
      if (hasAttParam !== null && hasAttParam !== "0" && hasAttParam !== "1" &&
          hasAttParam !== "true" && hasAttParam !== "false") {
        return json(
          { ok: false, error: "E_VALIDATION_ERROR", message: "hasAttachment must be 0|1|true|false" },
          400,
        );
      }
      const seenParam = url.searchParams.get("seen");
      if (seenParam !== null && seenParam !== "0" && seenParam !== "1" &&
          seenParam !== "true" && seenParam !== "false") {
        return json(
          { ok: false, error: "E_VALIDATION_ERROR", message: "seen must be 0|1|true|false" },
          400,
        );
      }
      // #813: fold template families in semantic mode. Validated on every mode; it changes
      // only semantic (hybrid stays one row per message, fts and substr are unranked).
      const collapseParam = url.searchParams.get("collapse");
      if (collapseParam !== null && collapseParam !== "0" && collapseParam !== "1" &&
          collapseParam !== "true" && collapseParam !== "false") {
        return json(
          { ok: false, error: "E_VALIDATION_ERROR", message: "collapse must be 0|1|true|false" },
          400,
        );
      }
      // #926: fold one thread's hits into its best hit, semantic only, same rules as collapse.
      const threadsParam = url.searchParams.get("collapseThreads");
      if (threadsParam !== null && threadsParam !== "0" && threadsParam !== "1" &&
          threadsParam !== "true" && threadsParam !== "false") {
        return json(
          { ok: false, error: "E_VALIDATION_ERROR", message: "collapseThreads must be 0|1|true|false" },
          400,
        );
      }
      if ((threadsParam === "1" || threadsParam === "true") && modeParam !== "semantic") {
        return json(
          { ok: false, error: "E_VALIDATION_ERROR", message: "collapseThreads folds threads in mode semantic only; remove it or pass mode=semantic" },
          400,
        );
      }
      // #930: hybrid's per-family cap. An integer 0..10; 0 lists every member. Hybrid only.
      const capParam = url.searchParams.get("familyCap");
      if (capParam !== null && !/^(10|[0-9])$/.test(capParam)) {
        return json({ ok: false, error: "E_VALIDATION_ERROR", message: "familyCap must be an integer 0..10" }, 400);
      }
      // An omitted mode is fts, which has no families to cap.
      if (capParam !== null && capParam !== "0" && modeParam !== "hybrid") {
        return json(
          { ok: false, error: "E_VALIDATION_ERROR", message: "familyCap limits template families in mode hybrid only; remove it or pass mode=hybrid" },
          400,
        );
      }
      // Asking a mode that never collapses to collapse is refused, not ignored (the #651
      // rule): the caller would read the answer as collapsed. "Do not collapse" is true
      // of every mode, so 0/false is accepted anywhere.
      if ((collapseParam === "1" || collapseParam === "true") && modeParam !== "semantic") {
        return json(
          { ok: false, error: "E_VALIDATION_ERROR", message: "collapse folds template families in mode semantic only; remove it or pass mode=semantic" },
          400,
        );
      }
      // The response projection (#646), validated here with the other query parameters
      // so a bogus `fields` is refused before any retrieval runs. It narrows hit.message
      // only; `score` and the page envelope are untouched.
      const fields = parseFields(url.searchParams);
      // Viewer-relative view (#403), same rules as /api/messages: refuses an
      // unknown value, refuses lens+direction, refuses a lens with no viewer.
      // `readViewer` for the #718 reason given on the list route.
      const boundIdentity = readViewer(env, resolution);
      // Role queue (#425): searching INSIDE a role view stays scoped to the queue, with
      // read state still keyed on the member -- the same swap the list route makes, so
      // the two edges cannot drift apart on what a role view is.
      const role = roleReadScope(env, boundIdentity, url.searchParams);
      // #740 S2: the same granted-address view the list route resolves, by the same helper.
      const sessionIdentity = (role ? null : await delegatedView(env, resolution, url.searchParams)) ?? boundIdentity;
      const lens = role
        ? ("inbox" as const)
        : parseViewLens(
            url.searchParams,
            Boolean(sessionIdentity || url.searchParams.get("to")?.trim()),
          );
      // Whose seen state to render (#404): same parameter, same rules, both endpoints.
      const seenFor = role ? sessionIdentity : parseSeenFor(url.searchParams, sessionIdentity);
      // #803 (#632 S3): semantic and hybrid are score-ranked and never read cursor.
      // Accepting one and dropping it told the caller the page continued. Refuse
      // it here, with the same envelope as the other query checks on this route,
      // before any retrieval runs. fts and substr still page, and so does a
      // request that omits mode (that default is fts). An empty cursor is not a
      // cursor. store.search throws the same refusal for the RPC door.
      const cursorParam = url.searchParams.get("cursor") ?? undefined;
      if ((modeParam === "semantic" || modeParam === "hybrid") && cursorParam) {
        return json(
          { ok: false, error: "E_VALIDATION_ERROR", message: store.SCORE_RANKED_CURSOR_MESSAGE },
          400,
        );
      }
      const page = await store.search(env, {
        q,
        mode: modeParam as "fts" | "substr" | "semantic" | "hybrid" | undefined,
        field: fieldParam === null ? undefined : fieldParam,
        direction: dirParam === null ? undefined : dirParam,
        lens,
        seenFor,
        // Viewer scope (#350): recipient-relative INBOX + effective seen, mirroring
        // /api/messages?to=. Unvalidated like list's `to` (a bare address filter).
        to: role ?? url.searchParams.get("to") ?? undefined,
        // Sender filter (#366): same lower(from_addr) LIKE as /api/messages?from=.
        from: url.searchParams.get("from") ?? undefined,
        // Durable-folder scope (#352/#354), same values as /api/messages?mailbox=.
        mailbox: url.searchParams.get("mailbox") ?? undefined,
        after,
        before,
        hasAttachment: hasAttParam === null ? undefined : hasAttParam === "1" || hasAttParam === "true",
        seen: seenParam === null ? undefined : seenParam === "1" || seenParam === "true",
        collapse: modeParam !== "semantic" ? false : collapseParam === null ? SEMANTIC_COLLAPSE_DEFAULT : collapseParam === "1" || collapseParam === "true",
        collapseThreads: modeParam !== "semantic" ? false : threadsParam === null ? SEMANTIC_THREAD_COLLAPSE_DEFAULT : threadsParam === "1" || threadsParam === "true",
        familyCap: modeParam !== "hybrid" ? 0 : capParam === null ? HYBRID_FAMILY_CAP_DEFAULT : Number(capParam),
        // A role read drops the account viewer: the queue IS the scope, and the account
        // boundary would otherwise intersect it down to the member own mail (#425).
        viewer: role ? undefined : sessionIdentity,
        bccViewer: sessionIdentity ?? undefined,
        bccRole: role ?? undefined,
        agentGuard: await readGuardOf(env, resolution, url.searchParams.get("to")),
        limit: parseLimit(url),
        cursor: cursorParam,
      });
      // `...page` carries `complete` / `retrievalCap` / `degraded` when the mode could not
      // answer exhaustively, so both halves of #631 (whose mail, and how much of it) are
      // answered in the envelope instead of left for the caller to assume.
      const items = fields
        ? page.items.map((hit) => ({ ...hit, message: store.projectSummary(hit.message, fields) }))
        : page.items;
      return json({
        ok: true,
        identityScope: readScopeReport(sessionIdentity, role),
        ...page,
        items,
      });
    }

    // --- read: recent recipients (D-CONTACTS-1 / #354) ---
    // Bound identity (session or per-identity token) wins. Unbound BYO must pass
    // an explicit viewer=; omitting it is a 400, never an estate-wide dump.
    if (request.method === "GET" && path === "/api/recipients/recent") {
      const bound = resolution.identity?.from?.trim().toLowerCase() || "";
      const explicit = (url.searchParams.get("viewer") ?? url.searchParams.get("to") ?? "")
        .trim()
        .toLowerCase();
      if (explicit && !EMAIL_RE.test(explicit)) {
        return json(
          { ok: false, error: "E_VALIDATION_ERROR", message: "viewer must be an email address" },
          400,
        );
      }
      const identity = bound || explicit;
      if (!identity) {
        return json(
          {
            ok: false,
            error: "E_IDENTITY_REQUIRED",
            message: "recent recipients require a bound identity or viewer=",
          },
          400,
        );
      }
      const { recipients, scanLimited } = await store.recentRecipients(env, identity, parseLimit(url) ?? 25);
      // Scoped on `bound` only, for the reason in scopeReportOf: an `explicit` viewer is
      // the CALLER's narrowing, and echoing it back as an imposed scope would turn this
      // field into a mirror of the request instead of a statement about authority (#717).
      // `scanLimited` is omitted when the scan saw every outbound row. Present only
      // when true, same rule as `complete: false`: the flag is the caveat, and a
      // false here would read as a positive claim the LIMIT cannot make.
      return json({
        ok: true,
        identityScope: readScopeReport(bound || undefined, null),
        ...(scanLimited ? { scanLimited: true } : {}),
        recipients,
      });
    }

    // --- read: attachment bytes ---
    // GET /api/messages/{id}/attachments/{i} -- stream the i-th attachment from R2.
    // Matched before the single-message handler since that one also starts with
    // /api/messages/. The id may itself contain no slash (message-ids are addr-like),
    // so split on the literal /attachments/ segment.
    const attMatch = request.method === "GET" ? /^\/api\/messages\/(.+)\/attachments\/(\d+)$/.exec(path) : null;
    if (attMatch) {
      const id = decodeURIComponent(attMatch[1]);
      const index = Number(attMatch[2]);
      const attScope = await readAccessScope(env, resolution);
      // Both refusals below carry the SAME body, scope statement included (#717). The
      // caller learns the scope its 404 was produced under; it never learns which of the
      // two refusals it got, because "withheld" and "no such index" must stay one answer.
      const attNotFound = () =>
        json(
          {
            ok: false,
            error: "E_NOT_FOUND",
            message: "attachment not found",
            identityScope: scopeReportOf(attScope),
          },
          404,
        );
      if (attScope && !(await store.messageAccessible(env, id, attScope))) return attNotFound();
      // #853: the same body as withheld or absent.
      const attGuard = await readGuardOf(env, resolution);
      if (attGuard && (await store.agentHidden(env, id, attGuard))) return attNotFound();
      const att = await store.getAttachment(env, id, index);
      if (!att) return attNotFound();
      // Force a download with a sanitized filename; never echo the raw filename
      // into the header unescaped (header-injection / quote-break safe).
      const safeName = (att.filename || `attachment-${index}`).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100);
      return new Response(att.body, {
        status: 200,
        headers: {
          "content-type": att.mime || "application/octet-stream",
          "content-disposition": `attachment; filename="${safeName}"`,
          "content-length": String(att.size),
          // Untrusted bytes: do not let the browser sniff/execute them inline.
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; sandbox",
        },
      });
    }

    // --- delete: one message (admin-scoped; bundled Vectorize tombstone, #278) ---
    if (request.method === "DELETE" && path.startsWith("/api/messages/") && !path.includes("/attachments/")) {
      const id = decodeURIComponent(path.slice("/api/messages/".length));
      if (!id) return json({ ok: false, error: "E_FIELD_MISSING", message: "message id required" }, 400);
      // The scope this delete is answered under, derived ONCE and handed to both the check
      // and the report so the two cannot drift (#731, same discipline as #717). A session is
      // held to its SINGLE identity, never member plus role queues: the #404 ruling makes a
      // role view read plus \Seen only, so a member must not delete on behalf of a queue.
      // That is NARROWER than the read scope the same session's GET is answered under, and
      // the difference is correct, which is why it is stated here and not inherited. A static
      // delete or both token has no bound identity and is estate by construction.
      const deleteScope =
        (resolution.viaSession || isHuman(resolution)) && resolution.identity ? [resolution.identity.from] : undefined;
      // The 404 below is ONE body, scope statement included, for "withheld" and "absent", so
      // nothing says a message exists. "Not in the trash" is NOT part of that answer any more
      // (#745): it is its own refusal, and is reachable only for the caller's own mail.
      const notFound = () =>
        json(
          { ok: false, error: "E_NOT_FOUND", message: "not found", identityScope: scopeReportOf(deleteScope) },
          404,
        );
      // #853: an agent cannot delete what it cannot see; the same 404 as absent.
      const deleteGuard = await readGuardOf(env, resolution);
      if (deleteGuard && (await store.agentHidden(env, id, deleteGuard))) return notFound();
      if (deleteScope && !(await store.messageAccessible(env, id, deleteScope, true))) {
        // #745: ONE refusal is not a "not found", and it is the only one that may say so.
        // The id is in the caller's OWN mail (the same single identity the check above ran
        // under, so it is a subset of what this caller may read) and simply is not in the
        // trash yet. A bare 404 told a human to look elsewhere and told an agent to stop,
        // when the answer is "trash it, then delete it". 409, not 412: the request
        // conflicts with the resource's state and the caller can resolve it; 412 is for
        // conditional headers the caller sent.
        //
        // WHY THIS IS NOT THE ORACLE #731 CLOSED. The predicate is the SAME single-identity
        // accessibility check, minus only the trash precondition. An id the caller may not
        // read fails it, so absent and withheld still fall through to the identical 404
        // below; and a queue message (readable through #425, not deletable or trashable by
        // the #404 ruling) fails it too, which is correct, because "trash it first" would be
        // wrong advice there. The new status is therefore reachable ONLY for mail the caller
        // already reads. `delete-404-oracle.test.ts` asserts that as an invariant.
        if (await store.messageAccessible(env, id, deleteScope, false)) {
          return json(
            {
              ok: false,
              error: "E_NOT_IN_TRASH",
              message:
                "this message is not in the trash; move it there first " +
                "(POST /api/messages/move with mailbox=trash), then delete it",
              identityScope: scopeReportOf(deleteScope),
            },
            409,
          );
        }
        return notFound();
      }
      const deleted = await store.deleteMessage(env, id, ctx);
      if (!deleted) return notFound();
      return json({ ok: true, deleted: id });
    }

    // --- read: one message ---
    if (request.method === "GET" && path.startsWith("/api/messages/")) {
      const id = decodeURIComponent(path.slice("/api/messages/".length));
      if (!id) return json({ ok: false, error: "E_FIELD_MISSING", message: "message id required" }, 400);
      // Read scope is the SET (#425): a message opened from a role view is reachable
      // because the viewer is a MEMBER of that queue, not because the estate is open.
      // The scope now rides INTO the read (store.get requires it) rather than being a
      // separate pre-check, so the gate cannot be present here and missing elsewhere; a
      // static estate token has no member and names the unscoped reader. Same responses,
      // and one D1 round trip fewer. Refs GHSA-49mc-vh6w-95h4.
      const readScope = await readAccessScope(env, resolution);
      // #853: hidden from an agent reads exactly like absent, down the same 404 below.
      const getGuard = await readGuardOf(env, resolution);
      const hidden = getGuard ? await store.agentHidden(env, id, getGuard) : false;
      const msg = hidden
        ? null
        : readScope
          ? ((await store.get(env, id, readScope)) ??
            // An import is stored under a derived id; its importer asks by the header id.
            (await getImportedBy(env, id, readScope, getGuard)))
          : await store.getUnscoped(env, id);
      // On the 404 as much as on the hit (#717). This route is where "not your mail" and
      // "no such mail" collapse into one answer, and they must STAY one answer: the body
      // is identical either way, so nothing here discloses that a withheld message exists.
      // What the scope statement adds is the fact a caller cannot otherwise get -- that the
      // 404 was produced under a narrowed read, so it is not evidence about the estate.
      const scope = scopeReportOf(readScope);
      if (!msg) {
        return json(
          { ok: false, error: "E_NOT_FOUND", message: "not found", identityScope: scope },
          404,
        );
      }
      return json({ ok: true, identityScope: scope, message: msg });
    }

    // --- read: a thread ---
    //
    // Bounded and keyset-paginated since #649. It used to select EVERY message in the
    // thread, each one a full body, so the size of the answer was the size of the
    // conversation. `cursor` is the truncation signal and the only one: per the Page
    // contract, `cursor: null` is a POSITIVE claim that this is the whole thread, so a
    // non-null cursor says "first page, not thread". A second flag would be two names for
    // one fact.
    if (request.method === "GET" && path.startsWith("/api/threads/")) {
      const id = decodeURIComponent(path.slice("/api/threads/".length));
      if (!id) return json({ ok: false, error: "E_FIELD_MISSING", message: "thread id required" }, 400);
      const threadScope = await readAccessScope(env, resolution);
      const page = await store.thread(env, id, threadScope, {
        limit: parseLimit(url),
        cursor: url.searchParams.get("cursor") ?? undefined,
        agentGuard: await readGuardOf(env, resolution),
      });
      // `messages` keeps its name and its position, so a caller that read the whole thread
      // before still reads messages; what changed is that it is now a bounded page and the
      // response SAYS whether more exist.
      // The sharpest case of #717, because this envelope made a POSITIVE claim: per the
      // Page contract a null `cursor` asserts "this is the whole thread", and the thread
      // had already been narrowed to the reader's own slice. So a caller was told it held
      // a complete conversation while messages it may not read were omitted. The scope
      // statement is what makes `cursor: null` readable as "the whole thread YOU may read".
      return json({
        ok: true,
        identityScope: scopeReportOf(threadScope),
        threadId: id,
        messages: page.items,
        cursor: page.cursor,
      });
    }

    return json({ ok: false, error: "not_found" }, 404);
  } catch (err) {
    return errorResponse(err);
  }
}

/** Every address a bound reader may READ under (#425 / #544): its own identity, plus
 *  each role queue that identity is a member of.
 *
 *  Applies to webmail sessions AND registry tokens with the `read` cap (#544). Static
 *  estate tokens (POSTERN_API_TOKEN / _READ) have no identity and return undefined --
 *  they stay estate-scoped by design (explicit operator capability).
 *
 *  Read paths only. The write paths (delete, flags, move) keep passing the single
 *  identity on purpose: the #404 ruling makes a role view read plus \Seen ONLY, so a
 *  member must not delete, file or flag mail on behalf of every other member. A role id
 *  handed to one of those routes is simply not accessible, so it is skipped exactly as
 *  an unknown id is, which is the same answer the IMAP door gives with a tagged NO. */
function sessionReadScope(env: Env, resolution: AuthResolution): string[] | undefined {
  const identity = boundReadMember(resolution);
  if (!identity) return undefined;
  return [identity, ...rolesForViewer(env, identity)];
}

/**
 * WHOSE stored mail a WRITE path may read when it quotes one (the reply target, the
 * forward source). Refs GHSA-49mc-vh6w-95h4.
 *
 * Keyed on ANY bound identity, deliberately NOT on `boundReadMember`. A send-only registry
 * token carries no `read` cap, and scoping by that rule would leave every send-only
 * identity reading the estate through the quote -- which is the registry DEFAULT for every
 * pre-#544 entry (`parseIdentityCaps`), so it would be the common case rather than an edge
 * one. Holding no permission to read is not a reason to read wider.
 *
 * Role queues are included so a member replying to mail delivered to a queue it belongs to
 * still resolves, matching what the read route grants that same member (#425).
 *
 * A resolution with no bound identity is a static token. It quotes the estate ONLY when
 * the gate would let it READ (a `both` or `read` token), and says so with the literal. Any
 * other static token, `send` above all, is `"addressing"`: it may reply to the existing
 * parties of a thread and gets nothing read back (no quote, no forward, no added cc/bcc).
 * The quote is a read, and a per-function key that cannot read must not read through a
 * write route; replying to the people already on a thread is not a read of its content.
 */
/** The send_as grants of a send or reply (#740 S4), or undefined when there are none.
 *  Only a runtime agent identity holds a grant (delegationsOf), and only a live one. The
 *  human's display name comes from their account, never the caller. Each send_as send
 *  writes one `delegation.send_as` row, actor the identity, target the address, BEFORE
 *  dispatch, and a row that does not land stops the send. Drafts take no caller `from`,
 *  so a draft send always goes out as the identity itself. */
async function sendAsOf(env: Env, resolution: AuthResolution): Promise<SendAs | undefined> {
  const addresses = (await delegationsOf(env, resolution)).sendAs;
  if (addresses.length === 0) return undefined;
  const actor = resolution.identityId as string;
  return {
    addresses,
    displayName: async (address) => {
      const row = await env.DB.prepare(
        "SELECT display_name FROM smtp_credentials WHERE lower(from_addr) = ? AND disabled = 0 " +
          "AND display_name IS NOT NULL AND display_name <> '' ORDER BY username LIMIT 1",
      )
        .bind(address)
        .first<{ display_name: string }>();
      return row?.display_name ?? undefined;
    },
    record: async (address, op) => {
      const res = await agentAudit(env, new Date().toISOString(), actor, SEND_AS_AUDIT_ACTION, { kind: "address", id: address }, { op }).run();
      // Fail closed: no audit row, no send.
      if ((res.meta?.changes ?? 0) !== 1) throw new Error("send_as audit row was not written");
    },
  };
}

/** The quote scope of a send, reply, forward or draft send, widened by quote grants
 *  (#740 S3). writeReadScope, plus every address the bound runtime identity holds an
 *  ACTIVE `quote` grant on (live grantee only), under either AGENT_READ_SCOPE value:
 *  #718 left the quote at the caller's own address even when it reads the estate, so a
 *  grant is the only thing that widens it. A widened scope carries a QuoteAudit, so a
 *  quote of granted mail is audited before dispatch, fail closed. */
async function quoteScope(
  env: Env,
  resolution: AuthResolution,
): Promise<{ scope: MessageReadScope; audit?: QuoteAudit }> {
  const scope = writeReadScope(env, resolution);
  if (scope === "estate" || scope === "addressing") return { scope };
  const granted = (await delegationsOf(env, resolution)).quote.filter((a) => !scope.includes(a));
  if (granted.length === 0) return { scope };
  const actor = resolution.identityId as string;
  return {
    scope: [...scope, ...granted],
    audit: {
      addresses: granted,
      record: async (messageId, op, address) => {
        const res = await agentMessageAudit(env, new Date().toISOString(), actor, QUOTE_AUDIT_ACTION, { op, address }, {
          sql: "m.message_id = ?",
          binds: [messageId],
        }).run();
        // Fail closed: no audit row, no send.
        if ((res.meta?.changes ?? 0) !== 1) throw new Error("quote audit row was not written");
      },
    },
  };
}

/** #813: whether semantic search folds template families when `collapse` is absent.
 *  Decided by the recall eval (inbound/eval/), per the lead's rule: default-on because the
 *  collapse variant improved family coverage at 10 (39% to 69%) and regressed no query
 *  family against the same ranking without it. */
const SEMANTIC_COLLAPSE_DEFAULT = true;

/** #926: whether semantic search folds a thread's hits when `collapseThreads` is absent.
 *  Decided by the recall eval under the same rule as collapse: on the #930 corpus (35
 *  threads, 15 diversity queries) it raised diversity coverage 67% to 71% and MRR, with no
 *  recall family worse, so it is on (it was off on the smaller #813 corpus). */
const SEMANTIC_THREAD_COLLAPSE_DEFAULT = true;

/** #930: hybrid shows at most this many hits per template family when `familyCap` is
 *  absent. Chosen by the recall eval under the same rule: cap 2 raised diversity coverage
 *  (53% to 64%) and MRR with no recall family worse; folding, and cap 1, regressed `latest`. */
const HYBRID_FAMILY_CAP_DEFAULT = 2;

/** The #853 guard: set for an AGENT reader only, i.e. a Bearer bound to an identity (a
 *  runtime agent identity or a registry entry). A webmail session is the human and a
 *  static token is the operator; neither is guarded. Every agent read, quote, organize
 *  and reply path passes this, and the store applies the one exclusion predicate. */
async function agentGuardOf(
  env: Env,
  resolution: AuthResolution,
  reach: MessageReadScope | store.AccessScope | undefined,
  exact = false,
): Promise<store.AgentGuard | undefined> {
  if (resolution.viaSession || (isHuman(resolution) && !isHumanToken(resolution)) || !resolution.identity) return undefined;
  // The short-circuit: no active mark anywhere means nothing to hide, so no predicate.
  // Every agent route asks this once (each takes one guard), so it is one probe a request.
  if (!(await store.anyActiveExclusion(env))) return undefined;
  const agent = resolution.identity.from.trim().toLowerCase();
  // `reach` is the path's own scope: the addresses it may reach mail through. "estate"
  // and "addressing" name no address, so only the agent's own counts there.
  const through = (typeof reach === "string" || reach === undefined ? [] : reach).map((a) => a.trim().toLowerCase());
  // `exact`: the path names its ONE address (a to= view), so nothing else is added.
  return { agent, held: [...new Set(exact ? through : [agent, ...through])] };
}

/** The guard of a READ path: held = own + role queues + every address the agent holds a
 *  grant on (every power implies read), under BOTH flag values. Under estate the estate
 *  itself is not an address, so the owner's marked mail drops out unless one of these
 *  reaches it. */
async function readGuardOf(env: Env, resolution: AuthResolution, to?: string | null): Promise<store.AgentGuard | undefined> {
  if (resolution.viaSession || (isHuman(resolution) && !isHumanToken(resolution)) || !resolution.identity) return undefined;
  const own = resolution.identity.from.trim().toLowerCase();
  const held = [own, ...rolesForViewer(env, own), ...(await delegationsOf(env, resolution)).read];
  // A list, search or folders `to=` naming one of these addresses reads THAT mailbox, as its
  // owner sees it (DELEGATION.md 4.2), so the row is judged through that address alone: the
  // owner's mark hides it there even when another held address would also reach it. Any
  // other to= is a plain filter and keeps the full held set.
  const view = (to ?? "").trim().toLowerCase();
  if (view && held.includes(view)) return agentGuardOf(env, resolution, [view], true);
  return agentGuardOf(env, resolution, held);
}

function writeReadScope(env: Env, resolution: AuthResolution): MessageReadScope {
  const bound = resolution.identity?.from;
  if (!bound) return authorize(resolution, "read") ? "estate" : "addressing";
  return [bound, ...rolesForViewer(env, bound)];
}

/** The single mail address a resolution is bound to for READ, or undefined.
 *
 *  Sessions always bind. Registry tokens bind only when they carry the `read` cap
 *  (#544). Send-only registry tokens stay send-only (403 on list/search). */
function boundReadMember(resolution: AuthResolution): string | undefined {
  if (!resolution.identity) return undefined;
  if (resolution.viaSession || isHuman(resolution)) return resolution.identity.from;
  if (resolution.caps?.includes("read")) return resolution.identity.from;
  return undefined;
}

/** Whether this resolution READS the whole estate rather than its own slice (#718).
 *
 * Conrad's ruling, 2026-10-14: **estate-wide agent read, ON by default, no opt-in key.**
 * His reasoning is a product argument: the tagline is email for agents AND humans, so an
 * agent credential that cannot read the humans' mail does not deliver the product. An
 * earlier proposal to ship it behind an operator key was put to him and overridden.
 *
 * THIS IS A PREDICATE AND NOT A CHANGE TO `boundReadMember`, and that is the whole point.
 * `boundReadMember` is shared with the WRITE paths (`memberWriteScope`, and the `for`
 * binding on POST /api/messages/seen), and it is also what binds a webmail SESSION. Making
 * it return undefined for a bound reader would have:
 *   - turned every human who logs into webmail into an estate reader, which Conrad was
 *     never asked about and which self-hosters would inherit on first run, and
 *   - widened what a write path may touch, which the #404 ruling and GHSA-49mc-vh6w-95h4
 *     both forbid.
 * The discriminator is `viaSession`, set in exactly one place (`resolveCookieAuth`) and
 * never on a Bearer, so the two callers that look identical at the scope line are told
 * apart here and nowhere else.
 *
 * A static operator token (`POSTERN_API_TOKEN` / `_READ`, the IMAP door) has no identity
 * and already read the estate before this change; it returns false here and reaches estate
 * by the same route it always did, so there is exactly one estate-read code path.
 */
function agentEstateRead(env: Env, resolution: AuthResolution): boolean {
  // A human, by cookie, token or door login, keeps today's scope: itself plus its role
  // queues (#425 / #404). The `kind` test is what stops a human Bearer reading the estate.
  if (resolution.viaSession || isHuman(resolution)) return false;
  // No bound identity is a static token, already estate by construction.
  if (!resolution.identity) return false;
  // #987: an identity carrying the own-address-only flag never reads the estate, whatever
  // the operator flag says. This is the ONE place the estate read is decided, so the flag
  // narrows every read path at once (list, search, get, thread, attachment, folders, whoami).
  if (resolution.identity.ownRead) return false;
  // #740 S2 (Conrad's Q1 ruling): the estate read is now an operator flag. UNSET is
  // estate, so an upgrade changes nothing; "granted" (or any unknown value, fail closed)
  // sends the agent down the bound-member path below #718, widened only by its grants.
  if (agentReadScope(env) !== "estate") return false;
  // A registry Bearer carrying the `read` cap IS the agent credential this ruling is
  // about. A send-only entry has no read cap and is still 403 at the gate, so widening
  // read reach can never hand a send-only identity a mailbox.
  return Boolean(resolution.caps?.includes("read"));
}

/** The access scope a READ path runs under (#718).
 *
 *  An agent credential reads the estate; everything else keeps `sessionReadScope`
 *  exactly. Read paths ONLY: `sessionReadScope` itself is deliberately left alone because
 *  POST /api/messages/seen depends on its narrow meaning (see the note at that call site).
 */
async function readAccessScope(env: Env, resolution: AuthResolution): Promise<string[] | undefined> {
  if (agentEstateRead(env, resolution)) return undefined;
  const base = sessionReadScope(env, resolution);
  if (!base) return base;
  // #740 S2: plus every address a grant names. Empty unless AGENT_READ_SCOPE=granted.
  const granted = await grantedReads(env, resolution);
  return granted.length ? [...new Set([...base, ...granted])] : base;
}

// One grant lookup per request, shared by every helper that asks (#740 S2). Keyed on the
// resolution object, which lives exactly as long as the request.
const delegationCache = new WeakMap<AuthResolution, Promise<AgentDelegations>>();

/** The active grants this resolution holds (#740 S2). Only a Bearer that resolved to a
 *  RUNTIME agent identity can hold one: a session, a static token and an env-registry
 *  entry have no agent_identities id for a grant to name, so they hold none. */
function delegationsOf(env: Env, resolution: AuthResolution): Promise<AgentDelegations> {
  if (resolution.viaSession || !resolution.identityId) return Promise.resolve(noDelegations());
  let held = delegationCache.get(resolution);
  if (!held) {
    held = activeDelegations(env, resolution.identityId);
    delegationCache.set(resolution, held);
  }
  return held;
}

/** The addresses a grant ADDS to this resolution's reads (#740 S2).
 *
 *  Only under AGENT_READ_SCOPE=granted (an estate agent already reads them) and only for a
 *  bound reader: a credential the gate would not let read at all gains nothing here. */
async function grantedReads(env: Env, resolution: AuthResolution): Promise<string[]> {
  if (agentReadScope(env) !== "granted") return [];
  if (!boundReadMember(resolution)) return [];
  return (await delegationsOf(env, resolution)).read;
}

/** The granted address a list, search or folders `to=` names, or null (#740 S2).
 *
 *  Like a role view (#425) this is a strict ADDITION: any other to= falls through to the
 *  existing behaviour untouched. Unlike a role view it is the address's WHOLE mailbox
 *  (every lens, its owner's seen state), because a grant is to act on that mailbox for its
 *  owner, not to triage a shared queue. */
async function delegatedView(env: Env, resolution: AuthResolution, p: URLSearchParams): Promise<string | null> {
  const to = (p.get("to") ?? "").trim().toLowerCase();
  if (!to) return null;
  const member = boundReadMember(resolution)?.trim().toLowerCase();
  if (!member || to === member) return null;
  return (await grantedReads(env, resolution)).includes(to) ? to : null;
}

/** WHOSE mail list/search bind to, after #718.
 *
 *  `undefined` for an agent credential, which makes list and search treat it EXACTLY as
 *  they treat the static operator read token: no forced viewer, `to=` honoured as a plain
 *  filter, `seenFor` required to render someone's read state, and `identityScope` reporting
 *  `{kind:"estate"}`. Reusing that existing path rather than adding an agent-shaped branch
 *  is what keeps this change small: there is no new combination of lens, seen state and
 *  role scoping to reason about, because an agent now walks a path that already existed.
 */
function readViewer(env: Env, resolution: AuthResolution): string | undefined {
  if (agentEstateRead(env, resolution)) return undefined;
  return sessionViewer(resolution);
}

/** WHOSE mail a state-changing mailbox write may touch (flags, move).
 *
 *  The single bound member, never its role queues: the #404 ruling makes a role view read
 *  plus \Seen only, so a member must not file or flag mail on behalf of every other member
 *  of a queue. A resolution with no bound member is a static operator/IMAP token, estate-wide
 *  by construction, and states that with the literal rather than by omission -- which is the
 *  whole point of `store.AccessScope`: there is no argument to leave off, so a route added
 *  later cannot inherit estate reach by forgetting one. */
function memberWriteScope(resolution: AuthResolution): store.AccessScope {
  const member = boundWriteMember(resolution);
  return member ? [member] : "estate";
}

/** Who an admin-route action is audited as (#904): the `svc_admin` service principal for the
 *  admin-only slot, the operator (`svc_both`) for the static `both` token, by name. Anything
 *  else is `svc_unrecognized`: a handler that needs the operator allow-lists `svc_both`, so a
 *  credential type added later (one that gains an admin cap, say) is refused until someone
 *  decides it should be admitted (#1029 M15). */
export function adminActorOf(resolution: AuthResolution): AuditActor {
  if (resolution.scope === "admin" && !resolution.caps) return { kind: "service", id: "svc_admin" };
  if (resolution.scope === "both" && !resolution.caps && !resolution.viaSession) return OPERATOR_ACTOR;
  return { kind: "service", id: "svc_unrecognized" };
}

/** The scope of a flags or move write, widened by organize grants (#740 S2).
 *
 *  The bound identity's own address (memberWriteScope), plus every address it holds an
 *  ACTIVE organize grant on. Under either AGENT_READ_SCOPE value: the flag decides how far
 *  an agent READS, and a grant is the explicit, audited statement of what it may change.
 *  When a grant widens the scope, the write carries an OrganizeAudit, so each touched
 *  message on a granted address gets its audit row in the write's own batch. A write that
 *  touches only the caller's own mail writes no audit row. */
async function organizeWriteScope(
  env: Env,
  resolution: AuthResolution,
  detail: Record<string, unknown>,
): Promise<{ scope: store.AccessScope; audit?: store.OrganizeAudit }> {
  const base = memberWriteScope(resolution);
  if (base === "estate") return { scope: base };
  const granted = (await delegationsOf(env, resolution)).organize.filter((a) => !base.includes(a));
  if (granted.length === 0) return { scope: base };
  return { scope: [...base, ...granted], audit: organizeAudit(env, resolution, granted, detail) };
}

/** The audit half of a granted organize write: one `delegation.organize` row per touched
 *  message on a granted address, the grantee's identity id as actor (#740 S2). Called only
 *  when delegationsOf returned grants, which it does only for a runtime identity. */
function organizeAudit(
  env: Env,
  resolution: AuthResolution,
  addresses: string[],
  detail: Record<string, unknown>,
): store.OrganizeAudit {
  const at = new Date().toISOString();
  const actor = resolution.identityId as string;
  return {
    addresses,
    statement: (where, address) => agentMessageAudit(env, at, actor, ORGANIZE_AUDIT_ACTION, { ...detail, address }, where),
  };
}

/** The single address a resolution is bound to for a state-changing WRITE, or undefined.
 *
 *  ANY bound identity: a session, or a registry or runtime identity WHATEVER its caps.
 *  Deliberately not `boundReadMember`, which binds a Bearer only when it holds `read`:
 *  the write scope follows the identity, never the presence of another cap, so a token
 *  with `organize` and no `read` is held to its own address like every other bound
 *  caller. Only a resolution with NO identity (a static operator or IMAP token) is
 *  estate, and that is by construction. */
function boundWriteMember(resolution: AuthResolution): string | undefined {
  return resolution.identity?.from;
}

/** The ROLE queue a bound session is asking to read, or null (#425).
 *
 *  Returns non-null ONLY when the session names a `to=` that is a role address the
 *  session identity is genuinely a member of, per the server-side membership map. That
 *  makes this a strict ADDITION to the session read path: every other `to=` value falls
 *  through to the existing behavior untouched, so the open semantics decision in #422
 *  (honor `to=` inside the account boundary vs refuse it) stays entirely open, and a
 *  non-member learns nothing about whether an address is a queue -- the answer it gets
 *  is the same one it would get for any address at all.
 *
 *  A role view is the ARRIVAL view of the queue and nothing else, matching the single
 *  folder the door publishes: a role read that also names `lens=sent`, a `direction=`,
 *  or a durable `mailbox=` is refused rather than quietly reinterpreted. */
function roleReadScope(
  env: Env,
  sessionIdentity: string | undefined,
  p: URLSearchParams,
): string | null {
  if (!sessionIdentity) return null;
  const to = (p.get("to") ?? "").trim().toLowerCase();
  if (!to || to === sessionIdentity.trim().toLowerCase()) return null;
  if (!rolesForViewer(env, sessionIdentity).includes(to)) return null;
  const lens = p.get("lens");
  if (lens !== null && lens !== "inbox") {
    throw new MailboxError("E_VALIDATION_ERROR", "a role view is the inbox lens only");
  }
  if (p.get("direction") !== null) {
    throw new MailboxError(
      "E_VALIDATION_ERROR",
      "a role view is the inbox lens only: direction does not apply to a role queue",
    );
  }
  if ((p.get("mailbox") ?? "").trim()) {
    throw new MailboxError(
      "E_VALIDATION_ERROR",
      "a role queue has no durable folders: drop mailbox= from a role view",
    );
  }
  return to;
}

/** Point a read at a role QUEUE while keeping read state on the MEMBER (#425).
 *
 *  This is the door call, expressed server-side: rows come from the role arrival view
 *  (to=R, lens=inbox) and the effective-seen key is the member (seenFor=V), so
 *  "Ada read it" never renders as "the queue is handled". The account viewer is
 *  dropped, because the account boundary would otherwise intersect the queue down to
 *  the member own mail. seenFor is derived HERE, never trusted from the client. */
function applyRoleScope<
  T extends {
    to?: string;
    lens?: import("./store").ViewLens;
    direction?: "inbound" | "outbound";
    seenFor?: string;
    viewer?: string;
  },
>(query: T, role: string, member: string): T {
  query.to = role;
  query.lens = "inbox";
  query.direction = undefined;
  query.seenFor = member;
  query.viewer = undefined;
  return query;
}

function parseLimit(url: URL): number | undefined {
  const raw = url.searchParams.get("limit");
  if (raw === null) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/** The stored-direction filter, validated STRICTLY (#403).
 *
 *  It used to be coerced (`dir === "inbound" || ... : undefined`), so a typo was a
 *  silently-ignored filter and the caller got the unfiltered set back as if it had
 *  been filtered -- the same false-pass class this issue is about. /api/search has
 *  always validated it; both edges now refuse identically. */
function parseDirection(p: URLSearchParams): "inbound" | "outbound" | undefined {
  const dir = p.get("direction");
  if (dir === null) return undefined;
  if (dir !== "inbound" && dir !== "outbound") {
    throw new MailboxError("E_VALIDATION_ERROR", "direction must be inbound or outbound");
  }
  return dir;
}

/** The named viewer-relative view (#403; CONTRACT 10.9).
 *
 *  `lens` and `direction` filter the SAME axis from opposite ends (a view vs the
 *  stored wire fact), so accepting both would have to silently pick a winner:
 *  refuse instead. A lens without a viewer is refused rather than degraded to the
 *  estate view, so a caller can never believe it got a viewer-scoped answer it
 *  did not get. */
function parseViewLens(p: URLSearchParams, hasViewer: boolean): import("./store").ViewLens | undefined {
  const raw = p.get("lens");
  if (raw === null) return undefined;
  if (raw !== "inbox" && raw !== "sent") {
    throw new MailboxError("E_VALIDATION_ERROR", "lens must be inbox or sent");
  }
  if (p.get("direction") !== null) {
    throw new MailboxError("E_VALIDATION_ERROR", "lens and direction are mutually exclusive");
  }
  if (!hasViewer) {
    throw new MailboxError("E_VALIDATION_ERROR", "lens requires a viewer: pass to= or use a bound session");
  }
  return raw;
}

/** WHOSE seen state to render (#404), independent of which rows come back.
 *
 *  A folder view keyed to a role address (`to=R`) needs the HUMAN reader's read/unread
 *  state, which the projection key (`viewer ?? to`) could not express. `seenFor` sets
 *  that key only; the row predicate is untouched. Absent, every read is byte-identical
 *  to before.
 *
 *  Authorization: a BOUND SESSION may only name ITSELF. Sessions are per-person, and
 *  another person's read/unread state is theirs; letting a session pass an arbitrary
 *  address would turn a rendering parameter into a peephole. Static tokens are
 *  estate-scoped by construction (they already read every row), so they may name any
 *  address, which is exactly what an operator/door read needs. */
function parseSeenFor(p: URLSearchParams, sessionIdentity?: string): string | undefined {
  const raw = p.get("seenFor");
  if (raw === null) return undefined;
  const value = raw.trim().toLowerCase();
  if (!EMAIL_RE.test(value)) {
    throw new MailboxError("E_VALIDATION_ERROR", "seenFor must be a bare email address");
  }
  if (sessionIdentity && value !== sessionIdentity.trim().toLowerCase()) {
    throw new MailboxError(
      "E_FORBIDDEN",
      "seenFor must be the bound session identity: seen state belongs to its reader",
      403,
    );
  }
  return value;
}

/** A date bound on `messages.date`, validated STRICTLY and CANONICALIZED (#647).
 *
 *  ONE definition for both read surfaces. #647 asked for `after`/`before` on
 *  `/api/messages` "sharing the parsing and the semantics /api/search already uses". Those
 *  semantics turned out to be broken in three ways, all measured on the real engine before
 *  this was written, so sharing them as they were would have doubled each defect onto a
 *  second route instead of fixing it:
 *
 *  1. `before` was documented INCLUSIVE since #354 and was not, for a date-only value.
 *     `before=2026-01-31` dropped every message ON the 31st, because
 *     "2026-01-31T12:00:00.000Z" > "2026-01-31" as a string. A caller asking for January
 *     silently lost its last day. `inbound/src/webmail.ts` compensated for this in the
 *     CLIENT (`+ "T23:59:59.999Z"`), so the webmail was right and every other door was
 *     wrong about the same documented parameter: exactly the one-definition-two-behaviours
 *     drift #647 exists to prevent. That compensation now lives here, once, for every door.
 *  2. A BOGUS value was accepted and silently applied, and the two ends failed in opposite
 *     directions. `before=yesterday` returned EVERY row (the filter vanished, since
 *     "yesterday" sorts above any ISO string) while `after=yesterday` returned ZERO. A
 *     zero-row answer from a typo is the single worst shape in this repo: #631 was Conrad
 *     unable to tell "never ingested" from "not retrieved", and this manufactures that
 *     ambiguity from a spelling mistake.
 *  3. Even a FULL timestamp mis-compared when its form differed from the stored one.
 *     `after=2026-06-01T00:00:00Z` EXCLUDED a message stored at
 *     "2026-06-01T00:00:00.000Z", because "Z" > "." lexically. An inclusive bound that
 *     excludes the instant it names is the same off-by-one wearing a third hat.
 *
 *  The root cause of all three is comparing a caller's string against a column whose format
 *  the caller does not know. So the fix is one rule: accept only a real ISO-8601 date or
 *  timestamp, then canonicalize it to the exact form the column stores (Date.toISOString()),
 *  and only then let SQL compare strings. A date-only bound expands to the whole named day,
 *  which is what makes "inclusive" true at both ends rather than only at the lower one.
 */
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?([Zz]|[+-]\d{2}:\d{2})?$/;

function parseDateBound(raw: string | null, name: "after" | "before"): string | undefined {
  if (raw === null) return undefined;
  const value = raw.trim();
  // An EMPTY bound is refused rather than read as "no bound asked for": a client that built
  // it from a cleared form field must learn that, not receive the unfiltered estate.
  if (value === "") {
    throw new MailboxError(
      "E_VALIDATION_ERROR",
      `${name} must be an ISO-8601 date (2026-01-31) or timestamp (2026-01-31T12:00:00Z)`,
    );
  }
  const dateOnly = DATE_ONLY_RE.test(value);
  if (!dateOnly && !DATE_TIME_RE.test(value)) {
    throw new MailboxError(
      "E_VALIDATION_ERROR",
      `${name} must be an ISO-8601 date (2026-01-31) or timestamp (2026-01-31T12:00:00Z), not ${JSON.stringify(value)}`,
    );
  }
  // Shape is not validity, and Date.parse is NOT a sufficient calendar check here. Measured
  // while writing the probe for this: `Date.parse("2026-02-30T00:00:00.000Z")` does not
  // return NaN, it ROLLS OVER to March 2, so a validator that trusted it would accept an
  // impossible day and silently answer for a different one. `new Date("2026-02-30")` alone
  // does reject, so the leniency depends on whether a time part is present, which is exactly
  // the kind of engine detail a gate must not rest on. So the calendar is checked by
  // ROUND TRIP on the date part: build the UTC instant from the components and require the
  // components to come back unchanged. A rollover cannot survive that.
  const [y, mo, d] = value.slice(0, 10).split("-").map(Number);
  const midnight = new Date(Date.UTC(y, mo - 1, d));
  if (
    midnight.getUTCFullYear() !== y ||
    midnight.getUTCMonth() !== mo - 1 ||
    midnight.getUTCDate() !== d
  ) {
    throw new MailboxError(
      "E_VALIDATION_ERROR",
      `${name} is not a real calendar date: ${JSON.stringify(value)}`,
    );
  }
  const instant = dateOnly
    ? Date.parse(`${value}T${name === "before" ? "23:59:59.999" : "00:00:00.000"}Z`)
    : Date.parse(value);
  if (Number.isNaN(instant)) {
    throw new MailboxError(
      "E_VALIDATION_ERROR",
      `${name} is not a real date: ${JSON.stringify(value)}`,
    );
  }
  return new Date(instant).toISOString();
}

/** The response PROJECTION (#646): which summary KEYS come back, never which rows do.
 *
 *  #631 asked for this because a survey of one 15-day window could not be made to fit a
 *  single tool result and there was no parameter that would shrink it. Measured on this
 *  suite's own harness, a 100-row page is 64,121 characters over 27 keys per row;
 *  `fields=uid,date,from,subject` is 16,641, a 3.85x reduction. (Note for anyone citing
 *  #631 or #646: NO body is in either number. The list summary has never carried
 *  bodyText or bodyHtml, so the size is envelope metadata alone, not bodies.)
 *
 *  Refused strictly, and that is the point. A projection that dropped an unknown name
 *  would answer with fewer fields than the caller asked for and give it no way to tell:
 *  the #632/#637 accepted-and-ignored defect in a new hat. So an unknown name, and an
 *  empty list, are both a 400 naming what was wrong.
 *
 *  Mind the NEIGHBOUR on /api/search: `field` (SINGULAR) is the substr COLUMN selector,
 *  `fields` (PLURAL) is this projection. Different axes -- what is MATCHED versus what
 *  is RETURNED -- so each validates strictly and each refusal names only itself. The
 *  singular's own fate is #651's; this does not touch it. */
function parseFields(p: URLSearchParams): readonly import("./store").SummaryField[] | undefined {
  const raw = p.get("fields");
  if (raw === null) return undefined;
  const names = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  if (names.length === 0) {
    throw new MailboxError(
      "E_VALIDATION_ERROR",
      `fields must name at least one summary field: ${store.SUMMARY_FIELDS.join(",")}`,
    );
  }
  const allowed = new Set<string>(store.SUMMARY_FIELDS);
  const unknown = names.filter((n) => !allowed.has(n));
  if (unknown.length > 0) {
    throw new MailboxError(
      "E_VALIDATION_ERROR",
      `fields: unknown summary field ${unknown.join(", ")}; allowed: ${store.SUMMARY_FIELDS.join(",")}`,
    );
  }
  // De-duplicated by projectSummary, which walks the TYPE's key order rather than this
  // list, so a repeated name cannot repeat a key or reorder the row.
  return names as import("./store").SummaryField[];
}

/**
 * `countOnly` on /api/messages (#648): a boolean, or a 400 Response to return as-is.
 *
 * Accepts the SAME 0|1|true|false vocabulary /api/search already uses for `hasAttachment`
 * and `seen`, so the surface has one spelling for a boolean rather than two.
 *
 * It also REFUSES `limit`, `cursor` and `fields` alongside it, which is the part worth
 * explaining. All three describe the ROWS, and a count returns none, so accepting one and
 * ignoring it is precisely the accepted-and-dropped defect this whole cluster is about: a
 * caller sending `countOnly=1&limit=10` could reasonably read the answer as a count capped
 * at ten. Refusing is the only option that cannot be misread. This matches how the surface
 * already treats a contradictory combination (`lens` with `direction`): a clean 400, never
 * a quietly different answer.
 */
function parseCountOnly(p: URLSearchParams): boolean | Response {
  const raw = p.get("countOnly");
  if (raw === null) return false;
  if (raw !== "0" && raw !== "1" && raw !== "true" && raw !== "false") {
    return json(
      { ok: false, error: "E_VALIDATION_ERROR", message: "countOnly must be 0|1|true|false" },
      400,
    );
  }
  if (raw === "0" || raw === "false") return false;
  for (const name of ["limit", "cursor", "fields"]) {
    if (p.get(name) !== null) {
      return json(
        {
          ok: false,
          error: "E_VALIDATION_ERROR",
          message: `countOnly counts the whole match set, so it cannot be combined with ${name}`,
        },
        400,
      );
    }
  }
  return true;
}

function parseListQuery(url: URL, sessionIdentity?: string): import("./store").ListQuery {
  const p = url.searchParams;
  const mailbox = p.get("mailbox");
  const to = p.get("to") ?? undefined;
  return {
    to,
    seenFor: parseSeenFor(p, sessionIdentity),
    from: p.get("from") ?? undefined,
    thread: p.get("thread") ?? undefined,
    direction: parseDirection(p),
    lens: parseViewLens(p, Boolean(sessionIdentity || to?.trim())),
    mailbox: mailbox === "archive" || mailbox === "trash" || mailbox === "junk" || mailbox === "all"
      ? mailbox
      : undefined,
    q: p.get("q") ?? undefined,
    // The date window (#647). Canonicalized here, so store.list compares like-for-like.
    after: parseDateBound(p.get("after"), "after"),
    before: parseDateBound(p.get("before"), "before"),
    limit: parseLimit(url),
    cursor: p.get("cursor") ?? undefined,
  };
}

function draftInput(body: Record<string, unknown>): store.DraftInput {
  const text = (name: string): string | null => {
    const value = body[name];
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") throw new MailboxError("E_VALIDATION_ERROR", `${name} must be a string`);
    return value;
  };
  return {
    to: text("to"),
    cc: text("cc"),
    bcc: text("bcc"),
    subject: text("subject"),
    bodyText: text("bodyText"),
    bodyHtml: text("bodyHtml"),
    inReplyTo: text("inReplyTo"),
    threadId: text("threadId"),
    composeMode: draftMode(body.composeMode),
    sourceMessageId: text("sourceMessageId"),
  };
}

function draftMode(value: unknown): store.DraftComposeMode {
  if (value === undefined || value === null || value === "new") return "new";
  if (value === "reply" || value === "replyAll" || value === "forward") return value;
  throw new MailboxError("E_VALIDATION_ERROR", "composeMode must be new, reply, replyAll, or forward");
}

function splitRecipientInput(value: string): string[] {
  return value.split(/[,\n;]/).map((part) => part.trim()).filter(Boolean);
}

function decodeHeaderValue(value: string, label: string): string {
  if (!value) return "";
  try {
    return decodeURIComponent(value).slice(0, 255);
  } catch {
    throw new MailboxError("E_VALIDATION_ERROR", `${label} header is not valid percent-encoding`);
  }
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** The identity an authenticated IMAP door asserts it is acting as (#619).
 *
 *  This is the only thing between a door token and the account it speaks for, and five
 *  routes reach it: GET / POST / PUT / DELETE on /api/imap/drafts, and the APPEND at
 *  POST /api/imap/import, which FILES a message under whatever comes back from here.
 *
 *  It used to read ALLOWED_FROM_DOMAIN directly and AND the domain comparison behind
 *  the variable's own truthiness:
 *
 *      const allowed = (env.ALLOWED_FROM_DOMAIN || "").trim().toLowerCase();
 *      if (!EMAIL_RE.test(identity) || (allowed && identity.split("@")[1] !== allowed))
 *
 *  so on a deploy with the variable unset the comparison collapsed and every well-formed
 *  address was accepted. #615/#617 fixed five sites that fell back to a hardcoded domain;
 *  this sixth one was out of scope there because it BORROWS no domain, and it had the
 *  opposite defect: not a wrong answer, no answer at all. Unset must therefore REFUSE
 *  here, exactly as the other seams do, and the helper is the only read of the variable
 *  so a null can no longer be mistaken for "no domain policy".
 *
 *  Two distinct refusals on the DOMAIN (the missing-field 400 above is a third), and
 *  the difference is for whoever reads the log:
 *    - 500 E_INTERNAL_SERVER_ERROR: the OPERATOR has not configured the domain. The
 *      request had no way to be right, so blaming it with a 403 would send the reader
 *      hunting a bad token. Same code and message as the other #615 seams.
 *    - 403 E_IDENTITY_NOT_ALLOWED: the domain IS configured and this identity is off it.
 *
 *  Request shape is still validated before config, matching handleCredentialUpsert
 *  (a missing username is its 400 before the unset domain is its 500). */
function requireImapIdentity(value: unknown, env: Env): string {
  if (typeof value !== "string") throw new MailboxError("E_FIELD_MISSING", "identity is required");
  const identity = value.trim().toLowerCase();
  const allowed = allowedFromDomain(env);
  if (!allowed) {
    throw new MailboxError("E_INTERNAL_SERVER_ERROR", "ALLOWED_FROM_DOMAIN is not configured", 500);
  }
  if (!EMAIL_RE.test(identity) || identity.split("@")[1] !== allowed) {
    throw new MailboxError("E_IDENTITY_NOT_ALLOWED", "identity is not allowed", 403);
  }
  return identity;
}

async function handleImapDrafts(request: Request, url: URL, path: string, env: Env): Promise<Response> {
  const suffix = path.slice("/api/imap/drafts".length);
  if (request.method === "GET") {
    const identity = requireImapIdentity(url.searchParams.get("identity"), env);
    if (suffix === "") return json({ ok: true, drafts: await store.listDrafts(env, identity) });
    const match = /^\/([^/]+)$/.exec(suffix);
    if (match) {
      const draft = await store.getDraft(env, decodeURIComponent(match[1]), identity);
      return draft
        ? json({ ok: true, draft })
        : json({ ok: false, error: "E_NOT_FOUND", message: "draft not found" }, 404);
    }
  }
  if (request.method === "POST" && suffix === "") {
    const body = await readJson<Record<string, unknown>>(request);
    const identity = requireImapIdentity(body.identity, env);
    const id = typeof body.id === "string" && body.id.trim() ? body.id.trim() : crypto.randomUUID();
    // Client-chosen ids (IMAP APPEND) must not collide with another identity's
    // draft (#355 IDOR). putDraft also refuses; this returns a clean 403.
    const owner = await store.getDraftOwner(env, id);
    if (owner !== null && owner !== identity.toLowerCase()) {
      return json({ ok: false, error: "E_FORBIDDEN", message: "draft belongs to another identity" }, 403);
    }
    const result = await store.putDraft(env, id, identity, draftInput(body));
    return json({ ok: true, id, draft: result.draft }, 201);
  }
  const match = /^\/([^/]+)$/.exec(suffix);
  if (match && request.method === "DELETE") {
    const identity = requireImapIdentity(url.searchParams.get("identity"), env);
    const id = decodeURIComponent(match[1]);
    return (await store.deleteDraft(env, id, identity))
      ? json({ ok: true, deleted: id })
      : json({ ok: false, error: "E_NOT_FOUND", message: "draft not found" }, 404);
  }
  // PUT /api/imap/drafts/{id}: autosave revision (contract §2.4.1). Mirrors the
  // session-identity PUT /api/drafts/{id} (optimistic concurrency via updatedAt),
  // but the identity is asserted explicitly in the body (the imap door has no
  // bound Bearer identity) rather than taken from the resolved token. putDraft
  // mints a fresh per-folder uid on every write (store.ts allocateFolderUid),
  // so a revision always presents as the same draft id under a new, higher UID --
  // the IMAP door then reads that as EXPUNGE(old uid) + APPEND(new uid).
  if (match && request.method === "PUT") {
    const body = await readJson<Record<string, unknown>>(request);
    const identity = requireImapIdentity(body.identity, env);
    const id = decodeURIComponent(match[1]);
    const owner = await store.getDraftOwner(env, id);
    if (owner !== null && owner !== identity.toLowerCase()) {
      return json({ ok: false, error: "E_FORBIDDEN", message: "draft belongs to another identity" }, 403);
    }
    const result = await store.putDraft(
      env,
      id,
      identity,
      draftInput(body),
      typeof body.updatedAt === "string" ? body.updatedAt : undefined,
    );
    return result.conflict
      ? json({ ok: false, error: "E_CONFLICT", current: result.draft }, 409)
      : json({ ok: true, draft: result.draft });
  }
  return json({ ok: false, error: "E_NOT_FOUND", message: "not found" }, 404);
}

async function handleImapImport(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  /** #1008: the caller's own bound identity, for the human route. Absent on the door route. */
  bound?: string,
): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(request);
  let identity: string;
  if (bound !== undefined) {
    if (body.identity !== undefined && (typeof body.identity !== "string" || body.identity.trim().toLowerCase() !== bound)) {
      throw new MailboxError("E_IDENTITY_MISMATCH", "identity must be the credential's own, or omitted", 403);
    }
    identity = bound;
  } else {
    identity = requireImapIdentity(body.identity, env);
  }
  const folder = body.folder;
  if (folder !== "sent" && folder !== "archive" && folder !== "trash" && folder !== "junk") {
    throw new MailboxError("E_VALIDATION_ERROR", "folder must be sent, archive, trash, or junk");
  }
  if (typeof body.rawMime !== "string" || !body.rawMime) {
    throw new MailboxError("E_FIELD_MISSING", "rawMime base64 is required");
  }
  let raw: ArrayBuffer;
  try {
    raw = base64ToArrayBuffer(body.rawMime);
  } catch {
    throw new MailboxError("E_VALIDATION_ERROR", "rawMime is not valid base64");
  }
  // Bound the PARSER, not just the transport (#493). The cap is read off the
  // DECODED bytes and lands BEFORE parse: decoding is one linear pass the body cap
  // already bounds, while PostalMime walks the whole MIME tree and allocates per
  // part. The refusal reuses the envelope the body cap itself answers with, so the
  // door has one refusal to map, and 413 is a refusal the door turns into a tagged
  // IMAP NO -- never a 5xx, which stays reserved for transient infra and is
  // load-bearing for relay retry semantics (#429/#442).
  if (raw.byteLength > MAX_IMPORT_MIME_BYTES) {
    throw new MailboxError(
      "E_PAYLOAD_TOO_LARGE",
      `rawMime decodes to ${raw.byteLength} bytes, over the ${MAX_IMPORT_MIME_BYTES} byte import limit`,
      413,
    );
  }
  const parsed = await new PostalMime().parse(raw);
  const header = (name: string): string =>
    parsed.headers.find((h) => h.key.toLowerCase() === name)?.value ?? "";
  const from = header("from").trim();
  // ONE decision for all four folders: a row is the caller's own outbound copy only when the
  // From is strictly shaped (a bare local@domain, or an optional display name and exactly one
  // <local@domain>, nothing after it), every reader of the stored From (bareFromLower, the SQL
  // twin) reads that same address, and it is the caller. Anything else is not an outbound copy:
  // sent answers 400 or 403, the other folders store an inbound row for the caller only.
  const strictFrom = strictFromAddress(from);
  const strictOk = strictFrom !== null && store.bareFromLower(from) === strictFrom;
  if (folder === "sent") {
    if (!strictOk) {
      throw new MailboxError("E_VALIDATION_ERROR", "Sent APPEND From must be a plain mailbox address");
    }
    if (strictFrom !== identity) {
      throw new MailboxError("E_IDENTITY_MISMATCH", "Sent APPEND From must equal identity", 403);
    }
  }
  const outbound = strictOk && strictFrom === identity;
  const toHeader = header("to").trim();
  const cc = header("cc").trim();
  const bcc = header("bcc").trim();
  // An import is a private copy of the caller's own history: it was not delivered through
  // this instance, so it is delivered to the importer and to nobody else, whatever the
  // folder and the From. The To, Cc and Bcc headers stay on the row for the importer's view.
  const deliveredTo = [identity];
  if (outbound && store.parseRecipients(`${toHeader},${cc},${bcc}`).length === 0) {
    throw new MailboxError("E_FIELD_MISSING", "outbound APPEND requires a recipient");
  }
  // The SAME normalizer the inbound seam uses (#486): an APPENDed message keeps its
  // own Message-ID verbatim, so a Sent copy imported here and the delivered copy that
  // arrives over SMTP resolve to one identity.
  const messageId = await normalizeMessageId(env, parsed.messageId);
  const date = messageDate(parsed.date, new Date());
  const attachments: NonNullable<store.StoreInput["attachments"]> = [];
  for (const attachment of parsed.attachments ?? []) {
    const content = toArrayBuffer(attachment.content);
    if (!content) continue;
    attachments.push({
      filename: attachment.filename || undefined,
      mimeType: attachment.mimeType || undefined,
      content,
    });
  }
  const result = await store.put(env, {
    messageId,
    direction: outbound ? "outbound" : "inbound",
    from: from || identity,
    to: toHeader || identity,
    subject: parsed.subject ?? "",
    date,
    inReplyTo: parsed.inReplyTo ?? null,
    bodyText: cleanBody(parsed.text ?? htmlToText(parsed.html ?? "")).slice(0, 32_000),
    bodyHtml: parsed.html ? parsed.html.slice(0, 512_000) : null,
    auth: { spf: "none", dkim: "none", dmarc: "none" },
    trusted: outbound,
    attachments,
    deliveredTo,
    importedBy: identity,
    // The parent lookup reads only what the importer may read.
    threadScope: [identity],
    cc: cc || null,
    bcc: outbound ? bcc || null : null,
    replyTo: header("reply-to") || null,
    wireSize: raw.byteLength,
  }, ctx);
  // `result.messageId`, never the id computed above: the store owns message identity and
  // may store this delivery under a derived id when the one in the imported headers is
  // already taken by a different message. Placing the pre-store id would file the wrong
  // row, or none at all.
  const mailbox = folder === "sent" ? null : folder;
  // Scoped to the importer: the placement acts only on a row the importer may read, so an
  // import never files a row it did not create. A repeat of an import re-files its own row.
  if (mailbox) await store.moveMessages(env, [result.messageId], mailbox, [identity]);
  return json({ ok: true, ...result, mailbox }, result.stored ? 201 : 200);
}

// Email shape check (linear, no ReDoS) mirroring mailbox.ts, used to validate a
// provisioned bound From identity.
const EMAIL_RE = /^[^@\s]+@[^@\s.]+(?:\.[^@\s.]+)+$/;

// POST /api/smtp-auth: the submission relay validates a client login here. Gated
// by the transport token. Returns { ok:true, from } on success (the bound From
// identity the daemon then enforces), { ok:false } on a bad credential.
async function handleSmtpAuth(request: Request, env: Env): Promise<Response> {
  // #442: this route is dispatched BEFORE the try/catch that wraps every gated route and
  // had none of its own, so an unexpected throw (a D1 outage inside authenticate(), past
  // every deliberate refusal below) escaped route-level mapping entirely. Its refusals are
  // all RESPONSES -- 401 (wrong transport token), 400 (bad body), 200 {ok:false} (bad
  // credential) -- so they return through this wrapper untouched; only what would have
  // escaped is caught. Answering 200 {ok:false} here instead would tell the relay the
  // PASSWORD was wrong (SMTP 535, and counted toward the #105 throttle), which is why the
  // envelope is a 500 the relay reads as an infra failure.
  try {
    return await smtpAuthResponse(request, env);
  } catch (err) {
    return preGateErrorResponse(err, "smtp-auth", "auth check unavailable");
  }
}

async function smtpAuthResponse(request: Request, env: Env): Promise<Response> {
  if (!transportAuthorized(request, env)) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  let body: { username?: unknown; secret?: unknown; protocol?: unknown };
  try {
    body = (await request.json()) as { username?: unknown; secret?: unknown; protocol?: unknown };
  } catch {
    return json({ ok: false, error: "E_VALIDATION_ERROR", message: "invalid JSON body" }, 400);
  }
  const username = typeof body.username === "string" ? body.username : "";
  const secret = typeof body.secret === "string" ? body.secret : "";
  if (!username || !secret) {
    return json({ ok: false, error: "E_FIELD_MISSING", message: "username and secret are required" }, 400);
  }
  // #1052: a value with the app password prefix is an app password and nothing else. It is
  // checked for the protocol the CALLER names (`protocol`: imap or smtp; absent or unknown
  // accepts none, M3), on its own throttle key, and never reaches the main password path or
  // its throttle row (M1, M7, S1). A main password that starts with the prefix is not
  // accepted here; docs/ONE-PASSWORD.md states that limit.
  if (isAppPasswordValue(secret)) return await smtpAuthAppPassword(env, username, secret, body.protocol);
  // The Worker-side throttle for this door (#409 semantics, ./auththrottle), keyed on
  // the canonical username ONLY: the caller is the relay or the IMAP door, so a
  // client-IP layer here would be the door's own address. It shares the account key
  // with webmail sign-in, so one credential has one budget whichever door is guessed
  // at. A store error fails closed (503, which the doors read as a backend fault).
  const keys = accountKeys(username);
  let gate;
  try {
    gate = await gateAttempt(env, keys);
  } catch {
    return json({ ok: false, error: "E_SERVICE_UNAVAILABLE", message: "auth throttle unavailable" }, 503);
  }
  if (!gate.allowed) {
    // 200 ok:false like any refusal, so a door maps it to an auth failure, never to its
    // own misconfiguration; the code says why and when to try again.
    return json({ ok: false, error: "E_AUTH_THROTTLED", retryAfter: gate.retryAfter });
  }
  let from;
  try {
    from = await authenticate(env, username, secret);
  } catch (err) {
    await releaseAttempt(env, gate).catch(() => {});
    throw err;
  }
  if (!from) {
    await recordFailure(env, keys, gate);
    // Valid transport token but a bad credential: 200 ok:false, so the relay maps
    // it to an SMTP 535 (auth failed) and not to its own config error (401).
    return json({ ok: false, error: "E_AUTH_FAILED" });
  }
  await clearFailures(env, keys, gate);
  return json({ ok: true, from });
}

// POST /api/admin/reindex: backfill the Vectorize index over the existing mailbox
// (#116 ws4). Processes one keyset page per call (await the embeds so the page
// finishes inside request limits) and returns a cursor; the runner loops until
// done:true. Body: { cursor?, limit?, dryRun? }. Idempotent (deterministic vector
// ids overwrite); dryRun totals the chunk count WITHOUT embedding.
async function handleReindex(request: Request, env: Env): Promise<Response> {
  let body: { cursor?: unknown; limit?: unknown; dryRun?: unknown; staleOnly?: unknown } = {};
  try {
    const text = await readBodyCapped(request, MAX_BODY_BYTES);
    if (text) body = JSON.parse(text) as typeof body;
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return json({ ok: false, error: "E_PAYLOAD_TOO_LARGE", message: "request body too large" }, 413);
    }
    return json({ ok: false, error: "E_VALIDATION_ERROR", message: "invalid JSON body" }, 400);
  }
  const cursor = typeof body.cursor === "string" ? body.cursor : undefined;
  const limit = typeof body.limit === "number" ? body.limit : undefined;
  const dryRun = body.dryRun === true;
  // #813: re-embed only messages below the current recipe, so a re-embed can resume.
  const staleOnly = body.staleOnly === true;
  const result = await store.reindexPage(env, { cursor, limit, dryRun, staleOnly });
  return json({ ok: true, ...result });
}

// POST /api/admin/reproject: recompute projected_size over the existing mailbox after
// a PROJECTION_VERSION bump (#507). One keyset page per call, returns a cursor; the
// runner (scripts/reproject-sweep.mjs) loops until done:true. Body: { cursor?, limit?,
// dryRun?, countOnly? }. Idempotent (the same message projects to the same number);
// dryRun reports exactly what WOULD change and writes nothing.
//
// countOnly (#520): read-only aggregate census -- { total, atCurrent, notCurrent,
// projectionVersion }. No paging, no writes. The authoritative answer to "how many
// rows are still not at PROJECTION_VERSION", which the runner's start/end total
// floor (#515) can only approximate.
async function handleReproject(request: Request, env: Env): Promise<Response> {
  let body: { cursor?: unknown; limit?: unknown; dryRun?: unknown; countOnly?: unknown } = {};
  try {
    const text = await readBodyCapped(request, MAX_BODY_BYTES);
    if (text) body = JSON.parse(text) as typeof body;
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return json({ ok: false, error: "E_PAYLOAD_TOO_LARGE", message: "request body too large" }, 413);
    }
    return json({ ok: false, error: "E_VALIDATION_ERROR", message: "invalid JSON body" }, 400);
  }
  if (body.countOnly === true) {
    const counts = await store.countProjectionStatus(env);
    return json({ ok: true, countOnly: true, ...counts });
  }
  const cursor = typeof body.cursor === "string" ? body.cursor : undefined;
  const limit = typeof body.limit === "number" ? body.limit : undefined;
  const dryRun = body.dryRun === true;
  const result = await store.reprojectPage(env, { cursor, limit, dryRun });
  return json({ ok: true, ...result });
}

// POST /api/admin/reconcile: orphan-vector audit (#134). READ-ONLY -- enumerates the
// EXPECTED vector id set from D1, diffs it against the live Vectorize index, and
// reports the orphan count + a SAMPLED cause (a deleted-message vs b pre-#116 id
// scheme). Vectorize has no list API, so the orphan SET is sampled (enumerable:false),
// not fully listed. Body: { verify?, sampleSize?, includeOrphanIds? }. NEVER deletes.
async function handleReconcile(request: Request, env: Env): Promise<Response> {
  let body: { verify?: unknown; sampleSize?: unknown; includeOrphanIds?: unknown } = {};
  if (request.headers.get("content-length") && request.headers.get("content-length") !== "0") {
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ ok: false, error: "E_VALIDATION_ERROR", message: "invalid JSON body" }, 400);
    }
  }
  const verify = body.verify === false ? false : true;
  const sampleSize = typeof body.sampleSize === "number" ? body.sampleSize : undefined;
  const includeOrphanIds = body.includeOrphanIds === true;
  const result = await store.reconcile(env, { verify, sampleSize, includeOrphanIds });
  return json({ ok: true, ...result });
}

// POST /ingest: the out-of-Worker inbound driver (CONTRACT section 2). Transport-
// token gated and FAIL-CLOSED -- transportAuthorized returns false when
// POSTERN_TRANSPORT_TOKEN is unbound, so an unset secret refuses (never opens).
// Reads the body through the M7 streaming cap (413 on over-cap), parses the
// ParsedInbound JSON (from + to required; attachment content is base64 over JSON,
// decoded to ArrayBuffer here), and hands to ingest(). The M8 fidelity fields
// (toHeader/cc/sender/replyTo/rawSize) flow through ingest()'s mapping untouched.
async function handleIngest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  // #442: the transport gate moves INSIDE the try so nothing on this route can throw past
  // the envelope, and an unexpected throw now answers a fixed 500 instead of going through
  // errorResponse. That branch echoes err.message and answers 400 for any error whose code
  // is not in RETRYABLE -- on the MAIL path a 400 reads as a permanent reject, and the
  // echoed text is internal detail put on the wire (the relay logs the response body
  // verbatim). Deliberate refusals are unchanged: 401 unauthorized, and the MailboxErrors
  // parseIngestBody throws (E_FIELD_MISSING, E_VALIDATION_ERROR, E_PAYLOAD_TOO_LARGE) still
  // map through errorResponse with their own status.
  try {
    if (!transportAuthorized(request, env)) {
      return json({ ok: false, error: "unauthorized" }, 401);
    }
    const body = await readJson<unknown>(request);
    const parsed = parseIngestBody(body);
    const result = await ingest(env, parsed, ctx);
    return json({
      ok: true,
      messageId: result.messageId,
      stored: result.stored,
      merged: result.merged,
      threadId: result.threadId,
    });
  } catch (err) {
    return preGateErrorResponse(err, "ingest", "ingest unavailable");
  }
}

// Validate + normalize an /ingest JSON body into a ParsedInbound. from + to are
// required (E_FIELD_MISSING); attachment `content` is standard base64 over JSON
// and is decoded to an ArrayBuffer (malformed base64 = E_VALIDATION_ERROR). auth
// is optional -- an absent/partial verdict set defaults to none, and ingest() then
// stores the message untrusted (trust needs an aligned verdict; no implicit pass).
function parseIngestBody(raw: unknown): ParsedInbound {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new MailboxError("E_VALIDATION_ERROR", "request body must be a JSON object");
  }
  const b = raw as Record<string, unknown>;
  const from = typeof b.from === "string" ? b.from.trim() : "";
  const to = typeof b.to === "string" ? b.to.trim() : "";
  if (!from || !to) {
    throw new MailboxError("E_FIELD_MISSING", "from and to are required");
  }

  const parsed: ParsedInbound = { from, to };
  if (typeof b.messageId === "string") parsed.messageId = b.messageId;
  if (typeof b.subject === "string") parsed.subject = b.subject;
  if (typeof b.date === "string") parsed.date = b.date;
  if (typeof b.inReplyTo === "string") parsed.inReplyTo = b.inReplyTo;
  if (Array.isArray(b.references)) {
    parsed.references = b.references.filter((r): r is string => typeof r === "string");
  }
  if (typeof b.text === "string") parsed.text = b.text;
  if (typeof b.html === "string") parsed.html = b.html;
  // M8 envelope fidelity v2 (section 10.4): raw decoded header strings + wire size.
  if (typeof b.toHeader === "string") parsed.toHeader = b.toHeader;
  if (typeof b.cc === "string") parsed.cc = b.cc;
  if (typeof b.sender === "string") parsed.sender = b.sender;
  if (typeof b.replyTo === "string") parsed.replyTo = b.replyTo;
  if (typeof b.rawSize === "number" && Number.isFinite(b.rawSize)) parsed.rawSize = b.rawSize;

  if (b.auth && typeof b.auth === "object" && !Array.isArray(b.auth)) {
    const a = b.auth as Record<string, unknown>;
    parsed.auth = {
      spf: typeof a.spf === "string" ? a.spf : undefined,
      dkim: typeof a.dkim === "string" ? a.dkim : undefined,
      dmarc: typeof a.dmarc === "string" ? a.dmarc : undefined,
      // Authenticated domains for alignment with the header From (isTrusted). Without
      // them a verdict string alone never makes a message trusted.
      dmarcFrom: typeof a.dmarcFrom === "string" ? a.dmarcFrom : undefined,
      dkimDomains: Array.isArray(a.dkimDomains)
        ? a.dkimDomains.filter((d): d is string => typeof d === "string").slice(0, 16)
        : undefined,
    };
  }

  if (b.attachments !== undefined) {
    if (!Array.isArray(b.attachments)) {
      throw new MailboxError("E_VALIDATION_ERROR", "attachments must be an array");
    }
    const out: NonNullable<ParsedInbound["attachments"]> = [];
    for (let i = 0; i < b.attachments.length; i++) {
      const item = b.attachments[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new MailboxError("E_VALIDATION_ERROR", `attachment ${i} must be an object`);
      }
      const at = item as Record<string, unknown>;
      if (typeof at.content !== "string" || at.content === "") {
        throw new MailboxError("E_FIELD_MISSING", `attachment ${i} content (base64) is required`);
      }
      let content: ArrayBuffer;
      try {
        content = base64ToArrayBuffer(at.content);
      } catch {
        throw new MailboxError("E_VALIDATION_ERROR", `attachment ${i} content is not valid base64`);
      }
      out.push({
        filename: typeof at.filename === "string" ? at.filename : undefined,
        mimeType: typeof at.mimeType === "string" ? at.mimeType : undefined,
        content,
      });
    }
    if (out.length) parsed.attachments = out;
  }

  return parsed;
}

// Decode standard base64 (matching the relay's StdEncoding) to an ArrayBuffer.
// atob throws on invalid input, which the caller maps to a clean E_VALIDATION_ERROR.
function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

// Constant-time Bearer compare against the TRANSPORT token (POSTERN_TRANSPORT_TOKEN),
// the infra-seam credential, distinct from the mailbox API token.
function transportAuthorized(request: Request, env: Env): boolean {
  const token = env.POSTERN_TRANSPORT_TOKEN || "";
  const auth = request.headers.get("authorization") ?? "";
  const got = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  return token.length > 0 && timingSafeEqual(got, token);
}

// --- Per-function token scopes (#85) + per-identity send registry (#28) ---

// `Scope` (read / send / delete / imap / organize / both) is defined in
// ./sendidentity (the canonical home for the token-resolution types) and imported
// above. `both` is the egalitarian default (one key sends and receives, the
// back-compat path); every other member is the per-function hardening that bounds a
// leaked token's blast radius.

// `requiredScope` and `scopeSatisfies` are imported from ./routes above (#417): the
// route table is the single source and the gate derives from it, so there is no
// second copy of this mapping that can be wrong. inbound/route-table.test.ts keeps a
// verbatim copy of the if-chain that used to live here and asserts the derived
// function still answers identically over every route plus adversarial paths, so the
// migration is proved faithful and any future edit to the table that would move the
// AUTH GATE fails against the recorded original. `Scope` still lives in
// ./sendidentity (the canonical home for the token-resolution types).

// An authenticated resolution: a Bearer token (scope, optional bound identity) OR an
// ambient webmail session (an explicit capability SET + bound identity + csrf binding).
// `caps`, when present, is the authoritative grant and the gate checks membership.
// A STATIC Bearer has no `caps` and is checked via scopeSatisfies on `scope`; a REGISTRY
// Bearer does carry them (`resolveBearer` sets `caps: [...hit.caps]` from the entry), which
// is what `boundReadMember` and `agentEstateRead` both read. The earlier wording here said
// no Bearer carries caps, which was wrong for the registry case and is the discriminator
// #718 turns on, so it is corrected rather than left to mislead the next reader.
export interface AuthResolution extends TokenResolution {
  caps?: string[];
  /** Set only for a RUNTIME agent identity (#801): its stable agent_identities id. */
  identityId?: string;
  /** Set only for a webmail session (#854 M2): the human principal behind it, or null on
   *  a session minted before migration 0020. Carried for #740 S5; it authorizes nothing. */
  principalId?: string | null;
  viaSession?: boolean;
  /** WHO is calling, apart from HOW it arrived (#1008, TM T3): "human" is set only for a
   *  webmail session, a human API token, or an IMAP door credential, and by nothing else.
   *  `viaSession` stays "arrived by cookie" (CSRF, self-service, password change). */
  kind?: "human";
  /** Which human credential: the cookie session, a door credential, or a personal token. */
  humanCred?: "session" | "door" | "token";
  csrfHash?: string;
  /** #986: a stable string naming WHICH credential this is, derived by the server and never
   *  taken from the request: a runtime identity id, the sha256 of a presented token, or a
   *  session's principal. Absent for a session with no principal. Keys the send record. */
  credential?: string;
}

/** The send record's view of who is calling (#986). Null when no credential can be named. */
function callerOf(resolution: AuthResolution): SendCaller {
  return { credential: resolution.credential ?? null };
}

// Resolve the ambient webmail session cookie to an AuthResolution, or null. Consulted
// only when no Authorization header is present (Bearer wins, contract 1.8). Gated on
// the native backend so flipping WEBMAIL_AUTH_BACKEND to off is an instant kill-switch.
async function resolveCookieAuth(request: Request, env: Env): Promise<AuthResolution | null> {
  // Only an explicit native honors the cookie (contract 1.10.6); resolveSession then
  // re-checks the minting account (1.10.3).
  if (webmailAuthBackend(env) !== "native") return null;
  const rawId = sessionCookieValue(request);
  if (!rawId) return null;
  const session = await resolveSession(env, rawId);
  if (!session) return null;
  return {
    scope: "read",
    identity: session.identity,
    caps: session.caps,
    principalId: session.principalId,
    ...(session.principalId ? { credential: `s:${session.principalId}` } : {}),
    viaSession: true,
    kind: "human",
    humanCred: "session",
    csrfHash: session.csrfHash,
  };
}

/** A human, by whichever credential. Decides WHOSE mail a call reads and deletes (TM T1,
 *  T2); never how it arrived, which is `viaSession` and stays for the cookie-only rules. */
function isHuman(resolution: AuthResolution): boolean {
  return resolution.kind === "human";
}

/** A human acting through a personal API token. Honours the human-only exclusion like an
 *  agent does (#853, ruled D1); the cookie session and the door login are the human. */
function isHumanToken(resolution: AuthResolution): boolean {
  return resolution.kind === "human" && resolution.humanCred === "token";
}

/** WHOSE mail a read is bound to for list/search (#417 / #544).
 *
 *  Sessions and registry tokens with the `read` cap force the viewer to the bound
 *  identity (plus role queues via sessionReadScope / roleReadScope). Static estate
 *  tokens have no bound member -- callers pass `to=` when they want a filter.
 *
 *  Named sessionViewer for call-site continuity; implementation is boundReadMember.
 */
function sessionViewer(resolution: AuthResolution): string | undefined {
  return boundReadMember(resolution);
}

/**
 * The scope a read was ANSWERED UNDER, stated in the response. Refs #631, and the unbuilt
 * half of closed #544 ("reads attributable to the identity that made them").
 *
 * #544 gave registry tokens a server-forced view of their own mail, which is right. What it
 * did not do is SAY SO: the response carried items and a cursor and nothing naming the
 * boundary, so a zero result read as "not in the estate" when it meant "not in your slice". A
 * scoped view that does not announce its scope is indistinguishable from a complete one, and
 * the caller cannot tell which one it got.
 *
 * This reports what the SERVER imposed, never what the caller asked for. A caller-supplied
 * `to=` or `from=` is deliberately absent: the caller already knows its own filters, and the
 * question this answers is the one it cannot answer for itself. A `role` read is reported
 * distinctly from a `member` read because a queue is a DIFFERENT set, not a wider version of
 * a personal one (#425).
 */
type ReadScopeReport =
  | { kind: "estate" }
  | { kind: "member"; addresses: readonly string[] }
  | { kind: "role"; address: string };

/**
 * The same report, derived FROM the access scope a read was actually answered under
 * rather than re-derived from the resolution (#717).
 *
 * The routes that read ONE stored object (a message, a thread, an attachment) scope
 * through `sessionReadScope`, which is the member PLUS every role queue it belongs to.
 * Re-deriving `[member]` for those would understate their reach, which is the same
 * completeness defect pointing the other way, and re-deriving anything at all is how the
 * report and the predicate drift apart. So the value passed to the store is the value
 * reported, and there is no second computation that can be wrong.
 *
 * `undefined` is the store's own literal for an unscoped reader, so it maps to `estate`.
 * An EMPTY array is NOT estate: it is a reader that may read nothing, and reporting that
 * as estate would be the one error in this projection that reads reassuring.
 */
function scopeReportOf(scope: readonly string[] | undefined): ReadScopeReport {
  if (scope === undefined) return { kind: "estate" };
  return { kind: "member", addresses: [...scope] };
}

function readScopeReport(member: string | undefined, role: string | null): ReadScopeReport {
  if (role) return { kind: "role", address: role };
  // Exactly the addresses the row predicate was given, so the report cannot overstate reach:
  // list and search bind the single member, not the member plus its role queues (that wider
  // set belongs to the read ROUTE, via sessionReadScope).
  if (member) return { kind: "member", addresses: [member] };
  return { kind: "estate" };
}

/** WHOSE mail folders/unread bind to (#417 / #544).
 *
 *  Any bound identity (session or registry). A send-only registry token still has a
 *  from= for folders convenience if it ever reached the route; with #544, read-capable
 *  registry tokens reach list/search/folders under the same identity.
 */
function boundViewer(resolution: AuthResolution): string | undefined {
  return resolution.identity?.from;
}

// The parsed role map as its wire projection, shared by the two gated surfaces that
// expose it: the operator GET /api/roles and the door GET /api/imap/roles (#438). ONE
// function, because two hand-written copies of a shape is exactly how the Worker and the
// door came to hold two copies of the MAP in the first place.
function roleProjection(env: Env): Array<{ address: string; members: string[] }> {
  return [...roleMap(env)].map(([address, members]) => ({ address, members: [...members] }));
}

// Authorize a resolution against a required route scope. A session carries an explicit
// capability SET (checked by membership); a Bearer carries a single Scope (one of
// read/send/delete/imap/organize/both) checked by scopeSatisfies. `both` in either
// form satisfies everything.
function authorize(resolution: AuthResolution, need: RouteScope): boolean {
  if (resolution.caps) return capsSatisfy(resolution.caps, need);
  return scopeSatisfies(resolution.scope, need);
}

// Capability-set membership. `both` grants all; otherwise the exact capability must be
// present. `admin` is held only by `both`, so a webmail session (caps read+send) is
// correctly denied credential provisioning, reindex, and hard-delete (the delete scope
// arrives with the durable-mailbox phase #352, which adds "delete" to session caps).
function capsSatisfy(caps: string[], need: RouteScope): boolean {
  if (caps.includes("both")) return true;
  return caps.includes(need);
}

// A state-changing method must carry CSRF when session-authed (contract 1.6).
function isStateChanging(method: string): boolean {
  return method !== "GET" && method !== "HEAD";
}

// Resolve the Authorization bearer to a scope (and, for a registry token, a bound
// identity), or null if it matches nothing. The token is read from the Authorization
// header only, never the URL/query.
//
// Two stages, in order:
//   1. The static, named scope tokens (both / read / send / delete / imap /
//      organize), compared constant-time.
//      Each slot holds a SET of tokens (#154): a comma-separated list, entries
//      trimmed, empties dropped, so multiple consumers of the same function each
//      hold their OWN independently-rotatable value. A single bare value (no
//      comma) is a one-element set, exactly the pre-#154 behavior. The loops do
//      not break on a match, so the check does not leak WHICH slot or WHICH set
//      member matched via timing; per-token LENGTH may leak (tokens are
//      high-entropy), the bytes must not. Precedence is fixed, and it is the order
//      the table below lists: both, read, send, delete, imap, organize, admin. Distinct
//      values are expected, so at most one matches, but on an accidental value
//      collision the more-permissive `both` wins, to avoid locking out the primary
//      key. A static match carries NO bound identity
//      (back-compat: From falls back to req.from / DEFAULT_FROM, validated
//      against ALLOWED_FROM_DOMAIN).
//   2. Only if no static token matched, the per-identity registry (#28 / #544): hash
//      the presented Bearer and look it up. A hit grants the entry's caps (read and/or
//      send) with an AUTHORITATIVE bound identity; a miss is an unknown token (401).
//      Caps never include delete/admin -- those stay on static `both`.
async function resolveToken(request: Request, env: Env): Promise<AuthResolution | null> {
  const auth = request.headers.get("authorization") ?? "";
  const got = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  // No Authorization header: fall back to the ambient webmail session cookie (contract
  // 1.8). An explicit Bearer ALWAYS wins; the cookie is consulted only when no Bearer
  // is present, so a request is never treated as carrying two credentials at once.
  if (got.length === 0) return resolveCookieAuth(request, env);

  const candidates: Array<[Scope, string[]]> = [
    ["both", tokenSet(env.POSTERN_API_TOKEN)],
    ["read", tokenSet(env.POSTERN_API_TOKEN_READ)],
    ["send", tokenSet(env.POSTERN_API_TOKEN_SEND)],
    ["delete", tokenSet(env.POSTERN_API_TOKEN_DELETE)],
    ["imap", tokenSet(env.POSTERN_API_TOKEN_IMAP)],
    ["organize", tokenSet(env.POSTERN_API_TOKEN_ORGANIZE)],
    ["admin", tokenSet(env.POSTERN_API_TOKEN_ADMIN)],
    ["door", tokenSet(env.POSTERN_API_TOKEN_DOOR)],
  ];

  let matched: Scope | null = null;
  for (const [scope, tokens] of candidates) {
    // Compare against EVERY set member unconditionally (no early exit, never ===)
    // and OR the results, so which member matched does not leak via timing.
    let eq = false;
    for (const token of tokens) {
      const memberEq = timingSafeEqual(got, token);
      eq = eq || memberEq;
    }
    if (eq && matched === null) matched = scope;
  }
  if (matched !== null) return { scope: matched, credential: `t:${await sha256Hex(got)}` };

  // No static match: consult the per-identity registry. A hit is a known per-member
  // token with caps + authoritative identity; a miss (incl. an entry whose From is off
  // ALLOWED_FROM_DOMAIN, denied at resolve time) falls through to null (401).
  // Unset domain: deny every registry token (401), never skip the check. parseRegistry
  // treats a falsy domain as "no domain policy", so passing "" through would fail OPEN (#615).
  const allowedDomain = allowedFromDomain(env);
  if (!allowedDomain) return null;
  const hit = await resolveRegistryIdentity(got, env.POSTERN_SEND_IDENTITIES, allowedDomain);
  if (hit) {
    // Primary scope is only a fallback when caps is absent; authorize() uses caps.
    // Prefer send if present so any scope-only path cannot treat a dual-cap token as
    // read-only (audit note). Never use static `both` here (no delete/admin).
    const scope: Scope = hit.caps.includes("send") ? "send" : "read";
    return { scope, identity: hit.identity, caps: [...hit.caps], credential: `t:${await sha256Hex(got)}` };
  }
  //   3. Runtime agent identities (#801): minted through the API, stored as a sha256 hash
  //      in D1. Consulted LAST, so a static token and an env-registry entry resolve
  //      exactly as before and an existing deploy is untouched. Read on every request
  //      with no cache, which is what makes a revoke take effect on the next request.
  //      A read failure throws IdentityStoreUnavailable (503 at the gate), never null.
  const runtime = await resolveRuntimeIdentity(env, got, allowedDomain);
  if (runtime) {
    const scope: Scope = runtime.caps.includes("send") ? "send" : "read";
    return { scope, identity: runtime.identity, caps: [...runtime.caps], identityId: runtime.id, credential: `i:${runtime.id}` };
  }
  //   4. A HUMAN's bearer value (#1008): a personal API token or an IMAP door credential,
  //      told apart by prefix before any query. Consulted LAST, so steps 1 to 3 resolve
  //      byte-for-byte as before. Same kill switch as the cookie: only an explicit native
  //      backend honours it. Read on every request with no cache.
  if (webmailAuthBackend(env) === "native") {
    const human = await resolveHumanBearer(env, got, allowedDomain);
    if (human) {
      return {
        scope: "read",
        identity: human.identity,
        caps: [...human.caps],
        principalId: human.principalId,
        kind: "human",
        humanCred: human.humanCred,
        credential: `k:${human.credentialId}`,
      };
    }
  }
  return null;
}

// The body cap is enforced while READING the stream (#196, audit F6): the
// declared Content-Length is fast-rejected, and a chunked / header-less body
// is counted chunk by chunk and aborted the moment the cap is crossed, so the
// guard holds regardless of framing (see ./body).
async function readJson<T>(request: Request): Promise<T> {
  let text: string;
  try {
    text = await readBodyCapped(request, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      throw new MailboxError("E_PAYLOAD_TOO_LARGE", "request body too large", 413);
    }
    throw err;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new MailboxError("E_VALIDATION_ERROR", "invalid JSON body");
  }
}

/** The envelope for an UNEXPECTED throw on a PRE-GATE route: /api/session (#429) and the
 *  two infra seams that share its construction, /api/smtp-auth and /ingest (#442).
 *
 *  A structured MailboxError maps exactly as it does on a gated route, so the two edges
 *  answer identically for the same error. Anything else is, by construction, an infra
 *  failure the route did not anticipate, and it deliberately does NOT reuse
 *  errorResponse unknown-error branch: that one answers 400 and echoes err.message, which
 *  on a D1 outage would both blame the CALLER for a server failure and put internal error
 *  text on the wire. A fixed 500 with a fixed message says the true thing and discloses
 *  nothing; the detail goes to the log, where an operator can see it and a client cannot.
 *
 *  5xx is the load-bearing half on the MAIL seams (#442). Both callers branch on the
 *  STATUS only (relay/client.go tests `StatusCode/100 != 2`; relay/submit_client.go parses
 *  the body only on a 2xx), and both map a non-2xx to a TRANSIENT answer: an /ingest
 *  failure is SMTP 451 so the sending MTA retries, and an /api/smtp-auth infra failure is
 *  logged and deliberately kept OUT of the #105 per-account throttle. A 200 {ok:false}
 *  envelope would be read as "bad credential" (permanent 535, and it WOULD count toward
 *  the throttle, locking every user out during an outage), and the 400 that errorResponse
 *  gives an unknown error reads as a permanent client fault. Neither is true of a D1
 *  outage, so both seams answer a fixed 500.
 *
 *  E_INTERNAL_SERVER_ERROR is the existing vocabulary for this (CONTRACT section 4), not a
 *  new code minted for one route. */
function preGateErrorResponse(err: unknown, route: string, message: string): Response {
  if (err instanceof MailboxError) return errorResponse(err);
  console.error(`${route} route failed:`, err instanceof Error ? err.message : String(err));
  return json({ ok: false, error: "E_INTERNAL_SERVER_ERROR", message }, 500);
}

function errorResponse(err: unknown): Response {
  if (err instanceof MailboxError) {
    return json({ ok: false, error: err.code, message: err.message, ...sendIdOf(err) }, err.status);
  }
  // Errors thrown by the EMAIL binding / transport carry a .code (E_* string).
  const code = errorCode(err);
  const message = err instanceof Error ? err.message : "send failed";
  const status = RETRYABLE.has(code) ? 502 : 400;
  return json({ ok: false, error: code, message, ...sendIdOf(err) }, status);
}

/** #986: the send record an error is about, so a caller that got a 4xx/5xx can still read it. */
function sendIdOf(err: unknown): { sendId?: string } {
  const id = err && typeof err === "object" ? (err as { sendId?: unknown }).sendId : undefined;
  return typeof id === "string" ? { sendId: id } : {};
}

function errorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err && typeof (err as { code: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  return "E_INTERNAL_SERVER_ERROR";
}

/** Public demo host (SEO canonical). Apex/www posternonline.com 301 here. */
const DEMO_CANONICAL_ORIGIN = "https://demo.posternonline.com";

/** True for any subdomain of the public demo zone (demo., www., or a future
 *  one). Does NOT match the bare apex; see isPosternonlineZone for that. */
function isPosternonlineSubdomain(hostname: string): boolean {
  return hostname.toLowerCase().endsWith(".posternonline.com");
}

/** True for the whole posternonline.com zone: the apex or any subdomain.
 *  Single definition of the zone boundary, shared by the SEO route gate. */
function isPosternonlineZone(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "posternonline.com" || isPosternonlineSubdomain(host);
}

/** Apex/www of the public demo zone must not compete with the demo host. */
function redirectApexToDemo(url: URL): Response | null {
  const host = url.hostname.toLowerCase();
  if (host !== "posternonline.com" && host !== "www.posternonline.com") return null;
  // Build on a FIXED origin and set the path, never resolve the request path as a
  // relative reference: a path starting with "//" is scheme-relative and would put
  // its first segment in the authority, sending the visitor to another host.
  const target = new URL(DEMO_CANONICAL_ORIGIN);
  target.pathname = url.pathname;
  target.search = url.search;
  return Response.redirect(target.toString(), 301);
}

/** Public root landing for demo/product hosts (SEO + human door). Health stays on /health. */
function serveDemoLanding(url: URL): Response {
  // Prefer the public demo origin when on that product zone so OG/canonical stay stable.
  const origin = isPosternonlineSubdomain(url.hostname) ? DEMO_CANONICAL_ORIGIN : url.origin;
  const webmail = `${origin}/webmail`;
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Postern: self-hostable mailbox for humans and agents</title>
  <meta name="description" content="Postern is a self-hostable mailbox on Cloudflare for humans and agents: send, receive, search, webmail, IMAP, and MCP. Open source AGPL-3.0 by Skyphusion Labs.">
  <link rel="canonical" href="${origin}/">
  <meta property="og:type" content="website">
  <meta property="og:title" content="Postern: mailbox for humans and agents">
  <meta property="og:description" content="Self-hostable Cloudflare mailbox with webmail, IMAP, and agent MCP. Identity-bound credentials so each person sends and reads as themselves.">
  <meta property="og:url" content="${origin}/">
  <meta name="twitter:card" content="summary">
  <meta name="robots" content="index, follow">
  <link rel="sitemap" type="application/xml" href="${origin}/sitemap.xml">
  <style>
    :root { color-scheme: dark light; font-family: system-ui, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 1.5rem;
      background: #0b0f14; color: #e8eef5; }
    main { max-width: 36rem; line-height: 1.5; }
    h1 { font-size: 1.6rem; margin: 0 0 0.75rem; }
    p { margin: 0 0 1rem; color: #b7c2cf; }
    a.btn { display: inline-block; padding: 0.65rem 1rem; background: #3d8bfd; color: #041018;
      text-decoration: none; font-weight: 600; border-radius: 6px; margin-right: 0.75rem; }
    a.sec { color: #9ec1ff; }
    code { font-size: 0.9em; }
  </style>
</head>
<body>
  <main>
    <h1>Postern</h1>
    <p>Self-hostable mailbox on Cloudflare for humans and agents. One store, one API, webmail and IMAP doors, MCP for agents.</p>
    <p><a class="btn" href="${webmail}">Open webmail</a>
       <a class="sec" href="https://github.com/skyphusion-labs/postern">Source on GitHub</a></p>
    <p>Write-up: <a class="sec" href="https://skyphusion.net/blog/postern-identity-bound/">identity-bound credentials (since v1.4.1)</a>.
       Health probe: <code>GET /health</code>.</p>
  </main>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=300",
      "x-content-type-options": "nosniff",
    },
  });
}

function serveRobotsTxt(headOnly: boolean): Response {
  const body = `User-agent: *
Allow: /

# Public demo product host. Apex posternonline.com 301s here.
Sitemap: ${DEMO_CANONICAL_ORIGIN}/sitemap.xml
`;
  const headers = {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "public, max-age=3600",
    "x-content-type-options": "nosniff",
  };
  if (headOnly) return new Response(null, { status: 200, headers });
  return new Response(body, { status: 200, headers });
}

// Last content change of the two listed URLs (the landing page and the webmail
// entry point). A request-time `new Date()` reported "modified today" on every
// crawl forever, which crawlers discount; bump this only when that content
// actually changes, never on an unrelated deploy.
const SITEMAP_LASTMOD = "2026-08-08";

function serveSitemap(headOnly: boolean): Response {
  const urls = ["/", "/webmail"];
  const entries = urls
    .map(
      (p) => `  <url>
    <loc>${DEMO_CANONICAL_ORIGIN}${p === "/" ? "/" : p}</loc>
    <lastmod>${SITEMAP_LASTMOD}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>${p === "/" ? "1.0" : "0.8"}</priority>
  </url>`,
    )
    .join("\n");
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries}
</urlset>
`;
  const headers = {
    "content-type": "application/xml; charset=utf-8",
    "cache-control": "public, max-age=3600",
    "x-content-type-options": "nosniff",
  };
  if (headOnly) return new Response(null, { status: 200, headers });
  return new Response(body, { status: 200, headers });
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// Parse a static token slot into its configured SET (#154): comma-separated,
// each entry trimmed, empties dropped (stray commas / whitespace are ignored).
// A single bare value (no comma) is a one-element set, so pre-#154 configs
// behave identically. A comma is therefore not a valid character inside a token
// value. The empty string is never a member, so an absent slot matches nothing.
function tokenSet(slot: string | undefined): string[] {
  return (slot ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

// Constant-time compare so the auth check does not leak the token byte by byte
// via timing. Length may leak (tokens are high-entropy); the bytes must not.
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

/** The importer's own row for a header Message-ID, read through the same scoped reader. */
async function getImportedBy(
  env: Env,
  headerId: string,
  readScope: string | readonly string[],
  guard?: store.AgentGuard,
) {
  const stored = await store.importedIdFor(env, headerId, readScope);
  if (!stored) return null;
  // A guarded caller (a personal token, an agent) still finds its own import by header id; the
  // human-only predicate is applied to the STORED row, the same test a read by stored id gets
  // (#1018: it used to skip the lookup whenever any mark existed anywhere).
  if (guard && (await store.agentHidden(env, stored, guard))) return null;
  return await store.get(env, stored, readScope);
}
