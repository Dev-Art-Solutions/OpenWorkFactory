# P03-GATE — Verify phase 03

**Prerequisite:** `P03-05` has PASS evidence on this branch (no merge needed).  
**Next:** `P04-01`  
**Milestone:** `M03-02` — Wait/resume, decisions and scheduler gate  
**Branch:** `owf/m03-02`  
**Milestone ends at:** `P03-GATE`  
**PR boundary:** YES — after this card passes, open/mark the milestone PR ready for review. Next milestone: `M04-01`.

## Verification

simulate 5 projects, 40 tasks, 2 inference slots mocked; ready tasks progress while PO wait/CI wait, no starvation; same task cannot start twice; dependencies block correctly; crash midstep, resume once; expired worker cannot update; cancel prevents further tools; user answers trigger correct task only; blocked project does not block others. Test load with 1k tasks and record timings, no invented target throughput.

## Starting scope

factory-control package; existing workflow execution/checkpoint and storage seams. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [05-execution](../reference/05-execution.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P03-GATE.md`.
- On PASS, commit this card's code and evidence; advance `docs/implementation/NEXT.md` to the next ID/path and milestone. If this card fails, retain its ID and evidence. Never skip a required card or gate.
- Run relevant milestone-level checks and open or update the single milestone PR against main. Stop dependent work until the owner merges it.
