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

# S-c: a config that does not parse prints fixed text, never the parser message (which quotes the text).
printf '{ "name": "postern", "vars": { "X": %s } }\n' "$PLANTED" > "$work/unquoted.jsonc"
run "$work/unquoted.jsonc"
[ "$RC" -eq 0 ] && ok "U4 a non-parsing config exits 0" || bad "U4 rc=$RC"
case "$OUT" in *"::warning"*"UNKNOWN"*) ok "U4 still says the check did not run";; *) bad "U4 :: $OUT";; esac
case "$OUT" in *"$PLANTED"*|*"PLANTED"*) bad "U4 printed the planted text";; *) ok "U4 prints fixed text only (no planted value)";; esac

# S-b: shapes the check did not look at are UNKNOWN, never OK.
printf '{ "name": "postern", "vars": ["SEARCH_DEBUG"] }\n' > "$work/varsarray.jsonc"
printf '[]\n' > "$work/toparray.jsonc"
printf '{ "name": "postern", "vars": null }\n' > "$work/varsnull.jsonc"
for f in varsarray:U2 toparray:U3 varsnull:U5; do
  run "$work/${f%%:*}.jsonc"
  case "$OUT" in *"::warning"*"UNKNOWN"*) ok "${f##*:} ${f%%:*} is the UNKNOWN warning";; *) bad "${f##*:} ${f%%:*} :: $OUT";; esac
  case "$OUT" in *"preflight OK"*) bad "${f##*:} ${f%%:*} printed OK";; *) ok "${f##*:} ${f%%:*} never prints OK";; esac
done
printf '{ "name": "postern" }\n' > "$work/novars.jsonc"
run "$work/novars.jsonc"
case "$OUT" in *"preflight OK"*) ok "U6 a config with no vars key is still OK";; *) bad "U6 :: $OUT";; esac

# S-d: a SEARCH_DEBUG name in the Worker secret list warns (names only).
printf '{ "success": true, "result": [ { "name": "POSTERN_API_TOKEN", "type": "secret_text" }, { "name": "SEARCH_DEBUG_UNTIL", "type": "secret_text" } ] }\n' > "$work/sec_flag.json"
printf '{ "success": true, "result": [ { "name": "POSTERN_API_TOKEN", "type": "secret_text" } ] }\n' > "$work/sec_clean.json"
printf '%s Total Upload\n' "$PLANTED" > "$work/sec_notjson.json"
run2() { OUT="$(node "$script" "$1" "$2" "$3" 2>&1)"; RC=$?; }
run2 "$work/clean.jsonc" "$work/sec_flag.json" 200
[ "$RC" -eq 0 ] && ok "K1 a secret-list hit is a warning (exit 0)" || bad "K1 rc=$RC"
case "$OUT" in *"::warning"*"SEARCH_DEBUG_UNTIL"*"secret"*) ok "K1 warns and names the secret";; *) bad "K1 :: $OUT";; esac
run2 "$work/clean.jsonc" "$work/sec_clean.json" 200
case "$OUT" in *"::warning"*) bad "K2 warned on a clean secret list :: $OUT";; *) ok "K2 a clean secret list is quiet";; esac
case "$OUT" in *"preflight OK"*) ok "K2 says OK";; *) bad "K2 :: $OUT";; esac
run2 "$work/clean.jsonc" "$work/sec_notjson.json" 200
case "$OUT" in *"::warning"*"UNKNOWN"*) ok "K3 an unreadable secret list is UNKNOWN";; *) bad "K3 :: $OUT";; esac
case "$OUT" in *"${PLANTED%%-*}"*|*"Total"*) bad "K3 printed the upstream body";; *) ok "K3 never prints the upstream body";; esac
run2 "$work/clean.jsonc" "$work/sec_clean.json" 500
case "$OUT" in *"::warning"*"UNKNOWN"*) ok "K4 a non-200 secret read is UNKNOWN";; *) bad "K4 :: $OUT";; esac
run2 "$work/clean.jsonc" "$work/sec_flag.json" 404
case "$OUT" in *"::warning"*) bad "K5 a 404 (no worker yet) warned :: $OUT";; *) ok "K5 a 404 is no secrets, quiet";; esac

OUT="$(node "$script" 2>&1)"; RC=$?
[ "$RC" -eq 2 ] && ok "X1 no argument exits 2" || bad "X1 rc=$RC"

# S-e: no doc or comment says SEARCH_DEBUG=1 alone arms the route. Every line in these files that
# names SEARCH_DEBUG=1 must also name SEARCH_DEBUG_UNTIL on the same line.
stale=""
for f in inbound/src/api.ts inbound/route-table.test.ts inbound/eval/README.md inbound/eval/debug950.mjs inbound/eval/fresh963.mjs clients/python/postern_client/client.py clients/python/postern_client/tests/test_worker_contract.py; do
  [ -f "$repo_root/$f" ] || { bad "E0 missing $f"; continue; }
  hits="$(grep -n 'SEARCH_DEBUG=1' "$repo_root/$f" | grep -v 'SEARCH_DEBUG_UNTIL' | cut -d: -f1 | tr '\n' ' ')"
  [ -z "$hits" ] || stale="$stale $f:$hits"
done
[ -z "$stale" ] && ok "E1 no file says SEARCH_DEBUG=1 alone arms the route" || bad "E1 stale text at:$stale"
# negative control: the stale-text shape is detected.
if printf 'off unless SEARCH_DEBUG=1\n' | grep 'SEARCH_DEBUG=1' | grep -vq 'SEARCH_DEBUG_UNTIL'; then ok "E2 negative control: the detector sees the stale shape"; else bad "E2 detector blind"; fi

if printf 'x %s y\n' "$PLANTED" | grep -q "$PLANTED"; then ok "N1 leak detector sees a seeded leak"; else bad "N1 detector blind"; fi

total=$((pass + fail)); echo "== assertions run: ${total} (floor 10), failures: ${fail} =="
[ "$total" -ge 10 ] || { echo "FLOOR BREACHED" >&2; exit 1; }
[ "$fail" -eq 0 ] || exit 1
echo "SEARCH DEBUG PREFLIGHT TESTS: COMPLETE"
