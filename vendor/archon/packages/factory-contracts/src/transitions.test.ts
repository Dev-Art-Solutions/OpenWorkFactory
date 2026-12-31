import { describe, expect, test } from 'bun:test';
import {
  ARCHITECTURE_ERROR_CODES,
  FACTORY_ERROR_CODES,
  FactoryError,
  type FactoryErrorCode,
  LEASED_TASK_STATUSES,
  TASK_STATUSES,
  TASK_TRANSITIONS,
  type TaskStatus,
  type TransitionContext,
  checkTransition,
  isTransitionAllowed,
} from './index';

function code(fn: () => unknown): FactoryErrorCode | 'none' {
  try {
    fn();
    return 'none';
  } catch (error) {
    expect(error).toBeInstanceOf(FactoryError);
    return (error as FactoryError).code;
  }
}

const cancel: TransitionContext = { reason: 'cancelled', policy: 'policy://cancel/v1' };

describe('task transition table', () => {
  test('every status has an entry and every target is a status', () => {
    expect(Object.keys(TASK_TRANSITIONS).sort()).toEqual([...TASK_STATUSES].sort());
    for (const targets of Object.values(TASK_TRANSITIONS)) {
      for (const t of targets) expect(TASK_STATUSES).toContain(t);
    }
  });

  // §4.2, edge by edge.
  const valid: [TaskStatus, TaskStatus][] = [
    ['DISCOVERED', 'NEEDS_REFINEMENT'],
    ['NEEDS_REFINEMENT', 'REFINING'],
    ['REFINING', 'WAITING_CLARIFICATION'],
    ['REFINING', 'READY'],
    ['REFINING', 'BLOCKED'],
    ['WAITING_CLARIFICATION', 'NEEDS_REFINEMENT'],
    ['READY', 'CLAIMED'],
    ['CLAIMED', 'EXECUTING'],
    ['EXECUTING', 'VERIFYING'],
    ['EXECUTING', 'BLOCKED'],
    ['EXECUTING', 'RETRY_WAIT'],
    ['VERIFYING', 'CHANGES_REQUIRED'],
    ['VERIFYING', 'READY_FOR_USER'],
    ['VERIFYING', 'BLOCKED'],
    ['CHANGES_REQUIRED', 'READY'],
    ['READY_FOR_USER', 'WAITING_USER_REVIEW'],
    ['WAITING_USER_REVIEW', 'CHANGES_REQUIRED'],
    ['APPROVED', 'MERGE_PENDING'],
    ['MERGE_PENDING', 'MERGED'],
    ['MERGE_PENDING', 'CHANGES_REQUIRED'],
    ['MERGE_PENDING', 'BLOCKED'],
    ['APPROVED', 'DELIVERY_PENDING'],
    ['DELIVERY_PENDING', 'DELIVERED'],
    ['MERGED', 'DEPLOY_PENDING'],
    ['MERGED', 'DONE'],
    ['DEPLOY_PENDING', 'DEPLOYING'],
    ['DEPLOYING', 'POST_DEPLOY_VERIFY'],
    ['POST_DEPLOY_VERIFY', 'DONE'],
    ['POST_DEPLOY_VERIFY', 'INCIDENT'],
    ['POST_DEPLOY_VERIFY', 'ROLLBACK_REQUIRED'],
    ['DELIVERED', 'DONE'],
    ['BLOCKED', 'READY'],
    ['BLOCKED', 'NEEDS_REFINEMENT'],
    ['RETRY_WAIT', 'READY'],
    ['RETRY_WAIT', 'NEEDS_REFINEMENT'],
  ];
  test.each(valid)('%s -> %s is allowed', (from, to) => {
    expect(checkTransition(from, to, 3)).toEqual({ to, generation: 3 });
  });

  const invalid: [TaskStatus, TaskStatus][] = [
    ['DISCOVERED', 'READY'],
    ['READY', 'EXECUTING'],
    ['CLAIMED', 'VERIFYING'],
    ['EXECUTING', 'READY_FOR_USER'],
    ['VERIFYING', 'APPROVED'],
    ['READY_FOR_USER', 'APPROVED'],
    ['APPROVED', 'DONE'],
    ['MERGE_PENDING', 'DONE'],
    ['DELIVERY_PENDING', 'DONE'],
    ['DEPLOYING', 'DONE'],
    ['BLOCKED', 'EXECUTING'],
    ['RETRY_WAIT', 'CLAIMED'],
    ['DONE', 'READY'],
    ['CANCELLED', 'READY'],
    ['READY', 'READY'],
  ];
  test.each(invalid)('%s -> %s is refused with invalid_transition', (from, to) => {
    expect(code(() => checkTransition(from, to, 0))).toBe('invalid_transition');
  });

  test('the full table: exactly the listed edges plus cancellation are allowed', () => {
    const listed = new Set(valid.map(([f, t]) => `${f}>${t}`));
    listed.add('CLAIMED>RETRY_WAIT');
    listed.add('WAITING_USER_REVIEW>APPROVED');
    for (const from of TASK_STATUSES) {
      for (const to of TASK_STATUSES) {
        const expected =
          (to === 'CANCELLED' && from !== 'DONE' && from !== 'CANCELLED') ||
          listed.has(`${from}>${to}`);
        expect([from, to, isTransitionAllowed(from, to)]).toEqual([from, to, expected]);
      }
    }
  });
});

describe('guards', () => {
  test('cancellation: any live status, only with reason and policy; never from a terminal one', () => {
    for (const from of TASK_STATUSES) {
      const terminal = from === 'DONE' || from === 'CANCELLED';
      expect([from, code(() => checkTransition(from, 'CANCELLED', 1, cancel))]).toEqual([
        from,
        terminal ? 'invalid_transition' : 'none',
      ]);
      if (!terminal) {
        expect(code(() => checkTransition(from, 'CANCELLED', 1))).toBe('policy_denied');
        expect(code(() => checkTransition(from, 'CANCELLED', 1, { reason: 'x' }))).toBe(
          'policy_denied'
        );
      }
    }
  });

  test('approval applies only to the exact SHA, policy version and generation', () => {
    const current = { sha: 'a'.repeat(40), policyVersion: 'p@2', generation: 4 };
    expect(
      checkTransition('WAITING_USER_REVIEW', 'APPROVED', 4, { approval: current, current })
    ).toEqual({
      to: 'APPROVED',
      generation: 4,
    });
    const stale = (approval: typeof current, gen = 4) =>
      code(() => checkTransition('WAITING_USER_REVIEW', 'APPROVED', gen, { approval, current }));
    expect(stale({ ...current, sha: 'b'.repeat(40) })).toBe('stale_approval');
    expect(stale({ ...current, policyVersion: 'p@1' })).toBe('stale_approval');
    expect(stale({ ...current, generation: 3 })).toBe('stale_approval');
    expect(stale(current, 5)).toBe('stale_approval');
    expect(code(() => checkTransition('WAITING_USER_REVIEW', 'APPROVED', 4))).toBe(
      'stale_approval'
    );
    try {
      checkTransition('WAITING_USER_REVIEW', 'APPROVED', 4, {
        approval: { sha: 'b'.repeat(40), policyVersion: 'p@1', generation: 4 },
        current,
      });
    } catch (error) {
      expect((error as FactoryError).details).toEqual({ stale: ['sha', 'policyVersion'] });
    }
  });

  test('lease loss: CLAIMED and EXECUTING fall back to RETRY_WAIT; CLAIMED only for lease loss', () => {
    expect(LEASED_TASK_STATUSES).toEqual(['CLAIMED', 'EXECUTING']);
    expect(checkTransition('CLAIMED', 'RETRY_WAIT', 0, { reason: 'lease_lost' }).to).toBe(
      'RETRY_WAIT'
    );
    expect(checkTransition('EXECUTING', 'RETRY_WAIT', 0, { reason: 'lease_lost' }).to).toBe(
      'RETRY_WAIT'
    );
    expect(code(() => checkTransition('CLAIMED', 'RETRY_WAIT', 0))).toBe('invalid_transition');
    expect(
      code(() => checkTransition('VERIFYING', 'RETRY_WAIT', 0, { reason: 'lease_lost' }))
    ).toBe('invalid_transition');
  });

  test('changes required goes back to READY, with a new generation when the content changed', () => {
    expect(checkTransition('CHANGES_REQUIRED', 'READY', 2)).toEqual({ to: 'READY', generation: 2 });
    expect(checkTransition('CHANGES_REQUIRED', 'READY', 2, { contentChanged: true })).toEqual({
      to: 'READY',
      generation: 3,
    });
  });

  test('every §10 P01-04 error name maps to a factory error code', () => {
    expect(Object.keys(ARCHITECTURE_ERROR_CODES)).toEqual([
      'NOT_FOUND',
      'CAS_CONFLICT',
      'INVALID_TRANSITION',
      'LEASE_LOST',
      'MISSING_CAPABILITY',
      'BLOCKED_DEPENDENCY',
      'POLICY_DENIED',
      'SOURCE_UNAVAILABLE',
      'BUDGET_EXCEEDED',
      'RETRYABLE',
      'STALE_APPROVAL',
      'GATE_FAILED',
    ]);
    for (const c of Object.values(ARCHITECTURE_ERROR_CODES))
      expect(FACTORY_ERROR_CODES).toContain(c);
    for (const c of Object.values(ARCHITECTURE_ERROR_CODES)) {
      expect(new FactoryError(c, 'x').toRecord().code).toBe(c);
    }
  });
});
