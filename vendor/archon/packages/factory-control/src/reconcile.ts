import { FactoryError, type TaskStatus, newId } from '@archon/factory-contracts';
import {
  type FactoryDb,
  appendEvent,
  claimService,
  transactionDb,
  transitionTask,
} from '@archon/factory-store';
import { type WakeReport, waitService } from './waits';

/**
 * Periodic reconciliation and cancellation. Every action here is fenced by the
 * task lease: ending a run clears the lease owner (its fencing token stays), so a
 * worker that is still alive somewhere is refused on its next write with
 * `lease_lost`, and with `stale_fencing_token` once a newer claim exists.
 *
 * - Timeout: a claim older than `runTimeoutMs` (counted from the claim, so a
 *   resumed run gets a fresh budget) is a policy deadline: its lease is revoked
 *   and the run ends as a lease loss, task to RETRY_WAIT.
 * - Stall: a live lease not renewed for `stallMs` is reported, never ended. The
 *   reconciler cannot tell a slow worker from a dead one before the lease says so.
 * - Retry: a RETRY_WAIT task with no open wait returns to READY after an
 *   exponential backoff while it has attempts left at its generation; with none
 *   left it stays in RETRY_WAIT and is reported as exhausted for an operator.
 */

export interface ReconcileOptions {
  clock?: () => Date;
  /** Wall-clock budget of one claim. Default 2 hours. */
  runTimeoutMs?: number;
  /** A live lease not renewed for this long is reported as stalled. Default 10 minutes. */
  stallMs?: number;
  /** Runs per task generation, the first included. Default 3. */
  maxAttempts?: number;
  /** Backoff before attempt n+1 is base × 2^(n-1). Default 1 minute. */
  retryBaseMs?: number;
  eventDestinations?: readonly string[];
}

export interface ReconcileReport {
  /** Tasks whose claim hit `runTimeoutMs`. */
  timedOut: string[];
  /** Tasks whose lease expired (timeouts included), moved to RETRY_WAIT. */
  leaseLost: string[];
  stalled: { taskId: string; runId: string; owner: string; renewedAt: string }[];
  retried: string[];
  exhausted: { taskId: string; attempts: number }[];
  retryWakes: WakeReport;
  /** Slot rows whose lease is gone, removed. */
  staleSlots: number;
}

function positive(value: number, what: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new FactoryError('validation_failed', `${what} must be positive`);
  }
  return value;
}

export async function reconcile(
  db: FactoryDb,
  workspaceId: string,
  options: ReconcileOptions = {}
): Promise<ReconcileReport> {
  const clock = options.clock ?? (() => new Date());
  const runTimeoutMs = positive(options.runTimeoutMs ?? 2 * 60 * 60_000, 'runTimeoutMs');
  const stallMs = positive(options.stallMs ?? 10 * 60_000, 'stallMs');
  const retryBaseMs = positive(options.retryBaseMs ?? 60_000, 'retryBaseMs');
  const maxAttempts = options.maxAttempts ?? 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new FactoryError('validation_failed', 'maxAttempts must be a positive integer');
  }
  const destinations = options.eventDestinations ?? ['audit'];
  const at = (offsetMs = 0) => new Date(clock().getTime() + offsetMs).toISOString();

  // 1. Timeouts: revoke the lease now; the expiry pass below ends the run.
  const timedOut = await db.withTransaction(async query => {
    const now = at();
    const { rows } = await query<{
      task_id: string;
      run_id: string;
      lease_key: string;
      fencing_token: number;
    }>(
      `SELECT c.task_id, c.run_id, c.lease_key, c.fencing_token FROM owf_task_claims c
       JOIN owf_leases l ON l.lease_key = c.lease_key AND l.fencing_token = c.fencing_token
       WHERE c.workspace_id = $1 AND c.claimed_at <= $2 AND l.owner IS NOT NULL AND l.expires_at > $3
       ORDER BY c.claimed_at, c.task_id`,
      [workspaceId, at(-runTimeoutMs), now]
    );
    for (const row of rows) {
      await query(
        `UPDATE owf_leases SET expires_at = $3 WHERE workspace_id = $1 AND lease_key = $2 AND fencing_token = $4`,
        [workspaceId, row.lease_key, now, row.fencing_token]
      );
      await appendEvent(query, workspaceId, {
        destinations,
        event: {
          schemaVersion: 1,
          id: newId(),
          aggregateId: row.run_id,
          aggregateVersion: 1,
          correlationId: row.run_id,
          kind: 'run.timed_out',
          timestamp: now,
          payload: { taskId: row.task_id, fencingToken: row.fencing_token, runTimeoutMs },
          idempotencyKey: `run.timed_out:${row.run_id}:${row.fencing_token}`,
        },
      });
    }
    return rows.map(r => r.task_id);
  });

  // 2. Lease loss (timeouts and silent workers alike).
  const leaseLost = await claimService(db, workspaceId, {
    clock,
    eventDestinations: destinations,
  }).expireLeases();

  // 3. Stalls: reported only.
  const stalls = await db.query<{
    task_id: string;
    run_id: string;
    owner: string;
    renewed_at: string;
  }>(
    `SELECT c.task_id, c.run_id, l.owner, l.renewed_at FROM owf_task_claims c
     JOIN owf_leases l ON l.lease_key = c.lease_key AND l.fencing_token = c.fencing_token
     WHERE c.workspace_id = $1 AND l.owner IS NOT NULL AND l.expires_at > $2 AND l.renewed_at <= $3
     ORDER BY l.renewed_at, c.task_id`,
    [workspaceId, at(), at(-stallMs)]
  );

  // 4. Retries whose backoff passed, by the timer; then RETRY_WAIT tasks without a wait.
  const retryWakes = await waitService(db, workspaceId, {
    clock,
    eventDestinations: destinations,
  }).wakeDueRetries();
  const retried: string[] = [];
  const exhausted: { taskId: string; attempts: number }[] = [];
  const candidates = await db.query<{ id: string; version: number; generation: number }>(
    `SELECT t.id, t.version, t.generation FROM owf_tasks t
     WHERE t.workspace_id = $1 AND t.status = 'RETRY_WAIT'
       AND NOT EXISTS (SELECT 1 FROM owf_run_waits w
         WHERE w.workspace_id = t.workspace_id AND w.task_id = t.id AND w.state IN ('waiting', 'woken'))
     ORDER BY t.id`,
    [workspaceId]
  );
  for (const task of candidates.rows) {
    const runs = await db.query<{ attempts: number; last: string | null }>(
      `SELECT COUNT(*) AS attempts, MAX(COALESCE(finished_at, started_at)) AS last FROM owf_task_runs
       WHERE workspace_id = $1 AND task_id = $2 AND generation = $3`,
      [workspaceId, task.id, task.generation]
    );
    const attempts = Number(runs.rows[0]?.attempts ?? 0);
    if (attempts >= maxAttempts) {
      exhausted.push({ taskId: task.id, attempts });
      continue;
    }
    const last = runs.rows[0]?.last;
    const backoff = retryBaseMs * 2 ** Math.max(0, attempts - 1);
    if (last && Date.parse(last) + backoff > clock().getTime()) continue;
    await transitionTask(
      db,
      workspaceId,
      { taskId: task.id, expectedVersion: task.version, to: 'READY', context: { reason: 'retry' } },
      { clock, eventDestinations: destinations }
    );
    retried.push(task.id);
  }

  // 5. Slots whose lease is gone (expired, revoked or re-claimed) are removed.
  const stale = await db.query(
    `DELETE FROM owf_run_slots WHERE workspace_id = $1 AND NOT EXISTS (
       SELECT 1 FROM owf_leases l WHERE l.workspace_id = owf_run_slots.workspace_id
         AND l.lease_key = owf_run_slots.lease_key AND l.fencing_token = owf_run_slots.fencing_token
         AND l.owner IS NOT NULL AND l.expires_at > $2)`,
    [workspaceId, at()]
  );

  return {
    timedOut,
    leaseLost,
    stalled: stalls.rows.map(r => ({
      taskId: r.task_id,
      runId: r.run_id,
      owner: r.owner,
      renewedAt: r.renewed_at,
    })),
    retried,
    exhausted,
    retryWakes,
    staleSlots: stale.rowCount,
  };
}

export interface CancelRequest {
  taskId: string;
  expectedVersion: number;
  /** Who cancels, for the record. */
  by: string;
  reason: string;
  /** The cancellation policy that allows it, e.g. `policy://cancel/v1`. */
  policy: string;
}

/**
 * Cancel a live task in one transaction: the task becomes CANCELLED (the existing
 * transition clears its lease and claim), its open run is cancelled, its open wait
 * is made stale and its slots are freed. The worker, if any, is not trusted to
 * notice: its next fenced write is refused.
 */
export async function cancelTask(
  db: FactoryDb,
  workspaceId: string,
  request: CancelRequest,
  options: { clock?: () => Date; eventDestinations?: readonly string[] } = {}
): Promise<{ from: TaskStatus; cancelledRuns: string[] }> {
  const clock = options.clock ?? (() => new Date());
  return db.withTransaction(async query => {
    const now = clock().toISOString();
    const moved = await transitionTask(
      transactionDb(query, db.dialect),
      workspaceId,
      {
        taskId: request.taskId,
        expectedVersion: request.expectedVersion,
        to: 'CANCELLED',
        context: { reason: request.reason, policy: request.policy },
      },
      {
        clock,
        ...(options.eventDestinations ? { eventDestinations: options.eventDestinations } : {}),
      }
    );
    const runs = await query<{ id: string }>(
      `SELECT id FROM owf_task_runs WHERE workspace_id = $1 AND task_id = $2
         AND status IN ('pending', 'running', 'paused') ORDER BY id`,
      [workspaceId, request.taskId]
    );
    await query(
      `UPDATE owf_task_runs SET status = 'cancelled', finished_at = $3
       WHERE workspace_id = $1 AND task_id = $2 AND status IN ('pending', 'running', 'paused')`,
      [workspaceId, request.taskId, now]
    );
    await query(
      `UPDATE owf_run_waits SET state = 'stale' WHERE workspace_id = $1 AND task_id = $2
         AND state IN ('waiting', 'woken')`,
      [workspaceId, request.taskId]
    );
    await query('DELETE FROM owf_run_slots WHERE workspace_id = $1 AND task_id = $2', [
      workspaceId,
      request.taskId,
    ]);
    await appendEvent(query, workspaceId, {
      destinations: options.eventDestinations ?? ['audit'],
      event: {
        schemaVersion: 1,
        id: newId(),
        aggregateId: request.taskId,
        aggregateVersion: moved.version,
        correlationId: newId(),
        kind: 'task.cancelled',
        timestamp: now,
        payload: {
          by: request.by,
          reason: request.reason,
          policy: request.policy,
          from: moved.from,
          runs: runs.rows.map(r => r.id),
        },
        idempotencyKey: `task.cancelled:${request.taskId}`,
      },
    });
    return { from: moved.from, cancelledRuns: runs.rows.map(r => r.id) };
  });
}
