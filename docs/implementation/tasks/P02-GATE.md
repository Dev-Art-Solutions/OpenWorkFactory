# P02-GATE — Verify phase 02

**Prerequisite:** `P02-05b` merged into main and recorded PASS  
**Next:** `P03-01a`  
**Branch:** `owf/p02-gate`

## Verification

system can run with network disabled after installing dependencies and a local model. Create two projects (one git, one non-code), import local tasks, request question, answer via CLI/UI, deliver artifact; no Atelier/GitHub credentials. Restart preserves tasks/approval. Spec Kit fixtures roundtrip and no destructive overwrite. Provide setup docs.

## Starting scope

factory-contracts and factory-adapters packages; existing mapped CLI/service seam; local fixtures. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [04-domain](../reference/04-domain.md), [06-roles](../reference/06-roles.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P02-GATE.md`.
- Advance `docs/implementation/NEXT.md` only if PASS. Otherwise retain this ID, publish a draft PR for useful safe work when possible, and report the exact blocker. No manufactured results.
- Push the task branch and open a PR against main. Stop at this PR; wait for merge before starting the next dependent card.
