#!/usr/bin/env bash
# Tests for scripts/upstream-update.sh and the per-entry baselineCommit of
# scripts/verify-upstreams.sh, on throwaway repositories. No network.
set -uo pipefail

repo_root="$(git rev-parse --show-toplevel)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

pass=0
failed=0
check() {
  local name="$1"; shift
  if "$@"; then echo "PASS $name"; pass=$((pass + 1)); else echo "FAIL $name"; failed=$((failed + 1)); fi
}
# expect <name> <expected-exit> <output-pattern> -- <command...>
expect() {
  local name="$1" want="$2" pattern="$3"; shift 4
  local out code
  out="$("$@" 2>&1)"; code=$?
  if [ "$code" = "$want" ] && grep -q -E -- "$pattern" <<< "$out"; then
    echo "PASS $name (exit $code)"; pass=$((pass + 1))
  else
    echo "FAIL $name (exit $code, wanted $want, pattern '$pattern')"
    sed 's/^/    | /' <<< "$out" | tail -30; failed=$((failed + 1))
  fi
}

g() { git -c user.name=t -c user.email=t@example.invalid -c core.autocrlf=false -c init.defaultBranch=main "$@"; }

# --- an upstream with three versions -------------------------------------
up="$tmp/up"
g init -q "$up"
printf 'MIT License\n\nCopyright (c) test\n' > "$up/LICENSE"
printf 'a1\n' > "$up/a.txt"
printf 'b1\n' > "$up/b.txt"
g -C "$up" add -A && g -C "$up" commit -q -m v1
v1="$(git -C "$up" rev-parse HEAD)"
printf 'b2\n' > "$up/b.txt"
g -C "$up" commit -q -am v2
v2="$(git -C "$up" rev-parse HEAD)"
printf 'a3\n' > "$up/a.txt"
g -C "$up" commit -q -am v3
v3="$(git -C "$up" rev-parse HEAD)"

# --- a factory repository that vendored v1 and changed it -----------------
owf="$tmp/owf"
g init -q "$owf"
git -C "$owf" config core.autocrlf false
git -C "$owf" config user.name t
git -C "$owf" config user.email t@example.invalid
mkdir -p "$owf/scripts"
cp "$repo_root/scripts/upstream-update.sh" "$owf/scripts/"
g -C "$owf" fetch -q "$up" "$v1"
g -C "$owf" read-tree --prefix=vendor/up/ -u "$v1^{tree}"
cat > "$owf/upstreams.lock.json" <<EOF
{
  "schemaVersion": 1,
  "upstreams": [
    {
      "id": "up",
      "repositoryUrl": "$up",
      "commitSha": "$v1",
      "treeSha": "$(git -C "$up" rev-parse "$v1^{tree}")",
      "license": "MIT",
      "integrationMode": "pinned-source-subtree",
      "localPath": "vendor/up"
    }
  ]
}
EOF
cp "$repo_root/scripts/verify-upstreams.sh" "$owf/scripts/"
g -C "$owf" add -A && g -C "$owf" commit -q -m "import up v1"
import="$(git -C "$owf" rev-parse HEAD)"
sed -i "s/^DEFAULT_BASELINE=\"[0-9a-f]*\"$/DEFAULT_BASELINE=\"$import\"/" "$owf/scripts/verify-upstreams.sh"
printf 'a1-owf\n' > "$owf/vendor/up/a.txt"
printf 'ours\n' > "$owf/vendor/up/owf.txt"
g -C "$owf" add -A && g -C "$owf" commit -q -m "owf changes to up"
main="$(git -C "$owf" rev-parse HEAD)"

upd() { (cd "$owf" && bash scripts/upstream-update.sh "$@"); }

expect "verify passes before the update" 0 "all upstreams verified" -- bash -c "cd '$owf' && bash scripts/verify-upstreams.sh"

# --- input checks -----------------------------------------------------------
expect "missing --commit" 2 "are required" -- upd --id up
expect "short sha refused" 2 "full 40-character" -- upd --id up --commit abc123
expect "unknown id" 1 "no upstream with id nope" -- upd --id nope --commit "$v2"
expect "same commit refused" 1 "already pinned" -- upd --id up --commit "$v1"
printf 'dirty\n' > "$owf/dirty.txt"
expect "dirty tree refused" 1 "not clean" -- upd --id up --commit "$v2"
rm -f "$owf/dirty.txt"

# --- a clean update ----------------------------------------------------------
expect "clean update to v2" 0 "ready for review" -- upd --id up --commit "$v2"
b="integration/upstream-up-${v2:0:12}"
check "branch created and checked out" test "$(git -C "$owf" branch --show-current)" = "$b"
check "commit 1 is the pristine v2 tree" test \
  "$(git -C "$owf" rev-parse "$b~1:vendor/up")" = "$(git -C "$up" rev-parse "$v2^{tree}")"
check "upstream change is there" test "$(cat "$owf/vendor/up/b.txt")" = "b2"
check "our edit is there" test "$(cat "$owf/vendor/up/a.txt")" = "a1-owf"
check "our new file is there" test "$(cat "$owf/vendor/up/owf.txt")" = "ours"
PY="$(command -v python3 >/dev/null 2>&1 && echo python3 || echo python)"
lock_field() { "$PY" -c "import json,sys;print(json.load(open(sys.argv[1]))['upstreams'][0].get(sys.argv[2],''))" "$owf/upstreams.lock.json" "$1"; }
check "manifest commitSha is v2" test "$(lock_field commitSha)" = "$v2"
check "manifest baselineCommit is commit 1" test "$(lock_field baselineCommit)" = "$(git -C "$owf" rev-parse "$b~1")"
check "main is unchanged" test "$(git -C "$owf" rev-parse main)" = "$main"
check "nothing left uncommitted" test -z "$(git -C "$owf" status --porcelain)"
expect "verify uses the manifest baseline" 0 "baseline from the manifest" -- bash -c "cd '$owf' && bash scripts/verify-upstreams.sh"
expect "verify with the old baseline forced fails" 1 "tree SHA mismatch" -- bash -c "cd '$owf' && bash scripts/verify-upstreams.sh --baseline $import"
expect "existing branch refused" 1 "already exists" -- bash -c "cd '$owf' && git switch -q main && bash scripts/upstream-update.sh --id up --commit $v2"

# --- a conflicting update ------------------------------------------------------
g -C "$owf" switch -q main
expect "conflicting update to v3 stops" 3 "CONFLICT" -- upd --id up --commit "$v3"
out="$(git -C "$owf" diff --name-only --diff-filter=U)"
check "the conflict names a.txt" grep -q "vendor/up/a.txt" <<< "$out"
check "branch head is the pristine commit" test \
  "$(git -C "$owf" rev-parse HEAD:vendor/up)" = "$(git -C "$up" rev-parse "$v3^{tree}")"
check "main is still unchanged" test "$(git -C "$owf" rev-parse main)" = "$main"

echo "upstream-update tests: $pass passed, $failed failed"
[ "$failed" -eq 0 ]
