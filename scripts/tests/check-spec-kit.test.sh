#!/usr/bin/env bash
# Focused tests for scripts/check-spec-kit.sh using stub `specify` executables.
set -uo pipefail

repo_root="$(git rev-parse --show-toplevel)"
script="$repo_root/scripts/check-spec-kit.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

stub() { mkdir -p "$tmp/$1"; printf '#!/bin/sh\necho "%s"\n' "$2" > "$tmp/$1/specify"; chmod +x "$tmp/$1/specify"; }
stub ok "specify 1.5.1"
stub old "specify 1.4.9"

pass=0; failed=0
expect() {
  local name="$1" want="$2" pattern="$3"; shift 3
  local out code
  out="$(env "$@" bash "$script" 2>&1)"; code=$?
  if [ "$code" = "$want" ] && grep -q -F -- "$pattern" <<< "$out"; then echo "PASS $name (exit $code)"; pass=$((pass + 1));
  else echo "FAIL $name (exit $code, wanted $want)"; sed 's/^/    | /' <<< "$out"; failed=$((failed + 1)); fi
}

expect "pinned version passes" 0 "ok spec-kit 1.5.1" SPECIFY_BIN="$tmp/ok/specify"
expect "wrong version reported" 4 "WRONG spec-kit" SPECIFY_BIN="$tmp/old/specify"
expect "missing CLI reported with install command" 3 "install: uv tool install specify-cli --from git+https://github.com/github/spec-kit.git@98cc4491171b7037b54a6fcfc83e829b958ad5e2" SPECIFY_BIN="$tmp/none/specify"
expect "PATH lookup finds the pinned CLI" 0 "ok spec-kit 1.5.1" PATH="$tmp/ok:$PATH"
printf '{}\n' > "$tmp/bad.json"
expect "lock without fields is refused" 2 "lacks version" SPEC_KIT_LOCK="$tmp/bad.json"

echo "check-spec-kit tests: $pass passed, $failed failed"
[ "$failed" -eq 0 ]
