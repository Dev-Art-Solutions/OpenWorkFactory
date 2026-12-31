#!/usr/bin/env bash
# Smoke test of a durable Archon workflow, driven through the real `archon` CLI
# (vendor/archon/packages/cli/src/cli.ts) in an isolated temporary home.
#
#   before  bash node      writes an artifact             (shell execution)
#   ask     prompt node    Archon's deterministic test provider echoes the prompt
#   gate    wait approval  the run pauses durably          (pause)
#   after   bash node      reads $ask.output and the decision
#
# The run is answered and resumed by separate CLI processes (restart); completed
# nodes must not run again. No API key, no network: the provider is the upstream
# test-provider fixture, seeded by scripts/smoke/seed-test-provider.ts.
# Requires bun (pinned version) and an installed vendor/archon (scripts/bootstrap-archon.sh).
set -uo pipefail

repo_root="$(git rev-parse --show-toplevel)"
cli="$repo_root/vendor/archon/packages/cli/src/cli.ts"

native_path() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

tmp="$(native_path "$(mktemp -d)")"
trap 'rm -rf "$tmp"' EXIT
home="$tmp/home"
project="$tmp/project"
mkdir -p "$home" "$project/.archon/workflows"

pass=0
failed=0
check() {
  local name="$1"; shift
  if "$@"; then echo "PASS $name"; pass=$((pass + 1)); else echo "FAIL $name"; failed=$((failed + 1)); fi
}
contains() { grep -q -F -- "$2" <<< "$1"; }

# Isolate every home the CLI or a provider could read; nothing from the real user.
export ARCHON_HOME="$home" HOME="$home" USERPROFILE="$home"
export CODEX_HOME="$home/.codex" CLAUDE_CONFIG_DIR="$home/.claude" PI_CODING_AGENT_DIR="$home/.pi/agent"
export ARCHON_TELEMETRY_DISABLED=1 DATABASE_URL='' WORKFLOW_ID='' ARCHON_NODE_EXECUTION='' ARCHON_TRIGGER_HOST=''
unset ANTHROPIC_API_KEY OPENAI_API_KEY CLAUDE_CODE_OAUTH_TOKEN

archon() { bun "$cli" "$@" 2>&1; }

seed_out="$(bun "$repo_root/scripts/smoke/seed-test-provider.ts" "$home" 2>&1)"
check "test provider seeded into isolated home" contains "$seed_out" "seeded test-provider"

(
  cd "$project" &&
  git init -q &&
  git -c user.email=smoke@example.invalid -c user.name=smoke commit -q --allow-empty -m init
)
cat > "$project/.archon/workflows/smoke.yaml" <<'EOF'
name: smoke
description: OpenWorkFactory durable workflow smoke test
provider: test-provider
nodes:
  - id: before
    bash: printf 'before-ran' > "$ARTIFACTS_DIR/before.txt"; printf 'before-ok'
  - id: ask
    depends_on: [before]
    prompt: owf-smoke-echo
  - id: gate
    depends_on: [ask]
    wait:
      form: approval
      attention: "Approve the smoke run"
  - id: after
    depends_on: [gate]
    bash: printf 'after:%s:%s' "$ask.output" "$gate.output.decision"
EOF

added="$(cd "$project" && archon project add --path "$project" --name smoke)"
check "project registered" contains "$added" '"registered": true'

# 1. Start and follow until the run waits for an operator.
started="$(cd "$project" && archon workflow run --workflow smoke --project smoke --no-worktree)"
run_id="$(grep -oE 'Started workflow run [0-9a-f-]{36}' <<< "$started" | awk '{print $4}')"
check "run started" test -n "$run_id"
check "shell node ran before the pause" contains "$started" "before-ok"
check "provider node completed before the pause" contains "$started" "[ask] Completed"
check "run paused at the approval gate" contains "$started" "needs attention: Approve the smoke run"

status="$(cd "$project" && archon workflow get "$run_id" --json)"
check "stored status is paused" contains "$status" '"status": "paused"'

# 2. A separate process answers; another resumes (no waker runs in this home).
attention="$(cd "$project" && archon workflow attention "$run_id" --json)"
ref="$(grep -oE "\"ref\": \"$run_id:[0-9a-f-]+\"" <<< "$attention" | head -n1 | cut -d'"' -f4)"
check "attention ref found" test -n "$ref"
answered="$(cd "$project" && archon workflow answer --ref "$ref" --choose approve --text smoke)"
check "approval recorded" contains "$answered" "Answered $ref"
resumed="$(cd "$project" && archon workflow resume --run "$run_id")"
check "run resumed" contains "$resumed" "Resuming workflow run: $run_id"
waited="$(cd "$project" && timeout 120 bun "$cli" workflow wait "$run_id" 2>&1)"
check "run completed after resume" contains "$waited" "Run $run_id completed."

# 3. The transcript proves restart semantics and the values carried across it.
logs="$(cd "$project" && archon workflow logs "$run_id" --format text)"
check "completed shell node not re-run on resume" contains "$logs" "[before] Skipped (prior_success)"
check "completed provider node not re-run on resume" contains "$logs" "[ask] Skipped (prior_success)"
check "after node read provider echo and decision" contains "$logs" "after:'owf-smoke-echo':'approve'"
artifact="$home/workspaces/_local/project/artifacts/runs/$run_id/before.txt"
check "shell artifact written in isolated home" test "$(cat "$artifact" 2>/dev/null)" = "before-ran"

echo "smoke-durable-workflow tests: $pass passed, $failed failed"
if [ "$failed" -ne 0 ]; then
  printf '%s\n' "--- start" "$started" "--- logs" "$logs" | sed 's/^/    | /'
  exit 1
fi
