import { FactoryError, type Project, type Task } from '@archon/factory-contracts';
import {
  type Claim,
  type ClaimServiceOptions,
  type FactoryDb,
  type FactoryQuery,
  claimService,
  concurrentConflict,
  projectRepository,
  taskRepository,
  transactionDb,
} from '@archon/factory-store';
import { taskWorkflow } from './intake';

/**
 * Run admission: a task starts only if its project is under its `maxActiveTasks`
 * and every conflict key it touches (by default one per repository of its
 * project) is under that key's limit. Starting claims the task and takes one slot
 * per key in ONE transaction, so a refused start changes nothing.
 *
 * A slot is fenced by the task lease the claim took: it counts only while that
 * lease is live with the same fencing token. A run whose lease expired loses its
 * slots to the next claimant without anyone releasing them, and its late release
 * cannot free the slot a newer run now holds.
 *
 * Archon's own resource slots (`remote_agent_resource_slots`) are held per
 * workflow run inside `@archon/core` and know nothing of OWF leases, so they are
 * not the seam for this: these slots must expire with the task lease.
 */

export interface ConflictPolicy {
  /** Concurrent runs per conflict key unless `limits` names the key. Default 1. */
  defaultLimit?: number;
  limits?: Readonly<Record<string, number>>;
  /** The conflict keys a task touches. Default: `repo:<ref>` per project repository. */
  keys?: (project: Project, task: Task) => readonly string[];
}

export interface AdmissionOptions extends ClaimServiceOptions {
  conflicts?: ConflictPolicy;
  /** Active runs across the whole workspace (slot key `global`). Default: no limit. */
  maxActiveRuns?: number;
}

export interface StartRequest {
  taskId: string;
  owner: string;
  expectedVersion: number;
  leaseMs: number;
  contextSnapshotId: string;
}

export interface SlotHold {
  slotKey: string;
  slot: number;
  taskId: string;
  runId: string;
  fencingToken: number;
}

export interface Admission {
  claim: Claim;
  /** `<workflow>@<version>` from the task's intake mapping; the run records it. */
  workflowVersion: string;
  slots: SlotHold[];
  /** Set when the start resumed a paused run after its wait was woken. */
  resumed?: { waitId: string; checkpointRef?: string };
}

export interface RunAdmission {
  start(request: StartRequest): Promise<Admission>;
  /** Free the slots this claim holds. Slots of a newer claim are never touched. */
  release(claim: Pick<Claim, 'runId' | 'fencingToken'>): Promise<number>;
  /** Slots held by live leases, optionally for one key. */
  activeSlots(slotKey?: string): Promise<SlotHold[]>;
}

export const GLOBAL_SLOT_KEY = 'global';
export const projectSlotKey = (projectId: string): string => `project:${projectId}`;
export const repoConflictKey = (repositoryRef: string): string => `repo:${repositoryRef}`;

interface SlotRow {
  slot_key: string;
  slot: number;
  task_id: string;
  run_id: string;
  fencing_token: number;
  live: number;
}

function positiveLimit(value: number, what: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new FactoryError('validation_failed', `${what} must be a positive integer`);
  }
  return value;
}

export function runAdmission(
  db: FactoryDb,
  workspaceId: string,
  options: AdmissionOptions = {}
): RunAdmission {
  const clock = options.clock ?? (() => new Date());
  const policy = options.conflicts ?? {};
  const defaultLimit = positiveLimit(policy.defaultLimit ?? 1, 'conflicts.defaultLimit');
  for (const [key, limit] of Object.entries(policy.limits ?? {})) {
    positiveLimit(limit, `conflicts.limits["${key}"]`);
  }
  const maxActiveRuns =
    options.maxActiveRuns === undefined
      ? undefined
      : positiveLimit(options.maxActiveRuns, 'maxActiveRuns');
  const keysOf = policy.keys ?? ((project: Project) => project.repositoryRefs.map(repoConflictKey));
  const limitOf = (key: string): number =>
    policy.limits && Object.hasOwn(policy.limits, key)
      ? (policy.limits[key] ?? defaultLimit)
      : defaultLimit;

  /** Slots of `key` with whether the lease behind each is still live. */
  const slotsOf = async (query: FactoryQuery, key: string | undefined, now: string) => {
    const params: unknown[] = [workspaceId, now];
    let filter = '';
    if (key !== undefined) {
      params.push(key);
      filter = ' AND s.slot_key = $3';
    }
    const { rows } = await query<SlotRow>(
      `SELECT s.slot_key, s.slot, s.task_id, s.run_id, s.fencing_token,
         CASE WHEN l.owner IS NOT NULL AND l.expires_at > $2 AND l.fencing_token = s.fencing_token
           THEN 1 ELSE 0 END AS live
       FROM owf_run_slots s
       LEFT JOIN owf_leases l ON l.workspace_id = s.workspace_id AND l.lease_key = s.lease_key
       WHERE s.workspace_id = $1${filter}
       ORDER BY s.slot_key, s.slot`,
      params
    );
    return rows;
  };
  const hold = (row: SlotRow): SlotHold => ({
    slotKey: row.slot_key,
    slot: row.slot,
    taskId: row.task_id,
    runId: row.run_id,
    fencingToken: row.fencing_token,
  });

  return {
    async start(request) {
      // Two workers (processes, on PostgreSQL) can pick the same free slot number at once:
      // the slot key decides, and the loser gets a retryable conflict.
      return concurrentConflict(`a run slot for task ${request.taskId}`, () =>
        db.withTransaction(async query => {
          const tx = transactionDb(query, db.dialect);
          const now = clock().toISOString();
          const current = await taskRepository(tx, workspaceId).get(request.taskId);
          if (!current) throw new FactoryError('not_found', `task ${request.taskId} not found`);
          const project = await projectRepository(tx, workspaceId).get(current.task.projectId);
          if (!project)
            throw new FactoryError('not_found', `project ${current.task.projectId} not found`);
          if (!project.enabled) {
            throw new FactoryError('policy_denied', `project ${project.name} is disabled`);
          }
          const control = await query<{ state: string }>(
            'SELECT state FROM owf_project_controls WHERE workspace_id = $1 AND project_id = $2',
            [workspaceId, project.id]
          );
          const state = control.rows[0]?.state ?? 'active';
          if (state !== 'active') {
            throw new FactoryError('policy_denied', `project ${project.name} is ${state}`, false, {
              state,
            });
          }
          const mapping = await taskWorkflow(tx, workspaceId, request.taskId);
          if (!mapping) {
            throw new FactoryError(
              'missing_capability',
              `task ${request.taskId} has no workflow mapping; intake records one`
            );
          }
          const workflowVersion = `${mapping.workflow}@${mapping.version}`;
          // A woken wait means the task resumes its paused run rather than opening one.
          const woken = await query<{ id: string; run_id: string; checkpoint_ref: string | null }>(
            `SELECT id, run_id, checkpoint_ref FROM owf_run_waits
           WHERE workspace_id = $1 AND task_id = $2 AND state = 'woken'`,
            [workspaceId, request.taskId]
          );
          const resume = woken.rows[0];
          // Claim first: a task that is not READY, stale or blocked says so precisely.
          const claim = await claimService(tx, workspaceId, options).claim({
            ...request,
            workflowVersion,
            ...(resume ? { resumeRunId: resume.run_id } : {}),
          });
          if (resume) {
            await query(
              `UPDATE owf_run_waits SET state = 'resumed' WHERE workspace_id = $1 AND id = $2 AND state = 'woken'`,
              [workspaceId, resume.id]
            );
          }

          const wanted: { key: string; limit: number }[] = [
            ...(maxActiveRuns === undefined
              ? []
              : [{ key: GLOBAL_SLOT_KEY, limit: maxActiveRuns }]),
            { key: projectSlotKey(project.id), limit: project.maxActiveTasks },
            ...[...new Set(keysOf(project, current.task))].map(key => ({
              key,
              limit: limitOf(key),
            })),
          ];
          const slots: SlotHold[] = [];
          for (const { key, limit } of wanted) {
            const rows = await slotsOf(query, key, now);
            for (const stale of rows.filter(r => r.live === 0)) {
              await query(
                'DELETE FROM owf_run_slots WHERE workspace_id = $1 AND slot_key = $2 AND slot = $3',
                [workspaceId, stale.slot_key, stale.slot]
              );
            }
            const live = rows.filter(r => r.live === 1);
            if (live.length >= limit) {
              throw new FactoryError(
                'conflict',
                `${key} is at its limit of ${limit} active run${limit === 1 ? '' : 's'}`,
                true,
                { slotKey: key, limit, heldBy: live.map(r => r.task_id) }
              );
            }
            const taken = new Set(live.map(r => r.slot));
            let slot = 0;
            while (taken.has(slot)) slot++;
            await query(
              `INSERT INTO owf_run_slots (workspace_id, slot_key, slot, task_id, run_id, lease_key, fencing_token,
              acquired_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [
                workspaceId,
                key,
                slot,
                claim.taskId,
                claim.runId,
                claim.leaseKey,
                claim.fencingToken,
                now,
              ]
            );
            slots.push({
              slotKey: key,
              slot,
              taskId: claim.taskId,
              runId: claim.runId,
              fencingToken: claim.fencingToken,
            });
          }
          return {
            claim,
            workflowVersion,
            slots,
            ...(resume
              ? {
                  resumed: {
                    waitId: resume.id,
                    ...(resume.checkpoint_ref ? { checkpointRef: resume.checkpoint_ref } : {}),
                  },
                }
              : {}),
          };
        })
      );
    },

    async release(claim) {
      const result = await db.query(
        'DELETE FROM owf_run_slots WHERE workspace_id = $1 AND run_id = $2 AND fencing_token = $3',
        [workspaceId, claim.runId, claim.fencingToken]
      );
      return result.rowCount;
    },

    async activeSlots(slotKey) {
      const rows = await slotsOf(
        (sql, params) => db.query(sql, params),
        slotKey,
        clock().toISOString()
      );
      return rows.filter(r => r.live === 1).map(hold);
    },
  };
}
