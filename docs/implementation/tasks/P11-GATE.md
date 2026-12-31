# P11-GATE — Verify phase 11

**Prerequisite:** `P11-05` has PASS evidence on this branch (no merge needed).  
**Next:** `P12-01a`  
**Milestone:** `M11-02` — Harness learning, metrics and safety gate  
**Branch:** `owf/m11-02`  
**Milestone ends at:** `P11-GATE`  
**PR boundary:** YES — after this card passes, open/mark the milestone PR ready for review. Next milestone: `M12-01`.

## Verification

deterministic sample candidate improves defined metric and passes unchanged gates; worse candidate is rejected; attempts to edit permissions/gates denied; closed scope cannot read another project; no inference slots occupied while waiting; cancel cleans sandbox; restart preserves experiment state and prior harness; rollback restores prior version. Model-backed experiments explicitly distinguish observed vs hypothetical improvements. Do not claim Harness² improves production quality until measured.

## Starting scope

vendor/harness2/ (only named component); factory-harness sidecar; scheduler integration seam. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [09-harness](../reference/09-harness.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P11-GATE.md`.
- On PASS, commit this card's code and evidence; advance `docs/implementation/NEXT.md` to the next ID/path and milestone. If this card fails, retain its ID and evidence. Never skip a required card or gate.
- Run relevant milestone-level checks and open or update the single milestone PR against main. Stop dependent work until the owner merges it.
