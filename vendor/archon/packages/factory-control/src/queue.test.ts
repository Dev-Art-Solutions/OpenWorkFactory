import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { FactoryError, type Priority, type Project, newId } from '@archon/factory-contracts';
import {
  createWorkspace,
  migrateFactoryStore,
  projectRepository,
  taskRepository,
} from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { type Admission, type DispatchOptions, dispatch, readyQueue, runAdmission } from './index';

const open: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.close().catch(() => undefined);
  for (const root of roots.splice(0)) await removeTempTree(root);
});

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-queue-'));
  roots.push(root);
  const db = new SqliteAdapter(join(root, 'archon.db'));
  open.push(db);
  await migrateFactoryStore(db);
  const ws = newId();
  await createWorkspace(db, {
    schemaVersion: 1,
    id: ws,
    name: 'queue',
    integrationConfigRefs: [],
    policies: {},
    createdAt: '2026-12-31T00:00:00.000Z',
  });
  let now = new Date('2026-12-31T12:00:00.000Z');
  const clock = () => now;
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  const project = (name: string, extra: Partial<Project> = {}) =>
    projectRepository(db, ws).create({
      schemaVersion: 1,
      id: newId(),
      workspaceId: ws,
      name,
      sourceRef: `local:${name}`,
      repositoryRefs: [],
      knowledgeRefs: [],
      workflowProfile: 'engineering',
      priorityWeight: 0,
      maxActiveTasks: 10,
      enabled: true,
      privacyPolicy: 'local_only',
      ...extra,
    });
  let seq = 0;
  /** A READY task (with its workflow mapping) that became READY at the fake clock's now. */
  const ready = async (
    projectId: string,
    priority: Priority = 'p2',
    dependencies: string[] = []
  ) => {
    const id = newId();
    const stamp = clock().toISOString();
    seq++;
    await taskRepository(db, ws).create({
      schemaVersion: 1,
      id,
      workspaceId: ws,
      projectId,
      sourceType: 'local',
      externalId: `T-${seq}`,
      externalVersion: '1',
      title: `T-${seq}`,
      description: '',
      type: 'feature',
      priority,
      risk: 'low',
      acceptanceCriteria: [],
      dependencies,
      status: 'READY',
      generation: 0,
      createdAt: stamp,
      updatedAt: stamp,
    });
    await db.query(
      `INSERT INTO owf_task_workflows (workspace_id, task_id, profile, workflow, workflow_version, mapped_at)
       VALUES ($1, $2, 'engineering', 'build', '1', $3)`,
      [ws, id, stamp]
    );
    return id;
  };
  const options = (extra: Partial<DispatchOptions> = {}): DispatchOptions => ({
    clock,
    owner: 'scheduler',
    leaseMs: 60 * 60_000,
    contextSnapshot: () => newId(),
    maxActiveRuns: 2,
    ...extra,
  });
  /** The run finished: free its slots and mark the task DONE (gates come later). */
  const finish = async (started: Admission) => {
    await runAdmission(db, ws, { clock }).release(started.claim);
    await db.query(`UPDATE owf_tasks SET status = 'DONE', updated_at = $2 WHERE id = $1`, [
      started.claim.taskId,
      clock().toISOString(),
    ]);
    await db.query(`UPDATE owf_leases SET owner = NULL, expires_at = NULL WHERE lease_key = $1`, [
      started.claim.leaseKey,
    ]);
  };
  return { db, ws, path: join(root, 'archon.db'), clock, advance, project, ready, options, finish };
}

describe('fair ready queue', () => {
  test('two slots: two runs start, the rest wait on the global slot, a finish frees one', async () => {
    const { db, ws, project, ready, options, finish } = await setup();
    const web = await project('web');
    for (let i = 0; i < 5; i++) await ready(web.id);
    const first = await dispatch(db, ws, options());
    expect(first.started.length).toBe(2);
    expect(first.waiting).toEqual([
      { taskId: expect.any(String), code: 'conflict', slotKey: 'global' },
    ]);
    expect((await dispatch(db, ws, options())).started).toEqual([]);
    const started = first.started[0];
    if (!started) throw new Error('nothing started');
    await finish(started);
    expect((await dispatch(db, ws, options())).started.length).toBe(1);
    expect((await readyQueue(db, ws)).length).toBe(2);
  });

  test('priority first, then equal projects alternate', async () => {
    const { db, ws, advance, project, ready, options } = await setup();
    const web = await project('web');
    const api = await project('api');
    const urgent = await ready(api.id, 'p0');
    // Created alternately, a second apart, so equal shares break ties by age.
    const created: string[] = [];
    for (const p of [web.id, api.id, web.id, api.id, web.id]) {
      advance(1000);
      created.push(await ready(p));
    }
    const order: string[] = [];
    for (let i = 0; i < 6; i++) {
      // Nothing finishes, so raising the limit by one admits exactly one more run.
      const { started } = await dispatch(db, ws, options({ maxActiveRuns: i + 1 }));
      for (const s of started) order.push(s.claim.taskId);
    }
    expect(order[0]).toBe(urgent);
    // After api's p0, web is behind (0 starts vs 1), then the shares alternate.
    expect(order.slice(1)).toEqual(created);
  });

  test('priorityWeight gives a project a proportionally larger share', async () => {
    const { db, ws, project, ready, options, finish } = await setup();
    const big = await project('big', { priorityWeight: 2 });
    const small = await project('small');
    for (let i = 0; i < 12; i++) {
      await ready(big.id);
      await ready(small.id);
    }
    const share = { big: 0, small: 0 };
    for (let i = 0; i < 8; i++) {
      const { started } = await dispatch(db, ws, options({ maxActiveRuns: 1 }));
      const s = started[0];
      if (!s) throw new Error('nothing started');
      share[s.claim.projectId === big.id ? 'big' : 'small']++;
      await finish(s);
    }
    expect(share).toEqual({ big: 6, small: 2 });
  });

  test('no starvation: a p3 task competes as p0 after waiting and wins on fairness', async () => {
    const { db, ws, advance, project, ready, options, finish } = await setup();
    const busy = await project('busy');
    const quiet = await project('quiet');
    const lowly = await ready(quiet.id, 'p3');
    let rounds = 0;
    let lowlyStarted = false;
    while (!lowlyStarted && rounds < 20) {
      rounds++;
      await ready(busy.id, 'p0'); // a fresh urgent task arrives every round
      const { started } = await dispatch(db, ws, options({ maxActiveRuns: 1 }));
      const s = started[0];
      if (!s) throw new Error('nothing started');
      lowlyStarted = s.claim.taskId === lowly;
      await finish(s);
      advance(10 * 60_000);
    }
    expect(lowlyStarted).toBe(true);
    // Rank 3 reaches 0 once it waited 45 minutes; rounds run every 10 minutes from
    // minute 0, so the first round at or past 45 is round 6 (minute 50).
    expect(rounds).toBe(6);
  });

  test('a task waits for its dependencies and enters the queue when they are DONE', async () => {
    const { db, ws, project, ready, options, finish } = await setup();
    const web = await project('web');
    const base = await ready(web.id, 'p3');
    const dependent = await ready(web.id, 'p0', [base]);
    expect((await readyQueue(db, ws)).map(e => e.taskId)).toEqual([base]);
    const { started } = await dispatch(db, ws, options());
    expect(started.map(s => s.claim.taskId)).toEqual([base]);
    const s = started[0];
    if (!s) throw new Error('nothing started');
    await finish(s);
    expect((await readyQueue(db, ws)).map(e => e.taskId)).toEqual([dependent]);
  });

  test('a leased task, a disabled project and a full project are not started', async () => {
    const { db, ws, advance, project, ready, options } = await setup();
    const web = await project('web', { maxActiveTasks: 1 });
    const off = await project('off', { enabled: false });
    await ready(off.id, 'p0');
    const a = await ready(web.id);
    advance(1000); // a is older, so it goes first
    const b = await ready(web.id);
    const round = await dispatch(db, ws, options());
    expect(round.started.map(s => s.claim.taskId)).toEqual([a]);
    expect(round.waiting).toEqual([{ taskId: b, code: 'conflict', slotKey: `project:${web.id}` }]);
    // a is CLAIMED with a live lease; only b remains eligible.
    expect((await readyQueue(db, ws)).map(e => e.taskId)).toEqual([b]);
  });

  test('the order is the same from a fresh connection (restart)', async () => {
    const { db, ws, path, clock, project, ready } = await setup();
    const web = await project('web');
    const api = await project('api', { priorityWeight: 1 });
    for (const p of [web.id, api.id, web.id, api.id]) await ready(p, 'p1');
    const before = await readyQueue(db, ws, { clock });
    const again = new SqliteAdapter(path);
    open.push(again);
    expect(await readyQueue(again, ws, { clock })).toEqual(before);
  });

  test('invalid queue options fail clearly', async () => {
    const { db, ws } = await setup();
    await expect(readyQueue(db, ws, { agingStepMs: 0 })).rejects.toBeInstanceOf(FactoryError);
    await expect(readyQueue(db, ws, { fairnessWindowMs: -1 })).rejects.toBeInstanceOf(FactoryError);
  });
});
