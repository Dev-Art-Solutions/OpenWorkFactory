# OpenWorkFactory — coding agent instructions

These instructions apply to OpenCode and other implementation agents working in this
repository. Follow the more specific upstream AGENTS.md files when editing their
directories, without weakening the repository-wide safety and review policy.

## 1. Read before editing

1. Read IMPLEMENTATION_PLAN.md completely, including phase acceptance criteria.
2. Read docs/implementation/progress.md if present, open PRs and existing changes.
3. Identify the first incomplete task ID with satisfied dependencies. Report your
   intended scope and branch; do not silently skip a phase.
4. Verify the upstream source imports exist and match upstreams.lock.json before
   implementation. If missing, stop Phase 00 and report the exact blocker.
5. Inspect actual upstream code, contracts, licenses, and tests. Do not invent paths,
   APIs, or capabilities; preserve upstream package boundaries.

## 2. Small, reviewable increments

- Use feature branches from the current main, named owf/pNN-short-scope.
- Work on one coherent group of plan tasks at a time. Avoid mixing unrelated
  architecture, refactoring, formatting, dependency upgrades, and features.
- Open a PR at the earliest reviewable checkpoint: after a coherent group of
  approximately 2–4 subtasks, at the end of each phase, or after about 60–90 minutes
  of implementation, whichever comes first. The time limit is guidance: do not
  present broken or incomplete changes as ready. Push a draft PR if needed and
  clearly list remaining work.
- A phase may need multiple PRs. Do not accumulate the entire implementation in a
  single branch or wait until the entire implementation plan is complete.
- Do not create a commit or PR just to satisfy the cadence if nothing substantive
  changed. Do not alter unrelated files to create artificial progress.
- When a PR is open, wait for the owner/independent reviewer before starting any
  dependent work. Independent tasks may continue on a separate branch from main
  if they do not depend on unmerged changes and do not create conflicting edits.
- Do not merge your own PR, self-approve, push to main, force-push, or deploy unless
  specifically authorized through the repository's review and deployment policies.
  A green CI run does not replace human approval.

## 3. Implementation and evidence

- Prefer existing Archon extension seams; add adapters and workflow packs rather
  than replacing stable upstream functionality.
- Implement complete behavior and real error handling. No TODO-only success paths,
  mock production adapters, skipped required tests, or fabricated test evidence.
- Write regression tests before or alongside the implementation; run relevant
  unit/integration tests, type checking, lint/build and required upstream tests.
- Record actual commands, exit codes, evidence, and exact tested commit.
- If a test fails or is unavailable, state FAIL/BLOCKED/NOT RUN and the cause.
  Never modify a required gate just to obtain a passing result.
- Keep secrets out of logs/commits. Use safe fixtures, sandboxed execution and
  scoped credentials. No live production mutations during development.
- Update docs/implementation/progress.md with task IDs, status, changes, evidence,
  known limitations and the next incomplete task. Do not mark a phase complete
  until all of its acceptance criteria are verified.

## 4. PR handoff and independent review

Every PR must contain:
- Plan phase and exact task IDs.
- What changed and why; architecture/contract/migration impact.
- Tests actually run (commands, results, tested SHA); CI status.
- Acceptance criteria and evidence; risks, blockers, known limitations.
- Explicit out-of-scope work and next eligible task ID.

Send the owner the PR URL and a concise summary for independent review. The owner
may send the PR to ChatGPT or another reviewer to inspect and fix it. Treat the
reviewer as independent: do not remove or bypass review requirements.

When review feedback arrives:
1. Fetch current PR head and comments; inspect the actual changes before editing.
2. Address actionable comments on the same PR branch; add regression tests.
3. Respond to each comment with the change or evidence-based explanation.
4. Re-run affected gates on the new head; update progress and PR summary.
5. Request re-review. Repeat until the owner accepts the exact current revision.
6. Only continue dependent implementation from the accepted/merged main revision.

If the reviewer has already pushed fixes, synchronize with the current branch and
preserve those changes. Do not overwrite or duplicate them.

## 5. Stop conditions

Stop the affected task and report the blocker when permissions, credentials, missing
upstream sources, unclear requirements, unsafe actions, or failed required checks
prevent safe progress. Continue only independent authorized tasks. Never represent
a blocked phase as complete.

## 6. First instruction to OpenCode

Read AGENTS.md and IMPLEMENTATION_PLAN.md. Start at Phase 00. Follow task IDs,
validate evidence, create small PRs at the cadence above, and report the PR link
for independent review. Do not implement the whole plan on a single branch.
