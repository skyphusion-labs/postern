module github.com/skyphusion/skyphusion-email/relay

go 1.26.0

// Build toolchain pinned to a PATCHED release (audit #107). govulncheck flags
// standard-library CVEs against the toolchain version. CI reads this directive
// through setup-go (go-version-file), so this pin is what the gate measures.
//
// go1.26.9 is the LOWEST release that clears the 2026-10-08 advisory batch.
// That batch is GO-2026-6603 / 6605 / 6607 / 6608 / 6610 / 6611 / 6612 / 6613 /
// 6617. It produced nine affecting findings in net/http, net/textproto and
// crypto/tls. Those advisories publish no 1.25-line fix. go1.25.14, the newest
// 1.25 release, still scans red. So this batch forced a MINOR-line move, not the
// patch bump the previous note here assumed. A later stdlib CVE may force the
// same. Bump to whatever release the advisory names as fixed, minor line
// included. relay/README.md carries the measurements.
//
// The toolchain is go1.27.5 so it matches relay/Dockerfile
// `FROM golang:1.27.5-bookworm`. govulncheck v1.5.0 cannot type-check a
// go1.27 stdlib (exit 1, no verdict), so ci.yml pins v1.9.0. Measured
// 2026-10-15: v1.9.0 on go1.27.2 exits 0 with 0 affecting findings, and
// GOTOOLCHAIN=go1.26.0 still exits 3 with 29 affecting findings. That
// control is what proves the new tool still goes red.
//
// go1.27.2 went red again on GO-2026-6809 (crypto/x509, reachable from
// smtp.Server.ListenAndServe). The advisory names go1.27.3 as the fix.
// golang.org/x/net v0.60.0 went red on GO-2026-6860 (html.Parse via enmime);
// v0.62.0 is the fix. Bump both in this same commit as the Dockerfile tag.
//
// go1.27.3 went red on GO-2026-6859 (net/http, reachable from the relay's HTTP
// and SMTP paths), published 2026-11-11. The advisory names go1.27.4 as the fix.
//
// go1.27.4 and golang.org/x/net v0.62.0 went red on GO-2026-7052 (net/http
// HTTP/2 trailers, published 2026-12-08). The advisory names go1.27.5 and
// x/net v0.64.0 as the fixes; the same `go get` raised x/crypto and x/text.
//
// The `go` directive above is 1.26.0, and a DEPENDENCY moved it rather than a
// preference. #707 deliberately held it at 1.25.0: a toolchain above the language
// version is legal, and the stdlib fix did not need the language to move.
//
// #709 then had to raise `golang.org/x/net` to v0.60.0, the first release that
// clears GO-2026-6603 / 6610 / 6611 / 6612 / 6617, and that module declares
// `go 1.26.0` for itself. So the bump pulled ours up with it, reported verbatim as
// `go: upgraded go 1.25.0 => 1.26.0`. v0.58.0 still declares 1.25.0 but sits BELOW
// the fix, so no x/net release both clears the advisories and stays on the 1.25
// language line. Building the relay now needs Go 1.26.0 or newer.
//
// The same `go get` raised x/crypto and x/text, which it chose, not us.
//
// relay/Dockerfile builds the shipped binary and MUST name this EXACT version
// (#539 / #541 / #704). Bump both in one commit.
// .github/scripts/assert-relay-go-pin.sh fails CI when the two disagree, so
// this is enforced and not merely remembered. Its suite is
// .github/scripts/tests/assert-relay-go-pin.test.sh.
toolchain go1.27.5

require (
	github.com/emersion/go-sasl v0.0.0-20241020182733-b788ff22d5a6
	github.com/emersion/go-smtp v0.26.0
	github.com/go-asn1-ber/asn1-ber v1.5.8
	github.com/go-ldap/ldap/v3 v3.4.15
	github.com/jhillyerd/enmime v1.3.0
	github.com/msteinert/pam v1.2.0
)

require (
	github.com/Azure/go-ntlmssp v0.1.1 // indirect
	github.com/cention-sany/utf7 v0.0.0-20170124080048-26cad61bd60a // indirect
	github.com/gogs/chardet v0.0.0-20211120154057-b7413eaefb8f // indirect
	github.com/google/uuid v1.6.0 // indirect
	github.com/jaytaylor/html2text v0.0.0-20230321000545-74c2419ad056 // indirect
	github.com/mattn/go-runewidth v0.0.15 // indirect
	github.com/olekukonko/tablewriter v0.0.5 // indirect
	github.com/pkg/errors v0.9.1 // indirect
	github.com/rivo/uniseg v0.4.4 // indirect
	github.com/ssor/bom v0.0.0-20170718123548-6386211fdfcf // indirect
	golang.org/x/crypto v0.60.0 // indirect
	golang.org/x/net v0.64.0 // indirect
	golang.org/x/text v0.44.0 // indirect
)
