# P03-GATE — Verify phase 03

**Prerequisite:** `P03-05` merged into main and recorded PASS  
**Next:** `P04-01`  
**Branch:** `owf/p03-gate`

## Verification

simulate 5 projects, 40 tasks, 2 inference slots mocked; ready tasks progress while PO wait/CI wait, no starvation; same task cannot start twice; dependencies block correctly; crash midstep, resume once; expired worker cannot update; cancel prevents further tools; user answers trigger correct task only; blocked project does not block others. Test load with 1k tasks and record timings, no invented target throughput.

## Starting scope

factory-control package; existing workflow execution/checkpoint and storage seams. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [05-execution](../reference/05-execution.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P03-GATE.md`.
- Advance `docs/implementation/NEXT.md` only if PASS. Otherwise retain this ID, publish a draft PR for useful safe work when possible, and report the exact blocker. No manufactured results.
- Push the task branch and open a PR against main. Stop at this PR; wait for merge before starting the next dependent card.
