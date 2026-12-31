import {
  FactoryError,
  type Project,
  type Task,
  type TaskSourceAdapter,
  newId,
} from '@archon/factory-contracts';
import {
  type FactoryDb,
  type FactoryQuery,
  appendEvent,
  projectRepository,
  taskRepository,
  transactionDb,
} from '@archon/factory-store';

/**
 * Durable task intake. A poll reads a source page by page; each page is applied in
 * ONE transaction that writes its tasks, an inbox row per source event, the
 * workflow each new task maps to, a `task.ingested` event, and the cursor that
 * follows the page. If anything in that transaction fails, none of it is kept and
 * the cursor still points at the page, so the next poll reads it again; a page
 * read twice finds its events in the inbox and changes nothing.
 */

/** The workflow a project's tasks run, chosen by the project's `workflowProfile`. */
export interface WorkflowBinding {
  workflow: string;
  version: string;
}
export type WorkflowMap = Readonly<Record<string, WorkflowBinding>>;

export interface IntakeOptions {
  /** profile → workflow. A project whose profile is missing here is not polled. */
  workflows: WorkflowMap;
  clock?: () => Date;
  /** Pages one poll reads at most before it stops and reports `complete: false`. */
  maxPages?: number;
  /** Outbox destinations of the `task.ingested` events. */
  eventDestinations?: readonly string[];
}

export type IntakeOutcome = 'created' | 'updated' | 'unchanged' | 'deferred' | 'rejected';

export interface IntakeItemResult {
  externalId: string;
  externalVersion: string;
  outcome: IntakeOutcome;
  taskId?: string;
  reason?: string;
}

export interface IntakeReport {
  source: string;
  projectId: string;
  pages: number;
  /** Items applied by this poll, by outcome. */
  items: IntakeItemResult[];
  /** Items whose event the inbox already held: read again, applied never. */
  duplicates: number;
  /** The cursor committed after the last page; undefined means "start over next time". */
  cursor?: string;
  /** False when the poll stopped at `maxPages` with more pages left. */
  complete: boolean;
}

/** Statuses whose content an upstream change may still replace. */
const EDITABLE: readonly Task['status'][] = [
  'DISCOVERED',
  'NEEDS_REFINEMENT',
  'REFINING',
  'WAITING_CLARIFICATION',
  'READY',
  'BLOCKED',
];

/** Rejections that leave the transaction clean: they are thrown before any write. */
const REJECTABLE = new Set([
  'validation_failed',
  'cross_scope_reference',
  'duplicate_external_identity',
  'conflict',
]);

const WORKFLOW_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The binding for a project, or `missing_capability` before anything is read. */
export function workflowFor(workflows: WorkflowMap, project: Project): WorkflowBinding {
  const binding = Object.hasOwn(workflows, project.workflowProfile)
    ? workflows[project.workflowProfile]
    : undefined;
  if (!binding) {
    throw new FactoryError(
      'missing_capability',
      `no workflow is mapped to profile "${project.workflowProfile}" of project ${project.name}`,
      false,
      { profile: project.workflowProfile, projectId: project.id }
    );
  }
  if (!WORKFLOW_NAME.test(binding.workflow) || binding.version.trim() === '') {
    throw new FactoryError(
      'validation_failed',
      `workflow binding for "${project.workflowProfile}" needs a workflow name and a version`
    );
  }
  return binding;
}

/** The event key of one source item: the same task at the same version is one event. */
export function intakeEventKey(task: Pick<Task, 'externalId' | 'externalVersion'>): string {
  return `${task.externalId}@${task.externalVersion}`;
}

interface CursorRow {
  cursor: string | null;
  version: number;
}

export async function readIntakeCursor(
  db: FactoryDb,
  workspaceId: string,
  source: string,
  scopeKey: string
): Promise<{ cursor?: string; version: number }> {
  const { rows } = await db.query<CursorRow>(
    `SELECT cursor, version FROM owf_intake_cursors
     WHERE workspace_id = $1 AND source = $2 AND scope_key = $3`,
    [workspaceId, source, scopeKey]
  );
  const row = rows[0];
  return row
    ? { ...(row.cursor === null ? {} : { cursor: row.cursor }), version: row.version }
    : { version: 0 };
}

/**
 * Move the cursor from `expectedVersion` to the next version, inside the page's
 * transaction. Another poller that committed first makes this a retryable
 * `version_conflict`, and the whole page rolls back.
 */
async function commitCursor(
  query: FactoryQuery,
  workspaceId: string,
  source: string,
  scopeKey: string,
  cursor: string | undefined,
  expectedVersion: number,
  now: string
): Promise<number> {
  const value = cursor ?? null;
  if (expectedVersion === 0) {
    const existing = await query(
      `SELECT 1 FROM owf_intake_cursors WHERE workspace_id = $1 AND source = $2 AND scope_key = $3`,
      [workspaceId, source, scopeKey]
    );
    if (existing.rows.length > 0) throw cursorMoved(source, scopeKey);
    await query(
      `INSERT INTO owf_intake_cursors (workspace_id, source, scope_key, cursor, version, updated_at)
       VALUES ($1, $2, $3, $4, 1, $5)`,
      [workspaceId, source, scopeKey, value, now]
    );
    return 1;
  }
  const result = await query(
    `UPDATE owf_intake_cursors SET cursor = $4, version = version + 1, updated_at = $5
     WHERE workspace_id = $1 AND source = $2 AND scope_key = $3 AND version = $6`,
    [workspaceId, source, scopeKey, value, now, expectedVersion]
  );
  if (result.rowCount === 0) throw cursorMoved(source, scopeKey);
  return expectedVersion + 1;
}

function cursorMoved(source: string, scopeKey: string): FactoryError {
  return new FactoryError(
    'version_conflict',
    `the ${source} intake cursor of ${scopeKey} moved while this page was applied`,
    true
  );
}

/** Order a page so a task comes after the tasks of the same page it depends on. */
function dependencyOrder(items: readonly Task[]): Task[] {
  const byId = new Map(items.map(t => [t.id, t]));
  const out: Task[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (task: Task): void => {
    const seen = state.get(task.id);
    if (seen) return; // done, or a cycle: the repository rejects what it cannot place
    state.set(task.id, 'visiting');
    for (const dep of [...task.dependencies, ...(task.parentEpicId ? [task.parentEpicId] : [])]) {
      const inPage = byId.get(dep);
      if (inPage) visit(inPage);
    }
    state.set(task.id, 'done');
    out.push(task);
  };
  for (const task of items) visit(task);
  return out;
}

/**
 * Apply one source item with the page's transaction. Returns its outcome; throws
 * only for failures that must roll the page back.
 */
async function applyItem(
  tx: FactoryDb,
  query: FactoryQuery,
  workspaceId: string,
  project: Project,
  binding: WorkflowBinding,
  item: Task,
  now: string
): Promise<IntakeItemResult> {
  const base = { externalId: item.externalId, externalVersion: item.externalVersion };
  if (item.workspaceId !== workspaceId || item.projectId !== project.id) {
    return { ...base, outcome: 'rejected', reason: 'the source returned a task of another scope' };
  }
  const repo = taskRepository(tx, workspaceId);
  const existing = await repo.getByExternalId(item.sourceType, item.externalId);
  try {
    if (!existing) {
      const created = await repo.create({
        ...item,
        status: 'DISCOVERED',
        generation: 0,
        createdAt: now,
        updatedAt: now,
      });
      await query(
        `INSERT INTO owf_task_workflows (workspace_id, task_id, profile, workflow, workflow_version, mapped_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          workspaceId,
          created.task.id,
          project.workflowProfile,
          binding.workflow,
          binding.version,
          now,
        ]
      );
      return { ...base, outcome: 'created', taskId: created.task.id };
    }
    if (existing.task.projectId !== project.id) {
      return {
        ...base,
        outcome: 'rejected',
        taskId: existing.task.id,
        reason: 'belongs to another project',
      };
    }
    if (existing.task.externalVersion === item.externalVersion) {
      return { ...base, outcome: 'unchanged', taskId: existing.task.id };
    }
    if (!EDITABLE.includes(existing.task.status)) {
      return {
        ...base,
        outcome: 'deferred',
        taskId: existing.task.id,
        reason: `in progress (${existing.task.status})`,
      };
    }
    await repo.update(
      {
        ...existing.task,
        externalVersion: item.externalVersion,
        title: item.title,
        description: item.description,
        type: item.type,
        priority: item.priority,
        risk: item.risk,
        acceptanceCriteria: item.acceptanceCriteria,
        dependencies: item.dependencies,
        ...(item.parentEpicId ? { parentEpicId: item.parentEpicId } : {}),
        generation: existing.task.generation + 1,
        updatedAt: now,
      },
      existing.version
    );
    return { ...base, outcome: 'updated', taskId: existing.task.id };
  } catch (error) {
    if (error instanceof FactoryError && REJECTABLE.has(error.code)) {
      return {
        ...base,
        outcome: 'rejected',
        ...(existing ? { taskId: existing.task.id } : {}),
        reason: `${error.code}: ${error.message}`,
      };
    }
    throw error;
  }
}

/**
 * Poll one project of one source. Network reads happen outside any transaction;
 * each page's writes and its cursor commit together.
 */
export async function pollProject(
  db: FactoryDb,
  source: TaskSourceAdapter,
  workspaceId: string,
  projectId: string,
  options: IntakeOptions
): Promise<IntakeReport> {
  const clock = options.clock ?? (() => new Date());
  const destinations = options.eventDestinations ?? ['audit'];
  const maxPages = options.maxPages ?? 20;
  const project = await projectRepository(db, workspaceId).get(projectId);
  if (!project) throw new FactoryError('not_found', `project ${projectId} not found`);
  if (!project.enabled) {
    throw new FactoryError('policy_denied', `project ${project.name} is disabled`);
  }
  const binding = workflowFor(options.workflows, project);
  const scopeKey = project.id;
  let { cursor, version } = await readIntakeCursor(db, workspaceId, source.source, scopeKey);
  const report: IntakeReport = {
    source: source.source,
    projectId,
    pages: 0,
    items: [],
    duplicates: 0,
    complete: false,
  };

  while (report.pages < maxPages) {
    const page = await source.listTasks({ workspaceId, projectId }, cursor);
    const now = clock().toISOString();
    const applied = await db.withTransaction(async query => {
      const tx = transactionDb(query, db.dialect);
      const results: IntakeItemResult[] = [];
      let duplicates = 0;
      for (const item of dependencyOrder(page.items)) {
        const eventKey = intakeEventKey(item);
        const seen = await query(
          'SELECT 1 FROM owf_inbox WHERE workspace_id = $1 AND source = $2 AND event_key = $3',
          [workspaceId, source.source, eventKey]
        );
        if (seen.rows.length > 0) {
          duplicates++;
          continue;
        }
        const result = await applyItem(tx, query, workspaceId, project, binding, item, now);
        const inboxId = newId();
        await query(
          `INSERT INTO owf_inbox (id, workspace_id, source, scope_key, event_key, task_id, outcome, detail, received_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            inboxId,
            workspaceId,
            source.source,
            scopeKey,
            eventKey,
            result.taskId ?? null,
            result.outcome,
            JSON.stringify(result.reason ? { reason: result.reason } : {}),
            now,
          ]
        );
        if (result.taskId && (result.outcome === 'created' || result.outcome === 'updated')) {
          await appendEvent(query, workspaceId, {
            event: {
              schemaVersion: 1,
              id: newId(),
              aggregateId: result.taskId,
              aggregateVersion: 1,
              correlationId: inboxId,
              kind: 'task.ingested',
              timestamp: now,
              payload: {
                source: source.source,
                externalId: item.externalId,
                externalVersion: item.externalVersion,
                outcome: result.outcome,
                workflow: `${binding.workflow}@${binding.version}`,
              },
              idempotencyKey: `intake:${source.source}:${scopeKey}:${eventKey}`,
            },
            destinations,
          });
        }
        results.push(result);
      }
      const nextVersion = await commitCursor(
        query,
        workspaceId,
        source.source,
        scopeKey,
        page.nextCursor,
        version,
        now
      );
      return { results, duplicates, nextVersion };
    });
    report.pages++;
    report.items.push(...applied.results);
    report.duplicates += applied.duplicates;
    version = applied.nextVersion;
    cursor = page.nextCursor;
    if (cursor === undefined) {
      report.complete = true;
      break;
    }
  }
  if (cursor !== undefined) report.cursor = cursor;
  return report;
}

export interface TaskWorkflow {
  taskId: string;
  profile: string;
  workflow: string;
  version: string;
  mappedAt: string;
}

/** The workflow intake mapped a task to, if any. */
export async function taskWorkflow(
  db: FactoryDb,
  workspaceId: string,
  taskId: string
): Promise<TaskWorkflow | undefined> {
  const { rows } = await db.query<{
    task_id: string;
    profile: string;
    workflow: string;
    workflow_version: string;
    mapped_at: string;
  }>(
    `SELECT task_id, profile, workflow, workflow_version, mapped_at FROM owf_task_workflows
     WHERE workspace_id = $1 AND task_id = $2`,
    [workspaceId, taskId]
  );
  const row = rows[0];
  return row
    ? {
        taskId: row.task_id,
        profile: row.profile,
        workflow: row.workflow,
        version: row.workflow_version,
        mappedAt: row.mapped_at,
      }
    : undefined;
}

/**
 * Poll every enabled project of the workspace whose `sourceRef` names this
 * source (`<source>:…`). A failing project is reported and does not stop the rest.
 */
export async function pollSource(
  db: FactoryDb,
  source: TaskSourceAdapter,
  workspaceId: string,
  options: IntakeOptions
): Promise<{ reports: IntakeReport[]; failures: { projectId: string; error: FactoryError }[] }> {
  const projects = await projectRepository(db, workspaceId).list();
  const reports: IntakeReport[] = [];
  const failures: { projectId: string; error: FactoryError }[] = [];
  for (const project of projects) {
    if (!project.enabled || !project.sourceRef.startsWith(`${source.source}:`)) continue;
    try {
      reports.push(await pollProject(db, source, workspaceId, project.id, options));
    } catch (error) {
      failures.push({
        projectId: project.id,
        error:
          error instanceof FactoryError
            ? error
            : new FactoryError('source_unavailable', String(error), true),
      });
    }
  }
  return { reports, failures };
}

/**
 * Record the workflow of every task that has none yet, in enabled projects whose
 * profile `workflows` maps. Tasks a source does not poll (the local source writes
 * straight into the store) get their mapping here. Returns the mapped task ids
 * and the profiles that had no binding.
 */
export async function recordWorkflowMappings(
  db: FactoryDb,
  workspaceId: string,
  workflows: WorkflowMap,
  options: { clock?: () => Date } = {}
): Promise<{ mapped: string[]; unmappedProfiles: string[] }> {
  const now = (options.clock ?? (() => new Date()))().toISOString();
  const projects = await projectRepository(db, workspaceId).list();
  const mapped: string[] = [];
  const unmappedProfiles = new Set<string>();
  for (const project of projects) {
    if (!project.enabled) continue;
    let binding: WorkflowBinding;
    try {
      binding = workflowFor(workflows, project);
    } catch (error) {
      if (error instanceof FactoryError && error.code === 'missing_capability') {
        unmappedProfiles.add(project.workflowProfile);
        continue;
      }
      throw error;
    }
    const { rows } = await db.query<{ id: string }>(
      `SELECT t.id FROM owf_tasks t WHERE t.workspace_id = $1 AND t.project_id = $2
         AND NOT EXISTS (SELECT 1 FROM owf_task_workflows w WHERE w.workspace_id = t.workspace_id AND w.task_id = t.id)
       ORDER BY t.id`,
      [workspaceId, project.id]
    );
    for (const row of rows) {
      await db.query(
        `INSERT INTO owf_task_workflows (workspace_id, task_id, profile, workflow, workflow_version, mapped_at)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (workspace_id, task_id) DO NOTHING`,
        [workspaceId, row.id, project.workflowProfile, binding.workflow, binding.version, now]
      );
      mapped.push(row.id);
    }
  }
  return { mapped, unmappedProfiles: [...unmappedProfiles].sort() };
}
