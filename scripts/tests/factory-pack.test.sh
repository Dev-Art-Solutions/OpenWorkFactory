#!/usr/bin/env bash
# Focused tests for scripts/load-factory-pack.sh: the vendored pack loads; a copy
# whose manifest names a missing entrypoint, or needs a newer Archon, fails.
set -uo pipefail

repo_root="$(git rev-parse --show-toplevel)"
script="$repo_root/scripts/load-factory-pack.sh"
pack="$repo_root/vendor/archon-software-factory"
native_path() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }
tmp="$(native_path "$(mktemp -d)")"
trap 'rm -rf "$tmp"' EXIT

pass=0; failed=0
expect() {
  local name="$1" want="$2" pattern="$3"; shift 3
  local out code ok=1
  out="$(bash "$script" "$@" 2>&1)"; code=$?
  if [ "$want" = 0 ] && [ "$code" -ne 0 ]; then ok=0; fi
  if [ "$want" = nonzero ] && [ "$code" -eq 0 ]; then ok=0; fi
  grep -q -F -- "$pattern" <<< "$out" || ok=0
  if [ "$ok" -eq 1 ]; then echo "PASS $name (exit $code)"; pass=$((pass + 1));
  else echo "FAIL $name (exit $code)"; sed 's/^/    | /' <<< "$out"; failed=$((failed + 1)); fi
}

expect "vendored pack loads with all entrypoints" 0 "load-factory-pack: pack loaded"

cp -r "$pack" "$tmp/missing-entry"
sed -i 's|"order": "order/order.yaml",|"order": "order/order.yaml",\n    "ghost": "ghost/ghost.yaml",|' "$tmp/missing-entry/archon-plugin.json"
expect "manifest entrypoint with no workflow fails" nonzero "missing: ghost" "$tmp/missing-entry"

cp -r "$pack" "$tmp/too-new"
sed -i 's|">=0.21.0"|">=9.0.0"|' "$tmp/too-new/archon-plugin.json"
expect "incompatible archon range fails" nonzero "FAIL archon" "$tmp/too-new"

echo "factory-pack tests: $pass passed, $failed failed"
[ "$failed" -eq 0 ]
