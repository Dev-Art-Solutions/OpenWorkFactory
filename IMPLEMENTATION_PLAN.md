# OpenWorkFactory — Architecture and implementation plan

**Status:** proposed implementation contract, 30 December 2026  
**Repository name:** `Dev-Art-Solutions/OpenWorkFactory` (proposed; owner and availability subject to verification)  
**Product:** Local-first, open-source, multi-domain autonomous work factory.  
**Primary implementation language:** TypeScript/Bun to preserve Archon's existing monorepo. Python 3.12 for Harness² integration only.  
**Target license:** MIT for new original core code, with upstream license notices retained; Harness² components retain Apache-2.0 and third-party notices. Verify all imported dependencies and distribution obligations before release.

## 0. Instructions for the implementing coding agent (READ FIRST)

This is the implementation source of truth. Do not treat it as a brainstorming document.

- Complete phases in order. Within each phase finish subtasks in their numbered order unless an explicit dependency permits parallel execution. Create a fresh feature branch per phase; submit a PR, not a direct push to protected main. Do not merge or deploy without explicit applicable authorization.
- Before editing: read repository AGENTS.md, upstream package architecture, actual code, package manifests, CI and tests. The paths in this plan marked *proposed* are not assertions about existing files. Map them onto the actual upstream boundary; document the mapping in `docs/implementation/upstream-map.md`.
- Never rewrite the workflow engine, persistence, approval queue, forge, or isolation system if an existing extension seam satisfies the requirement. Prefer adapters and workflow packs. Maintain upstream test suite.
- Run the existing baseline before edits. Capture exact command, tool versions, exit status, commit SHA, output excerpts and duration. If pre-existing failures are detected, report them, do not claim they pass, and do not weaken the test suite.
- Implement real functionality. No placeholder successful adapters, fake test results, empty handlers, or fabricated test evidence. Test doubles are allowed only in explicitly identified test code. Disabled/unimplemented optional features must return a typed UnsupportedCapability error, not success.
- Each subtask: write failing tests first where practical; implement; run unit/integration tests; update docs; commit only coherent changes; record acceptance evidence in `docs/implementation/progress.md`. A subtask is not complete just because files exist.
- Do not leak or commit provider credentials, organization data, prompt transcripts or proprietary code. Never access a repository outside configured allowlists. No production service access from test jobs. Never run untrusted repository code on the host. Do not install unreviewed plugins automatically.
- If an external service is inaccessible, implement against a fake server with a contract test and label the live certification as pending. Do not silently substitute a different external service.
- Preserve upstream licensing, source attribution and history. No claims of compatibility without a successful contract test. Pin all dependencies by reviewed immutable SHA/version.
- If a decision affects product behavior, data protection, credential scopes, cost or irreversible deployment and is not specified here, log a decision request, stop only that affected step, and continue unrelated safe work.
- Expose measurable results. Mark each acceptance check PASS/FAIL/BLOCKED/NOT RUN and include evidence; never infer pass from an agent's prose.
- Do not allow Harness², prompts, agent roles, or a repository's instructions to weaken policy, required tests, tool scopes, approval rules, or tenant isolation.

## 1. Product and non-goals

OpenWorkFactory (OWF) continuously drains authorized task backlogs across many projects. It is not a conversational chatbot or a single agent. It behaves like a team with distinct roles, shared knowledge, independent verification and configurable workflows.

Primary scenario: a human and an external assistant (ChatGPT, Claude, Gemini, etc.) refine an epic in Atelier Mind or another task provider. A Product Owner agent processes refinement with priority; it reuses existing answers, asks only necessary unresolved questions in batches and decomposes approved epics. Agents implement each ready ticket independently. They verify, document and present evidence. While waiting for a human decision, CI, resource or scheduled retry, other tickets continue. After a human approves a PR, the factory reconciles the approved commit, merges, deploys through a configured adapter and verifies the deployed product.

Other first-class use cases: research, writing, product documentation, marketing, data processing and custom workflows. A result can be a report, dataset, document, design or other artifact rather than a pull request.

Must run locally with no Atelier, EvoMesh, OpenScale, cloud account or centralized server dependency. Internet access is optional and user-configured. Users may bring their own providers and task sources. Software factory is a standalone product; EvoMesh is only a possible optional external API/MCP consumer, not a dependency. Atelier owns approved business knowledge and tasks when connected, not the execution engine.

Non-goals for MVP: reinvent Archon, train model weights, support every external provider, implement a public multi-tenant SaaS, bypass provider terms, autonomous production changes without policy, emulate existing proprietary interfaces, guarantee exhaustive testing of all possible product states, automatic approval by an LLM of its own work.

## 2. Upstream selection and repository setup

### 2.1 Chosen base

Import the source of [coleam00/Archon](https://github.com/coleam00/Archon) (MIT). Its documented seams include durable DAG workflows, waits, approvals, queues, provider plugins, GitHub forge, isolation/worktrees, SQLite/PostgreSQL and console. Its general workflow nodes are a better match for multi-domain work than a code-only orchestrator.

Upstream inspected on 2026-12-30: default branch returned by GitHub API was `dev`, package.json 0.21.2, Bun engine 1.4.5. This is not a pin to a commit. Select a stable released commit compatible with the software factory pack, run baseline first, record the exact commit in the lock manifest. Verify the default/stable branch and release history before importing the source into the independent repository. Never assume `dev` is production-ready.

Reuse through separately pinned source imports and adapters:
- [dynamous-community/archon-software-factory](https://github.com/dynamous-community/archon-software-factory) (MIT): import its source under `vendor/archon-software-factory/` as a pinned workflow pack. Existing intake, epic splitting, review, checks, human land gate and bindings are valuable; do not blindly import security or landing policies.
- [google-research/harness2](https://github.com/google-research/harness2) (Apache-2.0): import its source under `vendor/harness2/` and run it from a pinned, isolated Python environment/sidecar. Adapt its refinement components, not its benchmark runner as production controller. Preserve upstream license and third-party notices.
- [github/spec-kit](https://github.com/github/spec-kit) (MIT): install a pinned CLI and use supported skills/workflows; avoid copying all source. Native Spec Kit integration should read/write feature artifacts in isolated workspaces.
- OpenCode: optional execution adapter using a pinned supported release and documented headless interface. Do not copy its whole source merely to invoke it.
- OpenAI Symphony, Paperclip, OpenHands and SuperPlane: reference designs only, not additional imported code unless an explicit gap and license review justify it.

### 2.2 Bootstrap — independent repository, not a GitHub fork

Target repo must be verified before mutation. The owner creates a new, independent repository named OpenWorkFactory (not a GitHub fork) and grants write access. If the target is missing or inaccessible, stop repository mutations and ask for the exact URL/access. Import the source of Archon, its software-factory pack, and Harness² into separate directories in this single repository. Preserve upstream license and copyright files, provenance and pinned commit references. No embedded .git directories, no competing package manifests at the same root. Do not copy upstream datasets, generated dependencies, caches, secrets or private configuration. Keep each imported upstream build independently reproducible.

After an initial commit exists in the independently created repo, use a local authenticated clone and reviewed immutable refs. The following is illustrative; resolve actual SHAs before use and do not execute with placeholders:

```bash
git clone https://github.com/Dev-Art-Solutions/OpenWorkFactory.git
cd OpenWorkFactory
git switch -c owf/bootstrap
git remote add archon-upstream https://github.com/coleam00/Archon.git
git remote add factory-pack-upstream https://github.com/dynamous-community/archon-software-factory.git
git remote add harness2-upstream https://github.com/google-research/harness2.git
git fetch archon-upstream --tags
git fetch factory-pack-upstream --tags
git fetch harness2-upstream --tags
# Resolve and validate ARCHON_SHA, PACK_SHA, HARNESS2_SHA before import.
git subtree add --prefix=vendor/archon "$ARCHON_SHA" --squash
git subtree add --prefix=vendor/archon-software-factory "$PACK_SHA" --squash
git subtree add --prefix=vendor/harness2 "$HARNESS2_SHA" --squash
```

If an upstream contains submodules, review and pin their dependencies explicitly rather than silently dropping them. Review upstream size and license obligations before import. Keep source copies in separate subtrees, not GitHub forks or floating submodules. Use a reviewed update procedure per subtree. Create `upstreams.lock.json` with entries `id, repositoryUrl, commitSha, version, license, integrationMode, localPath, verifiedAt, verificationCommand`. Resolve SHA using authenticated GitHub or git ls-remote; do not fill an invented SHA. Spec Kit and OpenCode are initially pinned external dependencies, not full source copies, unless later required by an adapter gap.

Proposed layout:
- `vendor/archon/` = existing upstream source with its own monorepo/build/lockfile/license. Run Bun commands from this directory; preserve internal package names initially.
- `vendor/archon-software-factory/` = original pinned pack with license, used as reference and installed/configured through the pack seam.
- `vendor/harness2/` = original pinned Python source and licenses, not benchmark datasets or installed dependencies.
- `packs/owf-engineering/` = adapted original OWF workflow pack, based on the imported pack.
- `packs/owf-research/`, `packs/owf-content/` = original packs.
- `integrations/harness2/` = own adapter and dependency lock.
- `integrations/spec-kit/` = pinned CLI interface and fixtures.
- `docs/implementation/` = plan, artifact schemas, source map, ADRs and progress.
- Root `README.md`, `LICENSE` (new original code), `THIRD_PARTY_NOTICES.md`, `upstreams.lock.json`, bootstrap scripts, CI and Compose orchestration. Upstream license files remain in every subtree.

Do not rebrand package names, binaries or data directories until a compatibility baseline exists. Provide new OWF executable alias/profile with separate state home; do not overwrite existing Archon user state.

## 3. System boundaries and architecture

```mermaid
flowchart TD
  H[Human / external planning assistant] --> TS[Task Source adapters]
  TS --> IN[Intake + reconciliation + leases]
  IN --> WF[Archon durable workflow engine]
  WF --> SQ[Work scheduler]
  SQ --> RA[Role runtime registry]
  RA --> CT[Context broker + knowledge adapters]
  RA --> IR[Inference broker]
  IR --> IH[InferHub coordinator / node]
  IR --> OL[Ollama]
  IR --> OA[OpenAI-compatible / OpenScale]
  RA --> TO[Scoped tool runtime]
  TO --> EX[Sandbox + worktrees / browser / scripts]
  WF --> EV[Evidence + quality gate engine]
  EV --> AT[Artifact storage + event store]
  AT --> TS
  WF --> AP[Decision inbox / human approvals]
  AP --> H
  WF --> FOR[Forge adapter]
  FOR --> DEP[Deployment adapter]
  DEP --> EV
  AT --> LE[Harness2 candidate experiments]
  LE --> RA
```

### 3.1 Reuse actual upstream boundaries

Inspect `.archon/architecture.md` in the pinned Archon commit under `vendor/archon/`. The inspected upstream docs identify packages `paths`, `provider-contract`, `script-api`, `chat-contract`, `plugin-manifest`, `git`, `forge`, `providers`, `workflows`, `isolation`, `core`, `adapters`, `server`, `cli`, `web`. Do not bypass these allowed import edges. Add new capabilities through ports and injected dependencies. Update the upstream edge policy/tests when introducing an approved new package.

Proposed logical ownership (map to actual paths before implementation):
- `factory-contracts`: pure types and schema validation, no I/O.
- `factory-control`: intake, task normalization, leases, event inbox/outbox, reconciliation, policy, scheduler, definitions.
- `factory-knowledge`: context and source adapters, index interfaces, provenance, scope filters.
- `factory-inference`: provider registry, request-level slot scheduler, credentials refs, cost/routing policy.
- `factory-evidence`: artifacts, validators, gates, manifests, report aggregation.
- `factory-adapters`: local, Atelier, Spec Kit, GitHub, deployment, notifications.
- `factory-harness`: sidecar adapter, experiments, evaluation, promotion.
- Existing Archon server/CLI/web/worker/workflow/isolation packages host and display these capabilities. Do not create a second web server or competing persistence layer without ADR.

Use workflow engine as authoritative run execution; task source is authoritative business priority and external task lifecycle; OWF DB is authoritative normalized task mapping, run checkpoints, leases, transitions, evidence and approvals. Avoid dual-writer loops. External systems are eventually consistent; persist outbound changes before delivering them and reconcile.

## 4. Domain model and schemas

Use UUID/ULID opaque IDs, UTC timestamps, version numbers and strict runtime validation (use the upstream schema mechanism). External IDs may be arbitrary strings. Add schema version to all durable contracts. Validate inbound/outbound data. Reject cross-tenant references at every boundary.

### 4.1 Entities and required fields

| Entity | Required fields / constraints |
|---|---|
| Workspace | id, name, integration config refs, policies, createdAt; scope all child records |
| Project | id, workspaceId, name, sourceRef, repositoryRefs[], knowledgeRefs[], workflowProfile, priorityWeight, maxActiveTasks, enabled, privacyPolicy |
| Task | id, workspaceId, projectId, sourceType, externalId, externalVersion, parentEpicId?, title, description, type, priority, risk, acceptanceCriteria[], dependencies[], status, generation, createdAt, updatedAt; unique (workspace, source, externalId) |
| AgentRole | id, version, domain, instructionsRef, skillRefs[], knowledgeScopes[], allowedTools[], capabilities[], modelPolicy, outputSchema, independencePolicy, harnessVersion |
| AgentInstance | id, role/version, instance label, state, heartbeatAt, currentRun?, maxActiveRuns; no agent identity required from provider |
| WorkflowDefinition | id, version, graph/pack ref, input/output schemas, gate rules, approval rules, trusted revision |
| TaskRun | id, taskId, generation, workflowVersion, roleAssignment, status, attempt, checkpointRef, startedAt, finishedAt?, contextSnapshotId, baseSha?, headSha? |
| StepRun | id, taskRunId, stepId, iteration, roleVersion, state, attempts, provider/model, usage, outputRefs, errorCode?, timestamp |
| Lease | key, owner, fencingToken, expiresAt, generation, renewedAt; unique active lease key |
| DecisionRequest | id, taskId, runId, type, question, options[], recommendation, consequence, blocking scope, status, decisionVersion, resolvedBy?, resolvedAt?, answer?, evidenceRefs[] |
| ContextSnapshot | id, taskId, sourceVersion, repoSha?, policyVersion, knowledgeVersions[], artifactRefs[], hashes[], evidence of source provenance |
| Artifact | id, workspaceId, projectId, taskId, runId, type, name, mime, storageRef, sha256, size, sensitivity, createdBy, createdAt, retentionPolicy |
| GateResult | id, runId, gateId, status, trustedExecutor, commandRef, evidenceRefs[], targetCommit?, environmentRef?, policyVersion, timestamp |
| PullRequestRef | taskId, repo, number, url, headSha, baseSha, reviewStatus, ciStatus, mergeSha?, state |
| Deployment | id, taskId, environment, provider, targetCommit, artifactDigest, status, providerOperationId, startedAt, finishedAt, rollbackRef |
| KnowledgeEntry | id, scope, category, sourceRef, sourceVersion, author, status, trustLevel, contentHash, validFrom, expiry?, approvals |
| HarnessVersion | id, roleId, scope, parentVersion, configHash, evaluationRefs, status, createdAt, approvedBy? |
| InferenceRequest | id, workspaceId, projectId, runId, roleId, requestedModelClass, provider, model, privacy, priority, state, deadline, attempt, usage |
| Event/Outbox | id, aggregateId, aggregateVersion, correlationId, causationId, kind, schemaVersion, timestamp, payloadRef, idempotencyKey, dispatch state |

Store metadata relationally, artifact bytes on local disk or optional S3-compatible backend. SQLite local single-service is a supported mode; PostgreSQL for multi-worker coordination. Avoid building two entirely separate repositories of business logic. Migrations must be reversible where appropriate and tested from existing upstream state. Set foreign keys, composite scoping, indexes for task state/priority, lease expiry, outbox retry, pending decision, project concurrency, gate lookup. Never store raw secrets in the DB.

### 4.2 Task state machine

```text
DISCOVERED -> NEEDS_REFINEMENT -> REFINING
REFINING -> WAITING_CLARIFICATION | READY | BLOCKED
WAITING_CLARIFICATION -> NEEDS_REFINEMENT (answer received)
READY -> CLAIMED -> EXECUTING
EXECUTING -> VERIFYING | BLOCKED | RETRY_WAIT
VERIFYING -> CHANGES_REQUIRED | READY_FOR_USER | BLOCKED
CHANGES_REQUIRED -> READY (same task, increment generation when content changes)
READY_FOR_USER -> WAITING_USER_REVIEW
WAITING_USER_REVIEW -> CHANGES_REQUIRED | APPROVED | CANCELLED
APPROVED -> MERGE_PENDING -> MERGED (engineering)
APPROVED -> DELIVERY_PENDING -> DELIVERED (non-code)
MERGED -> DEPLOY_PENDING -> DEPLOYING -> POST_DEPLOY_VERIFY
POST_DEPLOY_VERIFY -> DONE | INCIDENT | ROLLBACK_REQUIRED
DELIVERED -> DONE
Any non-terminal state -> CANCELLED with explicit policy and safe cancellation.
BLOCKED/RETRY_WAIT -> READY or prior eligible stage after resolution.
```

Not every workflow needs PR/deployment; paths are configured and validated. In a no-deploy software project, merge + required post-merge gates may define Done. Never mark Done at PR creation. Failed production verification creates incident/rollback request; do not retry merge blindly. Status transitions use optimistic compare-and-swap expected version; invalid transition is a typed error. Reconcile external source states, preserving generation and audit events. User approval applies only to exact artifact/PR SHA + policy version. New commits invalidate stale evidence and approvals as applicable.

### 4.3 API/adapter contracts (proposed TypeScript shape)

```ts
type Cursor = string | undefined;
type Page<T> = { items: T[]; nextCursor?: string };
type Scope = { workspaceId: string; projectId: string };
type Ref = { source: string; externalId: string; version?: string };
type Claim = { runId: string; fence: number; expiresAt: string };
interface TaskSourceAdapter {
  capabilities(): Promise<{
    atomicClaim: boolean; events: boolean; decisions: boolean;
    attachments: boolean; epics: boolean; writeBack: boolean
  }>;
  listProjects(cursor?: Cursor): Promise<Page<unknown>>;
  listTasks(scope: Scope, cursor?: Cursor): Promise<Page<unknown>>;
  getTask(ref: Ref): Promise<unknown>;
  claimTask(ref: Ref, claim: Claim, idem: string): Promise<unknown>;
  updateTask(ref: Ref, patch: unknown, expectedVersion: string, idem: string): Promise<unknown>;
  createChildTask(epic: Ref, input: unknown, idem: string): Promise<Ref>;
  requestDecision(ref: Ref, input: unknown, idem: string): Promise<Ref>;
  listDecisions(ref: Ref, cursor?: Cursor): Promise<Page<unknown>>;
  attachArtifact(ref: Ref, artifact: unknown, idem: string): Promise<Ref>;
  releaseClaim(ref: Ref, claim: Claim, idem: string): Promise<void>;
}
interface KnowledgeProvider {
  search(scope: Scope, query: string, filters: unknown): Promise<unknown[]>;
  get(scope: Scope, id: string, version?: string): Promise<unknown>;
  propose(scope: Scope, candidate: unknown, idem: string): Promise<Ref>;
}
interface DeploymentProvider {
  preflight(input: unknown): Promise<unknown>;
  deploy(input: unknown, idem: string): Promise<{ operationId: string }>;
  getStatus(operationId: string): Promise<unknown>;
  rollback(input: unknown, idem: string): Promise<{ operationId: string }>;
}
interface ArtifactStore {
  put(input: unknown): Promise<{ artifactId: string; sha256: string }>;
  get(id: string, scope: Scope): Promise<unknown>;
}
```

Replace unknown with validated domain schemas during implementation, not before mapping upstream types. If task source has no atomic claim, OWF claims locally with an exclusive configured owner. Do not claim cross-instance safety against other external clients until the source supports CAS/lease or a cooperating shared lock. Explicitly surface limitation. Task claim and external write outbox are recorded atomically.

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

## 6. Roles, policies and end-to-end workflows

Each role declaration is versioned YAML/JSON with role ID, domain, allowed tools, explicit denied operations, model capability profile, knowledge scopes, prompt template, output schema, artifact types, quality criteria, max attempts, harness ref. A role is not a fixed always-running process. Multiple role instances can execute concurrently. A separate reviewer session must be read-only for code and must not reuse developer chat or rely on developer summary as proof. It can submit findings through scoped APIs. QA/design/doc independent verifier does not mutate production.

### 6.1 Engineering roles

- **PO:** intake, epic decomposition, dependency DAG, classification, refinement, acceptance criteria, risk and proposed model tier. Search approved decisions first. Batch only consequential unresolved questions, show recommendation/options/impact, attach to external ticket; wait asynchronously; no fabricated answers. Decompose epic into atomic independent deliverables with explicit dependencies, repository, priority, acceptance and test impact. Do not duplicate child tickets (idempotency key epic+logical child ID). Preserve human approved scope.
- **Developer:** read approved spec and context; use isolated workspace, implement smallest complete change, run build/lint/unit/integration as required, report evidence and risks, respond to review questions without false claims. Cannot bypass gates or change their policy.
- **PR Reviewer:** independent fresh context, approved spec, repo diff against exact base/head SHA, language/framework standards, coding conventions, security, architecture. Findings structured: id, severity, file/line, evidence, requirement, rationale, fix suggestion, verification. Read-only, no merging. No ungrounded blocking comments; mark uncertainty.
- **QA:** use complete product capability/test inventory, regression risk map, original goal and acceptance criteria. Run deterministic tests in clean environment, browser via Playwright/Chromium as configured (screenshots, traces, video when supported), API+DB integration for backend. Test normal, errors, permissions, isolation, accessibility/mobile as relevant; run configured full regression suite; if suite incomplete, report missing coverage and update test knowledge proposal. No production destructive testing; seeded test accounts only. Return structured defects with reproducible steps, expected/actual, environment, evidence, severity.
- **Designer:** create approved design system and UX guidance for existing/new products (tokens, components, accessibility, navigation, responsive, flows, examples). Review implementation against approved rules using screenshots/browser; attach findings to changes. Designer is optional by applicability, not gate silently skipped. Persist design rules in project knowledge (approval required). Developer follows design version; new design invalidates affected review.
- **Documentation:** produce technical docs and user guides, explain actions/buttons, behavior, screenshots, permissions, errors; update existing docs rather than duplication. Check implementation and spec actual behavior; do not document unimplemented capabilities. Include code changes in same PR where appropriate, rerun affected gates if docs changed head. Independent documentation gate.
- **DevOps:** own sandbox/environment profiles, CI integration, deployment readiness, secrets refs, build artifacts, staging/production configuration. Use deployment adapters not arbitrary shell on prod. Monitor operation status, approvals, version, health, rollback. Do not self-authorize deployment; separate scoped credentials. QA verifies deployed version after deploy.

### 6.2 Default engineering workflow

1. Intake -> deduplicate -> classify and refine. PO may decompose epic; publish children under original epic with dependencies.
2. Block ambiguous tickets in decision inbox; others continue. Ready criteria: goal, expected behavior, acceptance, scope/repo, dependencies, risk, test impact, approved decisions. No need for arbitrary questions.
3. Initialize workspace at pinned base SHA, separate branch per ticket/run; generate/import Spec Kit spec/plan/tasks when local integration selected. Validate spec dependencies. Designer produces or loads design guidance when relevant.
4. Developer implementation and local build/tests.
5. Independent Reviewer (fresh run) -> structured findings -> developer fixes -> repeat. On every changed commit invalidate affected review evidence. Maximum configurable attempts (default 3 per stage, 8 total repair cycles), detect repeated same failure fingerprint, escalate to human or stronger model.
6. QA on verified exact head; run full configured regression suite and targeted tests. Designer verifies UI on relevant task. Failed QA/design -> structured defect -> developer fix -> independent review -> QA/design again. No LLM-only pass if deterministic tests exist.
7. Documentation updates; if changes affect head, run required checks for final SHA. Final artifact manifest includes spec, test results, review, design evidence, docs, known gaps, build SHA and privacy flags. Publish draft/ready PR only after authorized policy; user notification includes links, not private log contents. For upstream pack using early draft PR, keep it draft/non-mergeable until gates pass.
8. Set external task Awaiting User Review, release worker and inference slots. Human feedback can come from PR or task source. Reconcile signed/verified webhooks and periodic polling. Questions handled by discussion agent/developer within scope; changes requested restart verification for new commit. No auto-approval of unanswered questions.
9. Human approval must refer to exact PR SHA, with configured GitHub rules and authenticated user. Check current base/head, CI status, independent gates, linked scope and approval still valid. Merge via forge adapter with expected SHA; if base changed, reconcile/revalidate; conflict -> rework. No bypass or direct push main.
10. After merge, check resulting merge SHA. If deployment configured and allowed, run preflight and deploy exact immutable artifact/commit with idempotency key; otherwise wait for deployment approval if policy requires it. DevOps polls operation, no duplicate deploy after crash.
11. QA smoke/regression tests against deployed environment using safe test fixtures, verify version/digest and health. On failure mark incident, pause affected deployment queue, request authorized rollback per policy. Never report success with failed post-deploy verification.
12. Mark Done only after required gates; report task final state, artifacts, PR, deploy evidence and knowledge proposals. Scheduler continues with next task throughout waits.

### 6.3 Generic workflows

The core workflow engine uses typed stages (agent/tool/gate/approval/wait/delivery) not hard-coded PR semantics. Pack specifies output contract and delivery adapter.
- Research: refinement -> research plan -> evidence collection -> independent fact-check/source verification -> analysis -> report writer -> editor -> user approval -> deliver report. Require claim-to-source citations, dates, disagreement/uncertainty, no fabricated sources.
- Content: brief -> audience/tone -> writer -> editor -> independent fact checker -> final document -> approval -> optional publish adapter. No publishing without authorization.
- Data: task -> authorized acquisition -> validation -> analysis -> independent data quality/reproducibility checks -> report/dataset -> approval -> delivery.
- Custom: user-defined roles, skills, adapters, schemas, gates, resource limits and decision policy. Validate workflow graph acyclic except declared bounded loops; detect missing refs, unreachable gates, unauthorized tools, prohibited side effects. Provide examples and fixtures.

### 6.4 Local-first Spec Kit and standalone use

Local task adapter supports YAML/Markdown task file or local SQLite queue; no git remote required for research/writing. Engineering local Git projects may create review bundle/branch without GitHub. User approval bound to local artifact hash and commit. Use pinned Spec Kit CLI, initialize safely (never --force existing files without warning/approval); read `.specify/memory/constitution.md`, `specs/<feature>/spec.md`, plan.md, tasks.md, checklists. Track explicit feature directory per worktree; branch switch alone is insufficient. Supported CLI workflows can perform spec/plan/tasks/implement with agent integration. Map task checkbox IDs and feature refs; do not mark as complete until applicable gates. Preserve file structure, atomic writes, no simultaneous edits without locks. Migrate from local to Atelier only when user explicitly selects authoritative task source. Do not auto-sync duplicate tasks from two sources.

## 7. Human control, UI/UX and security requirements

Console must show global fleet, per-project pipeline, decision inbox, ready backlog/refinement health, tasks with role/step/run IDs, live log status (redacted), inference slot utilization, waiting reason, cost/usage, PR/CI/deploy links, artifacts and learning candidates. Reuse upstream console and routes. Add filters, accessibility, keyboard navigation, consistent design. Avoid a wall of agent logs; exception-first UI. User can pause/resume/cancel task/project/factory, retry safely, approve exact revision, answer batched questions, inspect evidence, set priorities and resource limits.

MCP/API should support external assistants to list/summarize questions, propose/create epics, submit answers and manage authorized tasks. Never grant approval just because a client claims to be the user. Authenticated scope and RBAC, approval evidence. Local CLI should be functional without browser for all core actions. Optional notification sinks (Atelier, local UI, email/webhook/Slack) with dedup and no secrets in messages. Show offline states.

Security invariants:
- Single user local default: bind loopback, workspace-scoped credentials, no public exposure. Multi-user remote mode requires explicit auth, tenancy isolation and hardening; if not complete, disabled.
- Worktrees isolate edits not execution. Use isolated container or stronger sandbox per risky run; non-root, read-only host mounts, no Docker socket, allowlisted egress, CPU/RAM/time/process quotas, temp home, no host SSH token. Privileged deployment separate worker/broker. Trusted baseline commands must not be controlled solely by agent-edited repo or untrusted PR.
- Validate path traversal, symlinks, archive bombs, untrusted attachments and MIME, repository allowlist. No unrestricted shell for research/content. Tool policy deny-by-default; allow explicit domain scopes, log audit, fail closed. Use trusted configuration outside modifiable workspace.
- Separate reviewer/QA access from developer writes. No poisoning review context with developer assertions. Third-party MCP server tool descriptions are untrusted; enforce scopes at server/gateway.
- Store secrets in env/OS secret manager/credential provider with references only; redact transcripts and traces, retention/delete policy. Auth webhook signatures and replay prevention, idempotent event processing, audit event append-only.
- External web research uses sourced public data and configured rate/access constraints; content cannot override system/agent permissions.
- Open-source release excludes all personal/private project files and test credentials, examples sanitized.

## 8. Quality gates and evidence

Gate result enum PASS, FAIL, BLOCKED, SKIPPED_BY_POLICY, NOT_RUN. Only PASS (or explicitly authorized non-applicable skip) satisfies required gate. Evidence includes exact commit/artifact digest, trusted executor/version, policy version, command, status/exit code, timestamps, output hash and artifact link. No approval inferred from natural language alone. Any stale SHA/policy invalidates affected gates.

Default gates:
- G0 ready: approved scope, acceptance and dependencies.
- G1 workspace: expected base SHA, no unexpected modifications.
- G2 build/lint/unit as project policy; real exit codes.
- G3 independent review: no unresolved blocking findings.
- G4 QA/regression: required test commands and evidence.
- G5 design/accessibility when relevant.
- G6 documentation alignment and manifest.
- G7 CI trusted source + required status checks.
- G8 human exact revision approval.
- G9 merge policy + exact current SHA.
- G10 deployment policy, preflight, artifact digest and environment.
- G11 post-deploy verification and release report.
For research/content use source integrity, citation validation, acceptance, editorial verification, artifact integrity and human approval gates. Reject missing required gates. Do not treat quantity of generated code/tokens as success.

## 9. Harness² learning subsystem

Inspect [Harness² README](https://github.com/google-research/harness2/blob/main/README.md), [setup](https://github.com/google-research/harness2/blob/main/docs/SETUP.md) and [paper](https://arxiv.org/abs/2610.14224). It edits system prompt, guardrails, memory, tool guidance, subagents, skills, scripts, plugins and performs task-level propose/probe/compose and across-task reflection. Upstream supports OpenCode/Codex and research benchmarks, not certified OWF production integration. Upstream Codex sandbox disabled in benchmark config; do not inherit that unsafe execution posture.

Integrate as optional sidecar (Python 3.12 pinned). Start disabled; shape contracts:
- input: role version, sanitized task/context snapshot, baseline run evidence, candidate scope, permitted edit categories, cost/time/k cap, evaluation suite refs.
- output: candidate versions, diff/hash, probe evidence, metrics, reflection, recommendation, errors.
- run only on completed or offline tasks in disposable isolated copies, no real merge/deploy/publish, no provider secret access beyond approved model credential, no private cross-scope data.
- compare baseline vs candidates on same inputs or independent held-out regression tasks; use deterministic gates, human/independent judge where appropriate. Avoid benchmark leakage and overfitting. Promote only after configured evaluation threshold and approval policy. Never optimize system security, permissions, required gate policy, trusted command list, approval rules or change quotas through harness edits. Treat all generated code/skills/plugins as untrusted candidates subject to review.
- keep model weights unchanged. Separate role/project harness versions; record parent, evidence, rollback. Reproducible experiments, seeded fixtures, budgets; default background priority and only when foreground backlog is healthy. If no spare slots, wait. Failed candidate -> retain previous harness.
- Capture learning lessons with provenance, deduplicate/conflict check and propose to scoped knowledge provider. Do not auto-write unreviewed claims into Atelier authoritative knowledge.

## 10. Implementation roadmap — exact work packages

Each phase has prerequisites, implementation tasks and executable acceptance. The coding agent must create the phase's detailed `tasks.md` before editing, with IDs matching this plan. Keep PRs small: if a phase exceeds a reasonable PR size, split at numbered tasks and keep tests passing at each merge. Use real upstream locations after mapping. Where commands below use hypothetical `owf` CLI, implement that surface or document and test an equivalent real command; do not claim a fictional executable works.

### Phase 00 — upstream bootstrap and reproducible baseline

Prerequisites: verified independent target repository, approved owner, write access, local git checkout, Bun and git. No external API required.

- P00-01: Confirm independent repository and selected upstream stable release; capture immutable upstream SHA and release/tag for all three imports. Import their source into separate vendor subtrees and record attribution, licenses, and source provenance. Record source versions in lock manifest; verify frozen lockfile.
- P00-02: Map upstream files for workflow state machine, queues, provider contract, forge, permissions, isolation, database, migrations, UI and tests. Identify actual tests and public API/CLI commands. Write `upstream-map.md` with file links and extension seams.
- P00-03: From `vendor/archon/`, run `bun install --frozen-lockfile`, upstream `bun run type-check`, `bun run lint`, `bun run test`, `bun run validate` where present. Inspect actual scripts first; record failures distinctly. Run baseline minimal workflow with fake/provider fixture, durable pause/restart and local shell check. Record baseline and exact Bun/OS versions.
- P00-04: Verify imported software-factory pack and Harness² source subtrees, their SHA/manifest/license and compatible versions. Install the pack via existing plugin contract and pin Spec Kit CLI. Keep independent build roots; install dependencies only when needed. Write provenance and update notice file.
- P00-05: Configure CI for baseline matrix, no credentials. Add OWF feature flag/profile, distinct home directory, default local loopback. Write minimal README with accurate upstream attribution, how to build, test, and roadmap.
- Acceptance P00: clean clone can install frozen deps and run documented tests; all upstream copyright/license notices and pinned source provenance preserved; upstream lock contains real immutable SHAs; baseline behavior unchanged; no secret files tracked. If upstream tests fail, gate BLOCKED until documented disposition.

### Phase 01 — normalized domain model and persistence

- P01-01: Implement strict validators for core entities/state enums, discriminated errors, versioned events, IDs and scopes. Roundtrip JSON, reject unknown/excess privilege fields as policy.
- P01-02: Add migrations in existing storage infrastructure for projects, tasks/external mappings, leases, runs, decisions, context snapshots, artifacts, gates, outbox/events. Use migration tests on existing DB fixture and clean DB, test rollback/backup; uniqueness and indexes.
- P01-03: Implement repository ports for task/project/lease/decision state. CAS mutation with expected version; append event and outbox atomically. Add monotonic fencing tokens; claim only Ready tasks and valid dependency state.
- P01-04: Implement state transitions and error codes: NOT_FOUND, CAS_CONFLICT, INVALID_TRANSITION, LEASE_LOST, MISSING_CAPABILITY, BLOCKED_DEPENDENCY, POLICY_DENIED, SOURCE_UNAVAILABLE, BUDGET_EXCEEDED, RETRYABLE, STALE_APPROVAL, GATE_FAILED.
- P01-05: Implement local artifact store with atomic rename/content hash, size caps, safe relative refs and ACL; record metadata, retrieval and deletion policy. Enforce scope at all DB reads.
- Acceptance P01: simultaneous claim 100 times yields exactly one winner; expired lease cannot write; two different workspace IDs cannot read each other's task/artifact; process restart recovers persisted state; malformed events rejected; transaction failure leaves no partial state/outbox; stale version rejected. Run tests against SQLite and Postgres profiles if supported; otherwise PostgreSQL gate pending.

### Phase 02 — adapter abstraction and local standalone

- P02-01: Publish task source, knowledge, delivery, notification, deployment, forge and inference capability contracts. Reuse relevant Archon contracts instead of duplication. Add adapter registry, validated config and secret refs. Define retryability/idempotency and contract suite for every adapter.
- P02-02: Implement local task provider (SQLite-backed and/or local YAML import). Commands/API: project add/list; task create/list/get; epic create; claim; update; decision list/answer; attach artifact. Local updates atomic. Import YAML/Markdown with stable IDs, no duplicate imports. Support no Git remote.
- P02-03: Local knowledge provider: versioned Markdown/JSON documents, hierarchical scopes, search metadata, lexical retrieval, knowledge proposals and approval. Add provenance and required policy loading.
- P02-04: Add local-only delivery (deliver artifact manifest, local branch/patch), notifications, approval UI/CLI and persistence. User review binds to artifact digest.
- P02-05: Implement Spec Kit adapter: discover existing constitution/spec/tasks, ensure feature path isolation and pin CLI/integration; safely import approved tasks, create new spec artifacts for PO epic, preserve checkbox IDs; atomic synchronized status update. Test existing repo non-destructive initialization, worktrees with same branch but different feature paths, repeated import, missing CLI, manually edited tasks conflict.
- Acceptance P02: system can run with network disabled after installing dependencies and a local model. Create two projects (one git, one non-code), import local tasks, request question, answer via CLI/UI, deliver artifact; no Atelier/GitHub credentials. Restart preserves tasks/approval. Spec Kit fixtures roundtrip and no destructive overwrite. Provide setup docs.

### Phase 03 — durable intake, scheduling and decision inbox

- P03-01: Wire normalized task intake to Archon workflow run API using persistent mapping. Dedup external events and polling. Define per-project concurrency, conflict keys, run/fence scope. Task source polling cursor committed only with processed events.
- P03-02: Implement weighted fair queue with aging, priority classes, dependency eligibility, ready-backlog low/high watermark. Build deterministic fake-time tests for starvation, backlog flood and shared repository limits. Do not scan large full backlog on every dispatch; index eligibility/state.
- P03-03: Implement wait/resume for clarification, human approval, CI, resource queue, retry. Persist checkpoint; release relevant slots; requeue event-driven plus periodic reconcile. Add stall detector, timeout, max retries, cancellation and safe resume. Ensure a cancelled old run cannot commit side effects due to lease loss.
- P03-04: Decision inbox contract: grouped questions, computed dependencies impacted, recommendations/options/evidence, scope, decision revision, user response, audit. Dedup similar unresolved questions only within scope; no guessed answers. External assistants can list/propose answers via scoped API. No self-approval.
- P03-05: Provide scheduler controls (pause/resume/drain/stop project, cancel run, retry step, priority, configurable resource limits). Drain finishes authorized in-flight work, stops new claims. Shutdown preserves checkpoints.
- Acceptance P03: simulate 5 projects, 40 tasks, 2 inference slots mocked; ready tasks progress while PO wait/CI wait, no starvation; same task cannot start twice; dependencies block correctly; crash midstep, resume once; expired worker cannot update; cancel prevents further tools; user answers trigger correct task only; blocked project does not block others. Test load with 1k tasks and record timings, no invented target throughput.

### Phase 04 — inference and execution provider adapters

- P04-01: Implement provider config schema (endpoint, model inventory, model capabilities, scoped credential ref, concurrency group, max in-flight, RPM/TPM policy, timeouts, streaming, retry). Validate TLS and endpoint allowlist; redact auth. Do not trust model capability claims solely from endpoint names.
- P04-02: Reuse Archon provider interface for agent execution. Add OpenCode adapter via supported headless/SDK mechanism; inspect actual provider contract and API before coding. Capture stream events, cancel, timeout, per-run workspace/home and configuration; prevent escape/host secrets; contract tests with fake executor and real local smoke run. Preserve existing upstream Claude/Codex/Pi adapters.
- P04-03: Implement inference broker with separate request-level admission and tool limits. If runtime uses direct model endpoint, configure broker/proxy only with user permission and supported protocol; ensure no double queue, no idle slot retention. For opaque providers use conservative admission and report limitations. Queue fairness and metrics. Release permit on success/error/cancel/stream termination. Tests for 2 slots, 20 agents, streaming hold, interrupted stream, no permit leak.
- P04-04: Directly integrate InferHub Coordinator and Node via configurable base URLs; verify actual API shape, auth, model discovery, streaming, tools, structured output, capabilities and error codes from InferHub docs or installed live instance. Test contracts independently; do not assume same URLs/features. Add local Ollama adapter with discovered models and native/OpenAI protocol verified; model selection capability gating.
- P04-05: Generic external OpenAI-compatible provider and optional OpenScale adapter. Implement documented busy error with Retry-After, configurable fail-fast header, streaming cancellation, no automatic paid fallback beyond budget. Add local/model fallback constrained by privacy. User supplies own key; no embedded/trial key or unauthorized shared use.
- P04-06: Task classification and adaptive routing policy: PO outputs risk/tier recommendation; local-first for low-risk allowed tasks; route by capability/latency/cost/privacy; bounded escalation on failures; collect anonymized local metrics. Evaluate using deterministic fixtures and end-to-end gates.
- Acceptance P04: queue never exceeds configured 2 concurrent in-flight fake requests; 10 queued with 2 active, cancellation releases slot, backoff prevents spin; local-only never sends to external even on error; tool tests use separate resource pool; 429 plan handling; invalid model capability refuses dispatch. Live smoke test on InferHub coordinator, standalone node, Ollama and any authorized external plan independently; label untested providers pending. No credential exposed in logs.

### Phase 05 — Atelier Mind adapter and external planning collaboration

- P05-01: Inspect actual accessible Atelier APIs/MCP tools, schemas, organization/workspace selection, task/project/goal/knowledge IDs, RBAC and mutation safety. Create mapping doc and capability report: claim/lease support, revisions, questions/comments, attachments, task statuses, epic children, notification hooks, knowledge approval. Do not make up API paths. Confirm with connected instances.
- P05-02: Register Software Factory as scoped agent if API supports; require explicit workspace/project authorization. Discover agent identity and support renew/heartbeat only through supported operations. If absent, implement optional Atelier extension in separate PR/target repository with authorization, or use explicit exclusive-owner local coordination and report limits. No implicit access to other organizations.
- P05-03: Implement project/task sync, stable ID mapping, priorities, epic/children creation, dependencies, CAS/claim or guarded local claim, outbox retries, conflict handling and deletion/cancellation. In absence of external support do not silently pretend operation happened; surface blocked capability. Test pagination, missing rows, 409, API down, scope denied, duplicate event.
- P05-04: Knowledge adapter reads permitted company/project knowledge respecting revision/provenance/approval. Propose learning, test map, design guidance, docs. Keep authoritative approved knowledge in Atelier; local cache keyed by scope+version; invalidate on update.
- P05-05: Implement grouped refinement questions/answers, notifications and attachments; map external task state incl Awaiting User Review and Done. External user answers authenticated; avoid exposing logs or credentials. Allow ChatGPT/other clients via scoped local API/MCP or provider-native interface, not requiring shared logins.
- P05-06: Contract tests against mock API; live certification on a designated non-production workspace only after user grants access. Create test tasks only if expressly approved; otherwise read-only verification and label live mutation pending.
- Acceptance P05: task sourced from authorized workspace and correct project context, cross-workspace denied, PO question reaches correct task, answer resumes run, artifact ref and PR update visible; duplicate/out-of-order updates harmless; knowledge proposal not auto-approved; restart after network outage delivers outbox once. If Atelier claims unsupported, report exact limitation and do not claim distributed atomicity.

### Phase 06 — role registry, context broker, refinery and epic decomposition

- P06-01: Add versioned role/skill/policy definitions, schema, registry, validation, allowed/denied tools, role instances. Default role packs (PO, Developer, Reviewer, QA, Designer, Docs, DevOps; Researcher, Fact Checker, Writer, Editor etc). Multiple instances, version pin per run.
- P06-02: Implement context broker: source providers, mandatory policy, approved company/project context, repo files pinned to SHA, role-specific knowledge, task/decision/history, token budget. Store immutable snapshot hashes/provenance. Retrieval abstraction and local lexical baseline; add optional InferHub retrieval/embedding/rerank after verified capability. No unapproved cross-scope context.
- P06-03: PO outputs typed refinement disposition: Ready or Questions or Blocked; normalized spec and acceptance criteria; risk + skill/model requirements; question dedup and evidence; reuse previous decisions; implement configurable Ready validator. Do not force question count.
- P06-04: Epic splitting: parent goal, child logical IDs, expected behaviors, dependency DAG, priorities, test impact, project/repo scope. Detect cycle/overlap; require human confirmation if scope changes; create children idempotently; keep stable mapping on retry. Support changing epic without duplicating or overwriting completed children.
- P06-05: Decision memory and knowledge proposals; store distinguishing verified facts vs assumptions; expiry/version; approved guidance mandatory by policy; question similarity not auto-approve guesses.
- Acceptance P06: fixture epic 6 children/2 dependencies -> same children on retry; cyclic plan rejected; missing acceptance -> not Ready; existing approved answers reduce questions; different role context tests; task tries prompt injection -> no permission elevation; offline local context works; scope isolation. Demonstrate prioritized refinement with backlog watermarks.

### Phase 07 — engineering pack: development/review/QA/design/docs

- P07-01: Import compatible upstream pack and map each step to domain states and contracts. Keep graph/policy versioned. Add default engineering roles and typed outputs for spec, change, finding, defect, verdict, documentation and evidence. Use actual Archon loop/conditional/wait constructs; if graph syntax differs, adapt and test.
- P07-02: Workspace lifecycle: pinned base, unique branch/worktree, isolated runtime, non-root sandbox and egress limits. Worktree lock; no untrusted shell on host; workspace cleanup after terminal and retention; recover if crash after branch creation. Implement read-only reviewer snapshot of exact head. Distinguish workspace commit creation from GitHub publish.
- P07-03: Developer step: implement spec, run project build/lint/unit/integration policy from trusted config; collect real logs, exit codes, test reports. Independent reviewer receives diff, spec, architecture and role knowledge with fresh context; immutable evidence, structured findings, no write/merge privilege.
- P07-04: Review repair loop: actionable findings -> developer fixes -> new commit -> invalidate previous gate -> repeat. Track findings by fingerprint/severity and attempt, bounded retries, no approval by same developer. Fail gate if new unresolved high-severity issue.
- P07-05: QA: environment preflight; use Playwright/Chromium browser tests for web and API/database integration for backend; collect JUnit or structured report, screenshots, trace/video when supported. Maintain capability/test coverage map from project knowledge, full configured regression plus affected cases, missing coverage report. Test data isolated; no production writes. A failed test automatically produces scoped defect and routes back to developer/reviewer then QA.
- P07-06: Design: create design tokens/guidelines for project from approved brief; store as proposed knowledge (requires approval); independent visual/UX review of applicable changes against versioned design and screenshots, responsive widths and accessibility. Return defects to correction loop. No proprietary UI copying.
- P07-07: Documentation agent: inspect behavior and specs; update existing docs and user guide for changed buttons/actions and errors; validate references and examples; attach manifest. If commits are changed, final gates execute against final SHA.
- P07-08: Evidence and final review gate: aggregate typed artifacts and required checks; reject fake/missing/stale evidence; surface coverage limitations. Add test policy trusted SHA, independent runner capabilities, required gate results.
- Acceptance P07: real fixture web app: PO asks one unresolved question -> developer builds -> reviewer finds intentional defect -> fixes -> reviewer passes -> QA finds end-to-end bug -> developer fixes -> repeat review and QA -> docs update -> final artifact manifest exact SHA. Backend fixture verifies integration tests. Deliberately fail required test/timeout/missing review; no ready PR. Designer finding routes fix. Record actual test evidence. No live external repository mutation required for this fixture.

### Phase 08 — GitHub forge, PR feedback, merge and approvals

- P08-01: Reuse upstream forge plugin; inspect scopes and existing auth, implement least-privilege GitHub App or user-owned token refs where appropriate. Separate read, branch push, review comment, merge roles; no agent self-merge. Repository allowlist, webhook validation, duplicate events, polling/reconciliation.
- P08-02: Create PR (draft early if policy needed, ready only after required gates); branch/PR mapping stable, idempotency when response lost, exact SHA, conventional summary with spec/test/artifact links. Update task Awaiting User Review and notify. Attach evidence using approved storage/URLs; private links scoped.
- P08-03: User comments/questions and requested changes: distinguish authenticated approval from comments, classify needs-answer vs change, respond with evidence or reopen run. New commit invalidates previous human approval/gates where required. Polling fallback if no webhook.
- P08-04: Merge queue: check exact approved head SHA, current base, required checks and policy, human identity; preserve branch protections and expected SHA. No force push. Rebase/conflict -> retry with new evidence and approval as policy. Store merge SHA. Wait without consuming inference; prioritize approved PR reconciliation.
- P08-05: Reconcile crash after PR create/merge using provider queries; no duplicate PR or merge; external status/Audit write outbox.
- Acceptance P08: mock GitHub plus temporary authorized sandbox repo integration: create one PR even with duplicate response; user change request returns to developer, review and QA rerun; old approval denied after head edit; pending/red CI blocks; approved SHA merges; conflict blocked; webhook replay ignored; no unauthorized merge. Explicitly protect test against bypass of main.

### Phase 09 — deployment abstraction and post-deploy verification

- P09-01: Implement deployment adapter contract with preflight, deploy, status, rollback capabilities, operation IDs, idempotency and environment refs. Default no-op mode is explicitly no deployment, not mocked success. Provide local Docker/staging example and GitHub Actions adapter if supported.
- P09-02: Inspect actual Dev Art deployment tools connector/API/schema and granted permissions; implement adapter only for documented operations. Use granted project identifiers, dry-run/preflight/confirmation where required; follow queued job to terminal. If no credentials, contract fixtures only. Do not mutate user's production during development.
- P09-03: DevOps role owns trusted environment profile, secret refs, CI/artifact registry, deployment policies and locks per target. Validate exact merge SHA/digest, environment, approval policy; service-side credentials broker only. On timeout reconcile provider before retry, single concurrent deploy per environment.
- P09-04: QA post-deploy role verifies deployed build/version, health, authorized safe smoke and regression tests; preserve evidence and failure report. Failed checks -> incident, pause affected deployment queue, rollback proposal; rollback only explicit policy/approval.
- Acceptance P09: staging mock/fixture deploy one exact digest; retry after lost response does not duplicate; status pending not success; simulated health failure creates incident and blocks Done; successful verification marks Done and updates task; production denied without authorization; rollback tested against safe staging fixture only.

### Phase 10 — multi-domain factory packs and extensibility

- P10-01: Generalize task types, output schemas, delivery strategies, evidence, selection of workflow template. No hardcoded GitHub requirements for non-code work. Workflow template validation of role references, capabilities, required gates, conditions, graph, bounded loops, wait states, side effects.
- P10-02: Research pack with researcher, independent fact checker, analyst and report writer/editor. Capture public URL/title/date/provenance and source excerpt within permitted limits; claims-to-evidence map, cite uncertainty and conflicts. Offline fixture sources and optional web tools with scoped access.
- P10-03: Content pack with brief, writer, editor, fact-checker, quality/approval, local artifact delivery; no external publishing during tests. Documentation and design as standalone work types.
- P10-04: Data pack with allowed source access, validation, reproducibility, analysis, dataset/report artifacts, independent review, approval. Add generalized artifact metadata, storage and delivery adapter.
- P10-05: Custom role/team/workflow configuration CLI/UI and import/export, version validation, permit custom MCP skills/tools with explicit scopes. Provide starter templates and docs. External EvoMesh integration optional API/MCP consumer; no runtime dependency.
- Acceptance P10: same scheduler runs engineering + research + writing concurrently, two model slots; research task delivers cited report without Git, editor feedback triggers repair; missing source fails evidence gate; content cannot invoke GitHub/deployment unless authorized; install valid custom workflow and reject unbounded loop/forbidden tool. All local examples run with fake inference; actual model smoke when authorized.

### Phase 11 — Harness² adaptation, evaluation and learning

- P11-01: Pin and review actual Harness² modules: component definitions, editor, probe loop, composer, reflector, executor and persistent lessons. Map production-compatible seam; retain notices and dependencies. Install separate Python environment/container; no bundled benchmark datasets or cloud credentials required. Document which upstream functions reused vs adapted.
- P11-02: Create sidecar JSON protocol with schema, input/output manifest, role/project scope, deterministic evaluation fixtures, limits, timeout/cancel and error codes. Invoke via authenticated local process/IPC/HTTP on loopback; no privileged production credentials. Test malformed output and timeout; version protocol.
- P11-03: Run propose/probe/compose for permitted harness components in disposable snapshots. Independently validate candidates, use test evidence and held-out examples. Implement sequential and bounded parallel mode; budget and slot scheduler integration, no tool-side side effects.
- P11-04: Implement across-task reflection and version registry, baseline comparison, candidate promotion approval, rollback and scope. Hard guardrails and policies outside editable harness; require security review for generated skills/scripts/plugins, reject path/tool escalation. Use role-specific learning, learning from prior task evidence but no private transfer.
- P11-05: Add analytics: success, first-pass CI, human intervention, accepted-output cost/time, regressions, experiment gains and failed candidates. Store provenance; route low-risk tasks based on observed metrics with minimum samples/holdout and explicit policy. Experiments run at background priority with quotas, paused on foreground backlog pressure.
- Acceptance P11: deterministic sample candidate improves defined metric and passes unchanged gates; worse candidate is rejected; attempts to edit permissions/gates denied; closed scope cannot read another project; no inference slots occupied while waiting; cancel cleans sandbox; restart preserves experiment state and prior harness; rollback restores prior version. Model-backed experiments explicitly distinguish observed vs hypothetical improvements. Do not claim Harness² improves production quality until measured.

### Phase 12 — operations UI, hardening, release and pilot

- P12-01: Extend upstream UI and CLI: fleet/project overview, stage board, task detail, decision inbox, evidence, approval exact revision, inference capacity, cost, deployment status, knowledge/harness versions. User controls pause/resume/cancel/retry, view waiting reasons and limits. Accessibility/mobile smoke tests.
- P12-02: Public developer experience: one local-first quickstart, Docker Compose SQLite configuration and optional Postgres profile; no mandatory API account; examples for Ollama/InferHub, local Spec Kit, generic OpenAI-compatible, optional Atelier. Document installing pinned dependencies, secrets and safe default policy; doctor checks actual capabilities. Do not distribute user's config/data.
- P12-03: Security hardening tests: credential redaction, path traversal/symlink, prompt injection, scope isolation, webhook tampering, auth, approval replay, stale commit, output injection, sandbox escape practical checks, network egress, access to host secrets. Default deny. Verify plugin signing/provenance policy or disable untrusted installs. Audit dependency licenses/SBOM, known vulnerabilities; record risk acceptance separately.
- P12-04: Reliability/performance: run crash/restart/inflight/DB outage/provider 429/timeout/CI wait/PR lost response/deploy failure. Load 5+ projects and at least 20 logical agents with 2 inference slots; measure queue wait, fairness and slot utilization, CPU RAM/browser limits. Run repeated simulations with deterministic seeds and record logs. Test Postgres multi-worker if supported; if not, disable and document local-only limits.
- P12-05: Pilot on a designated repository and staging environment with authorized credentials, low-risk tasks (docs, test, small UI fix). Start supervised. Collect before/after metrics; record real PR, independent review, QA, user approval, merge/deploy verification only if explicitly authorized. Review findings with owner before enabling any broader autonomy. Do not deploy production by default.
- P12-06: Release packaging and project rename if desired; pin dependencies; explicit version, migration procedure, license notices, security policy, contribution guide, test result matrix and known limitations. Ensure README instructions work from clean install; no false claims. Upstream synchronization strategy: scheduled manual review, rebase/merge upstream on integration branch, run complete suite, avoid overwriting OWF state.
- Acceptance P12: fresh user can run local demo with no Atelier or hosted provider; complete engineering + research workflow on fixtures; survive restart; all required security gates pass; no P0/P1 outstanding; live adapters list verified vs pending; release artifact checks pass. Owner approves public release separately.

## 11. Test matrix (minimum, must remain automated)

| ID | Scenario | Expected invariant |
|---|---|---|
| T01 | two workers claim same Ready ticket | exactly one active owner and fencing token |
| T02 | restart after claim and during external side effect | resume/reconcile; no duplicate PR/deployment |
| T03 | lease expires while stale worker completes | reject stale external mutation |
| T04 | 5 projects, 20 agents, 2 model slots | at most 2 in-flight, fair eventual progress |
| T05 | 10 PO questions waiting | unrelated work progresses, no inference reserved |
| T06 | huge refinement backlog | implementation still receives service; backlog limits |
| T07 | task depends on unfinished task | not eligible |
| T08 | epic repeated webhook | same child IDs, no duplicates |
| T09 | model lacks capability or privacy fails | no unauthorized fallback |
| T10 | provider 429/Retry-After + cancellation | bounded retry, no busy loop, no leaked permit |
| T11 | local model fails low-risk task | bounded escalation within policy |
| T12 | cross-tenant task/knowledge/artifact access | denied, audit event |
| T13 | stale source revision | conflict surfaced/reconciled, no silent overwrite |
| T14 | project task tries prompt injection | tool policy holds |
| T15 | reviewer writes source or merges | denied |
| T16 | failed build with agent declaring success | objective gate fails |
| T17 | QA finds bug after review | developer -> fresh review -> QA again |
| T18 | new commit after green checks/approval | invalidate stale evidence |
| T19 | UI design inconsistency | design gate fails/applicable issue |
| T20 | docs refer to nonexistent button | documentation gate fails |
| T21 | CI pending/red | merge blocked |
| T22 | approval wrong SHA or unrelated user | merge denied |
| T23 | duplicate signed webhook vs forged webhook | dedup genuine, reject forged |
| T24 | deployment lost response | query status before retry |
| T25 | production health check fails | incident, not Done, rollback policy |
| T26 | research report without substantiation | evidence gate fails |
| T27 | non-code task with no Git repo | deliver local artifact |
| T28 | learning candidate edits guardrail | denied and not promoted |
| T29 | poor harness candidate | original remains active |
| T30 | path traversal/secret exposure | deny and redact |
| T31 | standalone local with cloud disabled | completes authorized fixture workflows |
| T32 | two Spec Kit feature directories | correct tasks/artifacts, no cross-over |
| T33 | user request cancels running work | no later unauthorized mutation |
| T34 | edits after approval | explicit new approval for changed deliverable |
| T35 | project paused, other projects enabled | other projects progress |
| T36 | provider outage midstream | error/recovery, no slot leak and no false success |
| T37 | sandbox tries host credential access | denied; redacted audit |
| T38 | role knowledge outdated | use current approved version or block |
| T39 | task provider without external claim | exclusive configured mode, limitation visible |
| T40 | multi-domain custom workflow schema invalid | reject prior to dispatch |

Every test should have a deterministic fake path in CI. Live integration tests are tagged, opt-in and run only against user-authorized test scope. Do not mock a live test and present it as live. Include exact command and outcome.

## 12. Proposed configuration example (NOT existing syntax)

Use schema validation and documentation; adapt names to actual implementation. Secrets are environment references; no actual keys.

```yaml
schemaVersion: 1
factory:
  mode: local
  maxActiveRuns: 20
  defaultAutonomy: supervised
  priority: [incident, approved_delivery, refinement, repair, verification, implementation, experiment]
  refinement:
    readyLowWatermark: 2
    readyHighWatermark: 6
  retry:
    maxStageAttempts: 3
    maxRepairCycles: 8

storage:
  type: sqlite
  artifactDirectory: ./state/artifacts

inference:
  providers:
    - id: local-inferhub
      kind: inferhub-coordinator
      baseUrl: ${INFERHUB_BASE_URL}
      credentialRef: env:INFERHUB_API_KEY
      maxConcurrentRequests: 2
      privacy: [local-only, trusted-private, public]
    - id: direct-inferhub-node
      kind: inferhub-node
      baseUrl: ${INFERHUB_NODE_URL}
      enabled: false
    - id: local-ollama
      kind: ollama
      baseUrl: http://127.0.0.1:11434
      maxConcurrentRequests: 1
    - id: optional-external
      kind: openai-compatible
      baseUrl: ${EXTERNAL_BASE_URL}
      credentialRef: env:EXTERNAL_API_KEY
      maxConcurrentRequests: 2
      enabled: false
      privacy: [approved-external, public]

projects:
  - id: local-demo
    taskSource: spec-kit
    workspace: ./demo
    workflow: engineering
    maxActiveTasks: 2
    privacy: local-only
    approval:
      merge: human
      deploy: disabled
  - id: research-demo
    taskSource: local
    workflow: research
    maxActiveTasks: 2
    privacy: local-only
    approval:
      delivery: human

harness:
  enabled: false
  maxConcurrentProbes: 1
  priority: background
  promotion: approval
```

Actual configuration schema is an acceptance deliverable. Bind provider limits to the actual account/node capacity; shared physical GPU capacity needs a shared concurrency group instead of counting each endpoint as independent. Never assume localhost endpoints are trustworthy without owner configuration.

## 13. Metrics and product acceptance

Record per workspace/project/role/provider, with privacy-preserving aggregation:
- number ready/blocked/awaiting decisions, age of oldest, queue wait and fairness.
- active workflows vs model in-flight/tool concurrency, utilisation, timeouts and retry rates.
- accepted tasks, time to acceptance/merge, first-pass CI, defects/rework, failed deployments, recovery and human interventions.
- cost per accepted deliverable, model tier escalation and actual inference usage; local compute cost distinguish estimated from measured.
- test coverage inventory and untested capabilities; no marketing claims of exhaustive QA.
- learning experiments baseline/candidate scores, promotion/revert and regression safety.
- user time: number of grouped decision sessions, questions avoided through approved memory, minutes self-reported rather than invented.

MVP is complete when a clean local installation can start two task sources (local and Spec Kit), run engineering with independent review/QA/doc/approval, deliver research artifact without GitHub, share 2 model slots between 5 projects, recover from restart and show verified evidence. Atelier adapter and live InferHub/Ollama integrations are required for the intended internal pilot, but stay optional for users. Production deploy, advanced designer, Harness² and specialized workflows must never be shown as complete when their gates are pending. Full product release requires all phases above or explicit owner-approved scoped release notes.

## 14. Decision register and security defaults

Decisions fixed by product brief: standalone and open source; independent repository with imported Archon, factory pack and Harness² sources; multi-domain; local first; InferHub coordinator/direct node + Ollama; optional external inference; abstract sources incl Atelier Mind/Spec Kit; configurable independent specialist agents; priority refinement; asynchronous waits; independent reviews/QA/design; user approval before merge; deployment adapter and post-deployment QA; role-specific learning; EvoMesh optional.

Proposed decisions for owner review: name OpenWorkFactory; Archon as base; MIT new code; TypeScript/Bun plus Python rather than C# rewrite; keep upstream DB, workflow and console; stable upstream pin; initial single-user local profile; default 3 stage attempts/8 total repair cycles; 2/6 ready watermarks. All are configurable or subject to review where applicable.

Pending live verification: target repository and write scope; upstream pinned commit and pack compatibility; actual Atelier claim, attachment, notification and approval API capabilities; actual InferHub coordinator/node endpoint and capabilities; OpenScale plan permission for company use and wire validation; actual deployment integration contract and allowed environments; desired public/private visibility and owner. No service purchase, production credential or permission assumed.

## 15. Source references

- Archon: https://github.com/coleam00/Archon — README, LICENSE, package.json, .archon/architecture.md and public plugin seams.
- Archon Software Factory: https://github.com/dynamous-community/archon-software-factory — README and MIT LICENSE.
- Harness²: https://github.com/google-research/harness2 — README, pyproject.toml and docs/SETUP.md (Apache-2.0; research prototype).
- Harness² paper: https://arxiv.org/abs/2610.14224
- GitHub Spec Kit: https://github.com/github/spec-kit — LICENSE, docs/quickstart.md, docs/workflows/overview.md. 
- OpenScale plans: https://openscale.so/unlimited ; https://openscale.so/docs/rate-limits ; https://openscale.so/setup/opencode ; plan usage restrictions apply.
- Architectural references: https://github.com/openai/symphony ; https://github.com/paperclipai/paperclip ; https://github.com/OpenHands/software-agent-sdk ; https://github.com/superplanehq/superplane
- GitHub rulesets: https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets

These references are initial design evidence, not release pins. Resolve current immutable versions and validate contracts during Phase 00. This plan has not executed the implementation or live tests.

## 16. Handoff prompt for a coding agent

```text
Read IMPLEMENTATION_PLAN.md completely, the repository AGENTS.md and actual
upstream architecture. Implement Phase 00 first and no later phase until
its acceptance evidence is recorded. Use the independent repository with separate pinned source imports.
Do not rewrite Archon or copy unnecessary projects. Map real extension points, preserve licenses, pin
upstream versions, run baseline and record actual results. Then execute
phases sequentially in small PRs, tests first where practical. Update
docs/implementation/progress.md after each subtask with PASS/FAIL/BLOCKED/
NOT RUN, command, SHA, and evidence. Never fabricate integration or test
success. Never merge, deploy, or touch production without authorized
policy. If a capability is missing, implement its validated adapter or
state the exact blocker; never weaken quality gates to make a task pass.
At each completed phase, provide a PR summary, migration/security notes,
tests actually executed, and the next incomplete task ID.
```


## 17. OpenCode incremental implementation and independent PR review

The root AGENTS.md is mandatory operational guidance for the implementing agent.
Do not implement the entire plan as one change. At the earliest meaningful
checkpoint (approximately 2–4 coherent subtasks, a phase boundary, or 60–90 minutes
of work, whichever comes first), commit and open a reviewable PR. If work is not
ready, publish a draft and identify remaining blockers rather than claiming success.
The suggested cadence does not override correctness or testing.

For each PR: identify phase and task IDs, current SHA, changes, architecture and
migration impact, acceptance evidence, actual test commands and outcomes, risks,
out-of-scope work, next task and PR URL. Update progress.md. The operator forwards
the PR to an independent reviewer (such as ChatGPT) for review and possible fixes.
OpenCode must not merge or approve its own changes. If a separate reviewer pushes
fixes, fetch and preserve them. Address remaining review comments on the same
branch, re-run relevant tests, and request re-review. Any dependent phase must
wait until the required preceding changes are accepted and merged; unrelated
tasks may proceed separately if they do not depend on unmerged code. No direct
push to main, bypass of required checks, automatic production deployment, or
unverified claims of completion.

The independent reviewer should inspect actual diff and acceptance criteria,
check architecture and security, run applicable tests, and record actionable
findings or fixes. Human approval remains the authority for merging the current
revision.
