# OpenWorkFactory — coding agent instructions

## Start now (required)

1. Run `git status --short` and `git branch --show-current`. Preserve user changes. If clean, fetch origin and switch to current main with fast-forward only (`git switch main && git pull --ff-only origin main`). Never reset or discard unrelated work.
2. Read **only** `docs/implementation/NEXT.md`, then the one task card it names. If the owner explicitly requests a task/PR, use that task instead and verify prerequisites from main. Do not read the master plan or the entire task index.
3. Create or resume the card's task branch from updated main. Start implementation/test immediately using the card's starting scope. If resuming an existing PR, use its existing branch, not a new one.

## Context and time budget

- Default startup reading: this file, NEXT.md, one task card, and only the few source files/manifests needed for the first edit. Read applicable nested AGENTS.md if you must edit that subtree. Never recursively ingest vendor/, the full repository, all docs, git history or all tasks. Never load the archived architecture wholesale. Use scoped `rg`/file listing and line ranges; retrieve a single reference subsection only when blocked on a contract.
- Target first concrete code/test/config edit within 5 minutes (or 5–8 targeted file reads). For verification-only cards, run the first check within that time. If blocked, record exactly why; do not loop through more unrelated reading. Necessary focused implementation reads are allowed.
- One card per PR by default. Aim for 15–45 minutes of productive work, not a hard correctness deadline. If a card is too large, produce a coherent tested slice in a draft PR, keep the current pointer and document remaining work. Do not spend the entire session planning. No extra tasks.md or architecture report unless the selected card specifically requests it.
- No broad scans, dependency upgrades, repo-wide formatting or unrelated refactors. Full phase suites run only on gate cards or when explicitly required; otherwise run targeted tests. Do not change upstream pins/notices without a dedicated task.

## Implement → test → PR

1. Implement only current acceptance scope. Prefer a failing focused test first where practical. Reuse existing Archon seams; do not rewrite the engine. No fake production success, invented APIs, skipped required tests, or fabricated evidence.
2. Run focused tests/lint/type checks relevant to changed package. Record actual commands, exit codes, results and limitations in `docs/implementation/evidence/<ID>.md` (see template). Incomplete or untested work stays BLOCKED/NOT RUN and a draft PR; do not claim PASS.
3. For PASS, update NEXT.md to the card's declared next ID/path in the same commit; otherwise leave pointer unchanged. Commit with task ID; push your branch and create PR targeting main, e.g. `gh pr create --base main --head <branch> --title "<ID>: <title>"`. Check PR URL. If GitHub auth/push is unavailable, report exact error and branch/commit; never claim PR exists.
4. Return PR URL, completed task, tests, and blockers. Stop this session after opening the PR. Owner/independent reviewer reviews it. On review feedback, fix the same branch, rerun relevant tests, update evidence and reply with PR URL. No self-review approval or auto-merge.
5. After owner merges, next session starts again from current main and reads the new pointer; do not start dependent work before merge. If main moved, reconcile without force push. Never push directly to main, merge, or deploy unless the owner explicitly authorizes that specific operation.

## Safety and integration rules

Keep scope, tenant isolation, secrets, human approvals and required gates intact. No production mutations, arbitrary tool enablement, untrusted host scripts, or paid fallback without permission. External adapters use contract fixtures and clearly label live verification pending. Preserve pinned upstream provenance. Report real blockers; do not invent facts.
