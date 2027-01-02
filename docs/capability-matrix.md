# Capability matrix

What OpenWorkFactory can do at version 0.1.0, and how far each part has been verified. Each row cites the evidence behind it, under [docs/implementation/evidence](implementation/evidence/).

## Status meanings

| Status | Meaning |
| --- | --- |
| `verified live` | Ran against the real external system or a real model on a real machine, not only fakes. |
| `verified locally` | Fully implemented and tested on real local components: real databases, real git repositories, real processes, real browsers. No external service is involved, or the external part is not this row's concern. |
| `contract only` | Implemented and tested against a contract fixture or a fake that follows the published contract. Live verification is pending: the reason is in the row. |
| `pending` | Not implemented yet, or not wired into the runs that need it. |
| `blocked` | Cannot proceed without something outside this repository. |

`scripts/release-check.ts` checks that every row has one of these statuses and that the evidence files it cites exist.

## Local operation and storage

| Capability | Status | What was verified | Evidence |
| --- | --- | --- | --- |
| Install, demo and doctor with no account or key | verified locally | Pinned install, then the credential-free demo and doctor, in CI on every push. | P12-02, P00-05b |
| Standalone local work: tasks, questions, knowledge, approval-bound delivery, Spec Kit files | verified locally | The M02 gate runs in CI inside a network namespace that has no network. | P02-GATE |
| Durable workflow engine (pinned Archon): pause, resume, shell | verified locally | Smoke test with a fake provider, in CI. | P00-03c |
| Factory store on SQLite | verified locally | Migrations, scoped repositories, atomic claims with fencing, outbox. | P01-GATE |
| Factory store on PostgreSQL 17 | verified locally | Every migration, then the CLI flow, against the pinned image in CI. The factory packages' own suites run on SQLite only. | P12-02 |
| Upgrade with a backup before new schema steps | verified locally | SQLite: copy taken before pending steps, none on a fresh database. PostgreSQL: refused until a backup is confirmed. | P12-06 |
| Docker Compose, SQLite and `postgres` profile | verified locally | Image built, data kept across a container recreate, PostgreSQL profile refuses to start without a password. | P12-02 |
| Artifacts with digests and access control | verified locally | Local artifact store, metadata and ACL. | P01-05a, P01-05b |

## Scheduling and decisions

| Capability | Status | What was verified | Evidence |
| --- | --- | --- | --- |
| Durable intake, fair ready queue, wait and resume, cancel and retry | verified locally | Real store, restart between steps. | P03-GATE |
| Decision inbox and scheduler controls | verified locally | Questions, answers with versions, per-project limits. | P03-04, P03-05 |
| Crash and recovery | verified locally | Outage at every statement, SIGKILL, 429, lost answers, CI wait, cancel. The suite runs in CI. | P12-04a |
| Load and concurrency | verified locally | Fairness, queue wait and slot use, one process and several processes. A global slot limit across processes needs one inference gateway. | P12-04b |

## Inference and executors

| Capability | Status | What was verified | Evidence |
| --- | --- | --- | --- |
| Ollama provider | verified live | Ollama 0.40.22 on this workstation: tags, error shape, a chat. | P04-GATE |
| InferHub coordinator | verified live | Coordinator v3.150.0, built from its pinned source, with a meshed node: profile check and a streamed answer. | P04-GATE |
| InferHub standalone node | verified live | Solo node v3.150.0: capability check and a streamed answer. | P04-GATE |
| Generic OpenAI-compatible provider | contract only | Fake servers, streaming cut mid-response included. No separate live run: the live providers above cover other adapters. | P04-05a |
| OpenScale external plan | contract only | Published contract fixture and fakes. No authorized key exists. | P04-05b, P04-GATE |
| Request-level inference slots and tool pools | verified locally | Slots held by live streams; tool permits granted from a separate pool. | P04-03a, P04-03b |
| Model routing policy | verified locally | Privacy classes and capabilities decide the route. | P04-06 |
| OpenCode executor | verified live | OpenCode 2.7.0 with a local model ran six real tasks in the supervised pilot. It edits files only; the shell is denied. | P12-05 |

## Atelier

| Capability | Status | What was verified | Evidence |
| --- | --- | --- | --- |
| Atelier agent, intake, write-back, knowledge, questions, status and artifacts | contract only | A fixture taken from Atelier's source and a fake MCP server. No access to a real Atelier was granted. The read-only live check is ready and env-gated. | P05-GATE, P05-06 |

## Roles and the engineering team

| Capability | Status | What was verified | Evidence |
| --- | --- | --- | --- |
| Roles, context snapshots, PO refinement, epic decomposition, decision memory | verified locally | Real stores and the default roles, end to end on one fixture. | P06-GATE |
| InferHub retrieval rankers | contract only | InferHub source and a contract fake. No hub with a reranker or embedding model was used. | P06-02b |
| Engineering workflow: worktrees, build and unit tests, independent review, repair loop | verified live | Scripted answers in the gate; a real model as developer and reviewer in the pilot, 4 tasks passed both gates and the owner approved them. | P07-GATE, P12-05 |
| QA: web tests in real Chromium, backend and regression tests | verified locally | Real Playwright and a real backend fixture. Not part of the pilot. | P07-05a, P07-05b |
| Design guidance and independent visual review | verified locally | The approved design checked against what real Chromium measured at each breakpoint; screenshots kept as artifacts. Not part of the pilot. | P07-06a, P07-06b |
| Documentation role and final evidence gate | verified locally | Final manifest about the exact head; publishing refuses without it. | P07-07, P07-08 |
| Sandbox for risky roles (non-root with no egress) | pending | No Archon backend provides both. Those runs are refused. The pilot ran the developer on the host, in a scratch clone, with OpenCode permissions that deny the shell. | P12-03b |

## Delivery and deployment

| Capability | Status | What was verified | Evidence |
| --- | --- | --- | --- |
| GitHub forge: permissions, events, pull requests, feedback, merge queue, recovery | contract only | A sandbox forge on a local repository, with branch protection modelled by a hook. No live GitHub action was authorized. | P08-GATE |
| Deployment port, environment policy, staging and rollback | verified locally | A real local staging provider; production is a recording fixture that received no call. | P09-GATE |
| Dev Art deployment adapter (DeploymentTool) | contract only | A fixture taken from DeploymentTool's real MCP server at a pinned commit, and a fake held to it: read-only preflight, queued deployments followed to their end, a journal in place of the missing idempotency key. No DeploymentTool instance or scoped token was granted. It has no rollback operation. | P09-02 |

## Other work

| Capability | Status | What was verified | Evidence |
| --- | --- | --- | --- |
| Research, content and data workflows | verified locally | Full flows with fake inference; a cited report delivered to a folder. The model smoke was not authorized. | P10-GATE |
| External publishing channel and URL reader | contract only | In-memory fixture and an injected reader. | P10-GATE |
| Custom packs and scoped MCP tools | verified locally | Import, export, validation and per-role tool grants. | P10-05 |
| Harness² experiments: sidecar, candidates, budget, reflection, metrics | contract only | A fake sidecar; no Python server wraps Harness² yet, and no model-backed experiment ran. Upstream Harness² is Linux-only. | P11-GATE |
| Network isolation for QA and Harness² runs | pending | Not implemented. | P11-GATE, P12-03b |

## Operations and security

| Capability | Status | What was verified | Evidence |
| --- | --- | --- | --- |
| Operations board, decision and evidence views | verified locally | `owf board` over the real store. CLI only: the web console has no OWF board yet. | P12-01a, P12-01b |
| Security boundaries: scope, tenant isolation, secrets | verified locally | Each boundary attacked at its seam. Three attacks succeeded (path traversal at folder delivery, Spec Kit reads through links, doctor echoing credentials); all three are fixed and kept as tests. | P12-03a |
| Sandbox egress settings | verified locally | A real container with the resolved settings cannot reach the internet or the host; the control run can. | P12-03b |
| Plugin gate | verified locally | Unsigned plugins refused by `scripts/owf` and reported by doctor. Archon's CLI called directly bypasses the gate. | P12-03b |
| SBOM and license policy | verified locally | CycloneDX SBOM and the license check in CI on every push. | P12-03b |
| Supervised pilot | verified live | Six tasks on the owner's repository through a local sandbox forge; nothing merged without the owner. | P12-05 |
