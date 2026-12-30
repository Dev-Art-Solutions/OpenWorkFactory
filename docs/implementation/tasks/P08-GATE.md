# P08-GATE — Verify phase 08

**Prerequisite:** `P08-05` merged into main and recorded PASS  
**Next:** `P09-01`  
**Branch:** `owf/p08-gate`

## Verification

mock GitHub plus temporary authorized sandbox repo integration: create one PR even with duplicate response; user change request returns to developer, review and QA rerun; old approval denied after head edit; pending/red CI blocks; approved SHA merges; conflict blocked; webhook replay ignored; no unauthorized merge. Explicitly protect test against bypass of main.

## Starting scope

mapped forge and GitHub adapter; factory-control and factory-evidence modules for approval. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [06-roles](../reference/06-roles.md), [07-security](../reference/07-security.md), [08-gates](../reference/08-gates.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P08-GATE.md`.
- Advance `docs/implementation/NEXT.md` only if PASS. Otherwise retain this ID, publish a draft PR for useful safe work when possible, and report the exact blocker. No manufactured results.
- Push the task branch and open a PR against main. Stop at this PR; wait for merge before starting the next dependent card.
