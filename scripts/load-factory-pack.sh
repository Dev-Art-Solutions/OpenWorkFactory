#!/usr/bin/env bash
# Load the pinned Archon Software Factory workflow pack from its vendored folder
# (no `archon plugin add`, no network) and check it against its manifest.
#
# Runs `archon pack graph archon-software-factory --workflow-source <pack> --json`
# in an isolated temporary Archon home and project, then checks: workflow-pack
# kind, Archon version within `compatibility.archon`, every manifest entrypoint
# loaded as a stage, no discovery errors, no document problems.
#
# Usage: scripts/load-factory-pack.sh [PACK_DIR]   (default vendor/archon-software-factory)
# Requires bun and an installed vendor/archon (scripts/bootstrap-archon.sh).
set -uo pipefail

repo_root="$(git rev-parse --show-toplevel)"
pack="${1:-$repo_root/vendor/archon-software-factory}"
cli="$repo_root/vendor/archon/packages/cli/src/cli.ts"
native_path() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

tmp="$(native_path "$(mktemp -d)")"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/home" "$tmp/project"
(cd "$tmp/project" && git init -q && git -c user.email=pack@example.invalid -c user.name=pack commit -q --allow-empty -m init)

export ARCHON_HOME="$tmp/home" HOME="$tmp/home" USERPROFILE="$tmp/home"
export ARCHON_TELEMETRY_DISABLED=1 DATABASE_URL='' WORKFLOW_ID='' ARCHON_NODE_EXECUTION='' ARCHON_TRIGGER_HOST=''

archon_version="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$repo_root/vendor/archon/package.json" | head -n1)"
echo "pack:   $pack"
echo "archon: $archon_version"

if ! (cd "$tmp/project" && bun "$cli" pack graph archon-software-factory \
      --cwd "$tmp/project" --workflow-source "$pack" --json > "$tmp/graph.json" 2> "$tmp/graph.err"); then
  echo "FAIL archon pack graph exited nonzero"
  sed 's/^/    | /' "$tmp/graph.err" | tail -20
  exit 1
fi
bun "$repo_root/scripts/smoke/check-factory-pack.ts" "$tmp/graph.json" "$pack/archon-plugin.json" "$archon_version" || exit 1
for f in LICENSE; do
  [ -f "$pack/$f" ] || { echo "FAIL $f missing from $pack"; exit 1; }
done
echo "ok   license retained ($pack/LICENSE)"
echo "load-factory-pack: pack loaded"
