# P05-GATE — Verify phase 05

**Prerequisite:** `P05-06` merged into main and recorded PASS  
**Next:** `P06-01`  
**Branch:** `owf/p05-gate`

## Verification

task sourced from authorized workspace and correct project context, cross-workspace denied, PO question reaches correct task, answer resumes run, artifact ref and PR update visible; duplicate/out-of-order updates harmless; knowledge proposal not auto-approved; restart after network outage delivers outbox once. If Atelier claims unsupported, report exact limitation and do not claim distributed atomicity.

## Starting scope

factory-adapters Atelier module; verified Atelier API/MCP schemas; shared contract suite. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [04-domain](../reference/04-domain.md), [05-execution](../reference/05-execution.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P05-GATE.md`.
- Advance `docs/implementation/NEXT.md` only if PASS. Otherwise retain this ID, publish a draft PR for useful safe work when possible, and report the exact blocker. No manufactured results.
- Push the task branch and open a PR against main. Stop at this PR; wait for merge before starting the next dependent card.
