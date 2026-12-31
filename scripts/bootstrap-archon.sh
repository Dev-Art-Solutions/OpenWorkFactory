#!/usr/bin/env bash
# Reproducibly install the pinned Archon dependencies in vendor/archon.
#
# * Requires the Bun version pinned in vendor/archon/package.json "engines.bun".
# * Runs `bun install --frozen-lockfile`, so a lockfile that would change fails.
# * Verifies afterwards that vendor/archon/bun.lock is byte-identical and still
#   matches the committed version.
# * HUSKY=0 stops Archon's `prepare: husky` script from rewriting this
#   repository's git hooks configuration.
#
# Usage: scripts/bootstrap-archon.sh
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
archon="$repo_root/vendor/archon"
lock="$archon/bun.lock"

if ! command -v bun >/dev/null 2>&1; then
  echo "FAIL bun not found on PATH" >&2
  exit 1
fi

pinned="$(sed -n 's/^ *"bun": *"\([^"]*\)".*/\1/p' "$archon/package.json" | head -n1)"
actual="$(bun --version)"
echo "os:     $(uname -srm)"
echo "bun:    $actual (pinned $pinned)"
if [ -z "$pinned" ] || [ "$actual" != "$pinned" ]; then
  echo "FAIL bun $actual does not match engines.bun $pinned" >&2
  exit 1
fi

hash_file() { git hash-object "$1"; }
before="$(hash_file "$lock")"
echo "lock:   $before (before)"

(cd "$archon" && HUSKY=0 bun install --frozen-lockfile)

after="$(hash_file "$lock")"
echo "lock:   $after (after)"
if [ "$before" != "$after" ]; then
  echo "FAIL bun.lock changed during install" >&2
  exit 1
fi
if ! git -C "$repo_root" diff --quiet -- vendor/archon/bun.lock; then
  echo "FAIL bun.lock differs from the committed version" >&2
  exit 1
fi
echo "bootstrap-archon: dependencies installed, lockfile unchanged"
