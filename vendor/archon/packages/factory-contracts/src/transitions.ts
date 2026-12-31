import { FactoryError } from './error';
import { TERMINAL_TASK_STATUSES, type TaskStatus } from './task';

/**
 * The task state machine of architecture §4.2 as data. `TASK_TRANSITIONS[from]`
 * lists every status `from` may move to, CANCELLED excepted: any non-terminal
 * status may be cancelled, but only with an explicit reason and policy.
 *
 * Choices this table makes where §4.2 leaves room:
 * - MERGED → DONE is allowed for workflows without deployment (§4.2: "merge +
 *   required post-merge gates may define Done"); the caller proves the gates.
 * - BLOCKED and RETRY_WAIT return to READY, or to NEEDS_REFINEMENT when the
 *   resolution changed what the task asks for ("prior eligible stage"); a running
 *   stage is never resumed directly, because its lease is gone and it must be
 *   claimed again.
 * - CLAIMED → RETRY_WAIT exists only for lease loss (EXECUTING → RETRY_WAIT is
 *   in §4.2 already).
 * - MERGE_PENDING → CHANGES_REQUIRED and → BLOCKED: a merge whose base moved or
 *   conflicts goes back to rework, and one that cannot proceed waits on a human
 *   (roles §6.2 step 9: "if base changed, reconcile/revalidate; conflict -> rework").
 *   The engineering pack's land stage does both (P07-01).
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  DISCOVERED: ['NEEDS_REFINEMENT'],
  NEEDS_REFINEMENT: ['REFINING'],
  REFINING: ['WAITING_CLARIFICATION', 'READY', 'BLOCKED'],
  WAITING_CLARIFICATION: ['NEEDS_REFINEMENT'],
  READY: ['CLAIMED'],
  BLOCKED: ['READY', 'NEEDS_REFINEMENT'],
  CLAIMED: ['EXECUTING', 'RETRY_WAIT'],
  EXECUTING: ['VERIFYING', 'BLOCKED', 'RETRY_WAIT'],
  VERIFYING: ['CHANGES_REQUIRED', 'READY_FOR_USER', 'BLOCKED'],
  RETRY_WAIT: ['READY', 'NEEDS_REFINEMENT'],
  CHANGES_REQUIRED: ['READY'],
  READY_FOR_USER: ['WAITING_USER_REVIEW'],
  WAITING_USER_REVIEW: ['CHANGES_REQUIRED', 'APPROVED'],
  APPROVED: ['MERGE_PENDING', 'DELIVERY_PENDING'],
  MERGE_PENDING: ['MERGED', 'CHANGES_REQUIRED', 'BLOCKED'],
  MERGED: ['DEPLOY_PENDING', 'DONE'],
  DELIVERY_PENDING: ['DELIVERED'],
  DELIVERED: ['DONE'],
  DEPLOY_PENDING: ['DEPLOYING'],
  DEPLOYING: ['POST_DEPLOY_VERIFY'],
  POST_DEPLOY_VERIFY: ['DONE', 'INCIDENT', 'ROLLBACK_REQUIRED'],
  DONE: [],
  INCIDENT: [],
  ROLLBACK_REQUIRED: [],
  CANCELLED: [],
};

/** Statuses a worker holds under a lease; leaving them needs the lease (or its loss). */
export const LEASED_TASK_STATUSES: readonly TaskStatus[] = ['CLAIMED', 'EXECUTING'];

export interface TransitionContext {
  /** Why the move happens; required for CANCELLED and for a lease-loss move. */
  reason?: 'lease_lost' | 'cancelled' | 'resolved' | 'content_changed' | (string & {});
  /** The cancellation policy that allows it, e.g. `policy://cancel/v1`. Required for CANCELLED. */
  policy?: string;
  /** For WAITING_USER_REVIEW → APPROVED: what the user approved. */
  approval?: { sha: string; policyVersion: string; generation: number };
  /** For WAITING_USER_REVIEW → APPROVED: what is current now. */
  current?: { sha: string; policyVersion: string; generation: number };
  /** For CHANGES_REQUIRED → READY: the task's content changed, so its generation increments. */
  contentChanged?: boolean;
}

export interface TransitionOutcome {
  to: TaskStatus;
  /** The task generation after the move. */
  generation: number;
}

/** True when `to` is a listed next status of `from` or a cancellation of a live task. */
export function isTransitionAllowed(from: TaskStatus, to: TaskStatus): boolean {
  if (TERMINAL_TASK_STATUSES.includes(from)) return false;
  return to === 'CANCELLED' || TASK_TRANSITIONS[from].includes(to);
}

/**
 * Check one move against the table and its guards; returns the resulting
 * generation or throws a typed `FactoryError`:
 * - `invalid_transition`: not in the table, from a terminal status, or a
 *   lease-loss edge used without `reason: 'lease_lost'`;
 * - `policy_denied`: cancellation without both reason and policy;
 * - `stale_approval`: an approval for another SHA, policy version or generation.
 */
export function checkTransition(
  from: TaskStatus,
  to: TaskStatus,
  generation: number,
  context: TransitionContext = {}
): TransitionOutcome {
  if (!isTransitionAllowed(from, to)) {
    throw new FactoryError(
      'invalid_transition',
      `a task cannot move from ${from} to ${to}`,
      false,
      {
        from,
        to,
      }
    );
  }
  if (to === 'CANCELLED') {
    if (!context.reason || !context.policy) {
      throw new FactoryError(
        'policy_denied',
        'cancelling a task needs a reason and a cancellation policy',
        false,
        {
          from,
        }
      );
    }
    return { to, generation };
  }
  if (from === 'CLAIMED' && to === 'RETRY_WAIT' && context.reason !== 'lease_lost') {
    throw new FactoryError(
      'invalid_transition',
      'CLAIMED moves to RETRY_WAIT only when its lease is lost',
      false,
      {
        from,
        to,
      }
    );
  }
  if (from === 'WAITING_USER_REVIEW' && to === 'APPROVED') {
    const { approval, current } = context;
    if (!approval || !current) {
      throw new FactoryError(
        'stale_approval',
        'approving needs the approval and the current SHA and policy'
      );
    }
    const stale: string[] = [];
    if (approval.sha !== current.sha) stale.push('sha');
    if (approval.policyVersion !== current.policyVersion) stale.push('policyVersion');
    if (approval.generation !== current.generation || current.generation !== generation)
      stale.push('generation');
    if (stale.length > 0) {
      throw new FactoryError(
        'stale_approval',
        `the approval no longer matches: ${stale.join(', ')}`,
        false,
        {
          stale,
        }
      );
    }
  }
  if (from === 'CHANGES_REQUIRED' && to === 'READY' && context.contentChanged) {
    return { to, generation: generation + 1 };
  }
  return { to, generation };
}
