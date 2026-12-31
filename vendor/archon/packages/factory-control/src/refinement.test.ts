import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import {
  FactoryError,
  type Priority,
  type Project,
  type TaskStatus,
  newId,
} from '@archon/factory-contracts';
import {
  createWorkspace,
  migrateFactoryStore,
  projectRepository,
  taskRepository,
} from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { dispatchRefinement, refinementQueue, workQueue } from './index';

const open: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.close().catch(() => undefined);
  for (const root of roots.splice(0)) await removeTempTree(root);
});

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-refine-'));
  roots.push(root);
  const db = new SqliteAdapter(join(root, 'archon.db'));
  open.push(db);
  await migrateFactoryStore(db);
  const ws = newId();
  await createWorkspace(db, {
    schemaVersion: 1,
    id: ws,
    name: 'refine',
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
  const task = async (projectId: string, status: TaskStatus, priority: Priority = 'p2') => {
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
      dependencies: [],
      status,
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
  const many = async (projectId: string, status: TaskStatus, n: number) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      advance(1000);
      ids.push(await task(projectId, status));
    }
    return ids;
  };
  const statusCount = async (projectId: string, status: TaskStatus) => {
    const { rows } = await db.query<{ n: number }>(
      'SELECT COUNT(*) AS n FROM owf_tasks WHERE workspace_id = $1 AND project_id = $2 AND status = $3',
      [ws, projectId, status]
    );
    return Number(rows[0]?.n ?? 0);
  };
  /** The PO run finished every refinement in flight: REFINING → READY. */
  const refineAll = async () => {
    await db.query(
      `UPDATE owf_tasks SET status = 'READY', version = version + 1, updated_at = $2
       WHERE workspace_id = $1 AND status = 'REFINING'`,
      [ws, clock().toISOString()]
    );
  };
  return { db, ws, clock, advance, project, task, many, statusCount, refineAll };
}

describe('refinement watermarks', () => {
  test('below low is urgent, between is normal, at high the project is throttled', async () => {
    const { db, ws, clock, project, task, many } = await setup();
    const empty = await project('empty');
    const middle = await project('middle');
    const full = await project('full');
    await many(middle.id, 'READY', 2);
    await many(middle.id, 'REFINING', 1);
    await many(full.id, 'READY', 6);
    const e = await task(empty.id, 'DISCOVERED');
    const m = await task(middle.id, 'NEEDS_REFINEMENT', 'p0');
    await task(full.id, 'DISCOVERED', 'p0');
    const q = await refinementQueue(db, ws, { clock });
    expect(q.entries.map(x => [x.taskId, x.urgency, x.backlog])).toEqual([
      [e, 'urgent', 0],
      [m, 'normal', 3],
    ]);
    expect(q.throttled).toEqual([{ projectId: full.id, backlog: 6 }]);
  });

  test('urgent refinement goes before execution, normal refinement after it', async () => {
    const { db, ws, clock, project, task, many } = await setup();
    const starving = await project('starving');
    const stocked = await project('stocked');
    await many(stocked.id, 'READY', 3);
    const urgent = await task(starving.id, 'DISCOVERED', 'p3');
    const normal = await task(stocked.id, 'DISCOVERED', 'p0');
    const items = await workQueue(db, ws, { clock });
    expect(items.map(i => i.kind)).toEqual(['refine', 'execute', 'execute', 'execute', 'refine']);
    expect(items[0]?.entry.taskId).toBe(urgent);
    expect(items[4]?.entry.taskId).toBe(normal);
  });

  test('a backlog flood in one project cannot take the refinement capacity of the others', async () => {
    const { db, ws, clock, project, many, statusCount, refineAll } = await setup();
    const flood = await project('flood');
    const small = await project('small');
    const tiny = await project('tiny');
    await many(flood.id, 'DISCOVERED', 40);
    await many(small.id, 'DISCOVERED', 4);
    await many(tiny.id, 'DISCOVERED', 3);

    const first = await dispatchRefinement(db, ws, { clock, maxRefining: 3 });
    // One each: the flood's 40 waiting tasks earn it no second slot.
    expect(first.started.map(s => s.projectId).sort()).toEqual(
      [flood.id, small.id, tiny.id].sort()
    );
    for (let round = 0; round < 10; round++) {
      await refineAll();
      await dispatchRefinement(db, ws, { clock, maxRefining: 3 });
    }
    await refineAll();
    // The flood stopped at the high watermark; the others refined everything they had.
    expect(await statusCount(flood.id, 'READY')).toBe(6);
    expect(await statusCount(flood.id, 'DISCOVERED')).toBe(34);
    expect(await statusCount(small.id, 'READY')).toBe(4);
    expect(await statusCount(tiny.id, 'READY')).toBe(3);
    const last = await dispatchRefinement(db, ws, { clock, maxRefining: 3 });
    expect(last.started).toEqual([]);
    expect(last.throttled).toEqual([{ projectId: flood.id, backlog: 6 }]);
  });

  test('in-flight refinements are shared by weight and capped by maxRefining', async () => {
    const { db, ws, clock, project, many } = await setup();
    const heavy = await project('heavy', { priorityWeight: 1 });
    const light = await project('light');
    await many(heavy.id, 'DISCOVERED', 10);
    await many(light.id, 'DISCOVERED', 10);
    const { started } = await dispatchRefinement(db, ws, { clock, maxRefining: 3, high: 20 });
    // heavy: 0/2, light 0/1 → tie (heavy or light); then the shares keep heavy at
    // twice light: of 3 starts, heavy gets 2.
    const heavyStarts = started.filter(s => s.projectId === heavy.id).length;
    expect(started.length).toBe(3);
    expect(heavyStarts).toBe(2);
  });

  test('DISCOVERED moves to REFINING in one step and a refined project resumes when READY drains', async () => {
    const { db, ws, clock, project, task, many, statusCount } = await setup();
    const web = await project('web');
    const ready = await many(web.id, 'READY', 6);
    const waiting = await task(web.id, 'DISCOVERED');
    expect((await dispatchRefinement(db, ws, { clock, maxRefining: 2 })).started).toEqual([]);
    // Two ready tasks are taken for execution and finish: backlog 4, below high again.
    for (const id of ready.slice(0, 2)) {
      await db.query(`UPDATE owf_tasks SET status = 'DONE' WHERE id = $1`, [id]);
    }
    const { started } = await dispatchRefinement(db, ws, { clock, maxRefining: 2 });
    expect(started.map(s => [s.taskId, s.urgency])).toEqual([[waiting, 'normal']]);
    expect(await statusCount(web.id, 'REFINING')).toBe(1);
    expect(await statusCount(web.id, 'NEEDS_REFINEMENT')).toBe(0);
    const events = await db.query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM owf_events WHERE workspace_id = $1 AND kind = 'task.status_changed'`,
      [ws]
    );
    expect(Number(events.rows[0]?.n)).toBe(2);
  });

  test('invalid watermarks and limits fail clearly', async () => {
    const { db, ws } = await setup();
    await expect(refinementQueue(db, ws, { low: 6, high: 6 })).rejects.toBeInstanceOf(FactoryError);
    await expect(refinementQueue(db, ws, { low: -1 })).rejects.toBeInstanceOf(FactoryError);
    await expect(dispatchRefinement(db, ws, { maxRefining: 0 })).rejects.toBeInstanceOf(
      FactoryError
    );
  });
});
