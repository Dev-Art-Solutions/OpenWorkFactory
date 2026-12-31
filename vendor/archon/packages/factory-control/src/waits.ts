import { FactoryError, type TaskStatus, newId } from '@archon/factory-contracts';
import {
  type Claim,
  type FactoryDb,
  type FactoryQuery,
  appendEvent,
  assertClaimHolds,
  transactionDb,
  transitionTask,
} from '@archon/factory-store';

/**
 * Persisted waits. A run that must wait (a clarification, an approval, CI, a
 * resource, or a retry backoff) is parked: in one transaction fenced by its claim
 * the task moves to BLOCKED (RETRY_WAIT for a retry), the lease and claim are
 * released, the run is paused at its checkpoint, its admission slots are freed
 * and a wait row records what wakes it. Nothing waits in memory, so a restart
 * loses nothing.
 *
 * Waking moves a wait from waiting to woken exactly once (compare-and-set on its
 * state), so a duplicate or concurrent wakeup changes nothing. A woken task is
 * READY again; the next admission start resumes the same paused run (same
 * attempt, same checkpoint) instead of opening a new one. If the task's content
 * changed while it waited, the paused run is stale: it is cancelled and the task
 * goes back to refinement.
 */

export const WAIT_KINDS = ['clarification', 'approval', 'ci', 'resource', 'retry'] as const;
export type WaitKind = (typeof WAIT_KINDS)[number];

export interface WaitRequest {
  kind: WaitKind;
  /** What wakes it: a decision id, a CI check ref, a resource key. Default for a retry: the run id. */
  wakeKey?: string;
  /** Where the run resumes. Kept from the run when omitted. */
  checkpointRef?: string;
  /** Not woken before this time; required for a retry (its backoff). */
  notBefore?: string;
  detail?: Record<string, unknown>;
}

export interface RunWait {
  id: string;
  taskId: string;
  runId: string;
  kind: WaitKind;
  wakeKey: string;
  checkpointRef?: string;
  notBefore?: string;
  state: 'waiting' | 'woken' | 'resumed' | 'stale';
}

export type WakeSelector = { waitId: string } | { kind: WaitKind; wakeKey: string };

export interface WakeReport {
  /** Waits this call woke; their tasks are READY (or back in refinement if stale). */
  woken: (RunWait & { taskStatus: TaskStatus })[];
  /** Matching waits already woken or resumed: a duplicate wakeup, nothing changed. */
  duplicates: number;
  /** Matching waits whose `notBefore` is still in the future. */
  notDue: RunWait[];
}

interface WaitRow {
  id: string;
  task_id: string;
  run_id: string;
  kind: WaitKind;
  wake_key: string;
  checkpoint_ref: string | null;
  not_before: string | null;
  state: RunWait['state'];
}

function fromRow(row: WaitRow): RunWait {
  return {
    id: row.id,
    taskId: row.task_id,
    runId: row.run_id,
    kind: row.kind,
    wakeKey: row.wake_key,
    ...(row.checkpoint_ref ? { checkpointRef: row.checkpoint_ref } : {}),
    ...(row.not_before ? { notBefore: row.not_before } : {}),
    state: row.state,
  };
}

export interface WaitServiceOptions {
  clock?: () => Date;
  eventDestinations?: readonly string[];
}

export interface WaitService {
  park(claim: Claim, request: WaitRequest): Promise<RunWait>;
  wake(selector: WakeSelector, wokenBy: string): Promise<WakeReport>;
  /** Wake every retry whose backoff has passed (the only kind a timer may wake). */
  wakeDueRetries(): Promise<WakeReport>;
  list(state?: RunWait['state']): Promise<RunWait[]>;
}

export function waitService(
  db: FactoryDb,
  workspaceId: string,
  options: WaitServiceOptions = {}
): WaitService {
  const clock = options.clock ?? (() => new Date());
  const destinations = options.eventDestinations ?? ['audit'];
  const transitionOptions = { clock, eventDestinations: destinations };

  const event = async (
    query: FactoryQuery,
    kind: 'run.waiting' | 'run.woken',
    wait: RunWait,
    now: string,
    payload: Record<string, unknown>
  ) =>
    appendEvent(query, workspaceId, {
      destinations,
      event: {
        schemaVersion: 1,
        id: newId(),
        aggregateId: wait.runId,
        aggregateVersion: 1,
        correlationId: wait.id,
        kind,
        timestamp: now,
        payload: {
          waitId: wait.id,
          taskId: wait.taskId,
          kind: wait.kind,
          wakeKey: wait.wakeKey,
          ...payload,
        },
        idempotencyKey: `${kind}:${wait.id}`,
      },
    });

  const wakeRows = async (
    rows: readonly WaitRow[],
    wokenBy: string,
    alreadyDone: number
  ): Promise<WakeReport> => {
    const report: WakeReport = { woken: [], duplicates: alreadyDone, notDue: [] };
    for (const row of rows) {
      const outcome = await db.withTransaction(async query => {
        const now = clock().toISOString();
        if (row.not_before && row.not_before > now) return { notDue: fromRow(row) };
        const claimed = await query(
          `UPDATE owf_run_waits SET state = 'woken', woken_by = $3, woken_at = $4
           WHERE workspace_id = $1 AND id = $2 AND state = 'waiting'`,
          [workspaceId, row.id, wokenBy, now]
        );
        if (claimed.rowCount !== 1) return { duplicate: true };
        const tx = transactionDb(query, db.dialect);
        const { rows: state } = await query<{
          status: TaskStatus;
          version: number;
          generation: number;
          run_generation: number;
        }>(
          `SELECT t.status, t.version, t.generation, r.generation AS run_generation
           FROM owf_tasks t JOIN owf_task_runs r ON r.workspace_id = t.workspace_id AND r.task_id = t.id
           WHERE t.workspace_id = $1 AND t.id = $2 AND r.id = $3`,
          [workspaceId, row.task_id, row.run_id]
        );
        const current = state[0];
        if (!current)
          throw new FactoryError('not_found', `run ${row.run_id} of task ${row.task_id}`);
        const wait = fromRow({ ...row, state: 'woken' });
        if (current.generation !== current.run_generation) {
          // The task changed while it waited: the paused run worked on old content.
          await query(
            `UPDATE owf_run_waits SET state = 'stale' WHERE workspace_id = $1 AND id = $2`,
            [workspaceId, row.id]
          );
          await query(
            `UPDATE owf_task_runs SET status = 'cancelled', finished_at = $3
             WHERE workspace_id = $1 AND id = $2 AND status = 'paused'`,
            [workspaceId, row.run_id, now]
          );
          let status = current.status;
          if (status === 'BLOCKED' || status === 'RETRY_WAIT') {
            status = (
              await transitionTask(
                tx,
                workspaceId,
                {
                  taskId: row.task_id,
                  expectedVersion: current.version,
                  to: 'NEEDS_REFINEMENT',
                  context: { reason: 'content_changed' },
                },
                transitionOptions
              )
            ).to;
          }
          await event(query, 'run.woken', wait, now, { wokenBy, stale: true });
          return { woken: { ...wait, state: 'stale' as const, taskStatus: status } };
        }
        if (current.status !== 'BLOCKED' && current.status !== 'RETRY_WAIT') {
          throw new FactoryError(
            'invalid_transition',
            `task ${row.task_id} is ${current.status}, not waiting`,
            false,
            { status: current.status }
          );
        }
        const moved = await transitionTask(
          tx,
          workspaceId,
          {
            taskId: row.task_id,
            expectedVersion: current.version,
            to: 'READY',
            context: { reason: 'resolved' },
          },
          transitionOptions
        );
        await event(query, 'run.woken', wait, now, { wokenBy });
        return { woken: { ...wait, taskStatus: moved.to } };
      });
      if ('notDue' in outcome && outcome.notDue) report.notDue.push(outcome.notDue);
      else if ('duplicate' in outcome) report.duplicates++;
      else if ('woken' in outcome && outcome.woken) report.woken.push(outcome.woken);
    }
    return report;
  };

  return {
    async park(claim, request) {
      if (!WAIT_KINDS.includes(request.kind)) {
        throw new FactoryError('validation_failed', `unknown wait kind ${String(request.kind)}`);
      }
      if (request.kind === 'retry' && !request.notBefore) {
        throw new FactoryError('validation_failed', 'a retry wait needs notBefore (its backoff)');
      }
      if (request.notBefore !== undefined && Number.isNaN(Date.parse(request.notBefore))) {
        throw new FactoryError('validation_failed', 'notBefore must be an ISO timestamp');
      }
      const wakeKey = request.wakeKey ?? (request.kind === 'retry' ? claim.runId : '');
      if (wakeKey.trim() === '') {
        throw new FactoryError('validation_failed', `a ${request.kind} wait needs a wakeKey`);
      }
      return db.withTransaction(async query => {
        const now = clock().toISOString();
        await assertClaimHolds(query, workspaceId, claim, now);
        const { rows } = await query<{
          status: TaskStatus;
          version: number;
          run_status: string;
          checkpoint_ref: string | null;
          project_id: string;
        }>(
          `SELECT t.status, t.version, r.status AS run_status, r.checkpoint_ref, r.project_id
           FROM owf_tasks t JOIN owf_task_runs r ON r.workspace_id = t.workspace_id AND r.task_id = t.id
           WHERE t.workspace_id = $1 AND t.id = $2 AND r.id = $3`,
          [workspaceId, claim.taskId, claim.runId]
        );
        const current = rows[0];
        if (!current)
          throw new FactoryError('not_found', `run ${claim.runId} of task ${claim.taskId}`);
        if (current.status !== 'EXECUTING') {
          throw new FactoryError(
            'invalid_transition',
            `only an EXECUTING task can wait; task ${claim.taskId} is ${current.status}`,
            false,
            { status: current.status }
          );
        }
        if (current.run_status !== 'pending' && current.run_status !== 'running') {
          throw new FactoryError(
            'invalid_transition',
            `run ${claim.runId} is ${current.run_status}`
          );
        }
        await transitionTask(
          transactionDb(query, db.dialect),
          workspaceId,
          {
            taskId: claim.taskId,
            expectedVersion: current.version,
            to: request.kind === 'retry' ? 'RETRY_WAIT' : 'BLOCKED',
            claim,
            context: { reason: `wait:${request.kind}` },
          },
          transitionOptions
        );
        const checkpointRef = request.checkpointRef ?? current.checkpoint_ref ?? undefined;
        await query(
          `UPDATE owf_task_runs SET status = 'paused', checkpoint_ref = $3 WHERE workspace_id = $1 AND id = $2`,
          [workspaceId, claim.runId, checkpointRef ?? null]
        );
        // Capacity goes back: the run holds no admission slot while it waits.
        await query('DELETE FROM owf_run_slots WHERE workspace_id = $1 AND run_id = $2', [
          workspaceId,
          claim.runId,
        ]);
        const wait: RunWait = {
          id: newId(),
          taskId: claim.taskId,
          runId: claim.runId,
          kind: request.kind,
          wakeKey,
          ...(checkpointRef ? { checkpointRef } : {}),
          ...(request.notBefore ? { notBefore: new Date(request.notBefore).toISOString() } : {}),
          state: 'waiting',
        };
        await query(
          `INSERT INTO owf_run_waits (id, workspace_id, project_id, task_id, run_id, kind, wake_key, checkpoint_ref,
            not_before, detail, state, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'waiting', $11)`,
          [
            wait.id,
            workspaceId,
            current.project_id,
            wait.taskId,
            wait.runId,
            wait.kind,
            wait.wakeKey,
            wait.checkpointRef ?? null,
            wait.notBefore ?? null,
            JSON.stringify(request.detail ?? {}),
            now,
          ]
        );
        await event(
          query,
          'run.waiting',
          wait,
          now,
          wait.notBefore ? { notBefore: wait.notBefore } : {}
        );
        return wait;
      });
    },

    async wake(selector, wokenBy) {
      const byId = 'waitId' in selector;
      const { rows } = await db.query<WaitRow>(
        byId
          ? 'SELECT * FROM owf_run_waits WHERE workspace_id = $1 AND id = $2 ORDER BY created_at, id'
          : `SELECT * FROM owf_run_waits WHERE workspace_id = $1 AND kind = $2 AND wake_key = $3
             ORDER BY created_at, id`,
        byId ? [workspaceId, selector.waitId] : [workspaceId, selector.kind, selector.wakeKey]
      );
      if (byId && rows.length === 0) throw new FactoryError('not_found', `wait ${selector.waitId}`);
      const waiting = rows.filter(r => r.state === 'waiting');
      return wakeRows(waiting, wokenBy, rows.length - waiting.length);
    },

    async wakeDueRetries() {
      const { rows } = await db.query<WaitRow>(
        `SELECT * FROM owf_run_waits WHERE workspace_id = $1 AND kind = 'retry' AND state = 'waiting'
           AND not_before <= $2 ORDER BY not_before, id`,
        [workspaceId, clock().toISOString()]
      );
      return wakeRows(rows, 'timer', 0);
    },

    async list(state) {
      const { rows } = await db.query<WaitRow>(
        state
          ? 'SELECT * FROM owf_run_waits WHERE workspace_id = $1 AND state = $2 ORDER BY created_at, id'
          : 'SELECT * FROM owf_run_waits WHERE workspace_id = $1 ORDER BY created_at, id',
        state ? [workspaceId, state] : [workspaceId]
      );
      return rows.map(fromRow);
    },
  };
}
