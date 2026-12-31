import { afterEach, describe, expect, test } from 'bun:test';
import { newId } from '@archon/factory-contracts';
import { claimService, transitionTask } from '@archon/factory-store';
import { type Admission, cancelTask, reconcile, runAdmission, waitService } from './index';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

afterEach(cleanupFixtures);

const HOUR = 60 * 60_000;

async function setup() {
  const f = await factoryFixture('reconcile');
  const web = await f.project('web', { maxActiveTasks: 2 });
  const admission = runAdmission(f.db, f.ws, { clock: f.clock });
  const claims = claimService(f.db, f.ws, { clock: f.clock });
  const waits = waitService(f.db, f.ws, { clock: f.clock });
  const version = async (taskId: string) =>
    (await f.db.query<{ version: number }>('SELECT version FROM owf_tasks WHERE id = $1', [taskId]))
      .rows[0]?.version ?? 0;
  /** Start a READY task and move it to EXECUTING, as its worker would. */
  const run = async (taskId: string, owner = 'worker-1'): Promise<Admission> => {
    const started = await admission.start({
      taskId,
      owner,
      expectedVersion: await version(taskId),
      leaseMs: 3 * HOUR,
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
  const runStatus = async (runId: string) =>
    (
      await f.db.query<{ status: string }>('SELECT status FROM owf_task_runs WHERE id = $1', [
        runId,
      ])
    ).rows[0]?.status;
  const opts = {
    clock: f.clock,
    runTimeoutMs: 2 * HOUR,
    stallMs: 10 * 60_000,
    retryBaseMs: 60_000,
  };
  return { ...f, web, admission, claims, waits, version, run, runStatus, opts };
}

describe('timeouts, stalls, retries and cancellation', () => {
  test('a timed-out run loses its lease; the late worker is denied, before and after the retry', async () => {
    const { db, ws, advance, task, taskRow, web, admission, claims, waits, run, runStatus, opts } =
      await setup();
    const id = await task(web.id);
    const first = await run(id);
    advance(2 * HOUR + 1000);
    const report = await reconcile(db, ws, opts);
    expect(report.timedOut).toEqual([id]);
    expect(report.leaseLost).toEqual([id]);
    expect((await taskRow(id))?.status).toBe('RETRY_WAIT');
    expect(await runStatus(first.claim.runId)).toBe('failed');
    // The worker is still alive and tries to act: every fenced path refuses it.
    await failsWith(
      claims.fencedWrite(first.claim, async () => 'commit'),
      'lease_lost'
    );
    await failsWith(waits.park(first.claim, { kind: 'ci', wakeKey: 'late' }), 'lease_lost');

    advance(61_000); // the first backoff (1 minute) has passed
    expect((await reconcile(db, ws, opts)).retried).toEqual([id]);
    const second = await run(id, 'worker-2');
    expect(second.claim.fencingToken).toBe(first.claim.fencingToken + 1);
    const attempts = await db.query<{ attempt: number }>(
      'SELECT attempt FROM owf_task_runs WHERE task_id = $1 ORDER BY attempt',
      [id]
    );
    expect(attempts.rows.map(r => r.attempt)).toEqual([1, 2]);
    await failsWith(
      claims.fencedWrite(first.claim, async () => 'commit'),
      'stale_fencing_token'
    );
    expect(await admission.release(first.claim)).toBe(0);
    expect((await admission.activeSlots()).every(s => s.runId === second.claim.runId)).toBe(true);
  });

  test('retries are bounded per generation and back off exponentially', async () => {
    const { db, ws, advance, task, taskRow, web, run, opts } = await setup();
    const id = await task(web.id);
    const backoffs: number[] = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      await run(id, `worker-${attempt}`);
      advance(2 * HOUR + 1000);
      await reconcile(db, ws, opts); // times out
      let waited = 0;
      while (waited < 10 * 60_000) {
        const report = await reconcile(db, ws, opts);
        if (report.retried.length > 0 || report.exhausted.length > 0) break;
        advance(30_000);
        waited += 30_000;
      }
      backoffs.push(waited);
    }
    // 1 minute after attempt 1, 2 minutes after attempt 2 (30 s polling); none after 3.
    expect(backoffs.slice(0, 2)).toEqual([60_000, 120_000]);
    const last = await reconcile(db, ws, opts);
    expect(last.exhausted).toEqual([{ taskId: id, attempts: 3 }]);
    expect((await taskRow(id))?.status).toBe('RETRY_WAIT');
  });

  test('a stalled lease is reported, not ended; a renewal clears it', async () => {
    const { db, ws, advance, task, taskRow, web, claims, run, opts } = await setup();
    const id = await task(web.id);
    const started = await run(id);
    advance(11 * 60_000);
    const report = await reconcile(db, ws, opts);
    expect(report.stalled.map(s => [s.taskId, s.owner])).toEqual([[id, 'worker-1']]);
    expect(report.leaseLost).toEqual([]);
    expect((await taskRow(id))?.status).toBe('EXECUTING');
    await claims.renew(started.claim, 3 * HOUR);
    expect((await reconcile(db, ws, opts)).stalled).toEqual([]);
  });

  test('a resumed run gets a fresh timeout budget, counted from its new claim', async () => {
    const { db, ws, advance, task, web, waits, run, opts } = await setup();
    const id = await task(web.id);
    const first = await run(id);
    await waits.park(first.claim, { kind: 'approval', wakeKey: 'd-1' });
    advance(5 * HOUR);
    await waits.wake({ kind: 'approval', wakeKey: 'd-1' }, 'reviewer');
    const resumed = await run(id, 'worker-2');
    expect(resumed.claim.runId).toBe(first.claim.runId);
    expect((await reconcile(db, ws, opts)).timedOut).toEqual([]);
  });

  test('cancelling a running task ends the run, frees capacity and denies the worker', async () => {
    const { db, ws, clock, task, taskRow, web, admission, claims, waits, version, run, runStatus } =
      await setup();
    const id = await task(web.id);
    const started = await run(id);
    const result = await cancelTask(
      db,
      ws,
      {
        taskId: id,
        expectedVersion: await version(id),
        by: 'operator',
        reason: 'cancelled',
        policy: 'policy://cancel/v1',
      },
      { clock }
    );
    expect(result).toEqual({ from: 'EXECUTING', cancelledRuns: [started.claim.runId] });
    expect((await taskRow(id))?.status).toBe('CANCELLED');
    expect(await runStatus(started.claim.runId)).toBe('cancelled');
    expect(await admission.activeSlots()).toEqual([]);
    await failsWith(
      claims.fencedWrite(started.claim, async () => 'push'),
      'lease_lost'
    );
    await failsWith(waits.park(started.claim, { kind: 'ci', wakeKey: 'c' }), 'lease_lost');
    const event = await db.query<{ payload: string }>(
      `SELECT payload FROM owf_events WHERE workspace_id = $1 AND kind = 'task.cancelled'`,
      [ws]
    );
    expect(JSON.parse(event.rows[0]?.payload ?? '{}')).toMatchObject({
      by: 'operator',
      from: 'EXECUTING',
    });
  });

  test('cancelling a waiting task makes its wait stale; a later wake changes nothing', async () => {
    const { db, ws, clock, task, taskRow, web, waits, version, run, runStatus } = await setup();
    const id = await task(web.id);
    const started = await run(id);
    await waits.park(started.claim, { kind: 'ci', wakeKey: 'check-1' });
    await cancelTask(
      db,
      ws,
      {
        taskId: id,
        expectedVersion: await version(id),
        by: 'operator',
        reason: 'cancelled',
        policy: 'policy://cancel/v1',
      },
      { clock }
    );
    expect(await runStatus(started.claim.runId)).toBe('cancelled');
    expect(await waits.wake({ kind: 'ci', wakeKey: 'check-1' }, 'webhook')).toEqual({
      woken: [],
      duplicates: 1,
      notDue: [],
    });
    expect((await taskRow(id))?.status).toBe('CANCELLED');
  });

  test('cancelling without a policy is refused and changes nothing', async () => {
    const { db, ws, clock, task, taskRow, web, version, run, runStatus } = await setup();
    const id = await task(web.id);
    const started = await run(id);
    await failsWith(
      cancelTask(
        db,
        ws,
        {
          taskId: id,
          expectedVersion: await version(id),
          by: 'x',
          reason: 'cancelled',
          policy: '',
        },
        {
          clock,
        }
      ),
      'policy_denied'
    );
    expect((await taskRow(id))?.status).toBe('EXECUTING');
    expect(await runStatus(started.claim.runId)).toBe('pending');
  });

  test('reconcile is idempotent and refuses invalid options', async () => {
    const { db, ws, advance, task, web, run, opts } = await setup();
    await run(await task(web.id));
    advance(2 * HOUR + 1000);
    expect((await reconcile(db, ws, opts)).timedOut.length).toBe(1);
    const again = await reconcile(db, ws, opts);
    expect([again.timedOut, again.leaseLost, again.retried, again.stalled]).toEqual([
      [],
      [],
      [],
      [],
    ]);
    await failsWith(reconcile(db, ws, { maxAttempts: 0 }), 'validation_failed');
    await failsWith(reconcile(db, ws, { runTimeoutMs: -1 }), 'validation_failed');
  });
});
