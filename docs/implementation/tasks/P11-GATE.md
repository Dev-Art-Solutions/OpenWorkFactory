# P11-GATE — Verify phase 11

**Prerequisite:** `P11-05` merged into main and recorded PASS  
**Next:** `P12-01a`  
**Branch:** `owf/p11-gate`

## Verification

deterministic sample candidate improves defined metric and passes unchanged gates; worse candidate is rejected; attempts to edit permissions/gates denied; closed scope cannot read another project; no inference slots occupied while waiting; cancel cleans sandbox; restart preserves experiment state and prior harness; rollback restores prior version. Model-backed experiments explicitly distinguish observed vs hypothetical improvements. Do not claim Harness² improves production quality until measured.

## Starting scope

vendor/harness2/ (only named component); factory-harness sidecar; scheduler integration seam. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [09-harness](../reference/09-harness.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P11-GATE.md`.
- Advance `docs/implementation/NEXT.md` only if PASS. Otherwise retain this ID, publish a draft PR for useful safe work when possible, and report the exact blocker. No manufactured results.
- Push the task branch and open a PR against main. Stop at this PR; wait for merge before starting the next dependent card.
