# Supervised pilot

The first run of OpenWorkFactory on real work: a repository and a staging environment the
owner designates, a handful of low-risk tasks, a person watching every step, and the numbers
written down before anything is expanded. This page is the checklist and the procedure
(card P12-05).

## What the owner decides first

Nothing below starts until each item has an answer from the owner, in writing:

| Decision | Options | Why it matters |
| --- | --- | --- |
| Repository | the local sandbox forge (a bare repository with protected `main`, no GitHub), or a GitHub repository made for the pilot | OWF opens pull requests and, if allowed, merges there |
| Forge credentials | four separate tokens (read, push, comment, merge), scoped to that repository only, named as `env:` references | OWF never holds a broader token; the merge token can stay unset to forbid merging |
| Staging | the local staging provider, or a named staging target with its own credential | deploys go only there; production is refused by policy |
| Model and coding agent | a local model (Ollama, or InferHub) and OpenCode for the developer role | the developer role needs both; no paid fallback without permission |
| Merge and deploy | none (default), or an explicit approval per pull request | without it, OWF stops at an approved, green pull request |
| Tasks | 3 to 5, of the low-risk kinds below | the pilot measures the flow, not the model's ceiling |

Low-risk kinds: a documentation fix, a missing test for existing behavior, a small UI text or
style fix. Not: anything touching authentication, payments, data migrations, secrets,
infrastructure or dependencies.

## Readiness on the machine

```bash
bash scripts/owf doctor          # runtime, home, database; git, Ollama, InferHub, Docker, plugins
bash scripts/tests/owf-recovery-suite.sh   # the failure classes still recover
```

Also needed and not checked by doctor: `opencode` on `PATH`, at least one model in Ollama
(`ollama list`) or a reachable InferHub with a model, and the forge tokens present in the
environment under the names the project's forge policy references.

## Procedure

1. `owf init`, then `owf project create` for the designated repository. Configure its forge
   policy (the four credential references and the repository allowlist) and its build policy;
   a person approves both (the build runner checks the approved build policy's hash).
2. Create each task with acceptance criteria (`owf task create … --criterion …`) or import
   them (`owf import`), and mark them ready only after refinement.
3. Dispatch one task at a time at first (`owf scheduler dispatch --slots 1`).
   Watch it on the board (`owf board`) and read each task's evidence (`owf board evidence <id>`).
4. Each task must pass, on its own evidence: the build gate (G2), independent review, QA, and
   the documentation and design gates where they apply. A failed gate goes back through the
   repair loop; record how many rounds it took.
5. The pull request stops at approval. A person reviews the exact head. Merge only with the
   owner's explicit approval for that pull request; deploy to staging only if the owner said
   so; production is never in the pilot.
6. After each task, record the metrics below. After the last, write the pilot report and ask
   the owner before adding tasks, projects, concurrency or any higher-risk kind.

## Stop at once when

- any gate is bypassed, or evidence does not match the commit it claims to be about;
- OWF asks for a credential, scope or tool the pilot did not grant;
- a change lands anywhere other than the designated repository and staging;
- the same task fails its gates three repair rounds in a row;
- anything is published, merged or deployed without the approval it needs.

Stopping means `owf scheduler stop --project <name> --reason <what happened>`, then a written note.

## Metrics to record per task

| Metric | Where it comes from |
| --- | --- |
| Lead time: ready to approved pull request | task history on the board |
| Model time and tokens; slot wait | run evidence; the inference permit pool statistics |
| Repair rounds before every gate was green | evidence per gate and run |
| Review findings: count and severity; how many were real | review evidence, and the person's verdict |
| QA defects found after review | QA evidence |
| Human decisions asked, and time to answer | the decision inbox |
| Build or CI failures that were the factory's fault, not the change's | gate logs |
| Human minutes spent watching and fixing | the supervisor's own log |
| Would the change have been accepted from a person? | the reviewer's verdict |

For comparison, note how long the same kind of task takes the team without OWF (the
"before"); the pilot report sets the two side by side.

## The pilot report

One page: the decisions above, the tasks, the metrics table, everything that went wrong and
what was done about it, and a recommendation. The owner decides from it whether to expand.
