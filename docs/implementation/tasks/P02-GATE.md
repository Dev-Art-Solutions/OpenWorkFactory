# P02-GATE — Verify phase 02

**Prerequisite:** `P02-05b` has PASS evidence on this branch (no merge needed).  
**Next:** `P03-01a`  
**Milestone:** `M02-02` — Knowledge, local delivery and Spec Kit  
**Branch:** `owf/m02-02`  
**Milestone ends at:** `P02-GATE`  
**PR boundary:** YES — after this card passes, open/mark the milestone PR ready for review. Next milestone: `M03-01`.

## Verification

system can run with network disabled after installing dependencies and a local model. Create two projects (one git, one non-code), import local tasks, request question, answer via CLI/UI, deliver artifact; no Atelier/GitHub credentials. Restart preserves tasks/approval. Spec Kit fixtures roundtrip and no destructive overwrite. Provide setup docs.

## Starting scope

factory-contracts and factory-adapters packages; existing mapped CLI/service seam; local fixtures. These are bounded starting areas, not permission to read every file. New logical package names are proposed; use the mapped existing extension seam if equivalent. Search for the relevant symbol/file within the owning package only.

Consult only the relevant subsection of [04-domain](../reference/04-domain.md), [06-roles](../reference/06-roles.md) if a contract or policy is missing. Do not open the historical master plan.

## Done when

- Execute the phase acceptance cases above; identify any pending checks and record actual results. Do not mark the gate PASS when a required case is FAIL, BLOCKED or NOT RUN.
- Targeted tests and relevant package checks pass; no unrelated edits or unapproved production access. Record commands, exit codes, test counts and known limitations in `docs/implementation/evidence/P02-GATE.md`.
- On PASS, commit this card's code and evidence; advance `docs/implementation/NEXT.md` to the next ID/path and milestone. If this card fails, retain its ID and evidence. Never skip a required card or gate.
- Run relevant milestone-level checks and open or update the single milestone PR against main. Stop dependent work until the owner merges it.
