# P05-GATE — Verify phase 05

**Prerequisite:** `P05-06` has PASS evidence on this branch (no merge needed).  
**Next:** `P06-01`  
**Milestone:** `M05-02` — Atelier knowledge, decisions and certification  
**Branch:** `owf/m05-02`  
**Milestone ends at:** `P05-GATE`  
**PR boundary:** YES — after this card passes, open/mark the milestone PR ready for review. Next milestone: `M06-01`.

## Verification

task sourced from authorized workspace and correct project context, cross-workspace denied, PO question reaches correct task, answer resumes run, artifact ref and PR update visible; duplicate/out-of-order updates harmless; knowledge proposal not auto-approved; restart after network outage delivers outbox once. If Atelier claims unsupported, report exact limitation and do not claim distributed atomicity.

## Starting scope

factory-adapters Atelier module; verified Atelier API/MCP schemas; shared contract suite. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [04-domain](../reference/04-domain.md), [05-execution](../reference/05-execution.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P05-GATE.md`.
- On PASS, commit this card's code and evidence; advance `docs/implementation/NEXT.md` to the next ID/path and milestone. If this card fails, retain its ID and evidence. Never skip a required card or gate.
- Run relevant milestone-level checks and open or update the single milestone PR against main. Stop dependent work until the owner merges it.
