#!/usr/bin/env bash
# The factory commands through scripts/owf, as separate processes, on a scratch OWF
# home, with every proxy pointed at a closed port so any network use would fail.
# Needs an installed vendor/archon (scripts/bootstrap-archon.sh).
set -uo pipefail
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
owf="$repo_root/scripts/owf"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export OWF_HOME="$tmp/home"
export http_proxy=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9 NO_PROXY= no_proxy=
unset DATABASE_URL
pass=0 fail=0
check() { # name, command...
  local name="$1"; shift
  if "$@"; then pass=$((pass + 1)); echo "ok   $name"; else fail=$((fail + 1)); echo "FAIL $name"; fi
}
has() { case "$1" in *"$2"*) return 0 ;; *) return 1 ;; esac; }
run() { bash "$owf" "$@" 2>"$tmp/err"; }

out="$(run init --name acme)"; check "init creates the workspace" has "$out" "workspace acme"
check "workspace recorded in the OWF home" test -f "$OWF_HOME/owf-workspace.json"
check "database is in the OWF home" test -f "$OWF_HOME/archon.db"
out="$(run project create --name web)"; check "project create" has "$out" "project web (engineering) created"
out="$(run project create --name notes --kind content)"; check "content project" has "$out" "(content)"
out="$(run task create --project web --title 'Login form' --ready --json)"; check "task create" has "$out" '"status":"READY"'
id="$(printf '%s' "$out" | sed -n 's/.*"externalId":"\([^"]*\)".*/\1/p')"
check "task has a local id" has "$id" "LOCAL-"
out="$(run task list --project web)"; check "task list" has "$out" "Login form"
out="$(run task claim "$id" --owner me)"; check "claim" has "$out" "fence 1"
run task claim "$id" --owner you >/dev/null; code=$?
check "second claim refused (exit 1)" test "$code" -eq 1
check "refusal names the state" has "$(cat "$tmp/err")" "invalid_transition"
out="$(run task get "$id" --json)"; check "state survives between processes" has "$out" '"status":"CLAIMED"'
run task create --project web >/dev/null; code=$?
check "usage error exits 2" test "$code" -eq 2
cat > "$tmp/backlog.md" <<'MD'
## DOC-1: Install guide
status: ready

- [ ] covers Windows
MD
out="$(run import "$tmp/backlog.md" --project notes)"; check "markdown import" has "$out" "1 created"
out="$(run import "$tmp/backlog.md" --project notes)"; check "re-import does not duplicate" has "$out" "0 created, 0 updated, 1 unchanged"
out="$(run decision request "$id" --question 'Which PSP?' --option stripe=Stripe)"; check "decision asked on the claimed task" has "$out" "open"
out="$(run decision list --status open)"; check "decision listed in a new process" has "$out" "Which PSP?"
printf '# notes\n' > "$tmp/notes.md"
run task attach "$id" "$tmp/notes.md" >/dev/null
digest="$(run delivery manifest "$id" | sed -n 's/^digest //p')"
# A path inside a target string is not converted for Windows programs: pass a native one.
outdir="$tmp/out"; command -v cygpath >/dev/null 2>&1 && outdir="$(cygpath -m "$outdir")"
run delivery deliver "$id" --digest "$digest" --target "folder:$outdir" >/dev/null; code=$?
check "unapproved delivery refused (exit 1)" test "$code" -eq 1
run delivery approve "$id" --digest "$digest" --by owner >/dev/null
out="$(run delivery deliver "$id" --digest "$digest" --target "folder:$outdir")"; check "approved delivery to a folder" has "$out" "delivered $id to folder:"
check "delivered file on disk" test -f "$tmp/out/$id-${digest:0:12}/notes.md"
out="$(run speckit status --bin "$tmp/no-specify")"; code=$?
check "speckit status reports a missing CLI (exit 3)" test "$code" -eq 3
check "missing CLI names the pinned install" has "$out" "install: uv tool install specify-cli"
out="$(bash "$owf" profile)"; check "archon words still reach the profile" has "$out" "OWF_PROFILE=local"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
