# P04-GATE — Verify phase 04

**Prerequisite:** `P04-06` has PASS evidence on this branch (no merge needed).  
**Next:** `P05-01`  
**Milestone:** `M04-03` — External profiles, routing and provider gate  
**Branch:** `owf/m04-03`  
**Milestone ends at:** `P04-GATE`  
**PR boundary:** YES — after this card passes, open/mark the milestone PR ready for review. Next milestone: `M05-01`.

## Verification

queue never exceeds configured 2 concurrent in-flight fake requests; 10 queued with 2 active, cancellation releases slot, backoff prevents spin; local-only never sends to external even on error; tool tests use separate resource pool; 429 plan handling; invalid model capability refuses dispatch. Live smoke test on InferHub coordinator, standalone node, Ollama and any authorized external plan independently; label untested providers pending. No credential exposed in logs.

## Starting scope

factory-inference package; vendor/archon/packages/provider-contract/ and providers/ (only relevant adapter). These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [05-execution](../reference/05-execution.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P04-GATE.md`.
- On PASS, commit this card's code and evidence; advance `docs/implementation/NEXT.md` to the next ID/path and milestone. If this card fails, retain its ID and evidence. Never skip a required card or gate.
- Run relevant milestone-level checks and open or update the single milestone PR against main. Stop dependent work until the owner merges it.
