#!/usr/bin/env bash
# Focused tests for scripts/harness2-env.sh.
# Argument and pin checks always run and fetch nothing. The full build
# (uv downloads CPython into a temp dir) runs only when OWF_TEST_UV names a
# uv binary; otherwise it is reported as SKIP, never as PASS.
set -uo pipefail

repo_root="$(git rev-parse --show-toplevel)"
script="$repo_root/scripts/harness2-env.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

pass=0
failed=0

# expect <name> <expected-exit> <output-pattern> -- <args...>
expect() {
  local name="$1" want="$2" pattern="$3"; shift 4
  local out code
  out="$(bash "$script" "$@" 2>&1)"; code=$?
  if [ "$code" = "$want" ] && grep -q -E -- "$pattern" <<< "$out"; then
    echo "PASS $name (exit $code)"; pass=$((pass + 1))
  else
    echo "FAIL $name (exit $code, wanted $want, pattern '$pattern')"
    sed 's/^/    | /' <<< "$out"; failed=$((failed + 1))
  fi
}

expect "unknown option" 2 "unknown option" -- --bogus
expect "python must be 3.12" 2 "pinned to Python 3.12" -- --python 3.13
expect "home with spaces refused" 2 "must not contain spaces" -- --home "$tmp/a b"

sed 's/7b3fa0c8bff24010828b10a124ad66f3f9bb95ac/0000000000000000000000000000000000000000/' \
  "$repo_root/upstreams.lock.json" > "$tmp/lock.json"
expect "tampered pin refused" 1 "pin mismatch" -- --manifest "$tmp/lock.json" --home "$tmp/h"
expect "missing uv after pin check" 3 "uv not found" -- --uv "$tmp/no-uv" --home "$tmp/h"

if [ -n "${OWF_TEST_UV:-}" ]; then
  home="$(mktemp -d)"
  expect "isolated build + smoke import" 0 "smoke ok: python 3\.12\.[0-9]+ harness2 0\.1\.0 extras none, 10 seam modules" -- --uv "$OWF_TEST_UV" --home "$home"
  rm -rf "$home"
else
  echo "SKIP isolated build + smoke import (set OWF_TEST_UV to a uv binary)"
fi

echo "harness2-env: $pass passed, $failed failed"
[ "$failed" -eq 0 ]
