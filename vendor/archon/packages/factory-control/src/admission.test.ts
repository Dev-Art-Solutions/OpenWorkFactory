import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import {
  FactoryError,
  type FactoryErrorCode,
  type Project,
  newId,
} from '@archon/factory-contracts';
import {
  claimService,
  createWorkspace,
  migrateFactoryStore,
  projectRepository,
  taskRepository,
} from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { type AdmissionOptions, projectSlotKey, repoConflictKey, runAdmission } from './index';

const open: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.close().catch(() => undefined);
  for (const root of roots.splice(0)) await removeTempTree(root);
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
  const root = mkdtempSync(join(tmpdir(), 'owf-admission-'));
  roots.push(root);
  const db = new SqliteAdapter(join(root, 'archon.db'));
  open.push(db);
  await migrateFactoryStore(db);
  const ws = newId();
  await createWorkspace(db, {
    schemaVersion: 1,
    id: ws,
    name: 'admission',
    integrationConfigRefs: [],
    policies: {},
    createdAt: '2026-12-31T00:00:00.000Z',
  });
  let now = new Date('2026-12-31T12:00:00.000Z');
  const clock = () => now;
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  const project = (name: string, repos: string[], extra: Partial<Project> = {}) =>
    projectRepository(db, ws).create({
      schemaVersion: 1,
      id: newId(),
      workspaceId: ws,
      name,
      sourceRef: `local:${name}`,
      repositoryRefs: repos,
      knowledgeRefs: [],
      workflowProfile: 'engineering',
      priorityWeight: 0,
      maxActiveTasks: 1,
      enabled: true,
      privacyPolicy: 'local_only',
      ...extra,
    });
  /** A READY task with the workflow mapping intake would have recorded. */
  const ready = async (projectId: string, externalId: string) => {
    const id = newId();
    const stamp = '2026-12-31T00:00:00.000Z';
    await taskRepository(db, ws).create({
      schemaVersion: 1,
      id,
      workspaceId: ws,
      projectId,
      sourceType: 'local',
      externalId,
      externalVersion: '1',
      title: externalId,
      description: '',
      type: 'feature',
      priority: 'p2',
      risk: 'low',
      acceptanceCriteria: [],
      dependencies: [],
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
  const admission = (opts: AdmissionOptions = {}) => runAdmission(db, ws, { clock, ...opts });
  const start = (adm: ReturnType<typeof admission>, taskId: string, owner = 'worker-1') =>
    adm.start({ taskId, owner, expectedVersion: 1, leaseMs: 60_000, contextSnapshotId: newId() });
  const status = async (taskId: string) => (await taskRepository(db, ws).get(taskId))?.task.status;
  return { db, ws, clock, advance, project, ready, admission, start, status };
}

describe('run admission', () => {
  test('distinct projects on distinct repositories run at the same time', async () => {
    const { project, ready, admission, start } = await setup();
    const web = await project('web', ['github:acme/web']);
    const api = await project('api', ['github:acme/api']);
    const adm = admission();
    const a = await start(adm, await ready(web.id, 'WEB-1'));
    const b = await start(adm, await ready(api.id, 'API-1'), 'worker-2');
    expect(a.workflowVersion).toBe('build@1');
    expect(a.slots.map(s => s.slotKey)).toEqual([
      projectSlotKey(web.id),
      repoConflictKey('github:acme/web'),
    ]);
    expect(b.slots.map(s => s.slotKey)).toEqual([
      projectSlotKey(api.id),
      repoConflictKey('github:acme/api'),
    ]);
    expect((await adm.activeSlots()).length).toBe(4);
  });

  test('a project at maxActiveTasks refuses another start and changes nothing', async () => {
    const { db, ws, project, ready, admission, start, status } = await setup();
    const web = await project('web', []);
    const adm = admission();
    const first = await start(adm, await ready(web.id, 'WEB-1'));
    const second = await ready(web.id, 'WEB-2');
    const error = await failsWith(start(adm, second, 'worker-2'), 'conflict');
    expect(error.retryable).toBe(true);
    expect(error.details).toEqual({
      slotKey: projectSlotKey(web.id),
      limit: 1,
      heldBy: [first.claim.taskId],
    });
    // The claim inside the refused start rolled back with it.
    expect(await status(second)).toBe('READY');
    const runs = await db.query(
      'SELECT 1 FROM owf_task_runs WHERE workspace_id = $1 AND task_id = $2',
      [ws, second]
    );
    expect(runs.rows).toEqual([]);
    expect(await adm.release(first.claim)).toBe(1); // the project slot only: no repositories
    await start(adm, second, 'worker-2');
  });

  test('a raised project limit admits more runs up to the new limit', async () => {
    const { project, ready, admission, start } = await setup();
    const web = await project('web', [], { maxActiveTasks: 2 });
    const adm = admission();
    const one = await start(adm, await ready(web.id, 'WEB-1'));
    const two = await start(adm, await ready(web.id, 'WEB-2'));
    expect([one.slots[0]?.slot, two.slots[0]?.slot]).toEqual([0, 1]);
    await failsWith(start(adm, await ready(web.id, 'WEB-3')), 'conflict');
  });

  test('two projects sharing a repository conflict on its key unless its limit allows more', async () => {
    const { project, ready, admission, start, status } = await setup();
    const shop = await project('shop', ['github:acme/mono']);
    const admin = await project('admin', ['github:acme/mono']);
    const strict = admission();
    await start(strict, await ready(shop.id, 'SHOP-1'));
    const blocked = await ready(admin.id, 'ADMIN-1');
    const error = await failsWith(start(strict, blocked, 'worker-2'), 'conflict');
    expect(error.details?.slotKey).toBe(repoConflictKey('github:acme/mono'));
    expect(await status(blocked)).toBe('READY');

    const relaxed = admission({ conflicts: { limits: { 'repo:github:acme/mono': 2 } } });
    const admitted = await start(relaxed, blocked, 'worker-2');
    expect(admitted.slots.find(s => s.slotKey === 'repo:github:acme/mono')?.slot).toBe(1);
  });

  test('custom conflict keys limit a component instead of a whole repository', async () => {
    const { project, ready, admission, start } = await setup();
    const web = await project('web', ['github:acme/web'], { maxActiveTasks: 3 });
    const adm = admission({
      conflicts: { keys: (_p, task) => [`component:${task.externalId.split('-')[0]}`] },
    });
    await start(adm, await ready(web.id, 'CART-1'));
    await start(adm, await ready(web.id, 'AUTH-1'));
    const error = await failsWith(start(adm, await ready(web.id, 'CART-2')), 'conflict');
    expect(error.details?.slotKey).toBe('component:CART');
  });

  test('a run whose lease expired loses its slots; its late release frees nothing of the new run', async () => {
    const { db, ws, clock, advance, project, ready, admission, start } = await setup();
    const web = await project('web', ['github:acme/web']);
    const adm = admission();
    const stale = await start(adm, await ready(web.id, 'WEB-1'));
    const next = await ready(web.id, 'WEB-2');
    await failsWith(start(adm, next, 'worker-2'), 'conflict');

    advance(61_000); // the first worker went silent past its lease
    expect(await adm.activeSlots()).toEqual([]);
    const fresh = await start(adm, next, 'worker-2');
    expect(fresh.slots.map(s => s.slot)).toEqual([0, 0]);

    // The silent worker wakes up: its release cannot touch the slots fresh now holds,
    // and its fenced writes are refused.
    expect(await adm.release(stale.claim)).toBe(0);
    expect((await adm.activeSlots()).map(s => s.runId)).toEqual([
      fresh.claim.runId,
      fresh.claim.runId,
    ]);
    await failsWith(
      claimService(db, ws, { clock }).fencedWrite(stale.claim, async () => 'late write'),
      'lease_lost'
    );
  });

  test('a re-claimed task fences its own older slot rows out', async () => {
    const { db, ws, clock, advance, project, ready, admission, start } = await setup();
    const web = await project('web', []);
    const adm = admission();
    const taskId = await ready(web.id, 'WEB-1');
    const first = await start(adm, taskId);
    advance(61_000);
    await claimService(db, ws, { clock }).expireLeases(); // task → RETRY_WAIT
    await db.query(`UPDATE owf_tasks SET status = 'READY' WHERE id = $1`, [taskId]);
    const current = await taskRepository(db, ws).get(taskId);
    const second = await adm.start({
      taskId,
      owner: 'worker-2',
      expectedVersion: current?.version ?? 0,
      leaseMs: 60_000,
      contextSnapshotId: newId(),
    });
    expect(second.claim.fencingToken).toBe(first.claim.fencingToken + 1);
    expect(await adm.release(first.claim)).toBe(0);
    expect((await adm.activeSlots()).map(s => s.fencingToken)).toEqual([second.claim.fencingToken]);
  });

  test('refusals: no workflow mapping, disabled project, task not READY, bad limits', async () => {
    const { db, ws, project, ready, admission, start } = await setup();
    const web = await project('web', []);
    const adm = admission();
    const unmapped = await ready(web.id, 'WEB-1');
    await db.query('DELETE FROM owf_task_workflows WHERE task_id = $1', [unmapped]);
    await failsWith(start(adm, unmapped), 'missing_capability');
    const off = await project('off', [], { enabled: false });
    await failsWith(start(adm, await ready(off.id, 'OFF-1')), 'policy_denied');
    const discovered = await ready(web.id, 'WEB-2');
    await db.query(`UPDATE owf_tasks SET status = 'DISCOVERED' WHERE id = $1`, [discovered]);
    await failsWith(start(adm, discovered), 'invalid_transition');
    expect(() => runAdmission(db, ws, { conflicts: { defaultLimit: 0 } })).toThrow(FactoryError);
    expect(() => runAdmission(db, ws, { conflicts: { limits: { 'repo:x': 1.5 } } })).toThrow(
      FactoryError
    );
    expect(await adm.activeSlots()).toEqual([]);
  });
});
