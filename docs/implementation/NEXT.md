# Next task

Task: P12-05
Card: [Supervised pilot](tasks/P12-05.md)
Milestone: M12 — Operations, security, pilot and release
Branch: main (owner order 2026-12-31: commit each card straight to main, no PR)
PR boundary: P12-GATE (owner order: commit to main, no PR)
Status: READY (P12-04b PASS: 5 projects/20 agents/2 slots measured, fairness 0.999-1.0, slot utilization 95-97%; PostgreSQL multi-process workers found a raw unique-violation crash on concurrent starts, now a retryable conflict; SQLite = one process, slot pool per process, documented). P12-05 needs an owner-designated sandbox repo/staging and owner approval before any live merge/deploy. Open: P09-02 BLOCKED on the Dev Art deployment connector contract (evidence/P09-02.md); resume it when the contract is available.

Read this card only. After PASS, advance to its declared next card and milestone. Continue within this milestone on the same branch without waiting for merge. At the PR boundary, publish one milestone PR and wait for owner merge. If interrupted or blocked, checkpoint the same branch; never skip the first unfinished card. Evidence: evidence/<ID>.md.
