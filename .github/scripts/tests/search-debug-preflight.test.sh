#!/usr/bin/env bash
# Suite for the SEARCH_DEBUG deploy warning (#1038 S3). The gate is a warning: the verdict is
# the ::warning line and exit 0. Proves: planted name warns (naming the variable, never the
# value), clean config says OK, an unreadable config warns that the check did not run.
set -uo pipefail
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
script="${repo_root}/.github/scripts/search-debug-preflight.mjs"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
pass=0; fail=0
ok()  { printf "  ok    %s\n" "$1"; pass=$((pass + 1)); }
bad() { printf "  FAIL  %s\n" "$1"; fail=$((fail + 1)); }
PLANTED="PLANTED-VALUE-91"

cat > "$work/clean.jsonc" <<JSON
{ // comment
  "name": "postern", "vars": { "DOCS": "https://example.invalid/#a", } }
JSON
cat > "$work/flag.jsonc" <<JSON
{ "name": "postern", "vars": { "SEARCH_DEBUG": "$PLANTED" } }
JSON
cat > "$work/both.jsonc" <<JSON
{ "name": "postern", "vars": { "SEARCH_DEBUG": "1", "SEARCH_DEBUG_UNTIL": "$PLANTED" } }
JSON
printf 'not json at all\n' > "$work/broken.jsonc"

run() { OUT="$(node "$script" "$1" 2>&1)"; RC=$?; }

run "$work/clean.jsonc"
[ "$RC" -eq 0 ] && ok "C1 clean config exits 0" || bad "C1 rc=$RC"
case "$OUT" in *"preflight OK"*) ok "C1 says OK";; *) bad "C1 no OK :: $OUT";; esac
case "$OUT" in *"::warning"*) bad "C1 warned on a clean config";; *) ok "C1 no warning on a clean config";; esac

run "$work/flag.jsonc"
[ "$RC" -eq 0 ] && ok "W1 a planted SEARCH_DEBUG is a warning, not a refusal (exit 0)" || bad "W1 rc=$RC"
case "$OUT" in *"::warning"*"SEARCH_DEBUG"*) ok "W1 warns and names the variable";; *) bad "W1 no warning :: $OUT";; esac
case "$OUT" in *"$PLANTED"*) bad "W1 LEAKED the planted value";; *) ok "W1 does not print the value";; esac

run "$work/both.jsonc"
case "$OUT" in *"SEARCH_DEBUG and SEARCH_DEBUG_UNTIL"*) ok "W2 names both variables";; *) bad "W2 :: $OUT";; esac
case "$OUT" in *"$PLANTED"*) bad "W2 LEAKED the planted value";; *) ok "W2 does not print the value";; esac

run "$work/broken.jsonc"
[ "$RC" -eq 0 ] && ok "U1 an unreadable config exits 0" || bad "U1 rc=$RC"
case "$OUT" in *"::warning"*"UNKNOWN"*) ok "U1 says the check did not run, not that it passed";; *) bad "U1 silent :: $OUT";; esac

OUT="$(node "$script" 2>&1)"; RC=$?
[ "$RC" -eq 2 ] && ok "X1 no argument exits 2" || bad "X1 rc=$RC"

if printf 'x %s y\n' "$PLANTED" | grep -q "$PLANTED"; then ok "N1 leak detector sees a seeded leak"; else bad "N1 detector blind"; fi

total=$((pass + fail)); echo "== assertions run: ${total} (floor 10), failures: ${fail} =="
[ "$total" -ge 10 ] || { echo "FLOOR BREACHED" >&2; exit 1; }
[ "$fail" -eq 0 ] || exit 1
echo "SEARCH DEBUG PREFLIGHT TESTS: COMPLETE"
