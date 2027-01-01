#!/usr/bin/env bash
# Focused tests for scripts/owf (the OpenWorkFactory local profile).
# Profile defaults and overrides, refusal of Archon's own home, and a real
# `owf serve` that answers /api/health on loopback with state only in the OWF home.
# The serve case needs an installed vendor/archon and a built web UI
# (`bun run build:web` in vendor/archon); it is skipped, and says so, without one.
set -uo pipefail

repo_root="$(git rev-parse --show-toplevel)"
owf="$repo_root/scripts/owf"
native_path() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }
tmp="$(native_path "$(mktemp -d)")"
server_pid=""
stop_server() {
  [ -n "$server_pid" ] || return 0
  if [ -r "/proc/$server_pid/winpid" ]; then
    taskkill //T //F //PID "$(cat "/proc/$server_pid/winpid")" >/dev/null 2>&1 || true
  else
    pkill -TERM -P "$server_pid" 2>/dev/null || true
    kill "$server_pid" 2>/dev/null || true
  fi
  wait "$server_pid" 2>/dev/null || true
  server_pid=""
}
trap 'stop_server; rm -rf "$tmp"' EXIT

pass=0; failed=0; skipped=0
check() {
  local name="$1"; shift
  if "$@"; then echo "PASS $name"; pass=$((pass + 1)); else echo "FAIL $name"; failed=$((failed + 1)); fi
}
has() { grep -q -x -F -- "$2" <<< "$1"; }

user="$tmp/user"
mkdir -p "$user"
profile="$(env -u OWF_HOME -u OWF_HOST -u OWF_PORT HOME="$user" USERPROFILE="$user" bash "$owf" profile)"
check "flag set" has "$profile" "OWF=1"
check "local profile" has "$profile" "OWF_PROFILE=local"
check "home defaults to ~/.owf" has "$profile" "ARCHON_HOME=$user/.owf"
check "binds loopback by default" has "$profile" "HOST=127.0.0.1"
check "port defaults to 3190" has "$profile" "PORT=3190"
check "telemetry off by default" has "$profile" "ARCHON_TELEMETRY_DISABLED=1"

over="$(HOME="$user" USERPROFILE="$user" OWF_HOME="$tmp/elsewhere" OWF_PORT=4111 OWF_HOST=::1 bash "$owf" profile)"
check "OWF_HOME overrides home" has "$over" "ARCHON_HOME=$tmp/elsewhere"
check "OWF_PORT overrides port" has "$over" "PORT=4111"
check "OWF_HOST overrides host" has "$over" "HOST=::1"

refused="$(HOME="$user" USERPROFILE="$user" OWF_HOME="$user/.archon" bash "$owf" profile 2>&1)"; code=$?
check "Archon's own home is refused" test "$code" -eq 2
check "refusal says why" grep -q "Archon's own default home" <<< "$refused"

# Unsigned plugins: install and update are refused before Archon runs, nothing lands in the home.
for argv in "plugin add acme/tool" "plugin update acme/tool@v2" "archon plugin add acme/tool" "--cwd . plugin add acme/tool"; do
  # shellcheck disable=SC2086
  out="$(env -u OWF_ALLOW_UNSIGNED_PLUGINS HOME="$user" USERPROFILE="$user" OWF_HOME="$tmp/plugins-home" bash "$owf" $argv 2>&1)"; code=$?
  check "unsigned plugin refused: owf $argv" test "$code" -eq 3
  check "refusal names the reason: owf $argv" grep -q "checksum-checked, not signed" <<< "$out"
done
check "a refused install writes no home" test ! -e "$tmp/plugins-home"
if [ -d "$repo_root/vendor/archon/node_modules" ]; then
  # With the override, the command reaches Archon (which rejects the malformed id locally).
  out="$(HOME="$user" USERPROFILE="$user" OWF_HOME="$tmp/plugins-home" OWF_ALLOW_UNSIGNED_PLUGINS=1 bash "$owf" plugin add 'not a plugin id' 2>&1)"
  check "override passes the command to Archon" bash -c '! grep -q "not signed" <<< "$1"' _ "$out"
  out="$(HOME="$user" USERPROFILE="$user" OWF_HOME="$tmp/plugins-home" bash "$owf" plugin list 2>&1)"; code=$?
  check "plugin list is not gated" test "$code" -eq 0
else
  echo "SKIP plugin override reaches Archon (install vendor/archon)"
  skipped=$((skipped + 1))
fi

if [ ! -f "$repo_root/vendor/archon/packages/web/dist/index.html" ] || [ ! -d "$repo_root/vendor/archon/node_modules" ]; then
  echo "SKIP owf serve on loopback (install vendor/archon and run bun run build:web there)"
  skipped=$((skipped + 1))
else
  port=$(( 40000 + RANDOM % 20000 ))
  (cd "$tmp" && exec env HOME="$user" USERPROFILE="$user" OWF_PORT="$port" bash "$owf" serve) > "$tmp/serve.log" 2>&1 &
  server_pid=$!
  code=000
  for _ in $(seq 1 90); do
    code="$(curl -s -o "$tmp/health.json" -w '%{http_code}' "http://127.0.0.1:$port/api/health" || true)"
    [ "$code" = 200 ] && break
    sleep 1
  done
  check "owf serve answers /api/health on 127.0.0.1:$port" test "$code" = 200
  check "health reports status ok" grep -q '"status":"ok"' "$tmp/health.json"
  check "state written to the OWF home" test -f "$user/.owf/archon.db"
  check "Archon's own home untouched" test ! -e "$user/.archon"
  stop_server
  if [ "$code" != 200 ]; then sed 's/^/    | /' "$tmp/serve.log" | tail -20; fi
fi

echo "owf-profile tests: $pass passed, $failed failed, $skipped skipped"
[ "$failed" -eq 0 ]
