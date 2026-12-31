# P01-GATE — Verify phase 01

**Prerequisite:** `P01-05b` has PASS evidence on this branch (no merge needed).  
**Next:** `P02-01a`  
**Milestone:** `M01-03` — Transitions, artifact storage and persistence gate  
**Branch:** `owf/m01-03`  
**Milestone ends at:** `P01-GATE`  
**PR boundary:** YES — after this card passes, open/mark the milestone PR ready for review. Next milestone: `M02-01`.

## Verification

simultaneous claim 100 times yields exactly one winner; expired lease cannot write; two different workspace IDs cannot read each other's task/artifact; process restart recovers persisted state; malformed events rejected; transaction failure leaves no partial state/outbox; stale version rejected. Run tests against SQLite and Postgres profiles if supported; otherwise PostgreSQL gate pending.

## Starting scope

docs/implementation/upstream-map.md (relevant row); vendor/archon/packages/factory-contracts/ (new); owning storage package mapped in P00-02. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [04-domain](../reference/04-domain.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P01-GATE.md`.
- On PASS, commit this card's code and evidence; advance `docs/implementation/NEXT.md` to the next ID/path and milestone. If this card fails, retain its ID and evidence. Never skip a required card or gate.
- Run relevant milestone-level checks and open or update the single milestone PR against main. Stop dependent work until the owner merges it.
