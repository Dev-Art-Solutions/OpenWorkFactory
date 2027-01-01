import { afterEach, describe, expect, test } from 'bun:test';
import {
  FactoryError,
  type FactoryErrorCode,
  type TaskStatus,
  newId,
} from '@archon/factory-contracts';
import { claimService, dueOutbox, migrateFactoryStore, transitionTask } from './index';
import { scratchDb, seedProject } from './test-utils';

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

async function failsWith(promise: Promise<unknown>, code: FactoryErrorCode): Promise<FactoryError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).code).toBe(code);
    return error as FactoryError;
  }
  throw new Error(`expected ${code}, but it succeeded`);
}

async function setup() {
  const s = scratchDb();
  cleanups.push(s.cleanup);
  const db = s.open();
  await migrateFactoryStore(db);
  const seed = await seedProject(db);
  let now = Date.parse('2026-12-31T12:00:00.000Z');
  const clock = () => new Date(now);
  const advance = (ms: number) => {
    now += ms;
  };
  const state = async (taskId: string) =>
    (
      await db.query<{ status: TaskStatus; version: number; generation: number }>(
        'SELECT status, version, generation FROM owf_tasks WHERE id = $1',
        [taskId]
      )
    ).rows[0];
  const move = (taskId: string, expectedVersion: number, to: TaskStatus, extra = {}) =>
    transitionTask(db, seed.ws, { taskId, expectedVersion, to, ...extra }, { clock });
  return { db, seed, clock, advance, state, move, claims: claimService(db, seed.ws, { clock }) };
}

const claimReq = (taskId: string, expectedVersion: number) => ({
  taskId,
  owner: 'worker',
  expectedVersion,
  leaseMs: 10_000,
  workflowVersion: 'engineering@1',
  contextSnapshotId: newId(),
});

describe('stored task transitions', () => {
  test('a task walks the engineering path end to end, one event per move', async () => {
    const { db, seed, state, move, claims } = await setup();
    const t = await seed.task('acme/web#1', 'DISCOVERED');
    let v = 1;
    for (const to of ['NEEDS_REFINEMENT', 'REFINING', 'READY'] as const)
      v = (await move(t, v, to)).version;
    const claim = await claims.claim(claimReq(t, v));
    v = claim.taskVersion;
    v = (await move(t, v, 'EXECUTING', { claim })).version;
    v = (await move(t, v, 'VERIFYING', { claim })).version;
    // Leaving the leased statuses released the lease and the claim.
    expect(
      (
        await db.query('SELECT owner, fencing_token FROM owf_leases WHERE lease_key = $1', [
          claim.leaseKey,
        ])
      ).rows[0]
    ).toEqual({ owner: null, fencing_token: 1 });
    expect((await db.query('SELECT count(*) AS n FROM owf_task_claims')).rows[0]).toEqual({ n: 0 });
    for (const to of ['READY_FOR_USER', 'WAITING_USER_REVIEW'] as const)
      v = (await move(t, v, to)).version;
    const sha = { sha: 'a'.repeat(40), policyVersion: 'p@1', generation: 0 };
    v = (await move(t, v, 'APPROVED', { context: { approval: sha, current: sha } })).version;
    for (const to of ['MERGE_PENDING', 'MERGED', 'DONE'] as const)
      v = (await move(t, v, to)).version;
    expect(await state(t)).toEqual({ status: 'DONE', version: v, generation: 0 });
    const kinds = (await dueOutbox(db, '2027-01-01T00:00:00.000Z', 100)).map(d => d.event.kind);
    expect(kinds.filter(k => k === 'task.status_changed').length).toBe(11);
    expect(kinds.filter(k => k === 'task.claimed').length).toBe(1);
    await failsWith(move(t, v, 'READY'), 'invalid_transition');
    await failsWith(
      move(t, v, 'CANCELLED', { context: { reason: 'x', policy: 'p' } }),
      'invalid_transition'
    );
  });

  test('invalid transitions and stale versions change nothing', async () => {
    const { db, seed, state, move } = await setup();
    const t = await seed.task('acme/web#1', 'DISCOVERED');
    const refused = await failsWith(move(t, 1, 'READY'), 'invalid_transition');
    expect(refused.details).toEqual({ from: 'DISCOVERED', to: 'READY' });
    await failsWith(move(t, 2, 'NEEDS_REFINEMENT'), 'version_conflict');
    await failsWith(move(newId(), 1, 'NEEDS_REFINEMENT'), 'not_found');
    await failsWith(
      transitionTask(db, newId(), { taskId: t, expectedVersion: 1, to: 'NEEDS_REFINEMENT' }),
      'not_found'
    );
    const ready = await seed.task('acme/web#2', 'READY');
    await failsWith(move(ready, 1, 'CLAIMED'), 'invalid_transition');
    expect(await state(t)).toEqual({ status: 'DISCOVERED', version: 1, generation: 0 });
    expect(await dueOutbox(db, '2027-01-01T00:00:00.000Z')).toEqual([]);
  });

  test('leased moves need the live claim; lease loss returns the task to RETRY_WAIT', async () => {
    const { seed, advance, state, move, claims } = await setup();
    const t = await seed.task('acme/web#1');
    const claim = await claims.claim(claimReq(t, 1));
    await failsWith(move(t, 2, 'EXECUTING'), 'lease_lost');
    await failsWith(
      move(t, 2, 'EXECUTING', { claim: { ...claim, fencingToken: 9 } }),
      'stale_fencing_token'
    );
    await failsWith(
      move(t, 2, 'EXECUTING', { claim: { ...claim, owner: 'intruder' } }),
      'lease_lost'
    );
    // While the lease is live, nobody can declare it lost.
    await failsWith(move(t, 2, 'RETRY_WAIT', { context: { reason: 'lease_lost' } }), 'conflict');
    const executing = await move(t, 2, 'EXECUTING', { claim });
    advance(11_000);
    await failsWith(move(t, executing.version, 'VERIFYING', { claim }), 'lease_lost');
    const lost = await move(t, executing.version, 'RETRY_WAIT', {
      context: { reason: 'lease_lost' },
    });
    expect(lost).toMatchObject({ from: 'EXECUTING', to: 'RETRY_WAIT' });
    const back = await move(t, lost.version, 'READY', { context: { reason: 'resolved' } });
    const again = await claims.claim(claimReq(t, back.version));
    expect(again.fencingToken).toBe(2);
    expect(await state(t)).toMatchObject({ status: 'CLAIMED' });
  });

  test('CLAIMED falls back to RETRY_WAIT only for a lost lease', async () => {
    const { seed, advance, move, claims } = await setup();
    const t = await seed.task('acme/web#1');
    const claim = await claims.claim(claimReq(t, 1));
    await failsWith(move(t, 2, 'RETRY_WAIT', { claim }), 'invalid_transition');
    advance(11_000);
    expect((await move(t, 2, 'RETRY_WAIT', { context: { reason: 'lease_lost' } })).to).toBe(
      'RETRY_WAIT'
    );
  });

  test('cancellation needs reason and policy, works from a leased status and releases the lease', async () => {
    const { db, seed, state, move, claims } = await setup();
    const t = await seed.task('acme/web#1');
    const claim = await claims.claim(claimReq(t, 1));
    await failsWith(move(t, 2, 'CANCELLED'), 'policy_denied');
    await failsWith(move(t, 2, 'CANCELLED', { context: { reason: 'dup' } }), 'policy_denied');
    const done = await move(t, 2, 'CANCELLED', {
      context: { reason: 'duplicate', policy: 'policy://cancel/v1' },
    });
    expect(done.to).toBe('CANCELLED');
    expect(await state(t)).toMatchObject({ status: 'CANCELLED', version: 3 });
    expect(
      (await db.query('SELECT owner FROM owf_leases WHERE lease_key = $1', [claim.leaseKey]))
        .rows[0]
    ).toEqual({ owner: null });
    await failsWith(
      claims.fencedWrite(claim, async () => 1),
      'lease_lost'
    );
    const event = (await dueOutbox(db, '2027-01-01T00:00:00.000Z')).find(
      d => d.event.kind === 'task.status_changed'
    );
    expect(event?.event.payload).toEqual({
      from: 'CLAIMED',
      to: 'CANCELLED',
      generation: 0,
      reason: 'duplicate',
      policy: 'policy://cancel/v1',
    });
  });

  test('a stale approval cannot approve; changed content bumps the generation', async () => {
    const { db, seed, state, move } = await setup();
    const t = await seed.task('acme/web#1', 'WAITING_USER_REVIEW');
    const current = { sha: 'b'.repeat(40), policyVersion: 'p@2', generation: 0 };
    const approved = { ...current, sha: 'a'.repeat(40) };
    await failsWith(
      move(t, 1, 'APPROVED', { context: { approval: approved, current } }),
      'stale_approval'
    );
    expect(await state(t)).toMatchObject({ status: 'WAITING_USER_REVIEW', version: 1 });
    const changes = await move(t, 1, 'CHANGES_REQUIRED');
    const ready = await move(t, changes.version, 'READY', { context: { contentChanged: true } });
    expect(ready.generation).toBe(1);
    expect(await state(t)).toEqual({ status: 'READY', version: 3, generation: 1 });
    // An approval for generation 0 is stale once the task is at generation 1.
    await db.query("UPDATE owf_tasks SET status = 'WAITING_USER_REVIEW' WHERE id = $1", [t]);
    await failsWith(
      move(t, 3, 'APPROVED', {
        context: { approval: current, current: { ...current, generation: 1 } },
      }),
      'stale_approval'
    );
  });
});
