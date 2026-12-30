# P01-GATE — Verify phase 01

**Prerequisite:** `P01-05b` merged into main and recorded PASS  
**Next:** `P02-01a`  
**Branch:** `owf/p01-gate`

## Verification

simultaneous claim 100 times yields exactly one winner; expired lease cannot write; two different workspace IDs cannot read each other's task/artifact; process restart recovers persisted state; malformed events rejected; transaction failure leaves no partial state/outbox; stale version rejected. Run tests against SQLite and Postgres profiles if supported; otherwise PostgreSQL gate pending.

## Starting scope

docs/implementation/upstream-map.md (relevant row); vendor/archon/packages/factory-contracts/ (new); owning storage package mapped in P00-02. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [04-domain](../reference/04-domain.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P01-GATE.md`.
- Advance `docs/implementation/NEXT.md` only if PASS. Otherwise retain this ID, publish a draft PR for useful safe work when possible, and report the exact blocker. No manufactured results.
- Push the task branch and open a PR against main. Stop at this PR; wait for merge before starting the next dependent card.
