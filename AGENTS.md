# OpenWorkFactory — coding agent instructions

## Start now

1. Run `git status --short` and `git branch --show-current`. Preserve user changes. If already on an active milestone branch, resume its NEXT.md and any existing PR; never discard work. Otherwise fetch origin, switch to main and fast-forward only (`git switch main && git pull --ff-only origin main`).
2. Read **only** `docs/implementation/NEXT.md` and the single card it names. Use the milestone branch in NEXT.md. Check for an existing branch/PR for this milestone before creating one; reuse it if present. If an active branch's NEXT.md already points to a different milestone, the current milestone has reached its boundary: finish/publish or review its PR and wait for merge. Do not execute the next milestone on that branch. If the owner requests review fixes, resume that PR instead. No full roadmap read.
3. Start implementing/testing immediately. The milestone branch covers one entire phase (5–13 cards, including its gate). Read each next card only after the current one passes; do not pre-load every card or reference.

## Context and time budget

- Startup reading: AGENTS.md, NEXT.md, one card, and only the few relevant source files/manifests needed for the first edit. Read applicable nested AGENTS.md when editing that subtree. Never recursively ingest vendor/, the full repository, all docs, git history or all tasks. Never load the archived master architecture. Use scoped `rg`/file listing and line ranges; retrieve a single reference subsection only when blocked on a contract.
- Target first concrete code/test/config edit within 5 minutes (or 5–8 targeted file reads). For verification-only cards, run the first check within that time. If blocked, record why rather than reading unrelated files.
- Aim to complete as many cards as feasible in each session. Claude Code and other capable agents may finish an entire phase in one session; OpenCode or smaller-context agents can checkpoint after a few cards. When context/usage approaches limits or progress becomes unproductive, checkpoint the branch, push commits, and resume the **same branch** in a fresh session (possibly with another coding agent). Do not end a productive session merely because a fixed number of cards or minutes has elapsed. Do not lose work or start a new milestone just because a session ends. Optionally open one draft PR for the milestone; update it later, not one PR per card.
- No broad scans, dependency upgrades, repo-wide formatting or unrelated refactors. Full phase suites run only on gate cards or when explicitly required; otherwise run targeted tests. No extra tasks.md or architecture report unless requested by the current card.

## Implement → test → commit → next card

1. Implement only current card acceptance scope. Prefer a failing focused test first where practical. Reuse existing Archon seams; do not rewrite the engine. No fake production success, invented APIs, skipped required tests, or fabricated evidence.
2. Run focused tests/lint/type checks relevant to changed package. Record actual commands, exit codes, results and limitations in `docs/implementation/evidence/<ID>.md` (see template). Incomplete or untested work stays BLOCKED/NOT RUN.
3. On PASS, update NEXT.md to the declared next ID/path, milestone, branch and PR boundary (from the next card's metadata); on the final roadmap card set NEXT.md to DONE. Commit the card (task ID in commit message); do not open a separate PR. If the next card belongs to the same milestone, read it directly and continue using PASS evidence on this branch. No merge is required between cards.
4. If blocked or interrupted, keep the first incomplete card in NEXT.md, preserve useful changes/evidence and checkpoint/push the same branch. Report exact blocker; never advance a failed required check. If a PR already exists, update it; otherwise a draft is optional for the checkpoint.

## PR boundary

- At the milestone's final phase gate, run required phase acceptance and relevant combined checks. Open **one** PR against main for the complete phase, or mark its existing draft ready once every card passes. Include IDs, per-card evidence, combined tests and limitations. Use `gh pr create --base main --head <branch> --title "<Milestone ID>: <title>"` if no PR exists. Check PR URL. If push/auth is unavailable, report the exact error and branch/commit.
- Stop dependent implementation at this phase boundary. A large phase can span many sessions and commits; do not create extra PRs unless the owner explicitly requests a split. Send PR URL and summary to owner for review. Fix requested changes on the same PR branch, rerun affected tests, update evidence. Never self-approve, auto-merge, force push or deploy.
- After owner merges, start the next milestone from updated main. If NEXT.md says DONE, stop and report completion; no public release without owner authorization. Do not start the next milestone on an unmerged predecessor. Never push directly to main unless explicitly authorized for that specific operation.

## Safety and integration

Keep scope, tenant isolation, secrets, human approvals and required gates intact. No production mutations, arbitrary tool enablement, untrusted host scripts, or paid fallback without permission. External adapters use contract fixtures and clearly label live verification pending. Preserve pinned upstream provenance. Report real blockers; do not invent facts.
