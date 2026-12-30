# P07-GATE — Verify phase 07

**Prerequisite:** `P07-08` merged into main and recorded PASS  
**Next:** `P08-01a`  
**Branch:** `owf/p07-gate`

## Verification

real fixture web app: PO asks one unresolved question -> developer builds -> reviewer finds intentional defect -> fixes -> reviewer passes -> QA finds end-to-end bug -> developer fixes -> repeat review and QA -> docs update -> final artifact manifest exact SHA. Backend fixture verifies integration tests. Deliberately fail required test/timeout/missing review; no ready PR. Designer finding routes fix. Record actual test evidence. No live external repository mutation required for this fixture.

## Starting scope

vendor/archon-software-factory/ (relevant workflow definition only); mapped workflows/isolation packages; factory-evidence and role modules. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [06-roles](../reference/06-roles.md), [08-gates](../reference/08-gates.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P07-GATE.md`.
- Advance `docs/implementation/NEXT.md` only if PASS. Otherwise retain this ID, publish a draft PR for useful safe work when possible, and report the exact blocker. No manufactured results.
- Push the task branch and open a PR against main. Stop at this PR; wait for merge before starting the next dependent card.
