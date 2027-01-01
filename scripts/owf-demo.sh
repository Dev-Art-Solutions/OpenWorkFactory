#!/usr/bin/env bash
# A credential-free OpenWorkFactory demo: no API key, no account, no network.
#
# Walks the local flow in a throwaway OWF home: workspace, project, a backlog
# with a dependency, the operations board, an approval bound to the exact
# artifact digest, delivery to a folder, and what happens when the artifact
# changes after approval (the approval goes stale and delivery is disabled).
# Ends with `owf doctor`.
#
# Usage: scripts/owf-demo.sh [--keep]
#   --keep   keep the demo home and print its path (default: removed at exit)
# The demo never uses $OWF_HOME or ~/.owf: it always makes its own home.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
keep=0
case "${1:-}" in
  --keep) keep=1 ;;
  "") ;;
  *) echo "usage: scripts/owf-demo.sh [--keep]" >&2; exit 2 ;;
esac

# No credentials and no shared database reach the demo.
unset DATABASE_URL GITHUB_TOKEN GH_TOKEN GITHUB_PAT ATELIER_TOKEN ATELIER_URL \
  ANTHROPIC_API_KEY OPENAI_API_KEY OWF_INFERHUB_URL 2>/dev/null || true

home="$(mktemp -d "${TMPDIR:-/tmp}/owf-demo.XXXXXX")"
if [ "$keep" = 0 ]; then trap 'rm -rf "$home"' EXIT; fi
# Bun on Windows reads a POSIX path such as /tmp/... against the current drive,
# so every path handed to the CLI is the native one.
if command -v cygpath >/dev/null 2>&1; then home="$(cygpath -m "$home")"; fi
export OWF_HOME="$home"
owf() { bash "$repo_root/scripts/owf" "$@" 2>/dev/null; }
step() { printf '\n== %s\n' "$*"; }

step "Workspace and project"
owf init --name demo
owf project create --name site --kind content

step "Import a backlog: DEMO-2 depends on DEMO-1"
cat > "$home/backlog.yaml" <<'YAML'
tasks:
  - id: DEMO-1
    title: Write the welcome page
    status: ready
    criteria: [the page greets new visitors]
  - id: DEMO-2
    title: Translate the welcome page
    status: ready
    depends_on: [DEMO-1]
YAML
owf import "$home/backlog.yaml" --project site
owf board

step "Work on DEMO-1 and attach the result"
owf task claim DEMO-1 --owner demo
printf '# Welcome\n\nHello, and welcome.\n' > "$home/welcome.md"
owf task attach DEMO-1 "$home/welcome.md"
owf board task DEMO-2

step "Evidence before approval: delivery is disabled"
owf board evidence DEMO-1 --width 100

step "Approve the exact digest, then deliver to a folder"
digest="$(owf delivery manifest DEMO-1 --json | sed -n 's/.*"digest": *"\([0-9a-f]*\)".*/\1/p' | head -n1)"
echo "manifest digest $digest"
owf delivery approve DEMO-1 --digest "$digest" --by owner
owf delivery deliver DEMO-1 --digest "$digest" --target "folder:$home/delivered"
ls "$home/delivered"

step "Change the page after approval: the approval goes stale"
printf '# Welcome\n\nHello, and welcome back.\n' > "$home/welcome.md"
owf task attach DEMO-1 "$home/welcome.md"
owf board evidence DEMO-1 --width 100
if owf delivery deliver DEMO-1 --digest "$digest" --target "folder:$home/delivered"; then
  echo "FAIL a stale approval delivered" >&2
  exit 1
fi
echo "delivery refused: the approved digest is no longer the artifact"

step "Doctor"
owf doctor || true

if [ "$keep" = 1 ]; then
  printf '\nDemo home kept at %s (OWF_HOME=%s scripts/owf board)\n' "$home" "$home"
fi
echo
echo "owf-demo: done"
