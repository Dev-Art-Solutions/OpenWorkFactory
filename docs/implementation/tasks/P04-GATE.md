# P04-GATE — Verify phase 04

**Prerequisite:** `P04-06` merged into main and recorded PASS  
**Next:** `P05-01`  
**Branch:** `owf/p04-gate`

## Verification

queue never exceeds configured 2 concurrent in-flight fake requests; 10 queued with 2 active, cancellation releases slot, backoff prevents spin; local-only never sends to external even on error; tool tests use separate resource pool; 429 plan handling; invalid model capability refuses dispatch. Live smoke test on InferHub coordinator, standalone node, Ollama and any authorized external plan independently; label untested providers pending. No credential exposed in logs.

## Starting scope

factory-inference package; vendor/archon/packages/provider-contract/ and providers/ (only relevant adapter). These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [05-execution](../reference/05-execution.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P04-GATE.md`.
- Advance `docs/implementation/NEXT.md` only if PASS. Otherwise retain this ID, publish a draft PR for useful safe work when possible, and report the exact blocker. No manufactured results.
- Push the task branch and open a PR against main. Stop at this PR; wait for merge before starting the next dependent card.
