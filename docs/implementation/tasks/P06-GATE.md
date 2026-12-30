# P06-GATE — Verify phase 06

**Prerequisite:** `P06-05` merged into main and recorded PASS  
**Next:** `P07-01`  
**Branch:** `owf/p06-gate`

## Verification

fixture epic 6 children/2 dependencies -> same children on retry; cyclic plan rejected; missing acceptance -> not Ready; existing approved answers reduce questions; different role context tests; task tries prompt injection -> no permission elevation; offline local context works; scope isolation. Demonstrate prioritized refinement with backlog watermarks.

## Starting scope

factory-control role/refinement modules; factory-knowledge package; role/knowledge contracts. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [05-execution](../reference/05-execution.md), [06-roles](../reference/06-roles.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P06-GATE.md`.
- Advance `docs/implementation/NEXT.md` only if PASS. Otherwise retain this ID, publish a draft PR for useful safe work when possible, and report the exact blocker. No manufactured results.
- Push the task branch and open a PR against main. Stop at this PR; wait for merge before starting the next dependent card.
