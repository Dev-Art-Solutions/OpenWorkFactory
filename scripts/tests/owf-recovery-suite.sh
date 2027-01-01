#!/usr/bin/env bash
# Crash/recovery suite (P12-04a): every failure class the factory must survive, run as one
# suite with a count per class. Deterministic (fake clocks, fake servers, injected faults,
# a real SIGKILL); no network, no accounts.
#
#   bash scripts/tests/owf-recovery-suite.sh
#
# Each row runs the tests that exercise the class at its real seam. A class fails when any of
# its tests fails or when its pattern matches no test (a renamed test must not pass silently).
set -uo pipefail

repo_root="$(git rev-parse --show-toplevel)"
packages="$repo_root/vendor/archon/packages"
BUN="${BUN:-bun}"

# class | package | test files (space-separated) | name pattern ('' = every test in the files)
SUITE=(
  "database outage at every statement|factory-control|src/crash-recovery.test.ts|database outage"
  "process killed mid-transaction, restart|factory-control|src/crash-recovery.test.ts|SIGKILL"
  "restart: state from a fresh connection|factory-control|src/waits.test.ts src/queue.test.ts src/atelier-restart.test.ts|restart"
  "provider 429 and Retry-After|factory-inference|src/openai-provider.test.ts src/gate.test.ts src/inferhub.test.ts src/inferhub-node.test.ts|429|Retry-After"
  "provider outage and cut streams|factory-inference|src/gate.test.ts|refused connection and a cut stream"
  "task source outage|factory-control|src/atelier-intake.test.ts src/atelier-status.test.ts src/atelier-writeback.test.ts|outage"
  "CI wait|factory-adapters|src/merge-queue.test.ts|pending checks wait"
  "CI wait holds no resources|factory-control|src/waits.test.ts src/p11-gate.test.ts|each wait kind parks|no inference slot is held while waiting"
  "lost forge answers|factory-adapters|src/pr-delivery.test.ts src/merge-queue.test.ts src/pr-feedback.test.ts src/forge-recovery.test.ts|lost|crash"
  "lost deploy and publish answers|factory-adapters|src/deployment-control.test.ts src/restricted-publish.test.ts|lost"
  "lost answers end to end (P08, P09 gates)|factory-control|src/p08-gate.test.ts src/p09-gate.test.ts|lost answer"
  "cancellation|factory-control|src/reconcile.test.ts src/harness-evaluation.test.ts src/atelier-writeback.test.ts src/p11-gate.test.ts|cancel"
  "cancellation of model and tool calls|factory-inference|src/openai-provider.test.ts src/inferhub.test.ts src/gate.test.ts|cancel"
)

failed_classes=0
printf '%-44s %6s %6s %6s\n' "class" "pass" "fail" "skip"
for row in "${SUITE[@]}"; do
  # The pattern is a regex and may itself contain '|'; it is everything after the third '|'.
  name="${row%%|*}"; rest="${row#*|}"
  pkg="${rest%%|*}"; rest="${rest#*|}"
  files="${rest%%|*}"; pattern="${rest#*|}"
  # shellcheck disable=SC2086
  out="$(cd "$packages/$pkg" && "$BUN" test --preload ../../scripts/test-preload.ts $files ${pattern:+-t "$pattern"} 2>&1)"
  code=$?
  p="$(grep -oE '^ *[0-9]+ pass' <<< "$out" | grep -oE '[0-9]+' || echo 0)"
  f="$(grep -oE '^ *[0-9]+ fail' <<< "$out" | grep -oE '[0-9]+' || echo 0)"
  s="$(grep -oE '^ *[0-9]+ skip' <<< "$out" | grep -oE '[0-9]+' || echo 0)"
  printf '%-44s %6s %6s %6s\n' "$name" "$p" "$f" "$s"
  if [ "$code" != 0 ] || [ "$f" != 0 ] || [ "$p" = 0 ]; then
    failed_classes=$((failed_classes + 1))
    grep -E '\(fail\)|error:' <<< "$out" | head -20 | sed 's/^/    | /'
  fi
done

echo "recovery suite: ${#SUITE[@]} classes, $failed_classes failed"
[ "$failed_classes" = 0 ]
