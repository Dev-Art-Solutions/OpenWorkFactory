# P06-GATE — Verify phase 06

**Prerequisite:** `P06-05` has PASS evidence on this branch (no merge needed).  
**Next:** `P07-01`  
**Milestone:** `M06-02` — PO refinement, epics and decision memory  
**Branch:** `owf/m06-02`  
**Milestone ends at:** `P06-GATE`  
**PR boundary:** YES — after this card passes, open/mark the milestone PR ready for review. Next milestone: `M07-01`.

## Verification

fixture epic 6 children/2 dependencies -> same children on retry; cyclic plan rejected; missing acceptance -> not Ready; existing approved answers reduce questions; different role context tests; task tries prompt injection -> no permission elevation; offline local context works; scope isolation. Demonstrate prioritized refinement with backlog watermarks.

## Starting scope

factory-control role/refinement modules; factory-knowledge package; role/knowledge contracts. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [05-execution](../reference/05-execution.md), [06-roles](../reference/06-roles.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P06-GATE.md`.
- On PASS, commit this card's code and evidence; advance `docs/implementation/NEXT.md` to the next ID/path and milestone. If this card fails, retain its ID and evidence. Never skip a required card or gate.
- Run relevant milestone-level checks and open or update the single milestone PR against main. Stop dependent work until the owner merges it.
