#!/usr/bin/env bash
# Report whether the pinned Spec Kit CLI is installed, without installing,
# upgrading or fetching anything.
#
# Reads integrations/spec-kit/spec-kit.lock.json, runs `<specify> --version`
# (SPECIFY_BIN, else `specify` on PATH) and compares with the pinned version.
# Exit: 0 pinned version found, 3 missing, 4 wrong version, 2 bad lock file.
set -uo pipefail

repo_root="$(git rev-parse --show-toplevel)"
lock="${SPEC_KIT_LOCK:-$repo_root/integrations/spec-kit/spec-kit.lock.json}"
field() { sed -n "s/^ *\"$1\": *\"\([^\"]*\)\".*/\1/p" "$lock" | head -n1; }

[ -f "$lock" ] || { echo "FAIL lock file not found: $lock" >&2; exit 2; }
want="$(field version)"
install="$(field installCommand)"
exe="$(field executable)"
[ -n "$want" ] && [ -n "$install" ] && [ -n "$exe" ] || { echo "FAIL lock file lacks version/installCommand/executable" >&2; exit 2; }

bin="${SPECIFY_BIN:-}"
if [ -z "$bin" ]; then
  bin="$(command -v "$exe" 2>/dev/null || true)"
fi
if [ -z "$bin" ] || ! [ -e "$bin" ]; then
  echo "MISSING spec-kit: '$exe' not found (pinned $want)"
  echo "install: $install"
  exit 3
fi

out="$("$bin" --version 2>&1)"
have="$(printf '%s\n' "$out" | sed -n 's/^specify[^0-9]*\([0-9][0-9A-Za-z.+-]*\).*/\1/p' | head -n1)"
if [ "$have" != "$want" ]; then
  echo "WRONG spec-kit: $bin reports '${have:-$out}', pinned $want"
  echo "install: $install"
  exit 4
fi
echo "ok spec-kit $have ($bin)"
