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
out="$(bash "$owf" profile)"; check "archon words still reach the profile" has "$out" "OWF_PROFILE=local"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
