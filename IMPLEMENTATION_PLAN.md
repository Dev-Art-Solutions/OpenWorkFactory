# OpenWorkFactory implementation roadmap

**This is an index for maintainers, not an OpenCode startup prompt.** The active task is [NEXT.md](docs/implementation/NEXT.md). Coding agents follow [AGENTS.md](AGENTS.md) and read one task card at a time.

There are 106 implementation cards and 13 phase gates (119 total). Execution is grouped into 13 [PR milestones](docs/implementation/MILESTONES.md). Within a milestone, finish each card, commit its evidence, and immediately continue on the same branch after PASS. Open one PR per phase after its required gate; the next milestone begins after owner merge. A phase may span sessions and coding agents; keep the same branch and PR. The factory itself will support concurrent projects/roles once implemented. No card is complete yet. The three source snapshots are already present; do not reimport them.

The [complete architecture](docs/implementation/reference/ORIGINAL_ARCHITECTURE.md) is preserved for maintainers, with smaller targeted references in `docs/implementation/reference/`. Architectural requirements remain; only the execution workflow has changed. Original IDs split into suffixed cards retain their original scope; gate cards preserve phase acceptance.

## P00 — upstream bootstrap and reproducible baseline

- [ ] [P00-01 — Verify the three source snapshots](docs/implementation/tasks/P00-01.md)
- [ ] [P00-02 — Record narrow integration seams](docs/implementation/tasks/P00-02.md)
- [ ] [P00-03a — Install pinned Archon dependencies](docs/implementation/tasks/P00-03a.md)
- [ ] [P00-03b — Check upstream baseline](docs/implementation/tasks/P00-03b.md)
- [ ] [P00-03c — Smoke test durable workflow](docs/implementation/tasks/P00-03c.md)
- [ ] [P00-04a — Verify factory pack and plugin loading](docs/implementation/tasks/P00-04a.md)
- [ ] [P00-04b — Pin Spec Kit CLI](docs/implementation/tasks/P00-04b.md)
- [ ] [P00-05a — Add baseline CI](docs/implementation/tasks/P00-05a.md)
- [ ] [P00-05b — Local profile and quickstart](docs/implementation/tasks/P00-05b.md)
- [ ] [P00-GATE — Verify phase 00](docs/implementation/tasks/P00-GATE.md)

## P01 — normalized domain model and persistence

- [ ] [P01-01a — Core identifiers and project/task schema](docs/implementation/tasks/P01-01a.md)
- [ ] [P01-01b — Run and event contracts](docs/implementation/tasks/P01-01b.md)
- [ ] [P01-01c — Evidence and provider contracts](docs/implementation/tasks/P01-01c.md)
- [ ] [P01-02a — Project and task migrations](docs/implementation/tasks/P01-02a.md)
- [ ] [P01-02b — Run and lease migrations](docs/implementation/tasks/P01-02b.md)
- [ ] [P01-02c — Decision and evidence migrations](docs/implementation/tasks/P01-02c.md)
- [ ] [P01-03a — Scoped project/task repositories](docs/implementation/tasks/P01-03a.md)
- [ ] [P01-03b — Atomic claim and fencing](docs/implementation/tasks/P01-03b.md)
- [ ] [P01-03c — Atomic event and outbox](docs/implementation/tasks/P01-03c.md)
- [ ] [P01-04 — Task state transitions](docs/implementation/tasks/P01-04.md)
- [ ] [P01-05a — Local artifact storage](docs/implementation/tasks/P01-05a.md)
- [ ] [P01-05b — Artifact metadata and ACL](docs/implementation/tasks/P01-05b.md)
- [ ] [P01-GATE — Verify phase 01](docs/implementation/tasks/P01-GATE.md)

## P02 — adapter abstraction and local standalone

- [ ] [P02-01a — Task and knowledge adapter ports](docs/implementation/tasks/P02-01a.md)
- [ ] [P02-01b — Delivery and infrastructure adapter ports](docs/implementation/tasks/P02-01b.md)
- [ ] [P02-02a — Local task CRUD](docs/implementation/tasks/P02-02a.md)
- [ ] [P02-02b — Local import and decisions](docs/implementation/tasks/P02-02b.md)
- [ ] [P02-03a — Local knowledge sources](docs/implementation/tasks/P02-03a.md)
- [ ] [P02-03b — Knowledge approval](docs/implementation/tasks/P02-03b.md)
- [ ] [P02-04 — Local delivery and approval](docs/implementation/tasks/P02-04.md)
- [ ] [P02-05a — Spec Kit discovery and import](docs/implementation/tasks/P02-05a.md)
- [ ] [P02-05b — Spec Kit export and status sync](docs/implementation/tasks/P02-05b.md)
- [ ] [P02-GATE — Verify phase 02](docs/implementation/tasks/P02-GATE.md)

## P03 — durable intake, scheduling and decision inbox

- [ ] [P03-01a — Durable task intake](docs/implementation/tasks/P03-01a.md)
- [ ] [P03-01b — Conflict and project controls](docs/implementation/tasks/P03-01b.md)
- [ ] [P03-02a — Fair ready queue](docs/implementation/tasks/P03-02a.md)
- [ ] [P03-02b — Refinement backlog priority](docs/implementation/tasks/P03-02b.md)
- [ ] [P03-03a — Persisted wait and resume](docs/implementation/tasks/P03-03a.md)
- [ ] [P03-03b — Cancellation and retry](docs/implementation/tasks/P03-03b.md)
- [ ] [P03-04 — Decision inbox](docs/implementation/tasks/P03-04.md)
- [ ] [P03-05 — Scheduler controls](docs/implementation/tasks/P03-05.md)
- [ ] [P03-GATE — Verify phase 03](docs/implementation/tasks/P03-GATE.md)

## P04 — inference and execution provider adapters

- [ ] [P04-01 — Validated provider profiles](docs/implementation/tasks/P04-01.md)
- [ ] [P04-02a — OpenCode execution contract](docs/implementation/tasks/P04-02a.md)
- [ ] [P04-02b — OpenCode cancellation and smoke](docs/implementation/tasks/P04-02b.md)
- [ ] [P04-03a — Request-level inference slots](docs/implementation/tasks/P04-03a.md)
- [ ] [P04-03b — Provider queues and tool capacity](docs/implementation/tasks/P04-03b.md)
- [ ] [P04-04a — InferHub Coordinator](docs/implementation/tasks/P04-04a.md)
- [ ] [P04-04b — InferHub standalone node](docs/implementation/tasks/P04-04b.md)
- [ ] [P04-04c — Ollama local provider](docs/implementation/tasks/P04-04c.md)
- [ ] [P04-05a — Generic OpenAI-compatible provider](docs/implementation/tasks/P04-05a.md)
- [ ] [P04-05b — Optional OpenScale profile](docs/implementation/tasks/P04-05b.md)
- [ ] [P04-06 — Model routing policy](docs/implementation/tasks/P04-06.md)
- [ ] [P04-GATE — Verify phase 04](docs/implementation/tasks/P04-GATE.md)

## P05 — Atelier Mind adapter and external planning collaboration

- [ ] [P05-01 — Atelier capability map](docs/implementation/tasks/P05-01.md)
- [ ] [P05-02 — Scoped Atelier agent registration](docs/implementation/tasks/P05-02.md)
- [ ] [P05-03a — Atelier project/task intake](docs/implementation/tasks/P05-03a.md)
- [ ] [P05-03b — Atelier writes and reconciliation](docs/implementation/tasks/P05-03b.md)
- [ ] [P05-04 — Atelier knowledge adapter](docs/implementation/tasks/P05-04.md)
- [ ] [P05-05a — Atelier questions and answers](docs/implementation/tasks/P05-05a.md)
- [ ] [P05-05b — Atelier task status and artifacts](docs/implementation/tasks/P05-05b.md)
- [ ] [P05-06 — Atelier certification](docs/implementation/tasks/P05-06.md)
- [ ] [P05-GATE — Verify phase 05](docs/implementation/tasks/P05-GATE.md)

## P06 — role registry, context broker, refinery and epic decomposition

- [ ] [P06-01 — Role registry](docs/implementation/tasks/P06-01.md)
- [ ] [P06-02a — Context snapshot builder](docs/implementation/tasks/P06-02a.md)
- [ ] [P06-02b — Optional retrieval provider](docs/implementation/tasks/P06-02b.md)
- [ ] [P06-03 — PO refinement](docs/implementation/tasks/P06-03.md)
- [ ] [P06-04 — Epic decomposition](docs/implementation/tasks/P06-04.md)
- [ ] [P06-05 — Decision memory](docs/implementation/tasks/P06-05.md)
- [ ] [P06-GATE — Verify phase 06](docs/implementation/tasks/P06-GATE.md)

## P07 — engineering pack: development/review/QA/design/docs

- [ ] [P07-01 — Engineering workflow graph](docs/implementation/tasks/P07-01.md)
- [ ] [P07-02a — Worktree lifecycle](docs/implementation/tasks/P07-02a.md)
- [ ] [P07-02b — Sandbox and review snapshot](docs/implementation/tasks/P07-02b.md)
- [ ] [P07-03a — Developer build and unit test](docs/implementation/tasks/P07-03a.md)
- [ ] [P07-03b — Independent reviewer](docs/implementation/tasks/P07-03b.md)
- [ ] [P07-04 — Review repair loop](docs/implementation/tasks/P07-04.md)
- [ ] [P07-05a — QA preflight and web test](docs/implementation/tasks/P07-05a.md)
- [ ] [P07-05b — Backend and regression QA](docs/implementation/tasks/P07-05b.md)
- [ ] [P07-06a — Design guidance](docs/implementation/tasks/P07-06a.md)
- [ ] [P07-06b — Independent visual review](docs/implementation/tasks/P07-06b.md)
- [ ] [P07-07 — Documentation role](docs/implementation/tasks/P07-07.md)
- [ ] [P07-08 — Final evidence gate](docs/implementation/tasks/P07-08.md)
- [ ] [P07-GATE — Verify phase 07](docs/implementation/tasks/P07-GATE.md)

## P08 — GitHub forge, PR feedback, merge and approvals

- [ ] [P08-01a — GitHub forge permissions](docs/implementation/tasks/P08-01a.md)
- [ ] [P08-01b — GitHub events](docs/implementation/tasks/P08-01b.md)
- [ ] [P08-02 — PR creation and delivery](docs/implementation/tasks/P08-02.md)
- [ ] [P08-03 — PR user feedback](docs/implementation/tasks/P08-03.md)
- [ ] [P08-04 — Merge queue](docs/implementation/tasks/P08-04.md)
- [ ] [P08-05 — Forge recovery](docs/implementation/tasks/P08-05.md)
- [ ] [P08-GATE — Verify phase 08](docs/implementation/tasks/P08-GATE.md)

## P09 — deployment abstraction and post-deploy verification

- [ ] [P09-01 — Deployment port](docs/implementation/tasks/P09-01.md)
- [ ] [P09-02 — Dev Art deployment adapter](docs/implementation/tasks/P09-02.md)
- [ ] [P09-03 — DevOps environment policy](docs/implementation/tasks/P09-03.md)
- [ ] [P09-04 — Post-deploy verification](docs/implementation/tasks/P09-04.md)
- [ ] [P09-GATE — Verify phase 09](docs/implementation/tasks/P09-GATE.md)

## P10 — multi-domain factory packs and extensibility

- [ ] [P10-01 — Generic workflow definitions](docs/implementation/tasks/P10-01.md)
- [ ] [P10-02a — Research evidence](docs/implementation/tasks/P10-02a.md)
- [ ] [P10-02b — Research report](docs/implementation/tasks/P10-02b.md)
- [ ] [P10-03 — Content workflow](docs/implementation/tasks/P10-03.md)
- [ ] [P10-04 — Data workflow](docs/implementation/tasks/P10-04.md)
- [ ] [P10-05 — Custom packs and tools](docs/implementation/tasks/P10-05.md)
- [ ] [P10-GATE — Verify phase 10](docs/implementation/tasks/P10-GATE.md)

## P11 — Harness² adaptation, evaluation and learning

- [ ] [P11-01 — Harness2 inventory and environment](docs/implementation/tasks/P11-01.md)
- [ ] [P11-02 — Harness2 sidecar protocol](docs/implementation/tasks/P11-02.md)
- [ ] [P11-03a — Disposable candidate execution](docs/implementation/tasks/P11-03a.md)
- [ ] [P11-03b — Experiment budget and evaluation](docs/implementation/tasks/P11-03b.md)
- [ ] [P11-04 — Reflection and version registry](docs/implementation/tasks/P11-04.md)
- [ ] [P11-05 — Metrics and adaptive experiments](docs/implementation/tasks/P11-05.md)
- [ ] [P11-GATE — Verify phase 11](docs/implementation/tasks/P11-GATE.md)

## P12 — operations UI, hardening, release and pilot

- [ ] [P12-01a — Operations board](docs/implementation/tasks/P12-01a.md)
- [ ] [P12-01b — Decision and evidence UI](docs/implementation/tasks/P12-01b.md)
- [ ] [P12-02 — Local quickstart and doctor](docs/implementation/tasks/P12-02.md)
- [ ] [P12-03a — Security boundary tests](docs/implementation/tasks/P12-03a.md)
- [ ] [P12-03b — Isolation and supply chain](docs/implementation/tasks/P12-03b.md)
- [ ] [P12-04a — Crash/recovery suite](docs/implementation/tasks/P12-04a.md)
- [ ] [P12-04b — Load and concurrency suite](docs/implementation/tasks/P12-04b.md)
- [ ] [P12-05 — Supervised pilot](docs/implementation/tasks/P12-05.md)
- [ ] [P12-06 — Release packaging](docs/implementation/tasks/P12-06.md)
- [ ] [P12-GATE — Verify phase 12](docs/implementation/tasks/P12-GATE.md)

## Progress

The authoritative active pointer is NEXT.md on main. Completed tasks have PASS evidence files committed on main; checkboxes above are an initial inventory, not a separate state database. Optional live certifications remain pending until authorized and tested. No direct pushes from coding agents. See the [milestone index](docs/implementation/MILESTONES.md) for PR boundaries.
