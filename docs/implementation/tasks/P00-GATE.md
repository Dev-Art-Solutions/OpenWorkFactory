# P00-GATE — Verify phase 00

**Prerequisite:** `P00-05b` has PASS evidence on this branch (no merge needed).  
**Next:** `P01-01a`  
**Milestone:** `M00-02` — Local profile, pack, CI and bootstrap gate  
**Branch:** `owf/m00-02`  
**Milestone ends at:** `P00-GATE`  
**PR boundary:** YES — after this card passes, open/mark the milestone PR ready for review. Next milestone: `M01-01`.

## Verification

clean clone can install frozen deps and run documented tests; all upstream copyright/license notices and pinned source provenance preserved; upstream lock contains real immutable SHAs; baseline behavior unchanged; no secret files tracked. If upstream tests fail, gate BLOCKED until documented disposition.

## Starting scope

upstreams.lock.json; scripts/; root README.md; vendor/archon/package.json; only named vendor files. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [02-upstreams](../reference/02-upstreams.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P00-GATE.md`.
- On PASS, commit this card's code and evidence; advance `docs/implementation/NEXT.md` to the next ID/path and milestone. If this card fails, retain its ID and evidence. Never skip a required card or gate.
- Run relevant milestone-level checks and open or update the single milestone PR against main. Stop dependent work until the owner merges it.
