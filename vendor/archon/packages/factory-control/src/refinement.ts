import { FactoryError, type Priority } from '@archon/factory-contracts';
import { type FactoryDb, transactionDb, transitionTask } from '@archon/factory-store';
import { type QueueEntry, type QueueOptions, readyQueue } from './queue';

/**
 * Refinement priority by ready-backlog watermarks. A project's backlog is its
 * READY tasks plus those being refined now (they will be READY soon, so counting
 * them stops one project from being over-refined in one burst).
 *
 * - backlog < low: refinement is `urgent` and goes before ready-task execution;
 * - low <= backlog < high: `normal`, after execution;
 * - backlog >= high: throttled; nothing of the project is refined.
 *
 * Within a class, the project with fewer refinements in flight per weight goes
 * first, then the effective (aged) priority, then the oldest task. A flood of
 * unrefined tasks in one project therefore cannot take every refinement slot.
 */

export interface WatermarkOptions extends QueueOptions {
  /** Default 2. */
  low?: number;
  /** Default 6; must be above `low`. */
  high?: number;
}

export type RefinementUrgency = 'urgent' | 'normal';

export interface RefinementEntry {
  taskId: string;
  projectId: string;
  version: number;
  status: 'DISCOVERED' | 'NEEDS_REFINEMENT';
  priority: Priority;
  effectivePriority: number;
  urgency: RefinementUrgency;
  /** READY + REFINING tasks of the project. */
  backlog: number;
}

export interface RefinementQueue {
  entries: RefinementEntry[];
  /** Projects at or above the high watermark, with their backlog. */
  throttled: { projectId: string; backlog: number }[];
}

const RANK: Record<Priority, number> = { p0: 0, p1: 1, p2: 2, p3: 3 };

function watermarks(options: WatermarkOptions): { low: number; high: number } {
  const low = options.low ?? 2;
  const high = options.high ?? 6;
  if (!Number.isInteger(low) || !Number.isInteger(high) || low < 0 || high <= low) {
    throw new FactoryError(
      'validation_failed',
      `watermarks need integers 0 <= low < high (got ${low}/${high})`
    );
  }
  return { low, high };
}

export async function refinementQueue(
  db: FactoryDb,
  workspaceId: string,
  options: WatermarkOptions = {}
): Promise<RefinementQueue> {
  const { low, high } = watermarks(options);
  const now = (options.clock ?? (() => new Date()))();
  const agingStepMs = options.agingStepMs ?? 15 * 60_000;
  if (!Number.isFinite(agingStepMs) || agingStepMs <= 0) {
    throw new FactoryError('validation_failed', 'agingStepMs must be positive');
  }
  const counts = await db.query<{
    id: string;
    priority_weight: number;
    ready: number;
    refining: number;
  }>(
    `SELECT p.id, p.priority_weight,
       SUM(CASE WHEN t.status = 'READY' THEN 1 ELSE 0 END) AS ready,
       SUM(CASE WHEN t.status = 'REFINING' THEN 1 ELSE 0 END) AS refining
     FROM owf_projects p
     LEFT JOIN owf_tasks t ON t.workspace_id = p.workspace_id AND t.project_id = p.id
       AND t.status IN ('READY', 'REFINING')
     WHERE p.workspace_id = $1 AND p.enabled = 1
       AND NOT EXISTS (SELECT 1 FROM owf_project_controls c
         WHERE c.workspace_id = p.workspace_id AND c.project_id = p.id AND c.state <> 'active')
     GROUP BY p.id, p.priority_weight`,
    [workspaceId]
  );
  const projects = new Map(
    counts.rows.map(r => {
      const ready = Number(r.ready ?? 0);
      const refining = Number(r.refining ?? 0);
      return [r.id, { backlog: ready + refining, refining, weight: r.priority_weight }];
    })
  );
  const throttled = [...projects]
    .filter(([, p]) => p.backlog >= high)
    .map(([projectId, p]) => ({ projectId, backlog: p.backlog }))
    .sort((a, b) => a.projectId.localeCompare(b.projectId));

  const { rows } = await db.query<{
    id: string;
    project_id: string;
    version: number;
    status: 'DISCOVERED' | 'NEEDS_REFINEMENT';
    priority: Priority;
    updated_at: string;
  }>(
    `SELECT t.id, t.project_id, t.version, t.status, t.priority, t.updated_at
     FROM owf_tasks t
     JOIN owf_projects p ON p.workspace_id = t.workspace_id AND p.id = t.project_id
     WHERE t.workspace_id = $1 AND p.enabled = 1 AND t.status IN ('DISCOVERED', 'NEEDS_REFINEMENT')`,
    [workspaceId]
  );
  const ranked = rows.flatMap(row => {
    const project = projects.get(row.project_id);
    if (!project || project.backlog >= high) return [];
    const waitedMs = Math.max(0, now.getTime() - Date.parse(row.updated_at));
    const entry: RefinementEntry = {
      taskId: row.id,
      projectId: row.project_id,
      version: row.version,
      status: row.status,
      priority: row.priority,
      effectivePriority: Math.max(0, RANK[row.priority] - Math.floor(waitedMs / agingStepMs)),
      urgency: project.backlog < low ? 'urgent' : 'normal',
      backlog: project.backlog,
    };
    return [{ entry, inFlight: project.refining / (project.weight + 1), waitedMs }];
  });
  ranked.sort(
    (a, b) =>
      Number(a.entry.urgency === 'normal') - Number(b.entry.urgency === 'normal') ||
      a.inFlight - b.inFlight ||
      a.entry.effectivePriority - b.entry.effectivePriority ||
      b.waitedMs - a.waitedMs ||
      a.entry.taskId.localeCompare(b.entry.taskId)
  );
  return { entries: ranked.map(r => r.entry), throttled };
}

export type WorkItem =
  | { kind: 'refine'; entry: RefinementEntry }
  | { kind: 'execute'; entry: QueueEntry };

/**
 * One ordered list for a pool that does both kinds of work: urgent refinement,
 * then ready-task execution, then normal refinement.
 */
export async function workQueue(
  db: FactoryDb,
  workspaceId: string,
  options: WatermarkOptions = {}
): Promise<WorkItem[]> {
  const refine = await refinementQueue(db, workspaceId, options);
  const execute = await readyQueue(db, workspaceId, options);
  const urgent = refine.entries.filter(e => e.urgency === 'urgent');
  const normal = refine.entries.filter(e => e.urgency === 'normal');
  return [
    ...urgent.map(entry => ({ kind: 'refine' as const, entry })),
    ...execute.map(entry => ({ kind: 'execute' as const, entry })),
    ...normal.map(entry => ({ kind: 'refine' as const, entry })),
  ];
}

export interface RefinementDispatchOptions extends WatermarkOptions {
  /** Refinements in flight (REFINING) across the workspace at most. */
  maxRefining: number;
}

/**
 * Move the best refinement candidates to REFINING (through NEEDS_REFINEMENT when
 * DISCOVERED), one at a time, re-reading the queue after each so the watermarks
 * and the in-flight shares apply to every pick. The PO run that does the
 * refinement picks REFINING tasks up; it is not started here.
 */
export async function dispatchRefinement(
  db: FactoryDb,
  workspaceId: string,
  options: RefinementDispatchOptions
): Promise<{ started: RefinementEntry[]; throttled: RefinementQueue['throttled'] }> {
  if (!Number.isInteger(options.maxRefining) || options.maxRefining < 1) {
    throw new FactoryError('validation_failed', 'maxRefining must be a positive integer');
  }
  const transition = { ...(options.clock ? { clock: options.clock } : {}) };
  const started: RefinementEntry[] = [];
  let throttled: RefinementQueue['throttled'] = [];
  for (;;) {
    const inFlight = await db.query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM owf_tasks WHERE workspace_id = $1 AND status = 'REFINING'`,
      [workspaceId]
    );
    const queue = await refinementQueue(db, workspaceId, options);
    throttled = queue.throttled;
    const next = queue.entries[0];
    if (!next || Number(inFlight.rows[0]?.n ?? 0) >= options.maxRefining) break;
    // Both moves commit together: a task is never left half-way at NEEDS_REFINEMENT
    // by a dispatch that failed between them.
    await db.withTransaction(async query => {
      const tx = transactionDb(query, db.dialect);
      let version = next.version;
      if (next.status === 'DISCOVERED') {
        version = (
          await transitionTask(
            tx,
            workspaceId,
            { taskId: next.taskId, expectedVersion: version, to: 'NEEDS_REFINEMENT' },
            transition
          )
        ).version;
      }
      await transitionTask(
        tx,
        workspaceId,
        { taskId: next.taskId, expectedVersion: version, to: 'REFINING' },
        transition
      );
    });
    started.push(next);
  }
  return { started, throttled };
}
