import { FactoryError, type Project, type Task, newId } from '@archon/factory-contracts';
import {
  type Claim,
  type FactoryDb,
  appendEvent,
  claimService,
  projectRepository,
  taskRepository,
  transitionTask,
} from '@archon/factory-store';
import { type RunWait, waitService } from './waits';

/**
 * Operator controls over the scheduler. Every control is a persisted state the
 * queue, refinement and admission read, so it holds across restarts:
 *
 * - pause: start nothing new; in-flight runs carry on.
 * - drain: like pause, and once the last in-flight run is done the project is
 *   `drained` (`settle` records it).
 * - stop: start nothing new and park every in-flight run at its checkpoint (a
 *   `resource` wait keyed `project-stop:<id>`), revoking its lease, so the
 *   worker's later writes are refused. A run only CLAIMED has done no work and
 *   loses its lease instead.
 * - resume: back to active; a stopped project's parked runs are woken and the
 *   next start resumes each from its checkpoint.
 */

export type ProjectState = 'active' | 'paused' | 'draining' | 'drained' | 'stopped';

export interface ProjectStatus {
  projectId: string;
  name: string;
  state: ProjectState;
  reason: string;
  /** Tasks under a live lease (CLAIMED or EXECUTING). */
  inFlight: number;
  ready: number;
  waiting: number;
}

export const stopWakeKey = (projectId: string): string => `project-stop:${projectId}`;

export interface ControlOptions {
  clock?: () => Date;
  eventDestinations?: readonly string[];
}

export function projectControls(db: FactoryDb, workspaceId: string, options: ControlOptions = {}) {
  const clock = options.clock ?? (() => new Date());
  const destinations = options.eventDestinations ?? ['audit'];
  const projects = projectRepository(db, workspaceId);

  const project = async (projectId: string): Promise<Project> => {
    const found = await projects.get(projectId);
    if (!found) throw new FactoryError('not_found', `project ${projectId} not found`);
    return found;
  };

  const stateOf = async (projectId: string): Promise<{ state: ProjectState; reason: string }> => {
    const { rows } = await db.query<{ state: ProjectState; reason: string }>(
      'SELECT state, reason FROM owf_project_controls WHERE workspace_id = $1 AND project_id = $2',
      [workspaceId, projectId]
    );
    return rows[0] ?? { state: 'active', reason: '' };
  };

  const setState = async (projectId: string, state: ProjectState, by: string, reason: string) => {
    if (by.trim() === '')
      throw new FactoryError('validation_failed', 'a control needs who sets it');
    const now = clock().toISOString();
    await db.withTransaction(async query => {
      const previous = (
        await query<{ state: ProjectState }>(
          'SELECT state FROM owf_project_controls WHERE workspace_id = $1 AND project_id = $2',
          [workspaceId, projectId]
        )
      ).rows[0]?.state;
      await query(
        `INSERT INTO owf_project_controls (workspace_id, project_id, state, reason, changed_by, changed_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (workspace_id, project_id) DO UPDATE SET state = excluded.state, reason = excluded.reason,
           changed_by = excluded.changed_by, changed_at = excluded.changed_at`,
        [workspaceId, projectId, state, reason, by, now]
      );
      await appendEvent(query, workspaceId, {
        destinations,
        event: {
          schemaVersion: 1,
          id: newId(),
          aggregateId: projectId,
          aggregateVersion: 1,
          correlationId: newId(),
          kind: 'project.control_changed',
          timestamp: now,
          payload: { from: previous ?? 'active', to: state, by, reason },
          idempotencyKey: `project.control_changed:${projectId}:${now}:${state}`,
        },
      });
    });
  };

  const counts = async (projectId: string) => {
    const { rows } = await db.query<{ in_flight: number; ready: number; waiting: number }>(
      `SELECT
         SUM(CASE WHEN status IN ('CLAIMED', 'EXECUTING') THEN 1 ELSE 0 END) AS in_flight,
         SUM(CASE WHEN status = 'READY' THEN 1 ELSE 0 END) AS ready,
         SUM(CASE WHEN status IN ('BLOCKED', 'RETRY_WAIT', 'WAITING_CLARIFICATION') THEN 1 ELSE 0 END) AS waiting
       FROM owf_tasks WHERE workspace_id = $1 AND project_id = $2`,
      [workspaceId, projectId]
    );
    const row = rows[0];
    return {
      inFlight: Number(row?.in_flight ?? 0),
      ready: Number(row?.ready ?? 0),
      waiting: Number(row?.waiting ?? 0),
    };
  };

  return {
    async status(projectId?: string): Promise<ProjectStatus[]> {
      const list = projectId ? [await project(projectId)] : await projects.list();
      const out: ProjectStatus[] = [];
      for (const p of list) {
        const { state, reason } = await stateOf(p.id);
        out.push({ projectId: p.id, name: p.name, state, reason, ...(await counts(p.id)) });
      }
      return out;
    },

    async pause(projectId: string, by: string, reason = ''): Promise<void> {
      await project(projectId);
      await setState(projectId, 'paused', by, reason);
    },

    async drain(projectId: string, by: string, reason = ''): Promise<void> {
      await project(projectId);
      await setState(projectId, 'draining', by, reason);
    },

    /** Record `drained` for draining projects with nothing in flight; returns them. */
    async settle(): Promise<string[]> {
      const { rows } = await db.query<{ project_id: string; changed_by: string; reason: string }>(
        `SELECT project_id, changed_by, reason FROM owf_project_controls WHERE workspace_id = $1 AND state = 'draining'
         ORDER BY project_id`,
        [workspaceId]
      );
      const drained: string[] = [];
      for (const row of rows) {
        if ((await counts(row.project_id)).inFlight > 0) continue;
        await setState(row.project_id, 'drained', row.changed_by, row.reason);
        drained.push(row.project_id);
      }
      return drained;
    },

    async stop(
      projectId: string,
      by: string,
      reason = ''
    ): Promise<{ parked: RunWait[]; released: string[] }> {
      await project(projectId);
      await setState(projectId, 'stopped', by, reason);
      const now = clock().toISOString();
      const { rows } = await db.query<{
        task_id: string;
        run_id: string;
        lease_key: string;
        fencing_token: number;
        owner: string;
        expires_at: string;
        status: string;
        version: number;
      }>(
        `SELECT c.task_id, c.run_id, c.lease_key, c.fencing_token, l.owner, l.expires_at, t.status, t.version
         FROM owf_task_claims c
         JOIN owf_leases l ON l.lease_key = c.lease_key AND l.fencing_token = c.fencing_token
         JOIN owf_tasks t ON t.workspace_id = c.workspace_id AND t.id = c.task_id
         WHERE c.workspace_id = $1 AND c.project_id = $2 AND l.owner IS NOT NULL AND l.expires_at > $3
         ORDER BY c.task_id`,
        [workspaceId, projectId, now]
      );
      const waits = waitService(db, workspaceId, { clock, eventDestinations: destinations });
      const parked: RunWait[] = [];
      const released: string[] = [];
      for (const row of rows) {
        if (row.status === 'EXECUTING') {
          // The operator's stop acts with the lease the run holds, then gives it up.
          const claim: Claim = {
            taskId: row.task_id,
            projectId,
            runId: row.run_id,
            owner: row.owner,
            leaseKey: row.lease_key,
            fencingToken: row.fencing_token,
            expiresAt: row.expires_at,
            taskVersion: row.version,
          };
          parked.push(
            await waits.park(claim, {
              kind: 'resource',
              wakeKey: stopWakeKey(projectId),
              detail: { stoppedBy: by, reason },
            })
          );
        } else {
          await db.query(
            'UPDATE owf_leases SET expires_at = $3 WHERE workspace_id = $1 AND lease_key = $2 AND fencing_token = $4',
            [workspaceId, row.lease_key, now, row.fencing_token]
          );
          released.push(row.task_id);
        }
      }
      if (released.length > 0) {
        await claimService(db, workspaceId, {
          clock,
          eventDestinations: destinations,
        }).expireLeases();
      }
      return { parked, released };
    },

    async resume(projectId: string, by: string, reason = ''): Promise<{ woken: string[] }> {
      await project(projectId);
      await setState(projectId, 'active', by, reason);
      const report = await waitService(db, workspaceId, {
        clock,
        eventDestinations: destinations,
      }).wake({ kind: 'resource', wakeKey: stopWakeKey(projectId) }, by);
      return { woken: report.woken.map(w => w.taskId) };
    },

    /** Change a project's run limit and fair-share weight. */
    async setLimits(
      projectId: string,
      limits: { maxActiveTasks?: number; priorityWeight?: number }
    ) {
      const current = await project(projectId);
      return projects.update({
        ...current,
        ...(limits.maxActiveTasks !== undefined ? { maxActiveTasks: limits.maxActiveTasks } : {}),
        ...(limits.priorityWeight !== undefined ? { priorityWeight: limits.priorityWeight } : {}),
      });
    },
  };
}

export type ProjectControls = ReturnType<typeof projectControls>;

/** An operator retry: a RETRY_WAIT task (exhausted or not) goes back to READY now. */
export async function retryTask(
  db: FactoryDb,
  workspaceId: string,
  taskId: string,
  expectedVersion: number,
  options: ControlOptions = {}
): Promise<{ version: number }> {
  const result = await transitionTask(
    db,
    workspaceId,
    { taskId, expectedVersion, to: 'READY', context: { reason: 'operator_retry' } },
    options
  );
  return { version: result.version };
}

/**
 * Change a task's priority (compare-and-set on its version). `updatedAt` is kept:
 * the queue reads it as "ready since", and a reprioritized task keeps its aging.
 */
export async function setTaskPriority(
  db: FactoryDb,
  workspaceId: string,
  taskId: string,
  expectedVersion: number,
  priority: Task['priority']
): Promise<{ version: number }> {
  const repo = taskRepository(db, workspaceId);
  const current = await repo.get(taskId);
  if (!current) throw new FactoryError('not_found', `task ${taskId} not found`);
  const updated = await repo.update({ ...current.task, priority }, expectedVersion);
  return { version: updated.version };
}
