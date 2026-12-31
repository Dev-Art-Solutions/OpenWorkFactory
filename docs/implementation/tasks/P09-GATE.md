# P09-GATE — Verify phase 09

**Prerequisite:** `P09-04` has PASS evidence on this branch (no merge needed).  
**Next:** `P10-01`  
**Milestone:** `M09-01` — Deployment and post-deploy verification  
**Branch:** `owf/m09-01`  
**Milestone ends at:** `P09-GATE`  
**PR boundary:** YES — after this card passes, open/mark the milestone PR ready for review. Next milestone: `M10-01`.

## Verification

staging mock/fixture deploy one exact digest; retry after lost response does not duplicate; status pending not success; simulated health failure creates incident and blocks Done; successful verification marks Done and updates task; production denied without authorization; rollback tested against safe staging fixture only.

## Starting scope

factory-adapters deployment module; factory-control environment policy; evidence/QA. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [07-security](../reference/07-security.md), [08-gates](../reference/08-gates.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P09-GATE.md`.
- On PASS, commit this card's code and evidence; advance `docs/implementation/NEXT.md` to the next ID/path and milestone. If this card fails, retain its ID and evidence. Never skip a required card or gate.
- Run relevant milestone-level checks and open or update the single milestone PR against main. Stop dependent work until the owner merges it.
