# P12-GATE — Verify phase 12

**Prerequisite:** `P12-06` merged into main and recorded PASS  
**Next:** End of initial roadmap; wait for owner release decision.  
**Branch:** `owf/p12-gate`

## Verification

fresh user can run local demo with no Atelier or hosted provider; complete engineering + research workflow on fixtures; survive restart; all required security gates pass; no P0/P1 outstanding; live adapters list verified vs pending; release artifact checks pass. Owner approves public release separately.

## Starting scope

mapped web/CLI; root docs/CI/config; focused test suites for affected capabilities. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [07-security](../reference/07-security.md), [08-gates](../reference/08-gates.md), [11-tests](../reference/11-tests.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P12-GATE.md`.
- Advance `docs/implementation/NEXT.md` only if PASS. Otherwise retain this ID, publish a draft PR for useful safe work when possible, and report the exact blocker. No manufactured results.
- Push the task branch and open a PR against main. Stop at this PR; wait for merge before starting the next dependent card.
