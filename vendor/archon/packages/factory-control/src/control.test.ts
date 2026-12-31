import { afterEach, describe, expect, test } from 'bun:test';
import { newId } from '@archon/factory-contracts';
import { claimService, transitionTask } from '@archon/factory-store';
import {
  type Admission,
  type DispatchOptions,
  dispatch,
  projectControls,
  readyQueue,
  reconcile,
  recordWorkflowMappings,
  refinementQueue,
  retryTask,
  runAdmission,
  setTaskPriority,
} from './index';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

afterEach(cleanupFixtures);

async function setup() {
  const f = await factoryFixture('control');
  const shop = await f.project('shop', { maxActiveTasks: 2 });
  const blog = await f.project('blog', { maxActiveTasks: 2 });
  const controls = projectControls(f.db, f.ws, { clock: f.clock });
  const claims = claimService(f.db, f.ws, { clock: f.clock });
  const version = async (taskId: string) =>
    (await f.db.query<{ version: number }>('SELECT version FROM owf_tasks WHERE id = $1', [taskId]))
      .rows[0]?.version ?? 0;
  const opts = (extra: Partial<DispatchOptions> = {}): DispatchOptions => ({
    clock: f.clock,
    owner: 'worker',
    leaseMs: 60 * 60_000,
    contextSnapshot: () => newId(),
    ...extra,
  });
  /** The worker moves its claimed task to EXECUTING. */
  const execute = async (started: Admission) =>
    transitionTask(
      f.db,
      f.ws,
      {
        taskId: started.claim.taskId,
        expectedVersion: started.claim.taskVersion,
        to: 'EXECUTING',
        claim: started.claim,
      },
      { clock: f.clock }
    );
  /** The worker finishes: EXECUTING → VERIFYING releases its lease (fenced). */
  const finish = async (started: Admission) => {
    await transitionTask(
      f.db,
      f.ws,
      {
        taskId: started.claim.taskId,
        expectedVersion: await version(started.claim.taskId),
        to: 'VERIFYING',
        claim: started.claim,
      },
      { clock: f.clock }
    );
    await runAdmission(f.db, f.ws, { clock: f.clock }).release(started.claim);
  };
  return { ...f, shop, blog, controls, claims, version, opts, execute, finish };
}

describe('scheduler controls', () => {
  test('drain finishes in-flight work only, then the project is drained', async () => {
    const { db, ws, task, taskRow, shop, blog, controls, claims, opts, execute, finish } =
      await setup();
    for (let i = 0; i < 4; i++) await task(shop.id);
    await task(blog.id);
    const first = await dispatch(db, ws, opts());
    const inFlight = first.started.filter(s => s.claim.projectId === shop.id);
    expect(inFlight.length).toBe(2);
    for (const s of inFlight) await execute(s);

    await controls.drain(shop.id, 'operator', 'release freeze');
    await task(blog.id);
    const during = await dispatch(db, ws, opts());
    // Nothing new starts in the draining project; the other project is unaffected.
    expect(during.started.every(s => s.claim.projectId === blog.id)).toBe(true);
    expect((await readyQueue(db, ws)).some(e => e.projectId === shop.id)).toBe(false);
    // In-flight runs carry on: their fenced writes still succeed.
    expect(await claims.fencedWrite((inFlight[0] as Admission).claim, async () => 'progress')).toBe(
      'progress'
    );
    expect(await controls.settle()).toEqual([]);
    for (const s of inFlight) await finish(s);
    expect(await controls.settle()).toEqual([shop.id]);
    const [status] = await controls.status(shop.id);
    expect(status).toMatchObject({
      state: 'drained',
      reason: 'release freeze',
      inFlight: 0,
      ready: 2,
    });
    // The queued tasks were never touched.
    const shopReady = await db.query<{ id: string }>(
      `SELECT id FROM owf_tasks WHERE project_id = $1 AND status = 'READY'`,
      [shop.id]
    );
    for (const row of shopReady.rows) expect((await taskRow(row.id))?.status).toBe('READY');
  });

  test('stop parks in-flight runs at their checkpoint; resume continues them', async () => {
    const { db, ws, clock, advance, task, taskRow, shop, controls, claims, opts, execute } =
      await setup();
    await task(shop.id);
    await task(shop.id);
    const { started } = await dispatch(db, ws, opts());
    const [running, claimedOnly] = started as [Admission, Admission];
    await execute(running);
    await db.query('UPDATE owf_task_runs SET checkpoint_ref = $2 WHERE id = $1', [
      running.claim.runId,
      'ckpt://step-4',
    ]);

    const stopped = await controls.stop(shop.id, 'operator', 'shutdown');
    expect(stopped.parked.map(w => [w.taskId, w.checkpointRef])).toEqual([
      [running.claim.taskId, 'ckpt://step-4'],
    ]);
    expect(stopped.released).toEqual([claimedOnly.claim.taskId]);
    expect((await taskRow(running.claim.taskId))?.status).toBe('BLOCKED');
    expect((await taskRow(claimedOnly.claim.taskId))?.status).toBe('RETRY_WAIT');
    // The workers are cut off.
    await failsWith(
      claims.fencedWrite(running.claim, async () => 'late'),
      'lease_lost'
    );
    await failsWith(
      claims.fencedWrite(claimedOnly.claim, async () => 'late'),
      'lease_lost'
    );
    expect((await dispatch(db, ws, opts())).started).toEqual([]);

    const resumed = await controls.resume(shop.id, 'operator');
    expect(resumed.woken).toEqual([running.claim.taskId]);
    advance(1000);
    await reconcile(db, ws, { clock, retryBaseMs: 1 }); // the CLAIMED-only task retries
    const again = await dispatch(db, ws, opts());
    const continued = again.started.find(s => s.claim.taskId === running.claim.taskId);
    expect(continued?.claim.runId).toBe(running.claim.runId);
    expect(continued?.resumed?.checkpointRef).toBe('ckpt://step-4');
    expect(again.started.map(s => s.claim.taskId).sort()).toEqual(
      [running.claim.taskId, claimedOnly.claim.taskId].sort()
    );
  });

  test('pause stops new starts and refinement; resume restores them; admission refuses a paused project', async () => {
    const { db, ws, task, shop, controls, version, opts } = await setup();
    const readyId = await task(shop.id);
    await task(shop.id, { status: 'DISCOVERED' });
    await controls.pause(shop.id, 'operator');
    expect((await dispatch(db, ws, opts())).started).toEqual([]);
    expect((await refinementQueue(db, ws)).entries).toEqual([]);
    await failsWith(
      runAdmission(db, ws).start({
        taskId: readyId,
        owner: 'w',
        expectedVersion: await version(readyId),
        leaseMs: 60_000,
        contextSnapshotId: newId(),
      }),
      'policy_denied'
    );
    await controls.resume(shop.id, 'operator');
    expect((await dispatch(db, ws, opts())).started.length).toBe(1);
    expect((await refinementQueue(db, ws)).entries.length).toBe(1);
    const events = await db.query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM owf_events WHERE workspace_id = $1 AND kind = 'project.control_changed'`,
      [ws]
    );
    expect(Number(events.rows[0]?.n)).toBe(2);
  });

  test('limits, priority and retry are operator controls with compare-and-set', async () => {
    const { db, ws, advance, task, taskRow, shop, controls, version, opts } = await setup();
    const low = await task(shop.id, { priority: 'p3' });
    advance(1000);
    const high = await task(shop.id, { priority: 'p2' });
    await setTaskPriority(db, ws, low, await version(low), 'p0');
    await failsWith(setTaskPriority(db, ws, low, 1, 'p1'), 'version_conflict');
    expect((await readyQueue(db, ws)).map(e => e.taskId)).toEqual([low, high]);

    await controls.setLimits(shop.id, { maxActiveTasks: 1, priorityWeight: 5 });
    const round = await dispatch(db, ws, opts());
    expect(round.started.map(s => s.claim.taskId)).toEqual([low]);
    expect(round.waiting).toEqual([
      { taskId: high, code: 'conflict', slotKey: `project:${shop.id}` },
    ]);

    // An exhausted retry waits for an operator; `retryTask` puts it back.
    await db.query(`UPDATE owf_tasks SET status = 'RETRY_WAIT' WHERE id = $1`, [high]);
    await retryTask(db, ws, high, await version(high));
    expect((await taskRow(high))?.status).toBe('READY');
    await failsWith(retryTask(db, ws, high, await version(high)), 'invalid_transition');
  });

  test('local tasks get their workflow mapping before dispatch; unmapped profiles are reported', async () => {
    const { db, ws, project, task, opts } = await setup();
    const docs = await project('docs', { workflowProfile: 'content' });
    const id = await task(docs.id);
    await db.query('DELETE FROM owf_task_workflows WHERE task_id = $1', [id]);
    const first = await recordWorkflowMappings(db, ws, {
      engineering: { workflow: 'build', version: '1' },
    });
    expect(first).toEqual({ mapped: [], unmappedProfiles: ['content'] });
    await failsWith(
      runAdmission(db, ws).start({
        taskId: id,
        owner: 'w',
        expectedVersion: 1,
        leaseMs: 1000,
        contextSnapshotId: newId(),
      }),
      'missing_capability'
    );
    const second = await recordWorkflowMappings(db, ws, {
      content: { workflow: 'product', version: '1' },
    });
    expect(second.mapped).toEqual([id]);
    expect((await dispatch(db, ws, opts())).started.map(s => s.workflowVersion)).toEqual([
      'product@1',
    ]);
  });
});
