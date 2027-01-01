#!/usr/bin/env bash
# Run Archon's own checks (type-check, lint, test, validate) one step at a time and
# record each exit code, so one failing step never hides the others.
#
# Upstream `bun run test` stops at the first failing shard and `bun run validate`
# at the first failing check; `bun --filter '*' --parallel test` SIGINTs every
# package once one fails. This script runs each lint check, each test shard,
# each workspace package and each validate check separately.
#
# Usage: scripts/archon-baseline.sh [--known FILE] [ARCHON_DIR] [LOG_DIR]
#   ARCHON_DIR defaults to vendor/archon of this repository.
#   LOG_DIR    defaults to a new temporary directory; one log per step.
#   --known    a file listing step names known to fail upstream (one per line,
#              `#` comments allowed). Known failures are still printed and
#              reported; only unknown failures make the exit code nonzero, and a
#              known step that now passes is reported so the list can shrink.
# Prints "<step> exit=<code> secs=<n>" per step and a summary; exits 1 if any
# failed (or, with --known, if any failure is not listed).
set -uo pipefail

known_file=""
if [ "${1:-}" = "--known" ]; then known_file="$2"; shift 2; fi
repo_root="$(git rev-parse --show-toplevel)"
archon="${1:-$repo_root/vendor/archon}"
logs="${2:-$(mktemp -d)}"
known=()
if [ -n "$known_file" ]; then
  [ -f "$known_file" ] || { echo "known-failures file not found: $known_file" >&2; exit 2; }
  while IFS= read -r line; do
    line="${line%%#*}"; line="$(printf '%s' "$line" | tr -d '\r' | sed 's/[[:space:]]*$//')"
    [ -n "$line" ] && known+=("$line")
  done < "$known_file"
fi
mkdir -p "$logs"
cd "$archon" || exit 2

# Prefer a real bun executable: an npm-installed `bun.cmd` shim makes Node refuse
# to pass arguments with cmd.exe metacharacters to child `bun` processes.
bun_exe="$(command -v bun)"
if [ -n "${BUN_EXE_DIR:-}" ]; then
  export PATH="$BUN_EXE_DIR:$PATH"
elif [ -x "$(dirname "$bun_exe")/node_modules/bun/bin/bun.exe" ]; then
  export PATH="$(dirname "$bun_exe")/node_modules/bun/bin:$PATH"
fi

echo "archon: $(pwd)"
echo "bun:    $(command -v bun) $(bun --version)"
echo "logs:   $logs"

failed=()
step() {
  local name="$1"; shift
  local log="$logs/$(printf '%s' "$name" | tr ' /:@' '____').log"
  local st code
  st=$(date +%s)
  "$@" > "$log" 2>&1
  code=$?
  echo "$name exit=$code secs=$(( $(date +%s) - st ))"
  [ "$code" -eq 0 ] || failed+=("$name")
}

step "type-check" bun run type-check

lint_ids="$(sed -n "s/^ *{ id: '\([a-z-]*\)'.*/\1/p; s/^ *id: '\([a-z-]*\)',/\1/p" scripts/lint.ts)"
for id in $lint_ids; do
  if [ "$id" = "biome" ]; then
    step "lint:biome" bun x biome lint --error-on-warnings .
  else
    step "lint:$id" bun run "scripts/$id.ts"
  fi
done

# The test shards this Archon version has, from its own usage line
# ("Usage: bun run test --plan <cli|core|...>"), so a shard upstream adds or drops
# is followed without editing this script.
shards="$(bun run scripts/repo-tests.ts --plan '?' 2>&1 | sed -n 's/.*--plan <\([a-z|-]*\)>.*/\1/p' | head -n1 | tr '|' ' ')"
[ -n "$shards" ] || { echo "could not read the test shards from scripts/repo-tests.ts" >&2; exit 2; }
has_shard() { case " $shards " in *" $1 "*) return 0 ;; esac; return 1; }

has_shard cli && step "test:cli" bun run test --plan cli
has_shard core && step "test:core" bun run test --plan core
for manifest in packages/*/package.json; do
  pkg="$(sed -n 's/^ *"name": *"\([^"]*\)".*/\1/p' "$manifest" | head -n1)"
  case "$pkg" in @archon/cli|@archon/core) continue ;; esac
  grep -q '"test"' "$manifest" || continue
  step "test:$pkg" bun --filter "$pkg" test
done
# The remaining shards; `packages` is covered package by package above.
for shard in $shards; do
  case "$shard" in cli|core|packages) continue ;; esac
  step "test:$shard" bun run test --plan "$shard"
done

validate_ids="$(sed -n "s/^ *id: '\([a-z-]*\)',/\1/p" scripts/validate.ts)"
for id in $validate_ids; do
  case "$id" in
    type-check|lint|package-tests|cli-tests|core-tests|script-tests|pack-tests) continue ;;
  esac
  step "validate:$id" bun run validate --only "$id"
done

echo "archon-baseline: ${#failed[@]} failed step(s)${failed:+: ${failed[*]}}"
if [ -z "$known_file" ]; then
  [ "${#failed[@]}" -eq 0 ]
  exit
fi
is_in() { local x="$1"; shift; local y; for y in "$@"; do [ "$x" = "$y" ] && return 0; done; return 1; }
unknown=(); fixed=()
for f in "${failed[@]}"; do is_in "$f" "${known[@]}" || unknown+=("$f"); done
for k in "${known[@]}"; do is_in "$k" "${failed[@]}" || fixed+=("$k"); done
for f in "${failed[@]}"; do is_in "$f" "${unknown[@]}" || echo "known upstream failure: $f"; done
for k in "${fixed[@]}"; do echo "known failure now passes (remove from list): $k"; done
for f in "${unknown[@]}"; do echo "NEW failure: $f"; done
[ "${#unknown[@]}" -eq 0 ]
