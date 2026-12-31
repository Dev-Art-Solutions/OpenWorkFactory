import {
  FactoryError,
  LEASED_TASK_STATUSES,
  type TaskStatus,
  type TransitionContext,
  checkTransition,
  newId,
} from '@archon/factory-contracts';
import { type Claim, type LeaseRow, assertClaimHolds, taskLeaseKey } from './claims';
import type { FactoryDb } from './db';
import { appendEvent } from './events';

export interface TransitionRequest {
  taskId: string;
  expectedVersion: number;
  to: TaskStatus;
  context?: TransitionContext;
  /**
   * The claim a worker holds. Required to move a task out of a leased status
   * (CLAIMED, EXECUTING), except for cancellation and for a lease-loss move.
   */
  claim?: Pick<Claim, 'leaseKey' | 'owner' | 'fencingToken'>;
}

export interface TransitionResult {
  from: TaskStatus;
  to: TaskStatus;
  version: number;
  generation: number;
}

export interface TransitionOptions {
  clock?: () => Date;
  eventDestinations?: readonly string[];
}

/**
 * Move one task along the state machine in one transaction: compare-and-set on
 * its version, the §4.2 table and guards (`checkTransition`), the lease when the
 * task is leased, and a `task.status_changed` event with its outbox rows. Leaving
 * a leased status releases the lease (its fencing token stays) and the claim.
 *
 * READY → CLAIMED is refused here: claiming is `claimService().claim`, which also
 * takes the lease and opens the run.
 */
export async function transitionTask(
  db: FactoryDb,
  workspaceId: string,
  request: TransitionRequest,
  options: TransitionOptions = {}
): Promise<TransitionResult> {
  const now = (options.clock ?? (() => new Date()))().toISOString();
  const context = request.context ?? {};
  if (request.to === 'CLAIMED') {
    throw new FactoryError('invalid_transition', 'claim a task through the claim service', false, {
      to: request.to,
    });
  }
  return db.withTransaction(async query => {
    const { rows } = await query<{ status: TaskStatus; version: number; generation: number }>(
      'SELECT status, version, generation FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
      [workspaceId, request.taskId]
    );
    const task = rows[0];
    if (!task)
      throw new FactoryError('not_found', `task ${request.taskId} not found in this workspace`);
    if (task.version !== request.expectedVersion) {
      throw new FactoryError(
        'version_conflict',
        `task ${request.taskId} is at version ${task.version}, not ${request.expectedVersion}`,
        true,
        { currentVersion: task.version, expectedVersion: request.expectedVersion }
      );
    }
    const outcome = checkTransition(task.status, request.to, task.generation, context);

    const leased = LEASED_TASK_STATUSES.includes(task.status);
    const leaseKey = taskLeaseKey(request.taskId);
    if (leased) {
      if (context.reason === 'lease_lost') {
        // A lease-loss move is only true when nobody holds the lease any more.
        const lease = (
          await query<LeaseRow>(
            'SELECT * FROM owf_leases WHERE workspace_id = $1 AND lease_key = $2',
            [workspaceId, leaseKey]
          )
        ).rows[0];
        if (lease?.owner && lease.expires_at && lease.expires_at > now) {
          throw new FactoryError(
            'conflict',
            `lease ${leaseKey} is still held until ${lease.expires_at}`
          );
        }
      } else if (request.to !== 'CANCELLED') {
        if (!request.claim) {
          throw new FactoryError(
            'lease_lost',
            `moving a ${task.status} task needs the claim holding its lease`
          );
        }
        if (request.claim.leaseKey !== leaseKey) {
          throw new FactoryError(
            'lease_lost',
            `the claim holds ${request.claim.leaseKey}, not ${leaseKey}`
          );
        }
        await assertClaimHolds(query, workspaceId, request.claim, now);
      }
    }

    const moved = await query(
      `UPDATE owf_tasks SET status = $4, generation = $5, version = version + 1, updated_at = $6
       WHERE workspace_id = $1 AND id = $2 AND version = $3`,
      [workspaceId, request.taskId, request.expectedVersion, outcome.to, outcome.generation, now]
    );
    if (moved.rowCount !== 1) {
      throw new FactoryError(
        'version_conflict',
        `task ${request.taskId} changed during the transition`,
        true
      );
    }
    if (leased && !LEASED_TASK_STATUSES.includes(outcome.to)) {
      await query(
        `UPDATE owf_leases SET owner = NULL, expires_at = NULL, renewed_at = $3
         WHERE workspace_id = $1 AND lease_key = $2`,
        [workspaceId, leaseKey, now]
      );
      await query('DELETE FROM owf_task_claims WHERE workspace_id = $1 AND task_id = $2', [
        workspaceId,
        request.taskId,
      ]);
    }
    const version = request.expectedVersion + 1;
    await appendEvent(query, workspaceId, {
      destinations: options.eventDestinations ?? ['audit'],
      event: {
        schemaVersion: 1,
        id: newId(),
        aggregateId: request.taskId,
        aggregateVersion: version,
        correlationId: newId(),
        kind: 'task.status_changed',
        timestamp: now,
        payload: {
          from: task.status,
          to: outcome.to,
          generation: outcome.generation,
          ...(context.reason ? { reason: context.reason } : {}),
          ...(context.policy ? { policy: context.policy } : {}),
        },
        idempotencyKey: `task.status_changed:${request.taskId}:${version}`,
      },
    });
    return { from: task.status, to: outcome.to, version, generation: outcome.generation };
  });
}
