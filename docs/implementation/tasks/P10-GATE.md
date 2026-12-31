# P10-GATE — Verify phase 10

**Prerequisite:** `P10-05` has PASS evidence on this branch (no merge needed).  
**Next:** `P11-01`  
**Milestone:** `M10-02` — Content, data and custom workflows  
**Branch:** `owf/m10-02`  
**Milestone ends at:** `P10-GATE`  
**PR boundary:** YES — after this card passes, open/mark the milestone PR ready for review. Next milestone: `M11-01`.

## Verification

same scheduler runs engineering + research + writing concurrently, two model slots; research task delivers cited report without Git, editor feedback triggers repair; missing source fails evidence gate; content cannot invoke GitHub/deployment unless authorized; install valid custom workflow and reject unbounded loop/forbidden tool. All local examples run with fake inference; actual model smoke when authorized.

## Starting scope

versioned workflow definitions and role packs; factory-knowledge/evidence/adapters as applicable. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [06-roles](../reference/06-roles.md), [08-gates](../reference/08-gates.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P10-GATE.md`.
- On PASS, commit this card's code and evidence; advance `docs/implementation/NEXT.md` to the next ID/path and milestone. If this card fails, retain its ID and evidence. Never skip a required card or gate.
- Run relevant milestone-level checks and open or update the single milestone PR against main. Stop dependent work until the owner merges it.
