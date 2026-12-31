# P07-GATE — Verify phase 07

**Prerequisite:** `P07-08` has PASS evidence on this branch (no merge needed).  
**Next:** `P08-01a`  
**Milestone:** `M07-03` — Design, documentation and evidence gate  
**Branch:** `owf/m07-03`  
**Milestone ends at:** `P07-GATE`  
**PR boundary:** YES — after this card passes, open/mark the milestone PR ready for review. Next milestone: `M08-01`.

## Verification

real fixture web app: PO asks one unresolved question -> developer builds -> reviewer finds intentional defect -> fixes -> reviewer passes -> QA finds end-to-end bug -> developer fixes -> repeat review and QA -> docs update -> final artifact manifest exact SHA. Backend fixture verifies integration tests. Deliberately fail required test/timeout/missing review; no ready PR. Designer finding routes fix. Record actual test evidence. No live external repository mutation required for this fixture.

## Starting scope

vendor/archon-software-factory/ (relevant workflow definition only); mapped workflows/isolation packages; factory-evidence and role modules. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [06-roles](../reference/06-roles.md), [08-gates](../reference/08-gates.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P07-GATE.md`.
- On PASS, commit this card's code and evidence; advance `docs/implementation/NEXT.md` to the next ID/path and milestone. If this card fails, retain its ID and evidence. Never skip a required card or gate.
- Run relevant milestone-level checks and open or update the single milestone PR against main. Stop dependent work until the owner merges it.
