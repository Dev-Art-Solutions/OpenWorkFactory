#!/usr/bin/env bash
# M02 gate: standalone local operation, end to end, through scripts/owf, every
# step its own process (so every step is a restart), with no network and no
# Atelier or GitHub credentials.
#
#   two projects (one Git repository without a remote, one non-code), local task
#   import, a question asked and answered, artifacts attached, a delivery approved
#   by digest and delivered (a local branch and a folder), state read back by new
#   processes, and a Spec Kit feature round trip that never overwrites.
#
# Needs an installed vendor/archon (scripts/bootstrap-archon.sh) and git.
set -uo pipefail
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
owf="$repo_root/scripts/owf"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
# Paths handed to a Windows program inside an argument (folder:<dir>) are not
# converted by MSYS: use native ones there.
native() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

export OWF_HOME="$tmp/home"
# No network: every proxy points at a closed port, and no credentials are present.
export http_proxy=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9 ALL_PROXY=http://127.0.0.1:9 NO_PROXY= no_proxy=
unset DATABASE_URL GITHUB_TOKEN GH_TOKEN GITHUB_PAT ATELIER_TOKEN ATELIER_URL ANTHROPIC_API_KEY OPENAI_API_KEY 2>/dev/null || true
export GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0

pass=0 fail=0
check() { # name, command...
  local name="$1"; shift
  if "$@"; then pass=$((pass + 1)); echo "ok   $name"; else fail=$((fail + 1)); echo "FAIL $name"; fi
}
has() { case "$1" in *"$2"*) return 0 ;; *) return 1 ;; esac; }
run() { bash "$owf" "$@" 2>"$tmp/err"; }
# The first "<name>":"<value>" in a JSON line (the top-level field comes first).
json_field() { grep -o "\"$1\":\"[^\"]*\"" | head -n1 | sed 's/.*:"\(.*\)"/\1/'; }

# --- a Git project without a remote, and a non-code project -----------------
code_repo="$tmp/code"
mkdir -p "$code_repo"
git -C "$code_repo" init -q
git -C "$code_repo" config core.autocrlf false
printf 'hello\n' > "$code_repo/greeting.txt"
git -C "$code_repo" add greeting.txt
git -C "$code_repo" -c user.name=Gate -c user.email=gate@example.invalid commit -q -m init
check "code repository has no Git remote" test -z "$(git -C "$code_repo" remote)"
head_before="$(git -C "$code_repo" rev-parse HEAD)"

out="$(run init --name gate)"; check "init" has "$out" "workspace gate"
out="$(run project create --name app --kind code --source-ref "git:$(native "$code_repo")")"; check "code project" has "$out" "(engineering)"
out="$(run project create --name handbook --kind content)"; check "non-code project" has "$out" "(content)"

# --- local task import ------------------------------------------------------
cat > "$tmp/app.yaml" <<'YAML'
tasks:
  - id: APP-1
    title: Greet the whole world
    status: ready
    criteria: [greeting.txt says hello world]
  - id: APP-2
    title: Translate the greeting
    depends_on: [APP-1]
YAML
cat > "$tmp/handbook.md" <<'MD'
## HB-1: Write the onboarding page
status: ready

- [ ] explains the first day
MD
out="$(run import "$tmp/app.yaml" --project app)"; check "import YAML into the code project" has "$out" "2 created"
out="$(run import "$tmp/handbook.md" --project handbook)"; check "import Markdown into the content project" has "$out" "1 created"
out="$(run import "$tmp/app.yaml" --project app)"; check "re-import duplicates nothing" has "$out" "0 created, 0 updated, 2 unchanged"

# --- question asked and answered -------------------------------------------
out="$(run task claim APP-1 --owner dev)"; check "claim APP-1" has "$out" "fence 1"
out="$(run task claim HB-1 --owner writer)"; check "claim HB-1" has "$out" "fence 1"
out="$(run decision request APP-1 --question 'Exclamation mark?' --option yes=Yes --option no=No --json)"
decision="$(printf '%s' "$out" | json_field id)"
check "question asked" test -n "$decision"
out="$(run decision list --status open)"; check "open question listed by a new process" has "$out" "Exclamation mark?"
out="$(run decision answer "$decision" --answer no --version 1 --by owner)"; check "question answered" has "$out" "answered"
out="$(run decision list --status answered)"; check "answer persisted" has "$out" "=> no"

# --- artifacts, approval by digest, delivery --------------------------------
cat > "$tmp/greet.patch" <<'PATCH'
diff --git a/greeting.txt b/greeting.txt
--- a/greeting.txt
+++ b/greeting.txt
@@ -1 +1 @@
-hello
+hello world
PATCH
printf '# Onboarding\n\nDay one: meet the team.\n' > "$tmp/onboarding.md"
out="$(run task attach APP-1 "$tmp/greet.patch")"; check "patch attached to APP-1" has "$out" "attached greet.patch"
out="$(run task attach HB-1 "$tmp/onboarding.md")"; check "page attached to HB-1" has "$out" "attached onboarding.md"

app_digest="$(run delivery manifest APP-1 | sed -n 's/^digest //p')"
hb_digest="$(run delivery manifest HB-1 | sed -n 's/^digest //p')"
check "delivery digests computed" test "${#app_digest}" -eq 64 -a "${#hb_digest}" -eq 64
run delivery deliver APP-1 --digest "$app_digest" --target "branch:$(native "$code_repo")#owf/app-1" >/dev/null; code=$?
check "unapproved delivery refused" test "$code" -eq 1
check "refusal says why" has "$(cat "$tmp/err")" "policy_denied"
run delivery approve APP-1 --digest "$app_digest" --by owner >/dev/null
run delivery approve HB-1 --digest "$hb_digest" --by owner >/dev/null
# The approval was written by an earlier process: delivering now relies on it surviving the restart.
out="$(run delivery deliver APP-1 --digest "$app_digest" --target "branch:$(native "$code_repo")#owf/app-1")"
check "code delivered to a local branch" has "$out" "branch:owf/app-1@"
check "branch holds the change" test "$(git -C "$code_repo" show owf/app-1:greeting.txt)" = "hello world"
check "HEAD and working tree untouched" test "$(git -C "$code_repo" rev-parse HEAD)" = "$head_before" -a "$(cat "$code_repo/greeting.txt")" = "hello"
check "still no remote, nothing pushed" test -z "$(git -C "$code_repo" remote)"
outdir="$(native "$tmp/out")"
out="$(run delivery deliver HB-1 --digest "$hb_digest" --target "folder:$outdir")"; check "content delivered to a folder" has "$out" "delivered HB-1 to folder:"
check "delivered page on disk" test -f "$tmp/out/HB-1-${hb_digest:0:12}/onboarding.md"
printf '# Onboarding v2\n' > "$tmp/onboarding.md"
run task attach HB-1 "$tmp/onboarding.md" >/dev/null
run delivery deliver HB-1 --digest "$hb_digest" --target "folder:$outdir" >/dev/null; code=$?
check "changed content needs a new approval" test "$code" -eq 1
check "stale approval named" has "$(cat "$tmp/err")" "stale_approval"
out="$(run notifications)"; check "owner notified of both deliveries" test "$(printf '%s\n' "$out" | grep -c Delivered)" -eq 2

# --- restart preserves tasks and approvals ---------------------------------
out="$(run task list --project app)"; check "tasks survive restarts" has "$out" "APP-2"
out="$(run task get APP-1 --json)"; check "claimed state survives" has "$out" '"status":"CLAIMED"'
out="$(run delivery list APP-1)"; check "delivery record survives" has "$out" "branch:owf/app-1@"

# --- Spec Kit round trip, never overwriting --------------------------------
mkdir -p "$code_repo/.specify/memory"
printf '# Our constitution\n' > "$code_repo/.specify/memory/constitution.md"
wt="$(native "$code_repo")"
out="$(run speckit init --worktree "$wt" --feature specs/001-greeting --title Greeting --summary 'Greet people')"
check "speckit init creates the spec" has "$out" "created specs/001-greeting/spec.md"
check "speckit init keeps the constitution" has "$out" "kept .specify/memory/constitution.md"
check "constitution unchanged" test "$(cat "$code_repo/.specify/memory/constitution.md")" = "# Our constitution"
sed -i 's/\*\*Status\*\*: Draft/**Status**: Approved/' "$code_repo/specs/001-greeting/spec.md"
printf '## Phase 1\n\n- [ ] T001 Greeting model\n- [ ] T002 Greeting API\n' > "$code_repo/specs/001-greeting/tasks.md"
out="$(run speckit init --worktree "$wt" --feature specs/001-greeting --title Other --summary other)"
check "second init overwrites nothing" test "$(printf '%s\n' "$out" | grep -c '^kept ')" -eq 3
check "approved spec kept" has "$(cat "$code_repo/specs/001-greeting/spec.md")" "**Status**: Approved"
out="$(run speckit import --worktree "$wt" --feature specs/001-greeting --project app)"; check "speckit import" has "$out" "2 created"
out="$(run speckit import --worktree "$wt" --feature specs/001-greeting --project app)"; check "speckit re-import duplicates nothing" has "$out" "0 created, 0 updated, 2 unchanged"
rev="$(run speckit discover --worktree "$wt" --feature specs/001-greeting | sed -n 's/^revision //p')"
out="$(run speckit check T001 --worktree "$wt" --feature specs/001-greeting --revision "$rev")"; check "speckit checkbox written" has "$out" "checked T001"
check "only that box changed" test "$(grep -c '\[x\]' "$code_repo/specs/001-greeting/tasks.md")" -eq 1
run speckit check T002 --worktree "$wt" --feature specs/001-greeting --revision "$rev" >/dev/null; code=$?
check "stale revision refused" test "$code" -eq 1
check "conflict named" has "$(cat "$tmp/err")" "version_conflict"
run speckit status --bin "$tmp/no-specify" >/dev/null; code=$?
check "missing Spec Kit CLI reported, not needed" test "$code" -eq 3

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
