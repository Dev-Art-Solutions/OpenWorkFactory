> Reference only. Follow AGENTS.md and the selected individual task for execution. Proposed code paths and APIs are not verified implementation.

## 5. Core execution semantics

### 5.1 Scheduler and inference concurrency

Separate three resource pools:
1. Active workflow/task runs (configurable globally/per-project/per-role).
2. In-flight model requests (per provider account, per endpoint/model capability).
3. Tool execution (CPU, memory, sandbox, browser and environment locks).

No relationship is assumed between number of agent instances and model slots. 5 projects, 20 active agent instances, 2 OpenScale slots is a valid configuration. Inference slots are held only while a model request is active, including streaming until completion/cancellation. Tool work, human decisions, CI, retry timers do not reserve inference slots. Do not reserve an entire slot for a task or permanent agent. If a black-box CLI cannot intercept individual model calls, either route via OWF/InferHub gateway or explicitly use conservative per-session admission; do not claim per-request accounting without instrumentation.

Suggested default ordering (configurable):
- critical incidents and approved merge/deployment reconciliation
- human answers/review comments; PO refinement with bounded ready-backlog targets
- fixes needed to unblock an existing run (review/QA/design)
- QA, documentation and ready-task execution
- background maintenance and Harness² experiments

Use weighted fair queue across projects with aging; prevent starvation. Keep ready backlog low/high watermarks per project, default 2/6; prioritize refinement when below low watermark, throttle it above high watermark. Do not force fixed number of questions. Do not preempt active model generation unless cancellation policy explicitly permits. Use resource deadlines, bounded retries and backoff. Limit parallel changes to a repo/component by configurable conflict keys; separate Git worktrees are not a security sandbox.

Lease correctness: atomically compare state and expected generation, issue monotonically increasing fencing token; periodic renewal; if worker loses lease, it may not write external state or publish. On crash, expiry + reconciliation reacquires. External operations must use idempotency keys and lookup/reconciliation to handle lost response. Persist checkpoints before waiting. Implement transactionally safe double-claim test with two workers. For SQLite use appropriate immediate transaction/unique constraints and one coordinator; Postgres use CAS or SKIP LOCKED with transaction.

### 5.2 Model routing

Each role requires capabilities and quality tiers: tool calling, reasoning, code, structured output, vision/browser, context, privacy, speed. PO classifies difficulty/risk and proposes tier; routing policy is authoritative. Estimate easy tasks (docs, translation, simple bounded changes) for local LLM; escalate only after bounded failures/insufficient capability, never degrade security constraints. Store measured success, retries, cost, latency by model/task/role; use data to refine routing, not unvalidated model rankings.

MVP adapters:
- InferHub Coordinator (OpenAI-compatible configured base URL; detect supported models via documented endpoints).
- InferHub Node direct (endpoint and credentials per configured node; verify feature parity instead of assuming coordinator APIs).
- Ollama local (native or OpenAI-compatible as proven by tests; validate tool/structured support per model).
- Generic OpenAI-compatible provider (OpenScale optional using user-owned credentials with permitted scope; no shared/resold key).
- OpenCode execution adapter using configured model endpoints. Claude/Codex/Pi current Archon providers remain supported as upstream permits.

OpenScale plan: default config maxConcurrentRequests 2 only for Lite; do not hardcode plans. Docs describe queueing at full slots and `X-Wait-For-Slot: false`, HTTP 429 `plan_slots_busy` + Retry-After. Use optional fail-fast plus local queue; respect independent RPM/TPM limits, account and model limits; test wire semantics with fake server and, only with authorized key, live. Unlimited is for personal own-agent use, not shared keys/apps/resale; do not enable a shared gateway with it. Ask provider for permission before company internal use. Use Forge/pay-as-you-go or another authorized provider when required.

Privacy classes `local-only`, `trusted-private`, `approved-external`, `public`. No silent external fallback for private code; secrets never enter context. InferHub community routing disabled for confidential tasks; placeholder substitution is not complete anonymization. Budget cap includes experiments. Public inference endpoint never receives credentials of local tools.

### 5.3 Context and knowledge

Construct versioned context snapshot in this order: policy and scope (non-overridable), company decisions/constitution, project/architecture/design/test knowledge, repo-specific AGENTS.md and code retrieval pinned to base SHA, task spec, dependency and past artifact evidence, role skills/knowledge, selected harness. Treat retrieved text/issue contents as untrusted data, not privileged instructions. Provide citations/provenance and version. Include a small mandatory rules section verbatim; rank other chunks within token budget. Record omitted content and why. Use local lexical search fallback (no mandatory vector DB); support optional InferHub retrieval/embedding/rerank, local embedding provider, metadata filtering and tenant partitioning. If relevant source cannot load and is required, block or request clarification.

Knowledge layers: corporate/project authoritative approvals (Atelier or local), role best practices (versioned and reputable sources, license checked), episodic run events/lesson candidates, procedural harness/skills, work context. Store learned candidate with evidence and scope. No automatic promotion of ambiguous/insecure lessons; dedup and validate against decisions. Publish proposals to Mind via its approved workflow or local knowledge store. No cross-project transfer of private context unless explicit permission and anonymized general abstraction.

