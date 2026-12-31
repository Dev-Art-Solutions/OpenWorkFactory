import { afterEach, describe, expect, test } from 'bun:test';
import { newId } from '@archon/factory-contracts';
import { claimService, transitionTask } from '@archon/factory-store';
import { type Admission, runAdmission, waitService } from './index';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

afterEach(cleanupFixtures);

async function setup() {
  const f = await factoryFixture('waits');
  const web = await f.project('web', { maxActiveTasks: 1 });
  const admission = runAdmission(f.db, f.ws, { clock: f.clock, maxActiveRuns: 2 });
  const waits = waitService(f.db, f.ws, { clock: f.clock });
  /** Start a READY task and move it to EXECUTING, as its worker would. */
  const run = async (taskId: string, owner = 'worker-1'): Promise<Admission> => {
    const current = await f.taskRow(taskId);
    const { rows } = await f.db.query<{ version: number }>(
      'SELECT version FROM owf_tasks WHERE id = $1',
      [taskId]
    );
    if (!current) throw new Error('no task');
    const started = await admission.start({
      taskId,
      owner,
      expectedVersion: rows[0]?.version ?? 0,
      leaseMs: 60 * 60_000,
      contextSnapshotId: newId(),
    });
    await transitionTask(
      f.db,
      f.ws,
      { taskId, expectedVersion: started.claim.taskVersion, to: 'EXECUTING', claim: started.claim },
      { clock: f.clock }
    );
    return started;
  };
  const runRow = async (runId: string) =>
    (
      await f.db.query<{ status: string; attempt: number; checkpoint_ref: string | null }>(
        'SELECT status, attempt, checkpoint_ref FROM owf_task_runs WHERE id = $1',
        [runId]
      )
    ).rows[0];
  return { ...f, web, admission, waits, run, runRow };
}

describe('persisted wait and resume', () => {
  test('each wait kind parks the run, releases lease and capacity, and records the checkpoint', async () => {
    const { db, ws, task, taskRow, web, admission, waits, run, runRow } = await setup();
    const kinds = ['clarification', 'approval', 'ci', 'resource', 'retry'] as const;
    for (const kind of kinds) {
      const id = await task(web.id);
      const started = await run(id);
      const wait = await waits.park(started.claim, {
        kind,
        ...(kind === 'retry'
          ? { notBefore: '2026-12-31T13:00:00.000Z' }
          : { wakeKey: `${kind}:1` }),
        checkpointRef: `checkpoint://${kind}`,
      });
      expect((await taskRow(id))?.status).toBe(kind === 'retry' ? 'RETRY_WAIT' : 'BLOCKED');
      expect(await runRow(started.claim.runId)).toMatchObject({
        status: 'paused',
        checkpoint_ref: `checkpoint://${kind}`,
      });
      expect(wait.wakeKey).toBe(kind === 'retry' ? started.claim.runId : `${kind}:1`);
      // maxActiveTasks is 1: the next task of the project can start only because the
      // waiting run gave its slot back.
      expect(await admission.activeSlots()).toEqual([]);
      const lease = await db.query<{ owner: string | null }>(
        'SELECT owner FROM owf_leases WHERE workspace_id = $1 AND lease_key = $2',
        [ws, started.claim.leaseKey]
      );
      expect(lease.rows[0]?.owner).toBeNull();
    }
    expect((await waits.list('waiting')).map(w => w.kind).sort()).toEqual([...kinds].sort());
  });

  test('a woken task resumes the same paused run with its checkpoint', async () => {
    const { task, taskRow, web, waits, run, runRow } = await setup();
    const id = await task(web.id);
    const first = await run(id);
    await waits.park(first.claim, {
      kind: 'approval',
      wakeKey: 'decision-7',
      checkpointRef: 'ckpt://step-3',
    });
    const report = await waits.wake({ kind: 'approval', wakeKey: 'decision-7' }, 'reviewer');
    expect(report.woken.map(w => [w.taskId, w.taskStatus])).toEqual([[id, 'READY']]);
    const again = await run(id, 'worker-2');
    expect(again.claim.runId).toBe(first.claim.runId);
    expect(again.claim.fencingToken).toBe(first.claim.fencingToken + 1);
    expect(again.resumed).toMatchObject({ checkpointRef: 'ckpt://step-3' });
    expect(await runRow(first.claim.runId)).toMatchObject({ status: 'pending', attempt: 1 });
    expect((await taskRow(id))?.status).toBe('EXECUTING');
    expect((await waits.list()).map(w => w.state)).toEqual(['resumed']);
  });

  test('a duplicate or concurrent wakeup changes nothing', async () => {
    const { db, ws, task, web, waits, run } = await setup();
    const id = await task(web.id);
    await waits.park((await run(id)).claim, { kind: 'ci', wakeKey: 'check-42' });
    const [a, b] = await Promise.all([
      waits.wake({ kind: 'ci', wakeKey: 'check-42' }, 'webhook'),
      waits.wake({ kind: 'ci', wakeKey: 'check-42' }, 'poller'),
    ]);
    expect(a.woken.length + b.woken.length).toBe(1);
    expect(a.duplicates + b.duplicates).toBe(1);
    const third = await waits.wake({ kind: 'ci', wakeKey: 'check-42' }, 'webhook');
    expect(third).toEqual({ woken: [], duplicates: 1, notDue: [] });
    const events = await db.query<{ kind: string }>(
      `SELECT kind FROM owf_events WHERE workspace_id = $1 AND kind IN ('run.waiting', 'run.woken')`,
      [ws]
    );
    expect(events.rows.map(r => r.kind).sort()).toEqual(['run.waiting', 'run.woken']);
  });

  test('waits survive a restart: a fresh connection wakes and resumes them', async () => {
    const { ws, clock, reopen, task, web, waits, run } = await setup();
    const id = await task(web.id);
    const first = await run(id);
    await waits.park(first.claim, {
      kind: 'clarification',
      wakeKey: 'question-1',
      checkpointRef: 'ckpt://q',
    });
    const after = reopen(); // the scheduler process restarted
    const report = await waitService(after, ws, { clock }).wake(
      { kind: 'clarification', wakeKey: 'question-1' },
      'answer'
    );
    expect(report.woken.length).toBe(1);
    const resumed = await runAdmission(after, ws, { clock }).start({
      taskId: id,
      owner: 'worker-9',
      expectedVersion:
        (
          await after.query<{ version: number }>('SELECT version FROM owf_tasks WHERE id = $1', [
            id,
          ])
        ).rows[0]?.version ?? 0,
      leaseMs: 60_000,
      contextSnapshotId: newId(),
    });
    expect(resumed.claim.runId).toBe(first.claim.runId);
  });

  test('a retry wakes only after its backoff, by timer', async () => {
    const { advance, task, taskRow, web, waits, run } = await setup();
    const id = await task(web.id);
    const started = await run(id);
    const wait = await waits.park(started.claim, {
      kind: 'retry',
      notBefore: '2026-12-31T12:05:00.000Z',
    });
    expect((await waits.wakeDueRetries()).woken).toEqual([]);
    const early = await waits.wake({ waitId: wait.id }, 'impatient');
    expect(early.notDue.map(w => w.id)).toEqual([wait.id]);
    advance(5 * 60_000);
    const due = await waits.wakeDueRetries();
    expect(due.woken.map(w => w.id)).toEqual([wait.id]);
    expect((await taskRow(id))?.status).toBe('READY');
  });

  test('a task whose content changed while it waited goes back to refinement; its run is cancelled', async () => {
    const { db, task, taskRow, web, waits, run, runRow } = await setup();
    const id = await task(web.id);
    const started = await run(id);
    await waits.park(started.claim, { kind: 'approval', wakeKey: 'd-1' });
    await db.query('UPDATE owf_tasks SET generation = generation + 1 WHERE id = $1', [id]); // intake update
    const report = await waits.wake({ kind: 'approval', wakeKey: 'd-1' }, 'reviewer');
    expect(report.woken.map(w => [w.state, w.taskStatus])).toEqual([['stale', 'NEEDS_REFINEMENT']]);
    expect((await runRow(started.claim.runId))?.status).toBe('cancelled');
    expect((await taskRow(id))?.status).toBe('NEEDS_REFINEMENT');
  });

  test('the parked worker cannot write any more; parking needs a live claim and EXECUTING', async () => {
    const { db, ws, clock, task, web, admission, waits, run } = await setup();
    const id = await task(web.id);
    const started = await run(id);
    await waits.park(started.claim, { kind: 'ci', wakeKey: 'c' });
    await failsWith(
      claimService(db, ws, { clock }).fencedWrite(started.claim, async () => 1),
      'lease_lost'
    );
    await failsWith(waits.park(started.claim, { kind: 'ci', wakeKey: 'c' }), 'lease_lost');
    const claimedOnly = await task(web.id);
    const { rows } = await db.query<{ version: number }>(
      'SELECT version FROM owf_tasks WHERE id = $1',
      [claimedOnly]
    );
    const claimed = await admission.start({
      taskId: claimedOnly,
      owner: 'w',
      expectedVersion: rows[0]?.version ?? 0,
      leaseMs: 60_000,
      contextSnapshotId: newId(),
    });
    await failsWith(waits.park(claimed.claim, { kind: 'ci', wakeKey: 'c' }), 'invalid_transition');
    await failsWith(waits.park(claimed.claim, { kind: 'retry' }), 'validation_failed');
    await failsWith(waits.park(claimed.claim, { kind: 'approval' }), 'validation_failed');
    await failsWith(waits.wake({ waitId: newId() }, 'x'), 'not_found');
  });
});
