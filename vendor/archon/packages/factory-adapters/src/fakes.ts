import {
  type ArtifactAttachment,
  type DecisionInput,
  type DecisionRequest,
  FactoryError,
  type KnowledgeCandidate,
  type KnowledgeCapabilities,
  type KnowledgeDocument,
  type KnowledgeFilters,
  type KnowledgeHit,
  type KnowledgeProvider,
  type NewTaskInput,
  type Page,
  type Project,
  type Scope,
  type SourceClaim,
  type SourceRef,
  type Task,
  type TaskPatch,
  type TaskSourceAdapter,
  type TaskSourceCapabilities,
  newId,
  newTaskInputSchema,
  decisionInputSchema,
} from '@archon/factory-contracts';
import { createHash } from 'node:crypto';
import { InMemoryIdempotencyLedger } from './idempotency';

/**
 * In-memory adapters for contract tests and for wiring code before a real
 * source exists. They keep the port's semantics (versions, claims, idempotency,
 * not_found) but no I/O. Capabilities are configurable so a test can switch any
 * of them off.
 */

export const ALL_TASK_SOURCE_CAPABILITIES: TaskSourceCapabilities = {
  atomicClaim: true,
  events: true,
  decisions: true,
  attachments: true,
  epics: true,
  writeBack: true,
};

interface StoredTask {
  task: Task;
  version: number;
  claim?: SourceClaim;
}

export class FakeTaskSource implements TaskSourceAdapter {
  readonly source: string;
  private readonly caps: TaskSourceCapabilities;
  private readonly projects: Project[] = [];
  private readonly tasks = new Map<string, StoredTask>();
  private readonly decisions = new Map<string, DecisionRequest[]>();
  private readonly attachments = new Map<string, ArtifactAttachment[]>();
  private readonly ledger = new InMemoryIdempotencyLedger();
  private readonly pageSize: number;
  private readonly now: () => Date;
  /** Every write that reached the fake's state, for tests asserting "exactly once". */
  readonly writes: string[] = [];

  constructor(
    options: {
      source?: string;
      capabilities?: Partial<TaskSourceCapabilities>;
      pageSize?: number;
      now?: () => Date;
    } = {}
  ) {
    this.source = options.source ?? 'fake';
    this.caps = { ...ALL_TASK_SOURCE_CAPABILITIES, ...options.capabilities };
    this.pageSize = options.pageSize ?? 50;
    this.now = options.now ?? (() => new Date());
  }

  addProject(project: Project): void {
    this.projects.push(structuredClone(project));
  }

  addTask(task: Task): SourceRef {
    this.tasks.set(task.externalId, { task: structuredClone(task), version: 1 });
    return this.refOf(task.externalId);
  }

  private refOf(externalId: string): SourceRef {
    const stored = this.tasks.get(externalId);
    return {
      source: this.source,
      externalId,
      ...(stored ? { version: String(stored.version) } : {}),
    };
  }

  private stored(ref: SourceRef): StoredTask {
    const stored = this.tasks.get(ref.externalId);
    if (!stored)
      throw new FactoryError('not_found', `${this.source} has no task ${ref.externalId}`);
    return stored;
  }

  private page<T>(items: T[], cursor?: string): Page<T> {
    const start = cursor ? Number.parseInt(cursor, 10) : 0;
    if (!Number.isInteger(start) || start < 0 || start > items.length) {
      throw new FactoryError('validation_failed', `invalid cursor ${cursor}`);
    }
    const end = start + this.pageSize;
    return {
      items: structuredClone(items.slice(start, end)),
      ...(end < items.length ? { nextCursor: String(end) } : {}),
    };
  }

  async capabilities(): Promise<TaskSourceCapabilities> {
    return { ...this.caps };
  }

  async listProjects(cursor?: string): Promise<Page<Project>> {
    return this.page(this.projects, cursor);
  }

  async listTasks(scope: Scope, cursor?: string): Promise<Page<Task>> {
    const items = [...this.tasks.values()]
      .map(s => s.task)
      .filter(t => t.workspaceId === scope.workspaceId && t.projectId === scope.projectId)
      .sort((a, b) => a.externalId.localeCompare(b.externalId));
    return this.page(items, cursor);
  }

  async getTask(ref: SourceRef): Promise<Task> {
    return structuredClone(this.stored(ref).task);
  }

  claimTask(ref: SourceRef, claim: SourceClaim, idem: string): Promise<{ version: string }> {
    return this.ledger.run(`claim:${ref.externalId}`, idem, claim, async () => {
      const stored = this.stored(ref);
      const now = this.now().toISOString();
      if (stored.claim && stored.claim.runId !== claim.runId && stored.claim.expiresAt > now) {
        throw new FactoryError(
          'conflict',
          `${ref.externalId} is claimed by run ${stored.claim.runId}`,
          true
        );
      }
      if (stored.claim && claim.fence < stored.claim.fence) {
        throw new FactoryError(
          'stale_fencing_token',
          `fence ${claim.fence} is older than ${stored.claim.fence}`
        );
      }
      stored.claim = { ...claim };
      stored.version++;
      this.writes.push(`claim ${ref.externalId}`);
      return { version: String(stored.version) };
    });
  }

  updateTask(
    ref: SourceRef,
    patch: TaskPatch,
    expectedVersion: string,
    idem: string
  ): Promise<Task> {
    return this.ledger.run(
      `update:${ref.externalId}`,
      idem,
      { patch, expectedVersion },
      async () => {
        const stored = this.stored(ref);
        if (String(stored.version) !== expectedVersion) {
          throw new FactoryError(
            'version_conflict',
            `${ref.externalId} is at version ${stored.version}, not ${expectedVersion}`,
            true,
            { currentVersion: String(stored.version), expectedVersion }
          );
        }
        stored.task = { ...stored.task, ...patch, updatedAt: this.now().toISOString() };
        stored.version++;
        this.writes.push(`update ${ref.externalId}`);
        return structuredClone(stored.task);
      }
    );
  }

  createChildTask(epic: SourceRef, input: NewTaskInput, idem: string): Promise<SourceRef> {
    return this.ledger.run(`child:${epic.externalId}`, idem, input, async () => {
      const parent = this.stored(epic).task;
      const parsed = newTaskInputSchema.parse(input);
      const externalId = `${parent.externalId}/child-${this.tasks.size + 1}`;
      const now = this.now().toISOString();
      this.tasks.set(externalId, {
        version: 1,
        task: {
          ...parsed,
          schemaVersion: 1,
          id: newId(),
          workspaceId: parent.workspaceId,
          projectId: parent.projectId,
          sourceType: parent.sourceType,
          externalId,
          externalVersion: '1',
          parentEpicId: parent.id,
          dependencies: [],
          status: 'DISCOVERED',
          generation: 0,
          createdAt: now,
          updatedAt: now,
        },
      });
      this.writes.push(`child ${externalId}`);
      return this.refOf(externalId);
    });
  }

  requestDecision(ref: SourceRef, input: DecisionInput, idem: string): Promise<SourceRef> {
    return this.ledger.run(`decision:${ref.externalId}`, idem, input, async () => {
      const task = this.stored(ref).task;
      const parsed = decisionInputSchema.parse(input);
      const list = this.decisions.get(ref.externalId) ?? [];
      const id = newId();
      list.push({
        schemaVersion: 1,
        id,
        taskId: task.id,
        runId: newId(),
        type: parsed.type,
        question: parsed.question,
        options: parsed.options,
        recommendation: parsed.recommendation,
        consequence: parsed.consequence,
        blockingScope: 'task',
        status: 'open',
        decisionVersion: 1,
        evidenceRefs: [],
      });
      this.decisions.set(ref.externalId, list);
      this.writes.push(`decision ${ref.externalId}`);
      return { source: this.source, externalId: `${ref.externalId}#decision-${id}` };
    });
  }

  async listDecisions(ref: SourceRef, cursor?: string): Promise<Page<DecisionRequest>> {
    this.stored(ref);
    return this.page(this.decisions.get(ref.externalId) ?? [], cursor);
  }

  attachArtifact(ref: SourceRef, artifact: ArtifactAttachment, idem: string): Promise<SourceRef> {
    return this.ledger.run(`attach:${ref.externalId}`, idem, artifact, async () => {
      this.stored(ref);
      const list = this.attachments.get(ref.externalId) ?? [];
      list.push({ ...artifact });
      this.attachments.set(ref.externalId, list);
      this.writes.push(`attach ${ref.externalId}`);
      return {
        source: this.source,
        externalId: `${ref.externalId}#artifact-${artifact.artifactId}`,
      };
    });
  }

  attachmentsOf(externalId: string): ArtifactAttachment[] {
    return structuredClone(this.attachments.get(externalId) ?? []);
  }

  releaseClaim(ref: SourceRef, claim: SourceClaim, idem: string): Promise<void> {
    return this.ledger.run(`release:${ref.externalId}`, idem, claim, async () => {
      const stored = this.stored(ref);
      if (
        !stored.claim ||
        stored.claim.runId !== claim.runId ||
        stored.claim.fence !== claim.fence
      ) {
        throw new FactoryError(
          'lease_lost',
          `${ref.externalId} is not claimed by run ${claim.runId}`
        );
      }
      stored.claim = undefined;
      stored.version++;
      this.writes.push(`release ${ref.externalId}`);
    });
  }
}

/** A knowledge provider over an in-memory document list with naive term scoring. */
export class FakeKnowledgeProvider implements KnowledgeProvider {
  readonly source: string;
  private readonly caps: KnowledgeCapabilities;
  private readonly docs: KnowledgeDocument[] = [];
  private readonly ledger = new InMemoryIdempotencyLedger();

  constructor(options: { source?: string; capabilities?: Partial<KnowledgeCapabilities> } = {}) {
    this.source = options.source ?? 'fake-knowledge';
    this.caps = { search: true, versions: true, propose: true, ...options.capabilities };
  }

  add(doc: KnowledgeDocument): void {
    this.docs.push(structuredClone(doc));
  }

  async capabilities(): Promise<KnowledgeCapabilities> {
    return { ...this.caps };
  }

  private visible(scope: Scope): KnowledgeDocument[] {
    return this.docs.filter(
      d => d.scope === `workspace:${scope.workspaceId}` || d.scope === `project:${scope.projectId}`
    );
  }

  async search(
    scope: Scope,
    query: string,
    filters: KnowledgeFilters = {}
  ): Promise<KnowledgeHit[]> {
    const terms = query.toLowerCase().split(/\W+/).filter(Boolean);
    const approvedOnly = filters.approvedOnly ?? true;
    return this.visible(scope)
      .filter(d => !approvedOnly || d.status === 'approved')
      .filter(d => !filters.categories || filters.categories.includes(d.category))
      .map(d => {
        const text = `${d.title} ${d.body}`.toLowerCase();
        return { document: structuredClone(d), score: terms.filter(t => text.includes(t)).length };
      })
      .filter(h => h.score > 0)
      .sort((a, b) => b.score - a.score || a.document.id.localeCompare(b.document.id))
      .slice(0, filters.limit ?? 10);
  }

  async get(scope: Scope, id: string, version?: string): Promise<KnowledgeDocument> {
    const doc = this.visible(scope).find(
      d => d.id === id && (version === undefined || d.version === version)
    );
    if (!doc)
      throw new FactoryError(
        'not_found',
        `no knowledge ${id}${version ? `@${version}` : ''} in this scope`
      );
    return structuredClone(doc);
  }

  propose(scope: Scope, candidate: KnowledgeCandidate, idem: string): Promise<SourceRef> {
    return this.ledger.run(`propose:${scope.projectId}`, idem, candidate, async () => {
      const id = newId();
      this.docs.push({
        id,
        version: '1',
        scope: `project:${scope.projectId}`,
        category: candidate.category,
        title: candidate.title,
        body: candidate.body,
        sourceRef: candidate.sourceRef,
        status: 'proposed',
        contentHash: createHash('sha256').update(candidate.body).digest('hex'),
      });
      return { source: this.source, externalId: id, version: '1' };
    });
  }
}
