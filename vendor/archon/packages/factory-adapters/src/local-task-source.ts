import {
  type ArtifactAttachment,
  type DecisionInput,
  type DecisionRequest,
  FactoryError,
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
} from '@archon/factory-contracts';
import {
  type FactoryDb,
  projectRepository,
  sqlIdempotencyLedger,
  taskRepository,
  transitionTask,
} from '@archon/factory-store';

/**
 * The local task source: OWF's own database is the source of truth, so its
 * tasks need no external system and no network.
 *
 * Capabilities: `epics` and `writeBack`. It has no `atomicClaim` of its own:
 * per architecture §4.3, OWF then claims locally (`claimService`), which for this
 * source is the only claim there is. Decisions and attachments arrive in P02-02b.
 *
 * Refs are `{source: 'local', externalId, version}` where `version` is the
 * task's storage version. A patch changes either the status (through the state
 * machine) or other fields, not both at once, so each stays one atomic write.
 */
export class LocalTaskSource implements TaskSourceAdapter {
  readonly source = 'local';
  private readonly ledger;
  private readonly tasks;
  private readonly projects;

  constructor(
    private readonly db: FactoryDb,
    private readonly workspaceId: string,
    private readonly options: { clock?: () => Date; pageSize?: number } = {}
  ) {
    this.ledger = sqlIdempotencyLedger(db, workspaceId, { clock: options.clock });
    this.tasks = taskRepository(db, workspaceId);
    this.projects = projectRepository(db, workspaceId);
  }

  private now(): string {
    return (this.options.clock ?? (() => new Date()))().toISOString();
  }

  private ref(task: Task, version: number): SourceRef {
    return { source: this.source, externalId: task.externalId, version: String(version) };
  }

  private async find(ref: SourceRef) {
    const found = await this.tasks.getByExternalId('local', ref.externalId);
    if (!found)
      throw new FactoryError('not_found', `no local task ${ref.externalId} in this workspace`);
    return found;
  }

  private page<T>(items: T[], cursor?: string): Page<T> {
    const size = this.options.pageSize ?? 100;
    const start = cursor ? Number.parseInt(cursor, 10) : 0;
    if (!Number.isInteger(start) || start < 0 || start > items.length) {
      throw new FactoryError('validation_failed', `invalid cursor ${cursor}`);
    }
    const end = start + size;
    return {
      items: items.slice(start, end),
      ...(end < items.length ? { nextCursor: String(end) } : {}),
    };
  }

  async capabilities(): Promise<TaskSourceCapabilities> {
    return {
      atomicClaim: false,
      events: false,
      decisions: false,
      attachments: false,
      epics: true,
      writeBack: true,
    };
  }

  async listProjects(cursor?: string): Promise<Page<Project>> {
    return this.page(await this.projects.list(), cursor);
  }

  async listTasks(scope: Scope, cursor?: string): Promise<Page<Task>> {
    if (scope.workspaceId !== this.workspaceId) return { items: [] };
    const all = (await this.tasks.listByProject(scope.projectId)).map(v => v.task);
    all.sort((a, b) => a.externalId.localeCompare(b.externalId));
    return this.page(all, cursor);
  }

  async getTask(ref: SourceRef): Promise<Task> {
    return (await this.find(ref)).task;
  }

  /** Create a top-level local task (`owf task create`); `externalId` defaults to `LOCAL-<id>`. */
  async createTask(
    projectId: string,
    input: NewTaskInput & { externalId?: string; dependencies?: string[]; status?: Task['status'] },
    idem: string
  ): Promise<SourceRef> {
    return this.ledger.run(`create:${projectId}`, idem, input, async () => {
      const parsed = newTaskInputSchema.parse({
        title: input.title,
        description: input.description,
        type: input.type,
        priority: input.priority,
        risk: input.risk,
        acceptanceCriteria: input.acceptanceCriteria,
      });
      const id = newId();
      const now = this.now();
      const created = await this.tasks.create({
        ...parsed,
        schemaVersion: 1,
        id,
        workspaceId: this.workspaceId,
        projectId,
        sourceType: 'local',
        externalId: input.externalId ?? `LOCAL-${id}`,
        externalVersion: '1',
        dependencies: input.dependencies ?? [],
        status: input.status ?? 'DISCOVERED',
        generation: 0,
        createdAt: now,
        updatedAt: now,
      });
      return this.ref(created.task, created.version);
    });
  }

  async claimTask(
    _ref: SourceRef,
    _claim: SourceClaim,
    _idem: string
  ): Promise<{ version: string }> {
    throw new FactoryError(
      'missing_capability',
      'local tasks are claimed through the OWF claim service'
    );
  }

  async releaseClaim(_ref: SourceRef, _claim: SourceClaim, _idem: string): Promise<void> {
    throw new FactoryError(
      'missing_capability',
      'local tasks are claimed through the OWF claim service'
    );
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
        const current = await this.find(ref);
        const expected = Number.parseInt(expectedVersion, 10);
        if (!Number.isInteger(expected)) {
          throw new FactoryError(
            'validation_failed',
            `expected version ${expectedVersion} is not a number`
          );
        }
        const { status, ...fields } = patch;
        if (status !== undefined && Object.keys(fields).length > 0) {
          throw new FactoryError(
            'validation_failed',
            'change the status separately from other fields'
          );
        }
        if (status !== undefined) {
          await transitionTask(
            this.db,
            this.workspaceId,
            { taskId: current.task.id, expectedVersion: expected, to: status },
            { clock: this.options.clock }
          );
          return (await this.find(ref)).task;
        }
        const updated = await this.tasks.update(
          { ...current.task, ...fields, updatedAt: this.now() },
          expected
        );
        return updated.task;
      }
    );
  }

  createChildTask(epic: SourceRef, input: NewTaskInput, idem: string): Promise<SourceRef> {
    return this.ledger.run(`child:${epic.externalId}`, idem, input, async () => {
      const parent = (await this.find(epic)).task;
      if (parent.type !== 'epic') {
        throw new FactoryError(
          'validation_failed',
          `${epic.externalId} is a ${parent.type}, not an epic`
        );
      }
      const parsed = newTaskInputSchema.parse(input);
      const id = newId();
      const now = this.now();
      const created = await this.tasks.create({
        ...parsed,
        schemaVersion: 1,
        id,
        workspaceId: this.workspaceId,
        projectId: parent.projectId,
        sourceType: 'local',
        externalId: `LOCAL-${id}`,
        externalVersion: '1',
        parentEpicId: parent.id,
        dependencies: [],
        status: 'DISCOVERED',
        generation: 0,
        createdAt: now,
        updatedAt: now,
      });
      return this.ref(created.task, created.version);
    });
  }

  async requestDecision(_ref: SourceRef, _input: DecisionInput, _idem: string): Promise<SourceRef> {
    throw new FactoryError('missing_capability', 'local decisions are not available yet');
  }

  async listDecisions(_ref: SourceRef): Promise<Page<DecisionRequest>> {
    throw new FactoryError('missing_capability', 'local decisions are not available yet');
  }

  async attachArtifact(
    _ref: SourceRef,
    _artifact: ArtifactAttachment,
    _idem: string
  ): Promise<SourceRef> {
    throw new FactoryError('missing_capability', 'local attachments are not available yet');
  }

  /** The children of an epic, by creation order. */
  async listChildren(epic: SourceRef): Promise<Task[]> {
    const parent = (await this.find(epic)).task;
    return (await this.tasks.listByProject(parent.projectId))
      .map(v => v.task)
      .filter(t => t.parentEpicId === parent.id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  /** A ref carrying the task's current storage version. */
  async currentRef(externalId: string): Promise<SourceRef> {
    const found = await this.find({ source: this.source, externalId });
    return this.ref(found.task, found.version);
  }
}
