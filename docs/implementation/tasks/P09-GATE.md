# P09-GATE — Verify phase 09

**Prerequisite:** `P09-04` merged into main and recorded PASS  
**Next:** `P10-01`  
**Branch:** `owf/p09-gate`

## Verification

staging mock/fixture deploy one exact digest; retry after lost response does not duplicate; status pending not success; simulated health failure creates incident and blocks Done; successful verification marks Done and updates task; production denied without authorization; rollback tested against safe staging fixture only.

## Starting scope

factory-adapters deployment module; factory-control environment policy; evidence/QA. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [07-security](../reference/07-security.md), [08-gates](../reference/08-gates.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P09-GATE.md`.
- Advance `docs/implementation/NEXT.md` only if PASS. Otherwise retain this ID, publish a draft PR for useful safe work when possible, and report the exact blocker. No manufactured results.
- Push the task branch and open a PR against main. Stop at this PR; wait for merge before starting the next dependent card.
