#!/usr/bin/env bash
# Suite for .github/scripts/deploy-log.mjs: the deploy log prints exactly `deploy ok` and
# `version_id=<uuid>`, both built by the script (deploy log hygiene). wrangler prints a binding
# table with plain var values, line breaks included; none of it may reach the output. Every
# constructed input from review REV2-PN1203E-1045 is a case, plus the strictness guards.
set -uo pipefail
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
script="${repo_root}/.github/scripts/deploy-log.mjs"
work="$(mktemp -d)"
cleanup() { rm -rf -- "$work"; }
trap cleanup EXIT
pass=0; fail=0
ok()  { printf "  ok    %s\n" "$1"; pass=$((pass + 1)); }
bad() { printf "  FAIL  %s\n" "$1"; fail=$((fail + 1)); }
PLANTED="PLANTED-VALUE-91"
VID="1a2b3c4d-0000-4000-8000-abcdefabcdef"
VID2="9f8e7d6c-1111-4111-8111-fedcbafedcba"
WANT="$(printf 'deploy ok\nversion_id=%s' "$VID")"
IDLINE="Current Version ID: $VID"

# run <name>: log text on stdin; sets OUT RC
run() { cat > "$work/$1.out"; OUT="$(node "$script" check "$work/$1.out" 2>&1)"; RC=$?; }
# planted <case> <description>: the planted text never appears and the output is exactly the two built lines
planted() {
  case "$OUT" in *"$PLANTED"*|*PLANTED*) bad "$1 printed planted text :: $OUT"; return;; esac
  [ "$RC" -eq 0 ] && [ "$OUT" = "$WANT" ] && ok "$1 $2" || bad "$1 rc=$RC :: $OUT"
}

# The four real lines, a binding table with a var value, and the id line.
real() { printf 'Total Upload: 12.00 KiB / gzip: 3.00 KiB\nenv.FORWARD_TO ("%s")   Environment Variable   local\nWorker Startup Time: 12 ms\nUploaded postern (4.5 sec)\nDeployed postern triggers (1.2 sec)\n  https://postern.example.workers.dev\n%s\n' "$PLANTED" "$IDLINE"; }

run real < <(real)
planted G1 "a real deploy prints exactly the two built lines, no table, URL, size or time"
case "$OUT" in *workers.dev*|*Upload*|*Startup*|*FORWARD*) bad "G1 echoed wrangler text";; *) ok "G1 no wrangler text echoed";; esac

# ernst's constructed inputs: each puts planted text where a prefix rule once printed it.
run c1 < <({ real; printf 'first\nhttps://%s.example/token\nlast\n' "$PLANTED"; }); planted C1 "a multi-line value holding a URL line"
run c2 < <({ real; printf 'a\nUploaded %s rest of value\nb\n' "$PLANTED"; }); planted C2 "a multi-line value holding an Uploaded line"
run c3a < <({ real; printf 'a\nTotal Upload: %s\nb\n' "$PLANTED"; }); planted C3a "a Total Upload line in a value"
run c3b < <({ real; printf 'a\nWorker Startup Time: %s\nb\n' "$PLANTED"; }); planted C3b "a Worker Startup Time line in a value"
run c3c < <({ real; printf 'a\nDeployed X triggers %s\nb\n' "$PLANTED"; }); planted C3c "a Deployed triggers line in a value"
run c4 < <({ real; printf 'Uploaded postern (4.5 sec) %s\n' "$PLANTED"; }); planted C4 "trailing text after an Uploaded line"
run c5a < <({ real; printf 'Uploaded postern (1 sec)\r%s\n' "$PLANTED"; }); planted C5a "text after a carriage return"
run c5b < <({ real; printf 'Uploaded postern (1 sec)\xe2\x80\xa8%s\n' "$PLANTED"; }); planted C5b "text after U+2028"
run c6 < <({ real; printf 'Up\033[1mloaded %s\n' "$PLANTED"; }); planted C6 "a color code inside a word"
run c7 < <({ real; printf 'https://postern.example.workers.dev/?t=%s\n' "$PLANTED"; }); planted C7 "a URL with a path and query"

# The id line is strict. Each of these is NOT a candidate, so the deploy fails closed.
failcase() { # failcase <name> <description>: log on stdin
  run "$1"
  if [ "$RC" -eq 1 ] && [[ "$OUT" == *"::error::"* ]] && [[ "$OUT" != *"$VID"* ]] && [[ "$OUT" != *PLANTED* ]]; then ok "$1 $2"; else bad "$1 rc=$RC :: $OUT"; fi
}
failcase Z1 "no id line fails closed with fixed text" < <(printf 'Total Upload: 1 KiB\n')
failcase Z2 "an uppercase uuid is not a candidate" < <(printf 'Current Version ID: %s\n' "$(printf '%s' "$VID" | tr a-f A-F)")
failcase Z3 "text after the uuid is not a candidate" < <(printf 'Current Version ID: %s PLANTED-VALUE-91\n' "$VID")
failcase Z4 "text before the label is not a candidate" < <(printf 'xCurrent Version ID: %s\n' "$VID")
failcase Z5 "a carriage return in the line rejects it" < <(printf 'Current Version ID: %s\r\n' "$VID")
failcase Z6 "U+2028 in the line rejects it" < <(printf 'Current Version ID: %s\xe2\x80\xa8\n' "$VID")
failcase Z7 "a longer id is not a candidate" < <(printf 'Current Version ID: %s\n' "${VID}0")
failcase Z8 "a malformed uuid is not a candidate" < <(printf 'Current Version ID: 1a2b3c4d00004000-8000-abcdefabcdef\n')
failcase Z9 "two distinct ids fail closed" < <(printf '%s\nCurrent Version ID: %s\n' "$IDLINE" "$VID2")
failcase Z10 "a color-like prefix that is not a color code is not stripped" < <(printf 'Current Version ID: \033[2;%s\n' "$VID")
run D1 < <(printf '%s\n%s\n' "$IDLINE" "$IDLINE")
[ "$RC" -eq 0 ] && [ "$OUT" = "$WANT" ] && ok "D1 the same id twice is one id" || bad "D1 rc=$RC :: $OUT"
run A1 < <(printf '\033[32mCurrent Version ID: %s\033[0m\n' "$VID")
[ "$RC" -eq 0 ] && [ "$OUT" = "$WANT" ] && ok "A1 an id line wrapped in color codes is read (the strip is real)" || bad "A1 rc=$RC :: $OUT"
run A2 < <(printf '  %s  \n' "$IDLINE")
[ "$RC" -eq 0 ] && [ "$OUT" = "$WANT" ] && ok "A2 blanks around the line are allowed" || bad "A2 rc=$RC :: $OUT"

OUT="$(node "$script" check "$work/absent.out" 2>&1)"; RC=$?
[ "$RC" -eq 1 ] && ok "F2 a missing file fails closed" || bad "F2 rc=$RC"
case "$OUT" in *ENOENT*|*"$work"*) bad "F2 printed the read error or the path :: $OUT";; *) ok "F2 fixed text only";; esac
OUT="$(node "$script" 2>&1)"; RC=$?
[ "$RC" -eq 2 ] && ok "X1 no arguments exit 2" || bad "X1 rc=$RC"
if printf 'x %s y\n' "$PLANTED" | grep -q "$PLANTED"; then ok "N1 leak detector sees a seeded value"; else bad "N1 blind"; fi

total=$((pass + fail)); echo "== assertions run: ${total} (floor 25), failures: ${fail} =="
[ "$total" -ge 25 ] || { echo "FLOOR BREACHED" >&2; exit 1; }
[ "$fail" -eq 0 ] || exit 1
echo "DEPLOY LOG TESTS: COMPLETE"
