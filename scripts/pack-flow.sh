#!/usr/bin/env bash
# The factory pack's flow fixture, read from the real pack.
#   scripts/pack-flow.sh --write [pack]   regenerate the fixture
#   scripts/pack-flow.sh --check [pack] [fixture]   exit 1 when the fixture no longer matches the pack
# The flow is `archon pack graph --json` projected by scripts/smoke/pack-flow.ts; the
# engineering graph tests in factory-control validate OWF's mapping against it.
set -uo pipefail

repo_root="$(git rev-parse --show-toplevel)"
mode="${1:-}"
pack="${2:-$repo_root/vendor/archon-software-factory}"
fixture="${3:-$repo_root/vendor/archon/packages/factory-control/src/fixtures/software-factory.flow.json}"
cli="$repo_root/vendor/archon/packages/cli/src/cli.ts"
case "$mode" in --write|--check) ;; *) echo "usage: $0 --write|--check [pack] [fixture]"; exit 2;; esac

native_path() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }
tmp="$(native_path "$(mktemp -d)")"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/home" "$tmp/project"
(cd "$tmp/project" && git init -q && git -c user.email=pack@example.invalid -c user.name=pack commit -q --allow-empty -m init)
export ARCHON_HOME="$tmp/home" HOME="$tmp/home" USERPROFILE="$tmp/home"
export ARCHON_TELEMETRY_DISABLED=1 DATABASE_URL='' WORKFLOW_ID='' ARCHON_NODE_EXECUTION='' ARCHON_TRIGGER_HOST=''

if ! (cd "$tmp/project" && bun "$cli" pack graph archon-software-factory \
      --cwd "$tmp/project" --workflow-source "$pack" --json > "$tmp/graph.json" 2> "$tmp/graph.err"); then
  echo "FAIL archon pack graph exited nonzero"
  sed 's/^/    | /' "$tmp/graph.err" | tail -20
  exit 1
fi
bun "$repo_root/scripts/smoke/pack-flow.ts" "$tmp/graph.json" "$pack/.pack/pack.yaml" > "$tmp/flow.json" || exit 1

if [ "$mode" = --write ]; then
  mkdir -p "$(dirname "$fixture")"
  cp "$tmp/flow.json" "$fixture"
  echo "pack-flow: wrote $fixture"
  exit 0
fi
# Compared as data, so the formatter's layout of the committed file does not matter.
if bun -e '
  const [a, b] = process.argv.slice(1).map(p => JSON.parse(require("fs").readFileSync(p, "utf8")));
  process.exit(Bun.deepEquals(a, b, true) ? 0 : 1);
' "$tmp/flow.json" "$fixture"; then
  echo "pack-flow: fixture matches the pack"
else
  echo "FAIL pack-flow: $fixture does not match the pack; run scripts/pack-flow.sh --write and review the diff"
  exit 1
fi
