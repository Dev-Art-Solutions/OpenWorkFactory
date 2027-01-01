#!/usr/bin/env bash
# Pinned local install of OpenWorkFactory, from a clone of this repository.
#
#   1. git and the exact Bun version pinned in vendor/archon/package.json
#   2. scripts/verify-upstreams.sh   every vendored tree matches upstreams.lock.json
#   3. scripts/bootstrap-archon.sh   frozen-lockfile install; the lockfile may not change
#   4. --with-spec-kit only: the Spec Kit CLI at the commit pinned in
#      integrations/spec-kit/spec-kit.lock.json (uv tool install)
#   5. owf doctor                    what this machine can actually do
#
# Nothing else is downloaded or installed, and no account or API key is needed.
# The doctor uses OWF_HOME (default ~/.owf) and creates it if missing.
#
# Usage: scripts/install.sh [--with-spec-kit] [--skip-doctor]
# Exit: 0 installed, 1 a check failed, 2 usage, 3 a required tool is missing.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bun_bin="${BUN:-bun}"
with_spec_kit=0
doctor=1
for arg in "$@"; do
  case "$arg" in
    --with-spec-kit) with_spec_kit=1 ;;
    --skip-doctor) doctor=0 ;;
    *) echo "install: unknown option $arg (use --with-spec-kit, --skip-doctor)" >&2; exit 2 ;;
  esac
done

say() { printf '\n== install: %s\n' "$*"; }

say "tools"
if ! command -v git >/dev/null 2>&1; then echo "FAIL git not found" >&2; exit 3; fi
if ! command -v "$bun_bin" >/dev/null 2>&1; then
  echo "FAIL bun not found; install Bun $(sed -n 's/^ *"bun": *"\([^"]*\)".*/\1/p' "$repo_root/vendor/archon/package.json" | head -n1) from https://bun.sh" >&2
  exit 3
fi
pinned="$(sed -n 's/^ *"bun": *"\([^"]*\)".*/\1/p' "$repo_root/vendor/archon/package.json" | head -n1)"
actual="$("$bun_bin" --version)"
echo "git: $(git --version)"
echo "bun: $actual (pinned $pinned)"
if [ -z "$pinned" ] || [ "$actual" != "$pinned" ]; then
  echo "FAIL bun $actual does not match the pinned $pinned" >&2
  exit 1
fi

say "pinned sources"
bash "$repo_root/scripts/verify-upstreams.sh"

say "dependencies (frozen lockfile)"
bash "$repo_root/scripts/bootstrap-archon.sh"

if [ "$with_spec_kit" = 1 ]; then
  say "Spec Kit CLI (pinned commit)"
  lock="$repo_root/integrations/spec-kit/spec-kit.lock.json"
  cmd="$(sed -n 's/^ *"installCommand": *"\([^"]*\)".*/\1/p' "$lock" | head -n1)"
  case "$cmd" in
    "uv tool install "*@[0-9a-f]*) ;;
    *) echo "FAIL $lock installCommand is not a pinned uv tool install: $cmd" >&2; exit 1 ;;
  esac
  if ! command -v uv >/dev/null 2>&1; then
    echo "FAIL uv not found; install uv, or run without --with-spec-kit (discover and import still work)" >&2
    exit 3
  fi
  echo "$cmd"
  read -r -a argv <<< "$cmd"
  "${argv[@]}"
  bash "$repo_root/scripts/check-spec-kit.sh"
fi

if [ "$doctor" = 1 ]; then
  say "doctor"
  bash "$repo_root/scripts/owf" doctor
fi

echo
echo "install: done. Try the credential-free demo: bash scripts/owf-demo.sh"
