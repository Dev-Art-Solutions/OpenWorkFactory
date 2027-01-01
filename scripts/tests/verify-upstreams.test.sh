#!/usr/bin/env bash
# Focused tests for scripts/verify-upstreams.sh.
# Runs against the real imported baseline, then against tampered temporary
# manifests that must fail. Nothing is fetched.
set -uo pipefail

repo_root="$(git rev-parse --show-toplevel)"
script="$repo_root/scripts/verify-upstreams.sh"
manifest="$repo_root/upstreams.lock.json"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

pass=0
failed=0

# expect <name> <expected-exit: 0|nonzero> <output-pattern> -- <args...>
expect() {
  local name="$1" want="$2" pattern="$3"; shift 4
  local out code
  out="$(bash "$script" "$@" 2>&1)"; code=$?
  local ok=1
  if [ "$want" = "0" ] && [ "$code" -ne 0 ]; then ok=0; fi
  if [ "$want" = "nonzero" ] && [ "$code" -eq 0 ]; then ok=0; fi
  if [ -n "$pattern" ] && ! grep -q -E -- "$pattern" <<< "$out"; then ok=0; fi
  if [ "$ok" -eq 1 ]; then
    echo "PASS $name (exit $code)"
    pass=$((pass + 1))
  else
    echo "FAIL $name (exit $code, wanted $want, pattern '$pattern')"
    sed 's/^/    | /' <<< "$out"
    failed=$((failed + 1))
  fi
}

# Copy the real manifest, replacing one literal string.
tamper() {
  local out="$1" from="$2" to="$3"
  sed "s|$from|$to|" "$manifest" > "$out"
}

# The archon entry's pinned tree and baseline commit, read from the manifest so the
# test follows an upstream update.
archon_entry="$(awk '/"id": "archon"/ { f = 1 } f { print } f && /}/ { exit }' "$manifest")"
archon_tree="$(sed -n 's/.*"treeSha": "\([0-9a-f]*\)".*/\1/p' <<< "$archon_entry")"
archon_baseline="$(sed -n 's/.*"baselineCommit": "\([0-9a-f]*\)".*/\1/p' <<< "$archon_entry")"
[ -n "$archon_tree" ] && [ -n "$archon_baseline" ] || { echo "archon entry not found in $manifest" >&2; exit 1; }
wrong_tree="0000000000000000000000000000000000000000"

expect "imported baseline verifies" 0 "all upstreams verified" -- \
  --manifest "$manifest"

expect "baseline is pristine against itself" 0 "current tree is pristine" -- \
  --manifest "$manifest" --current "$archon_baseline" --strict-current

tamper "$tmp/wrong-sha.json" "$archon_tree" "$wrong_tree"
expect "wrong expected tree SHA fails" nonzero "tree SHA mismatch" -- \
  --manifest "$tmp/wrong-sha.json"

tamper "$tmp/missing-path.json" '"localPath": "vendor/archon"' '"localPath": "vendor/does-not-exist"'
expect "missing path fails" nonzero "not a tree at baseline" -- \
  --manifest "$tmp/missing-path.json"

tamper "$tmp/wrong-license.json" '"license": "Apache-2.0"' '"license": "MIT"'
expect "mismatched license fails" nonzero "does not look like MIT" -- \
  --manifest "$tmp/wrong-license.json"

expect "unknown baseline revision fails" nonzero "baseline revision not found" -- \
  --manifest "$manifest" --baseline "$wrong_tree"

expect "missing manifest fails" nonzero "manifest not found" -- \
  --manifest "$tmp/none.json"

echo "verify-upstreams tests: $pass passed, $failed failed"
[ "$failed" -eq 0 ]
