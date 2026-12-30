> Reference only. Follow AGENTS.md and the selected individual task for execution. Proposed code paths and APIs are not verified implementation.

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

