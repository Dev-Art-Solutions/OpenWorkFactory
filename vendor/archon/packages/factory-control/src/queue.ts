import { FactoryError, type Priority } from '@archon/factory-contracts';
import type { FactoryDb } from '@archon/factory-store';
import { type Admission, type AdmissionOptions, GLOBAL_SLOT_KEY, runAdmission } from './admission';

/**
 * The fair ready queue. Eligible = READY, in an enabled and active (not paused,
 * draining or stopped) project, every dependency DONE, and no live lease. Order:
 *
 * 1. effective priority: the task's priority rank (p0 = 0 … p3 = 3) minus one per
 *    `agingStepMs` it has waited since it became READY, floored at 0, so a task
 *    left waiting eventually competes as p0;
 * 2. the project's virtual time: run starts in the fairness window divided by
 *    (priorityWeight + 1), so a project served less than its share goes first;
 * 3. longest waiting, then id.
 *
 * Every input is persisted (task status and timestamps, run starts), so the order
 * survives a restart and depends only on the clock it is given.
 */

export interface QueueOptions {
  clock?: () => Date;
  /** How long a wait earns one priority step. Default 15 minutes. */
  agingStepMs?: number;
  /** How far back run starts count toward a project's share. Default 24 hours. */
  fairnessWindowMs?: number;
}

export interface QueueEntry {
  taskId: string;
  projectId: string;
  version: number;
  priority: Priority;
  effectivePriority: number;
  waitedMs: number;
  /** Starts in the window / (weight + 1): lower means less served. */
  virtualTime: number;
}

const RANK: Record<Priority, number> = { p0: 0, p1: 1, p2: 2, p3: 3 };

function positive(value: number, what: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new FactoryError('validation_failed', `${what} must be positive`);
  }
  return value;
}

interface CandidateRow {
  id: string;
  project_id: string;
  version: number;
  priority: Priority;
  updated_at: string;
  priority_weight: number;
}

/** Eligible tasks of the workspace, best first. */
export async function readyQueue(
  db: FactoryDb,
  workspaceId: string,
  options: QueueOptions = {}
): Promise<QueueEntry[]> {
  const now = (options.clock ?? (() => new Date()))();
  const agingStepMs = positive(options.agingStepMs ?? 15 * 60_000, 'agingStepMs');
  const windowMs = positive(options.fairnessWindowMs ?? 24 * 60 * 60_000, 'fairnessWindowMs');
  const nowIso = now.toISOString();
  // The eligibility index (workspace, project, status, priority, created_at) serves
  // the READY filter; the NOT EXISTS checks are per candidate.
  const { rows } = await db.query<CandidateRow>(
    `SELECT t.id, t.project_id, t.version, t.priority, t.updated_at, p.priority_weight
     FROM owf_tasks t
     JOIN owf_projects p ON p.workspace_id = t.workspace_id AND p.id = t.project_id
     WHERE t.workspace_id = $1 AND t.status = 'READY' AND p.enabled = 1
       AND NOT EXISTS (
         SELECT 1 FROM owf_task_dependencies d
         JOIN owf_tasks dt ON dt.workspace_id = d.workspace_id AND dt.id = d.depends_on_task_id
         WHERE d.workspace_id = t.workspace_id AND d.task_id = t.id AND dt.status <> 'DONE')
       AND NOT EXISTS (
         SELECT 1 FROM owf_leases l
         WHERE l.workspace_id = t.workspace_id AND l.lease_key = 'task:' || t.id
           AND l.owner IS NOT NULL AND l.expires_at > $2)
       AND NOT EXISTS (
         SELECT 1 FROM owf_project_controls c
         WHERE c.workspace_id = t.workspace_id AND c.project_id = t.project_id AND c.state <> 'active')`,
    [workspaceId, nowIso]
  );
  const since = new Date(now.getTime() - windowMs).toISOString();
  const starts = await db.query<{ project_id: string; n: number }>(
    `SELECT project_id, COUNT(*) AS n FROM owf_task_runs
     WHERE workspace_id = $1 AND started_at > $2 GROUP BY project_id`,
    [workspaceId, since]
  );
  const served = new Map(starts.rows.map(r => [r.project_id, Number(r.n)]));
  const entries = rows.map(row => {
    const waitedMs = Math.max(0, now.getTime() - Date.parse(row.updated_at));
    return {
      taskId: row.id,
      projectId: row.project_id,
      version: row.version,
      priority: row.priority,
      effectivePriority: Math.max(0, RANK[row.priority] - Math.floor(waitedMs / agingStepMs)),
      waitedMs,
      virtualTime: (served.get(row.project_id) ?? 0) / (row.priority_weight + 1),
    };
  });
  return entries.sort(
    (a, b) =>
      a.effectivePriority - b.effectivePriority ||
      a.virtualTime - b.virtualTime ||
      b.waitedMs - a.waitedMs ||
      a.taskId.localeCompare(b.taskId)
  );
}

export interface DispatchOptions extends QueueOptions, Omit<AdmissionOptions, 'clock'> {
  owner: string;
  leaseMs: number;
  /** The context snapshot each run starts from; built by the caller for the task. */
  contextSnapshot: (taskId: string) => Promise<string> | string;
}

export interface DispatchReport {
  started: Admission[];
  /** Candidates refused this round: the typed error code, and the full slot if that was why. */
  waiting: { taskId: string; slotKey?: string; code: string }[];
}

/**
 * Start as many queued tasks as admission allows, best first. The queue is read
 * again after every start, so each start updates the projects' shares. A
 * candidate refused with a typed error (a full slot, no workflow mapping, a
 * paused project) is passed over, not retried, this round.
 */
export async function dispatch(
  db: FactoryDb,
  workspaceId: string,
  options: DispatchOptions
): Promise<DispatchReport> {
  const admission = runAdmission(db, workspaceId, options);
  const report: DispatchReport = { started: [], waiting: [] };
  const passed = new Set<string>();
  for (;;) {
    const queue = (await readyQueue(db, workspaceId, options)).filter(e => !passed.has(e.taskId));
    let startedOne = false;
    for (const entry of queue) {
      try {
        report.started.push(
          await admission.start({
            taskId: entry.taskId,
            owner: options.owner,
            expectedVersion: entry.version,
            leaseMs: options.leaseMs,
            contextSnapshotId: await options.contextSnapshot(entry.taskId),
          })
        );
        startedOne = true;
        break;
      } catch (error) {
        // A typed refusal is about this candidate (a full slot, no workflow mapping,
        // a paused project): pass it over and keep going. Anything else is a fault.
        if (!(error instanceof FactoryError)) throw error;
        passed.add(entry.taskId);
        const slotKey = error.details?.slotKey;
        report.waiting.push({
          taskId: entry.taskId,
          code: error.code,
          ...(typeof slotKey === 'string' ? { slotKey } : {}),
        });
        // A full global slot refuses every other candidate the same way.
        if (slotKey === GLOBAL_SLOT_KEY) return report;
      }
    }
    if (!startedOne) return report;
  }
}
