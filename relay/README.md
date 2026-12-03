# postern relay

The Go transport bridge for Postern. It is **dependency-free** by contract
(`go-smtp` + `enmime` only, plus the standard library) and implements the two
transport seams from [`docs/CONTRACT.md`](../docs/CONTRACT.md): inbound `ingest`
(section 2) and outbound `dispatch` (section 3). Cloudflare Email is the default
transport on each seam; this relay is the bring-your-own-SMTP alternative that
plugs into the same shapes without touching the store or the API.

Stack map: [docs/architecture.md](../docs/architecture.md).

```mermaid
flowchart TD
    cron[cron / CI / backups] -->|SMTP loopback| relay[postern-relay]
    relay -->|POST /ingest| worker[inbound Worker]
    worker -->|POST /dispatch| relay
    relay -->|BYO SMTP| mx[Upstream MTA]
    mua[Mail client] -->|587/465 AUTH| relay
    relay -->|POST /api/send shape| worker
```

```
                              INBOUND  (CONTRACT section 2)
 local services ──SMTP──► relay ──ParsedInbound (HTTPS + transport token)──► core POST /ingest
 (cron, backups, Kuma)         (builds ParsedInbound from the parsed MIME;
                                attachments base64 over JSON)

                              OUTBOUND (CONTRACT section 3)
 core RelayTransport ──OutboundMessage (HTTPS + transport token)──► relay POST /dispatch
                                                                       │
                                                          BYO upstream SMTP (STARTTLS + PLAIN)
                                                                       ▼
                                                                  recipient MX
```

Both seams are gated by `POSTERN_TRANSPORT_TOKEN`, the **transport** token, never
the mailbox API token (`POSTERN_API_TOKEN`). Transports are infrastructure, not
API clients: a leak of one credential cannot compromise the other (CONTRACT
sections 5 and 8). The bearer compare on `/dispatch` is constant-time.

## Inbound: SMTP -> `ParsedInbound` -> `POST /ingest`

The SMTP `DATA` handler parses the MIME with `enmime`, normalizes it into a
`ParsedInbound` (`ingest.go`), and POSTs it to `POSTERN_INGEST_URL`:

- recipient (`to`) is the **first envelope RCPT TO** (the real delivered-to), not
  a header;
- `from` prefers the header From, falling back to the envelope MAIL FROM;
- `messageId`, `inReplyTo`, `references` are angle-stripped; `date` is normalized
  to ISO 8601 (empty when missing, so core defaults to now);
- attachment bytes are **base64-encoded** into `attachments[].content` (the
  locked v1 decision: bytes over JSON);
- the relay supplies **no** auth verdicts (`auth` is omitted), because plain SMTP
  carries none; core stores such mail untrusted (trust needs a verdict aligned
  with the header From).

Forwarding (`FORWARD_TO` / `FORWARD_FOR`) is **not** the relay's job: that lives
in the in-Worker `email()` driver, which has the live `message.forward()`.

### Legacy fallback

If `POSTERN_INGEST_URL` is unset, the relay falls back to the pre-M3 behavior:
post an `EmailPayload` to the worker `/send` endpoint with `EMAIL_RELAY_TOKEN`,
rewriting off-domain `From` to `DEFAULT_FROM` (the worker only accepts
`FROM_DOMAIN`). Existing deployments keep working through the rename.

## Outbound: `POST /dispatch` -> BYO-SMTP

Enable the bridge by setting `POSTERN_RELAY_HTTP_LISTEN` (+ `SMTP_OUT_HOST`).
Core's `RelayTransport` (selected by `OUTBOUND_TRANSPORT=relay`) POSTs an
`OutboundMessage` to `/dispatch`; the relay renders it to RFC 5322 and sends it
through the configured upstream SMTP server (`smtp_transport.go`):

- `to + cc + bcc` become the envelope RCPT TO (de-duplicated, order preserved);
- **BCC is envelope-only**, never written as a header;
- text-only -> `text/plain`; html-only -> `text/html`; both ->
  `multipart/alternative`; bodies are quoted-printable;
- **attachments** (#92): `OutboundMessage.attachments` (base64 over JSON) are
  decoded and wrapped with the body in a `multipart/mixed` message (the relay
  builds the MIME itself, since the BYO upstream is real SMTP, not the CF binding);
  each part is base64, re-wrapped at 76 cols. Filenames are reduced to a safe token
  and media types validated (else `application/octet-stream`), so attachment
  metadata cannot inject a header. Total size is bounded by the dispatch body cap
  (`413` over the limit);
- reply threading headers (`In-Reply-To` / `References`) ride in `headers`;
- all header values are **CR/LF-sanitized** (no header injection). A caller
  header NAME must be an RFC 5322 field-name (printable ASCII 33-126, no `:`,
  at most 76 characters)
  and must not be reserved (From, Sender, To, Cc, Bcc, Reply-To, Return-Path,
  Received, Received-SPF, Authentication-Results, ARC-*, DKIM-Signature, Resent-*, Subject, Date, MIME-Version, Content-*, Message-ID other
  than the core-stamped `<messageId>`); otherwise `/dispatch` answers `400`.

Leave `POSTERN_RELAY_HTTP_LISTEN` unset to run inbound-only.

## Submission: authenticated SMTP for clients -> `POST /api/send` (#68)

The third seam: authenticated SMTP **submission** so a normal IMAP client
(Thunderbird / Apple Mail / mobile) can send AS your own domain. Workers cannot
listen on submission ports, so it lives here. It is fully domain-agnostic and
self-hostable from a fresh clone.

```
 IMAP client ──TLS (STARTTLS or implicit)──► relay submission daemon
   │ AUTH PLAIN/LOGIN (only after TLS)            │
   │                                   AuthProvider backend (native | ldap | system)
   │                                              ▼
   │                                  resolve the bound identity (your address)
   │ MAIL/RCPT/DATA (MIME)                        │
   ▼ enforce From == bound identity               ▼
 relay ──POST /api/send (mailbox API token)──► worker: DKIM-sign + send + store ─► MX
```

### A resent message is not sent twice (idempotency key, #993)

The door sends an `idempotencyKey` with every accepted DATA transaction. **It needs Worker
v1.19.0 or later** (the first release with send records, #986); an older Worker may answer 400
to the unknown field, which the door turns into a permanent 550 on all mail. Roll the Worker
before the relay.

The key is `smtp1:` plus a SHA-256 over the canonical login, the bound From, the envelope
recipients as received, the Message-ID header and the exact DATA bytes (each field length-framed).
So a client that resends the same message after an unanswered attempt gets the recorded outcome,
an edited resend is a new send, and two logins that share one From cannot reach each other's
records. Nothing in it is random or per process, so a restart or a second relay derives the same
key. The key is not a secret; the Worker scopes the record to the send token and the From.

| Worker answer | SMTP reply |
|---|---|
| 200 (new, or `replayed: true`) | 250 |
| 409 `E_SEND_IN_PROGRESS` | 451, retry later |
| 409 `E_SEND_OUTCOME_UNKNOWN` | 554: the message may have been sent; do not resend automatically |
| any other 409 | 554 |

Records live 14 days. A send token rotated between the two attempts makes the resend a new send.
After a 554 "outcome unknown" the same bytes get the same 554 for the whole 14 days: that is the
design (the mail may have gone). To send it again on purpose, the client must build a new message
(a new Message-ID or any change to the body gives a new key). A Worker 429 (rate limit) is a 451, so
the client retries.

### Listeners (arbitrary, configurable)

Set `SUBMISSION_LISTENERS` to a comma-separated list of `<addr>:<mode>` entries,
where mode is `starttls` or `implicit` and a bare port means all interfaces. This
is a LIST, not a fixed 587/465: ISPs/providers often block 25/587, so an operator
can add alternate ports (2525, 8025, anything) to route around the block.

```
SUBMISSION_LISTENERS=587:starttls,465:implicit            # canonical
SUBMISSION_LISTENERS=587:starttls,465:implicit,2525:starttls   # plus an alternate
SUBMISSION_LISTENERS=0.0.0.0:587:starttls,127.0.0.1:8025:implicit
```

AUTH is offered ONLY over TLS: the go-smtp server runs with a `TLSConfig` and
`AllowInsecureAuth=false`, so AUTH is advertised/accepted only after STARTTLS or
on an implicit-TLS connection; a cleartext `AUTH` is answered `523`. PLAIN + LOGIN
are offered (LOGIN for older clients).

### TLS cert (operator-provisioned, hot-reloaded)

`SUBMISSION_TLS_CERT` / `SUBMISSION_TLS_KEY` are PEM paths. The daemon
**hot-reloads** the cert when the file changes on disk, so a renewal takes effect
without a restart. How you OBTAIN and renew the cert is your choice; a few recipes:

- **certbot (HTTP-01)**: `certbot certonly --standalone -d smtp.your-domain`, point
  the paths at `/etc/letsencrypt/live/smtp.your-domain/{fullchain,privkey}.pem`.
- **certbot / acme.sh (DNS-01)**: useful when 80/443 are not reachable; issue via
  your DNS provider's API, same file paths.
- **commercial cert**: drop the PEM files at the configured paths.
- **self-signed** (testing only): `openssl req -x509 -newkey rsa:2048 -nodes
  -keyout key.pem -out cert.pem -days 365 -subj /CN=localhost`.

The files must be readable by the relay's user (the hardened systemd unit runs
`DynamicUser`, so world-read the PEMs or grant an ACL).

### Auth backend (`AUTH_BACKEND`: native | ldap | system)

A pluggable `AuthProvider` verifies the login and returns the bound identity; the
same From-enforcement applies to all three. Pick by `AUTH_BACKEND` (default
`native`).

- **native** (default, zero extra deps): validate at the worker `POST /api/smtp-auth`
  (the **transport** token), which checks the D1 `smtp_credentials` table (secret
  stored as a PBKDF2 hash). This is the fresh-clone quickstart; no LDAP/PAM needed.
  Set `POSTERN_SMTP_AUTH_URL` + `POSTERN_TRANSPORT_TOKEN`.
- **ldap**: direct-bind + self-read (`LDAP_BIND_DN_TEMPLATE`) over TLS (`ldaps://` or
  `LDAP_STARTTLS=true`). After bind the backend self-reads the user's entry for
  `LDAP_MAIL_ATTR` (default `mail`) and optional `LDAP_REQUIRE_GROUP` (#182). The
  search+bind vars (`LDAP_BIND_DN`, `LDAP_BIND_PASSWORD`, `LDAP_SEARCH_BASE`,
  `LDAP_SEARCH_FILTER`) are retired: with `AUTH_BACKEND=ldap`, any of them set
  (non-blank) refuses startup, same as the IMAP door (#612).
  Two mutually-exclusive trust models for a private/awkward directory cert
  (both strict verification, never an insecure-skip): `LDAP_TLS_PIN_SHA256` pins the
  EXACT leaf by SHA-256 (SAN-independent, for a cert with an unusable SAN such as an
  Authentik default cert whose only SAN is the bare wildcard `*`); or `LDAP_TLS_CA`
  (a PEM bundle that becomes the ONLY trust anchor) + `LDAP_TLS_SERVER_NAME` (the
  name verified against the cert SANs), for a cert with a usable name. The pin uses
  `InsecureSkipVerify` paired with an exact-leaf SHA-256 check, which is STRICTER
  than CA verification (one specific cert, not anything a CA signed), not a bypass.
  Pure-Go
  (`go-ldap`), no cgo. `LDAP_TIMEOUT` (seconds, default 10) bounds
  the directory dial AND each bind/search so a dead or slow directory cannot hang a
  login; symmetric with the Python IMAP proxy's `ldap` mode (#88).
- **system**: local Unix accounts via PAM. Bound identity = `<user>@AUTH_SYSTEM_DOMAIN`.
  PAM needs cgo, so this backend is **build-tagged**: the default binary is
  cgo-free and rejects `AUTH_BACKEND=system` with a clear "rebuild with -tags pam"
  error. Build it with `go build -tags pam` (needs libpam headers) and add a PAM
  service file (default `/etc/pam.d/postern`).

> **Container deploys use `AUTH_BACKEND=ldap` (direct-bind + self-read), never `system`/PAM.**
> The published image (`ghcr.io/skyphusion-labs/postern-relay`) is cgo-free, so the
> `system`/PAM backend is not compiled in; PAM stays a host (`-tags pam`) build. That
> mode is **direct-bind + self-read** (#182): the user binds as
> themselves, then reads their own entry for `mail` and the optional `memberOf`
> authorization gate. See `docs/AUTH-CONTRACT.md` section 5b and `imap/README.md`;
> the two doors share one login by design (#75).

### Submission deadlines

The submission listener sets `ReadTimeout` and `WriteTimeout` (default 300
seconds, `SUBMISSION_READ_TIMEOUT_SECONDS` and
`SUBMISSION_WRITE_TIMEOUT_SECONDS`). go-smtp treats zero as no deadline, including
the implicit-TLS handshake, so the defaults are the deadline. The read timeout
is an idle limit: it is refreshed on each read, so a DATA transfer that keeps
sending is not cut off at 300 seconds, and a stall still is.
`SUBMISSION_MAX_CONNECTIONS` (default 200, `0` means no cap) closes a connection
once that many are already open. `SUBMISSION_MAX_CONNECTIONS_PER_IP` (default
20, `0` means no cap) does the same for one source address. That address is the
one from a trusted PROXY header when one was honored, and the raw peer
otherwise. After the header is read, the door puts back the read deadline the
protocol had set.

### Online brute-force throttle (`AUTH_THROTTLE_*`, #105)

PBKDF2 + dummy-hash timing equalization defeat OFFLINE cracking and user
enumeration, but ONLINE password guessing needs an application backstop. The
submission AUTH door applies a **per-account** failure counter with lockout +
exponential backoff (default: lock after 5 consecutive failures, 60s base
doubling to a 900s cap), plus a **global** aggregate ceiling that cools down ALL
auth for one window once tripped (off unless `AUTH_THROTTLE_GLOBAL_MAX_FAILURES` is set). It is keyed on
the **account, not the source IP**: a door behind an L4 load balancer can see
only the balancer's own address unless PROXY protocol is configured
(`docs/PROXY-PROTOCOL.md`), so per-IP throttling (and fail2ban) cannot be relied
on there. A throttled attempt returns the **same generic auth failure** as a
wrong password, and a locked account is rejected **without** touching the
backend, so the throttle never reveals whether an account exists and a guess
against a locked account costs the attacker nothing. Infra errors (backend down)
do NOT count, so an outage cannot lock users out. On by default; tune or disable
via `AUTH_THROTTLE_*` (see `postern-submission.env.example`). The knob names are
shared 1:1 with the Python IMAP checker's LOGIN throttle (the 993 door); state
is in-memory + per-process.

### Bridge to the send seam + From-enforcement

The message `From` MUST equal the bound identity (case-insensitive); a missing or
mismatched `From` is rejected `550`. The parsed MIME is mapped to a `SendRequest`
and POSTed to `/api/send` (the **mailbox API** token, carried as
`POSTERN_SEND_TOKEN`), which DKIM-signs and stores the sent copy. `to`/`cc` come
from the headers intersected with the envelope; `bcc` is the envelope remainder
(kept envelope-only); `In-Reply-To` / `References` ride along for threading.

### v1 limits (honest, not silent)

- A message with **attachments** (or inline parts) is supported (#70): the daemon
  maps the parsed MIME parts to `SendRequest.attachments` (base64 over JSON) and
  forwards them to `/api/send`, which hands them to the Cloudflare Email Sending
  binding (the binding builds the MIME, so the relay never hand-rolls one). Limits:
  20 parts and 25 MiB decoded total, else `552`. Every part is delivered with
  disposition `attachment` for v1 (rendering inline parts inline by cid is a tracked
  refinement, never a silent drop).
- A **Bcc-only** message is rejected `550` (the worker requires a `To`; the daemon
  does not rewrite the visible header). A normal client always sets a `To`.

### Provision a credential (native backend)

Operator action, gated by the mailbox API token:

```bash
curl -sS -X POST https://postern.<account>.workers.dev/api/admin/smtp-credentials \
  -H "Authorization: Bearer $POSTERN_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"username":"alice@your-domain"}'
# -> { "ok": true, "username": "...", "from": "...", "disabled": false, "secret": "<give this to the user once>" }
# Re-running it rotates the secret only: the stored From and the disabled flag are kept.
# To enable or disable an account: PATCH /api/admin/users/{username} with {"disabled": true|false}.
```

The submission listeners need `CAP_NET_BIND_SERVICE` to bind privileged ports
under the hardened `DynamicUser` unit (already set in `systemd/`).

## Build, test

Go 1.26+ (`go.mod` requires 1.26.0; built and tested on its `toolchain` line,
currently 1.27.4; the door image is `FROM golang:1.27.4-bookworm` in lockstep,
#541). The `go` directive sets the language version. It held at 1.25.0 until
#709, when a DEPENDENCY moved it: `golang.org/x/net v0.60.0` is the first release
that clears GO-2026-6603 / 6610 / 6611 / 6612 / 6617, it declares `go 1.26.0` for
itself, and so `go get` raised ours. A dependency can move the language version
even when a stdlib fix does not. The `toolchain` line is the security pin and
still moves on its own.
Dependency-free: `go mod tidy` adds nothing.

### The toolchain pin is a security gate (audit #107)

`govulncheck` reports standard-library CVEs against the toolchain version, and
CI reads that version from `go.mod` through `setup-go`. So the `toolchain` line
is what the gate measures, and bumping it IS the remedy for a stdlib advisory.

On 2026-10-08 a nine-advisory batch landed and turned the gate red repo-wide
with no code change (postern#704).

**Read the exit code, not its sign.** `govulncheck` has three outcomes and two of
them are non-zero, so "it came back non-zero, the gate fired" is wrong:

| exit | meaning |
|---|---|
| 0 | clean. It ran and found no CALLED vulnerability |
| 3 | a real red verdict. It ran and your code is affected |
| 1 | **the tool failed to run.** No verdict was produced at all |

An `exit 1` read as a red is the false pass this table exists to prevent.

The `go1.26.0` and `go1.27.2` rows were measured 2026-10-15, and the `go1.27.3` and `go1.27.4` rows 2026-11-11, all with `govulncheck v1.9.0`, the CI pin. The two 1.25 rows are the earlier v1.5.0 measurement (they were not re-run):

| toolchain | exit | affecting | note |
|---|---|---|---|
| `go1.25.13` | 1 | n/a | load error: below the `go 1.26.0` directive since #709. NOT a verdict |
| `go1.25.14` | 1 | n/a | same, and no 1.25 release can exercise this gate any more |
| `go1.26.0` | 3 | 29 | the LOWEST toolchain that still returns a verdict. **Use this as the control** |
| `go1.27.2` | 0 | 0 | the 2026-10-15 pin. Later red on GO-2026-6809; fixed in go1.27.3 |
| `go1.27.3` | 3 | 1 | the previous pin (postern#776). Red on GO-2026-6859 (net/http) since 2026-11-11; fixed in go1.27.4 |
| `go1.27.4` | 0 | 0 | the landed pin, resolved through the `toolchain` line |
| `go1.27.0` on v1.5.0 | 1 | n/a | load error: the previous pin cannot type-check a go1.27 stdlib |

Three rules come out of it.

First, a stdlib advisory can force a MINOR line move, because the Go team does
not always backport. Read the `Fixed in` version the advisory names and go there.
Before #709 the two 1.25 rows above read `exit 3, 9 affecting`, and they were the
documented control; raising the `go` directive to 1.26.0 silently moved them to
`exit 1`.

Second, **a control has a validity RANGE, and raising a floor moves it.** To prove
this gate still goes red, use `GOTOOLCHAIN=go1.26.0` and require `exit 3`. Any
toolchain below the `go` directive now fails to load, which looks like a red and
is not one.

Third, a govulncheck pin that cannot type-check the toolchain is not a gate.
v1.5.0 exits 1 on a go1.27 stdlib, which is why the tool pin moved to v1.9.0
in the same commit as `toolchain go1.27.2`. The control row above was re-run
on v1.9.0 and still returns `exit 3`. Re-run it whenever the tool pin moves.

### The scanned Go and the shipped Go are asserted equal

Two files name a Go version. `relay/go.mod` `toolchain` is what CI installs and
therefore what `govulncheck` measures. `relay/Dockerfile` `FROM golang:` is what
the published image builds with. They are different strings, maintained by
different hands, and they drifted: the gate scanned `go1.25.13` for months while
the image shipped a binary built with `1.26.6`. A green `relay` job said nothing
true about the relay image for the whole of that time, in either direction.

Two mechanisms now hold them together, and neither works alone.

`.github/scripts/assert-relay-go-pin.sh` runs in the `relay` job of `ci.yml` and
the `gate` job of `relay-image.yml`. It fails when the two versions differ, when
the image tag is not a full patch pin, or when either pin cannot be read. An
unreadable pin exits 2; it never reads as agreement. Its suite,
`.github/scripts/tests/assert-relay-go-pin.test.sh`, runs in `release-gate` on
every PR and asserts an exact exit code for both skew directions, the real
historical skew, a patch-only skew, floating tags and missing pins.

The builder stage sets `GOTOOLCHAIN=local`. This does NOT enforce the directive,
and the intuitive reading is wrong, so it is worth stating plainly. With the
default `auto`, Go picks the newer of the image and the `toolchain` directive and
downloads it, so the binary can be built with a Go the `FROM` tag never names.
With `local`, Go runs the image's own toolchain and ignores the directive. That
makes the tag truthful about the artifact and the build hermetic. The assertion
supplies the enforcement; `local` supplies the truthfulness. Together they give
scanned == `FROM` == actually-built.

If dependabot bumps the image tag alone, the assertion goes red and the PR tells
you to move `relay/go.mod` with it. That is the intended workflow, and it is why
the tag is not derived from `go.mod` by a build arg: deriving it would take the
image out of dependabot's reach.

### An uncalled affected module is not a non-problem (#709)

`govulncheck` sorts its findings by reachability. A module we require but never
call is reported under `vulnerabilities in modules you require, but your code
doesn't appear to call these`, and it does NOT fail the gate. The tool is right:
there is no reachable path.

Read that as a statement about our code at one commit, not about the dependency.

**The gate is not blind to the change, though, and an earlier draft of this
section said it was.** `govulncheck` recomputes reachability on every run, so a
commit that makes an affected path reachable is flagged by the next run. Measured
on this module: with GO-2026-5932 sitting in the uncalled bucket, adding one
function that calls `golang.org/x/crypto/openpgp` moved it straight to a Symbol
Result and the scan went from `exit 0, 0 called, 1 uncalled` to
`exit 3, Your code is affected by 1 vulnerability from 1 module`. So the honest
claim is narrower than "nothing will go red".

What survives is the blind spot, not the silence. Reachability is STATIC analysis,
so a path reached only through dynamic dispatch, reflection or a plugin seam can
be live in production and still read as uncalled. That is the residual risk, and
it is why an uncalled affected module gets bumped on its own schedule rather than
left to the gate: the gate catches the ordinary case and cannot promise the
awkward one.

Measured either side of the #709 bump, with `govulncheck -show verbose`:

| | `go` directive | x/net | uncalled findings |
|---|---|---|---|
| before | 1.25.0 | v0.57.0 | **10**: x/net 5, x/crypto 4, x/text 1 |
| after | 1.26.0 | v0.60.0 | **1**: x/crypto 1 |

Both scans exit 0 with zero CALLED vulnerabilities, so the gate never moved; what
changed is how much unreachable-but-affected surface the module graph carries.

**The single residual is structural and no bump clears it.** It is GO-2026-5932,
`golang.org/x/crypto/openpgp is unmaintained, unsafe by design`, and its record
reads `Fixed in: N/A`. There is no fixed version to move to. x/crypto arrives
transitively, the relay does not call `openpgp`, and the advisory will sit in the
uncalled list until it is retired upstream. Do not read a remaining count of 1 as
a bump that failed to take; check the id and the `Fixed in` field first.

```bash
cd relay
go build -o skyphusion-email-relay .
go vet ./...
go test ./...
```

## Install (systemd)

```bash
sudo install -m 0755 skyphusion-email-relay /usr/local/bin/
sudo install -m 0600 skyphusion-email-relay.env.example /etc/skyphusion-email-relay.env
sudoedit /etc/skyphusion-email-relay.env        # set POSTERN_INGEST_URL + POSTERN_TRANSPORT_TOKEN
sudo install -m 0644 systemd/skyphusion-email-relay.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now skyphusion-email-relay
```

See `skyphusion-email-relay.env.example` for every variable. Quick inbound test:

```bash
swaks --server 127.0.0.1:2525 --from cron@example.com \
      --to you@example.com --header "Subject: relay test" --body "hello"
```

## Install (container)

The relay also ships as a versioned image, built + pushed by
`.github/workflows/relay-image.yml` to `ghcr.io/skyphusion-labs/postern-relay`
(bare git short-SHA tag, pin that, not `latest`). The image is cgo-free
(`CGO_ENABLED=0`), runs non-root (uid 10001), and `setcap`s the binary so it binds
the privileged submission port without root. `docker-entrypoint.sh` expands `*_FILE`
secrets (`POSTERN_SEND_TOKEN`, `POSTERN_TRANSPORT_TOKEN`, `EMAIL_RELAY_TOKEN`,
`SMTP_OUT_PASSWORD`) from their mount paths (a stale `LDAP_BIND_PASSWORD_FILE` is still
expanded only so the retired-var guard refuses startup, #612); the TLS cert/key
are read as PATHs directly (`SUBMISSION_TLS_CERT` / `_KEY`).

Container deploys use **`AUTH_BACKEND=ldap` (direct-bind + self-read, #182)** -- the cgo-free image
has no `system`/PAM backend (see the auth-backend note above). Run the image under
whatever orchestrator you use; bind the door to a
private address that only your own edge can reach (e.g. `192.0.2.10:587`), never
`0.0.0.0`. When a load balancer speaks PROXY protocol in front of the door, the
contract is `docs/PROXY-PROTOCOL.md`.

This README covers the generic self-host path and names no particular operator
topology. Skyphusion Labs runs no relay for anyone else.

## Dependency upgrades (go-smtp / go-sasl)

go-smtp **0.24** pulls go-sasl without `NewLoginServer` (LOGIN is obsolete; PLAIN
is preferred). Submission still advertises AUTH LOGIN for legacy MUAs (Windows
Send-MailMessage, some Apple clients). The LOGIN server implementation lives in
`sasl_login.go` (vendored from pre-removal go-sasl). Do not delete without
confirming clients tolerate PLAIN-only.

## Files

```
relay/
  main.go             entrypoint
  config.go           env-driven config + mode selection (ingest vs legacy)
  smtp.go             go-smtp backend: SMTP DATA -> ParsedInbound or legacy payload
  ingest.go           #22  ParsedInbound shape + builder (base64 attachments)
  client.go           HTTPS POST to core /ingest (or legacy worker /send)
  transport.go        #23  Transport interface + OutboundMessage + selector
  smtp_transport.go   #23  SMTPTransport: render RFC 5322 + BYO upstream SMTP send
  http.go             outbound /dispatch bridge (token-gated, constant-time)
  submission.go       #68  AUTH-over-TLS submission session -> /api/send bridge
  submit_client.go    #68  HTTPS client for /api/smtp-auth + /api/send (native)
  auth.go             #68  AuthProvider interface + backend selector
  auth_ldap.go        #68  ldap backend (go-ldap direct-bind + self-read over TLS)
  auth_system.go      #68  system backend stub (default build; rejects without -tags pam)
  auth_system_pam.go  #68  system backend (PAM; build-tagged `pam`, cgo)
  sasl_login.go       vendored LOGIN SASL server (go-sasl removed NewLoginServer)
  cert.go             #68  TLS cert loader with hot-reload on renewal
  systemd/            hardened service unit
```
