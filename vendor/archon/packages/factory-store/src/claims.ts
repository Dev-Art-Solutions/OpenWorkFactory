import { FactoryError, LEASED_TASK_STATUSES, newId } from '@archon/factory-contracts';
import { type FactoryDb, type FactoryQuery, isUniqueViolation } from './db';
import { appendEvent } from './events';

/**
 * Atomic task claims guarded by leases with monotonic fencing tokens.
 *
 * A claim succeeds only for a READY task whose stored version is the caller's
 * expected version and whose dependencies are all DONE. In one transaction it
 * takes (or re-takes) the task's lease with the next fencing token, opens a run,
 * moves the task to CLAIMED and records the claim, so concurrent claimants have
 * exactly one winner; the rest fail with a typed error and change nothing.
 *
 * The fencing token never goes back: a released or expired lease keeps its last
 * token, and the next claim gets token + 1. Every later write on behalf of the
 * claim names its token (`fencedWrite`), so a worker that lost its lease (paused,
 * partitioned, expired) is rejected with `stale_fencing_token` or `lease_lost`
 * even if it wakes up and tries to write.
 */

export interface ClaimRequest {
  taskId: string;
  /** Who holds the lease: a worker id, stable across its renewals. */
  owner: string;
  /** The task version the caller read; a different stored version loses. */
  expectedVersion: number;
  leaseMs: number;
  workflowVersion: string;
  contextSnapshotId: string;
  /**
   * Resume this paused run of the task (same attempt, same checkpoint) instead of
   * opening a new one. It must be the task's run for its current generation.
   */
  resumeRunId?: string;
}

export interface Claim {
  taskId: string;
  projectId: string;
  runId: string;
  owner: string;
  leaseKey: string;
  fencingToken: number;
  expiresAt: string;
  /** The task's version after the claim. */
  taskVersion: number;
}

export interface ClaimService {
  readonly workspaceId: string;
  claim(request: ClaimRequest): Promise<Claim>;
  /** Extend a live lease; refused once it expired or a newer claim took it. */
  renew(claim: Claim, leaseMs: number): Promise<Claim>;
  /**
   * Run `write` in one transaction after checking that `claim` still holds the
   * task's lease with its fencing token. The check and the write commit together.
   */
  fencedWrite<T>(claim: Claim, write: (query: FactoryQuery) => Promise<T>): Promise<T>;
  /**
   * Clear every lease of this workspace that expired by now: the lease keeps its
   * token, the claim is removed, a pending or running run fails, and a CLAIMED or
   * EXECUTING task moves to RETRY_WAIT (lease loss). Returns the affected task ids.
   */
  expireLeases(): Promise<string[]>;
}

export const taskLeaseKey = (taskId: string): string => `task:${taskId}`;

/**
 * Run `work`; a unique-key violation from a concurrent writer becomes a retryable
 * `conflict` naming `what`. Only for writes whose keys are the arbiter of the race.
 */
export async function concurrentConflict<T>(what: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    throw new FactoryError('conflict', `a concurrent worker took ${what} first; try again`, true, {
      concurrent: true,
    });
  }
}

export interface LeaseRow {
  lease_key: string;
  owner: string | null;
  fencing_token: number;
  expires_at: string | null;
}

/** Throw unless `claim` still holds its task's lease at `now` (`lease_lost` or `stale_fencing_token`). */
export async function assertClaimHolds(
  query: FactoryQuery,
  workspaceId: string,
  claim: Pick<Claim, 'leaseKey' | 'owner' | 'fencingToken'>,
  now: string
): Promise<void> {
  const { rows } = await query<LeaseRow>(
    'SELECT * FROM owf_leases WHERE workspace_id = $1 AND lease_key = $2',
    [workspaceId, claim.leaseKey]
  );
  const lease = rows[0];
  if (!lease) throw new FactoryError('lease_lost', `no lease ${claim.leaseKey}`);
  if (lease.fencing_token !== claim.fencingToken) {
    throw new FactoryError(
      'stale_fencing_token',
      `fencing token ${claim.fencingToken} is stale; the lease is at ${lease.fencing_token}`,
      false,
      { presented: claim.fencingToken, current: lease.fencing_token }
    );
  }
  if (lease.owner !== claim.owner || lease.expires_at === null || lease.expires_at <= now) {
    throw new FactoryError('lease_lost', `lease ${claim.leaseKey} expired or was released`, false, {
      expiresAt: lease.expires_at,
    });
  }
}

export interface ClaimServiceOptions {
  clock?: () => Date;
  /**
   * Outbox destinations for the `task.claimed` and `task.lease_expired` events each
   * claim and expiry appends in its own transaction. Default: `['audit']`.
   */
  eventDestinations?: readonly string[];
}

export function claimService(
  db: FactoryDb,
  workspaceId: string,
  options: ClaimServiceOptions = {}
): ClaimService {
  const clock = options.clock ?? (() => new Date());
  const destinations = options.eventDestinations ?? ['audit'];
  const at = (offsetMs = 0): string => new Date(clock().getTime() + offsetMs).toISOString();

  return {
    workspaceId,

    async claim(request) {
      if (!Number.isInteger(request.leaseMs) || request.leaseMs <= 0) {
        throw new FactoryError('validation_failed', 'leaseMs must be a positive integer');
      }
      // Another worker claiming the same task at the same moment inserts the same lease
      // key: the key decides, and the loser gets a retryable conflict, not a driver error.
      return concurrentConflict(`task ${request.taskId}`, () =>
        db.withTransaction(async query => {
          const now = at();
          const { rows } = await query<{
            project_id: string;
            status: string;
            version: number;
            generation: number;
          }>(
            'SELECT project_id, status, version, generation FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
            [workspaceId, request.taskId]
          );
          const task = rows[0];
          if (!task) {
            throw new FactoryError(
              'not_found',
              `task ${request.taskId} not found in this workspace`
            );
          }
          if (task.status !== 'READY') {
            throw new FactoryError(
              'invalid_transition',
              `task ${request.taskId} is ${task.status}, not READY`,
              false,
              {
                status: task.status,
              }
            );
          }
          if (task.version !== request.expectedVersion) {
            throw new FactoryError(
              'version_conflict',
              `task ${request.taskId} is at version ${task.version}, not ${request.expectedVersion}`,
              true,
              { currentVersion: task.version, expectedVersion: request.expectedVersion }
            );
          }
          const blocking = await query<{ id: string; status: string }>(
            `SELECT t.id, t.status FROM owf_task_dependencies d
           JOIN owf_tasks t ON t.workspace_id = d.workspace_id AND t.id = d.depends_on_task_id
           WHERE d.workspace_id = $1 AND d.task_id = $2 AND t.status <> 'DONE'
           ORDER BY t.id`,
            [workspaceId, request.taskId]
          );
          if (blocking.rows.length > 0) {
            throw new FactoryError(
              'dependency_not_ready',
              `task ${request.taskId} waits on ${blocking.rows.length} unfinished dependencies`,
              true,
              { dependencies: blocking.rows.map(r => ({ id: r.id, status: r.status })) }
            );
          }

          const leaseKey = taskLeaseKey(request.taskId);
          const leaseRows = await query<LeaseRow>('SELECT * FROM owf_leases WHERE lease_key = $1', [
            leaseKey,
          ]);
          const previous = leaseRows.rows[0];
          if (previous?.owner && previous.expires_at && previous.expires_at > now) {
            throw new FactoryError(
              'conflict',
              `lease ${leaseKey} is held until ${previous.expires_at}`,
              true
            );
          }
          const fencingToken = (previous?.fencing_token ?? 0) + 1;
          const expiresAt = at(request.leaseMs);
          await query(
            `INSERT INTO owf_leases (lease_key, workspace_id, owner, fencing_token, expires_at, generation, renewed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (lease_key) DO UPDATE SET owner = excluded.owner, fencing_token = excluded.fencing_token,
             expires_at = excluded.expires_at, generation = excluded.generation, renewed_at = excluded.renewed_at`,
            [leaseKey, workspaceId, request.owner, fencingToken, expiresAt, task.generation, now]
          );

          let runId: string;
          if (request.resumeRunId) {
            runId = request.resumeRunId;
            const resumed = await query(
              `UPDATE owf_task_runs SET status = 'pending'
             WHERE workspace_id = $1 AND id = $2 AND task_id = $3 AND generation = $4 AND status = 'paused'`,
              [workspaceId, runId, request.taskId, task.generation]
            );
            if (resumed.rowCount !== 1) {
              throw new FactoryError(
                'invalid_transition',
                `run ${runId} is not a paused run of task ${request.taskId} at generation ${task.generation}`
              );
            }
          } else {
            const attempts = await query<{ next: number }>(
              `SELECT COALESCE(MAX(attempt), 0) + 1 AS next FROM owf_task_runs
             WHERE workspace_id = $1 AND task_id = $2 AND generation = $3`,
              [workspaceId, request.taskId, task.generation]
            );
            runId = newId();
            await query(
              `INSERT INTO owf_task_runs (id, workspace_id, project_id, task_id, generation, workflow_version, status,
              attempt, started_at, context_snapshot_id)
             VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8, $9)`,
              [
                runId,
                workspaceId,
                task.project_id,
                request.taskId,
                task.generation,
                request.workflowVersion,
                attempts.rows[0]?.next ?? 1,
                now,
                request.contextSnapshotId,
              ]
            );
          }

          const moved = await query(
            `UPDATE owf_tasks SET status = 'CLAIMED', version = version + 1, updated_at = $4
           WHERE workspace_id = $1 AND id = $2 AND version = $3 AND status = 'READY'`,
            [workspaceId, request.taskId, request.expectedVersion, now]
          );
          if (moved.rowCount !== 1) {
            throw new FactoryError(
              'version_conflict',
              `task ${request.taskId} changed during the claim`,
              true
            );
          }
          await query('DELETE FROM owf_task_claims WHERE task_id = $1', [request.taskId]);
          await query(
            `INSERT INTO owf_task_claims (task_id, workspace_id, project_id, run_id, lease_key, fencing_token, claimed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [request.taskId, workspaceId, task.project_id, runId, leaseKey, fencingToken, now]
          );
          await appendEvent(query, workspaceId, {
            destinations,
            event: {
              schemaVersion: 1,
              id: newId(),
              aggregateId: request.taskId,
              aggregateVersion: request.expectedVersion + 1,
              correlationId: runId,
              kind: 'task.claimed',
              timestamp: now,
              payload: {
                runId,
                owner: request.owner,
                fencingToken,
                expiresAt,
                ...(request.resumeRunId ? { resumed: true } : {}),
              },
              // A resumed run is claimed again, so its key also names the new token.
              idempotencyKey: request.resumeRunId
                ? `task.claimed:${runId}:${fencingToken}`
                : `task.claimed:${runId}`,
            },
          });
          return {
            taskId: request.taskId,
            projectId: task.project_id,
            runId,
            owner: request.owner,
            leaseKey,
            fencingToken,
            expiresAt,
            taskVersion: request.expectedVersion + 1,
          };
        })
      );
    },

    async renew(claim, leaseMs) {
      if (!Number.isInteger(leaseMs) || leaseMs <= 0) {
        throw new FactoryError('validation_failed', 'leaseMs must be a positive integer');
      }
      return db.withTransaction(async query => {
        const now = at();
        await assertClaimHolds(query, workspaceId, claim, now);
        const expiresAt = at(leaseMs);
        await query(
          `UPDATE owf_leases SET expires_at = $3, renewed_at = $4
           WHERE workspace_id = $1 AND lease_key = $2 AND fencing_token = $5`,
          [workspaceId, claim.leaseKey, expiresAt, now, claim.fencingToken]
        );
        return { ...claim, expiresAt };
      });
    },

    async fencedWrite(claim, write) {
      return db.withTransaction(async query => {
        await assertClaimHolds(query, workspaceId, claim, at());
        return write(query);
      });
    },

    async expireLeases() {
      return db.withTransaction(async query => {
        const now = at();
        const expired = await query<LeaseRow>(
          `SELECT * FROM owf_leases
           WHERE workspace_id = $1 AND owner IS NOT NULL AND expires_at <= $2 AND lease_key LIKE 'task:%'
           ORDER BY lease_key`,
          [workspaceId, now]
        );
        const taskIds: string[] = [];
        for (const lease of expired.rows) {
          await query(
            'UPDATE owf_leases SET owner = NULL, expires_at = NULL, renewed_at = $2 WHERE lease_key = $1',
            [lease.lease_key, now]
          );
          const claims = await query<{ task_id: string; run_id: string }>(
            'SELECT task_id, run_id FROM owf_task_claims WHERE workspace_id = $1 AND lease_key = $2',
            [workspaceId, lease.lease_key]
          );
          for (const claim of claims.rows) {
            await query(
              `UPDATE owf_task_runs SET status = 'failed', finished_at = $3
               WHERE workspace_id = $1 AND id = $2 AND status IN ('pending', 'running')`,
              [workspaceId, claim.run_id, now]
            );
            await query(
              `UPDATE owf_tasks SET status = 'RETRY_WAIT', version = version + 1, updated_at = $3
               WHERE workspace_id = $1 AND id = $2 AND status IN (${LEASED_TASK_STATUSES.map(s => `'${s}'`).join(', ')})`,
              [workspaceId, claim.task_id, now]
            );
            await query('DELETE FROM owf_task_claims WHERE task_id = $1', [claim.task_id]);
            const after = await query<{ version: number; status: string }>(
              'SELECT version, status FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
              [workspaceId, claim.task_id]
            );
            await appendEvent(query, workspaceId, {
              destinations,
              event: {
                schemaVersion: 1,
                id: newId(),
                aggregateId: claim.task_id,
                aggregateVersion: after.rows[0]?.version ?? 1,
                correlationId: claim.run_id,
                kind: 'task.lease_expired',
                timestamp: now,
                payload: {
                  runId: claim.run_id,
                  owner: lease.owner,
                  fencingToken: lease.fencing_token,
                  status: after.rows[0]?.status,
                },
                idempotencyKey: `task.lease_expired:${claim.run_id}`,
              },
            });
            taskIds.push(claim.task_id);
          }
        }
        return taskIds;
      });
    },
  };
}
