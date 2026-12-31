# P08-GATE — Verify phase 08

**Prerequisite:** `P08-05` has PASS evidence on this branch (no merge needed).  
**Next:** `P09-01`  
**Milestone:** `M08-02` — PR feedback, merge and recovery  
**Branch:** `owf/m08-02`  
**Milestone ends at:** `P08-GATE`  
**PR boundary:** YES — after this card passes, open/mark the milestone PR ready for review. Next milestone: `M09-01`.

## Verification

mock GitHub plus temporary authorized sandbox repo integration: create one PR even with duplicate response; user change request returns to developer, review and QA rerun; old approval denied after head edit; pending/red CI blocks; approved SHA merges; conflict blocked; webhook replay ignored; no unauthorized merge. Explicitly protect test against bypass of main.

## Starting scope

mapped forge and GitHub adapter; factory-control and factory-evidence modules for approval. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [06-roles](../reference/06-roles.md), [07-security](../reference/07-security.md), [08-gates](../reference/08-gates.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P08-GATE.md`.
- On PASS, commit this card's code and evidence; advance `docs/implementation/NEXT.md` to the next ID/path and milestone. If this card fails, retain its ID and evidence. Never skip a required card or gate.
- Run relevant milestone-level checks and open or update the single milestone PR against main. Stop dependent work until the owner merges it.
