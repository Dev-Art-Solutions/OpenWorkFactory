import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { FakeTaskSource } from '@archon/factory-adapters';
import {
  FactoryError,
  type FactoryErrorCode,
  type Project,
  type Task,
  newId,
} from '@archon/factory-contracts';
import {
  type FactoryDb,
  type FactoryQuery,
  createWorkspace,
  migrateFactoryStore,
  projectRepository,
  taskRepository,
} from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { pollProject, pollSource, readIntakeCursor, taskWorkflow } from './index';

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

const WORKFLOWS = { engineering: { workflow: 'build', version: '1' } };
const clock = () => new Date('2026-12-31T12:00:00.000Z');

async function setup(pageSize = 2) {
  const root = mkdtempSync(join(tmpdir(), 'owf-intake-'));
  roots.push(root);
  const db = new SqliteAdapter(join(root, 'archon.db'));
  open.push(db);
  await migrateFactoryStore(db);
  const ws = newId();
  await createWorkspace(db, {
    schemaVersion: 1,
    id: ws,
    name: 'intake',
    integrationConfigRefs: [],
    policies: {},
    createdAt: '2026-12-31T00:00:00.000Z',
  });
  const project = async (name: string, extra: Partial<Project> = {}): Promise<Project> =>
    projectRepository(db, ws).create({
      schemaVersion: 1,
      id: newId(),
      workspaceId: ws,
      name,
      sourceRef: `github:acme/${name}`,
      repositoryRefs: [],
      knowledgeRefs: [],
      workflowProfile: 'engineering',
      priorityWeight: 0,
      maxActiveTasks: 1,
      enabled: true,
      privacyPolicy: 'local_only',
      ...extra,
    });
  const pj = await project('web');
  const source = new FakeTaskSource({ source: 'github', pageSize });
  const task = (externalId: string, extra: Partial<Task> = {}, projectId = pj.id): Task => ({
    schemaVersion: 1,
    id: newId(),
    workspaceId: ws,
    projectId,
    sourceType: 'github',
    externalId,
    externalVersion: 'v1',
    title: `Task ${externalId}`,
    description: '',
    type: 'feature',
    priority: 'p2',
    risk: 'low',
    acceptanceCriteria: ['works'],
    dependencies: [],
    status: 'READY',
    generation: 0,
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...extra,
  });
  const count = async (table: string): Promise<number> => {
    const { rows } = await db.query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = $1`,
      [ws]
    );
    return Number(rows[0]?.n ?? 0);
  };
  return { db, ws, pj, project, source, task, count };
}

/** A database whose transaction fails on the Nth cursor write, after the page's rows. */
function failingOnCursorWrite(db: FactoryDb, failOn: number): FactoryDb {
  let writes = 0;
  return {
    dialect: db.dialect,
    query: db.query.bind(db),
    withTransaction: fn =>
      db.withTransaction(query => {
        const wrapped: FactoryQuery = (sql, params) => {
          if (/^\s*(INSERT INTO|UPDATE) owf_intake_cursors/.test(sql) && ++writes === failOn) {
            throw new Error('injected commit failure');
          }
          return query(sql, params);
        };
        return fn(wrapped);
      }),
  };
}

describe('durable task intake', () => {
  test('polls every page, maps each new task to its workflow and commits the cursor', async () => {
    const { db, ws, pj, source, task, count } = await setup();
    for (const id of ['GH-1', 'GH-2', 'GH-3', 'GH-4', 'GH-5']) source.addTask(task(id));
    const report = await pollProject(db, source, ws, pj.id, { workflows: WORKFLOWS, clock });
    expect(report.pages).toBe(3);
    expect(report.complete).toBe(true);
    expect(report.cursor).toBeUndefined();
    expect(report.items.map(i => i.outcome)).toEqual(Array(5).fill('created'));
    expect(await count('owf_tasks')).toBe(5);
    expect(await count('owf_inbox')).toBe(5);
    const events = await db.query<{ kind: string }>(
      'SELECT kind FROM owf_events WHERE workspace_id = $1',
      [ws]
    );
    expect(events.rows.map(r => r.kind)).toEqual(Array(5).fill('task.ingested'));
    const first = await taskRepository(db, ws).getByExternalId('github', 'GH-1');
    // OWF owns the lifecycle: intake starts every task at DISCOVERED, whatever the source says.
    expect(first?.task.status).toBe('DISCOVERED');
    expect(await taskWorkflow(db, ws, first?.task.id ?? '')).toMatchObject({
      profile: 'engineering',
      workflow: 'build',
      version: '1',
    });
    // The last page had no next cursor: the stored cursor restarts the scan next time.
    expect(await readIntakeCursor(db, ws, 'github', pj.id)).toEqual({ version: 3 });
  });

  test('a duplicate page or a second poll applies nothing again', async () => {
    const { db, ws, pj, source, task, count } = await setup();
    for (const id of ['GH-1', 'GH-2', 'GH-3']) source.addTask(task(id));
    await pollProject(db, source, ws, pj.id, { workflows: WORKFLOWS, clock });
    const before = {
      tasks: await count('owf_tasks'),
      inbox: await count('owf_inbox'),
      events: await count('owf_events'),
      outbox: await count('owf_outbox'),
    };
    const again = await pollProject(db, source, ws, pj.id, { workflows: WORKFLOWS, clock });
    expect(again.items).toEqual([]);
    expect(again.duplicates).toBe(3);
    // A source that hands back an old page (cursor rewound) is deduplicated the same way.
    await db.query(
      `UPDATE owf_intake_cursors SET cursor = '0' WHERE workspace_id = $1 AND scope_key = $2`,
      [ws, pj.id]
    );
    const rewound = await pollProject(db, source, ws, pj.id, { workflows: WORKFLOWS, clock });
    expect(rewound.duplicates).toBe(3);
    expect(rewound.items).toEqual([]);
    expect({
      tasks: await count('owf_tasks'),
      inbox: await count('owf_inbox'),
      events: await count('owf_events'),
      outbox: await count('owf_outbox'),
    }).toEqual(before);
  });

  test('a failed transaction keeps nothing of its page and the next poll applies it once', async () => {
    const { db, ws, pj, source, task, count } = await setup();
    for (const id of ['GH-1', 'GH-2', 'GH-3', 'GH-4']) source.addTask(task(id));
    const broken = failingOnCursorWrite(db, 2);
    await expect(
      pollProject(broken, source, ws, pj.id, { workflows: WORKFLOWS, clock })
    ).rejects.toThrow('injected commit failure');
    // Page 1 committed with its cursor; page 2's tasks, inbox rows and events rolled back.
    expect(await count('owf_tasks')).toBe(2);
    expect(await count('owf_inbox')).toBe(2);
    expect(await count('owf_events')).toBe(2);
    expect(await count('owf_task_workflows')).toBe(2);
    expect(await readIntakeCursor(db, ws, 'github', pj.id)).toEqual({ cursor: '2', version: 1 });
    expect(await taskRepository(db, ws).getByExternalId('github', 'GH-3')).toBeUndefined();

    const resumed = await pollProject(db, source, ws, pj.id, { workflows: WORKFLOWS, clock });
    expect(resumed.items.map(i => `${i.externalId}:${i.outcome}`)).toEqual([
      'GH-3:created',
      'GH-4:created',
    ]);
    expect(await count('owf_tasks')).toBe(4);
    expect(await count('owf_inbox')).toBe(4);
    expect(await count('owf_events')).toBe(4);
  });

  test('an upstream change updates an open task, and is deferred for one in progress', async () => {
    const { db, ws, pj, source, task } = await setup(10);
    const a = task('GH-1');
    const b = task('GH-2');
    source.addTask(a);
    source.addTask(b);
    await pollProject(db, source, ws, pj.id, { workflows: WORKFLOWS, clock });
    const repo = taskRepository(db, ws);
    const inProgress = await repo.getByExternalId('github', 'GH-2');
    await db.query(`UPDATE owf_tasks SET status = 'EXECUTING' WHERE id = $1`, [
      inProgress?.task.id,
    ]);
    source.addTask({ ...a, externalVersion: 'v2', title: 'Renamed upstream' });
    source.addTask({ ...b, externalVersion: 'v2', title: 'Changed while running' });
    const report = await pollProject(db, source, ws, pj.id, { workflows: WORKFLOWS, clock });
    expect(report.items.map(i => `${i.externalId}:${i.outcome}`)).toEqual([
      'GH-1:updated',
      'GH-2:deferred',
    ]);
    const updated = await repo.getByExternalId('github', 'GH-1');
    expect(updated?.task).toMatchObject({
      title: 'Renamed upstream',
      generation: 1,
      externalVersion: 'v2',
    });
    const running = await repo.getByExternalId('github', 'GH-2');
    expect(running?.task).toMatchObject({
      title: 'Task GH-2',
      externalVersion: 'v1',
      status: 'EXECUTING',
    });
    const inbox = await db.query<{ detail: string }>(
      `SELECT detail FROM owf_inbox WHERE workspace_id = $1 AND outcome = 'deferred'`,
      [ws]
    );
    expect(JSON.parse(inbox.rows[0]?.detail ?? '{}')).toEqual({
      reason: 'in progress (EXECUTING)',
    });
  });

  test('dependencies inside a page land in order; a dangling one rejects only its task', async () => {
    const { db, ws, pj, source, task } = await setup(10);
    const base = task('GH-9');
    // Sorted by external id, GH-1 comes before the GH-9 it depends on.
    source.addTask(task('GH-1', { dependencies: [base.id] }));
    source.addTask(base);
    source.addTask(task('GH-5', { dependencies: [newId()] }));
    const report = await pollProject(db, source, ws, pj.id, { workflows: WORKFLOWS, clock });
    const byId = Object.fromEntries(report.items.map(i => [i.externalId, i]));
    expect(byId['GH-9']?.outcome).toBe('created');
    expect(byId['GH-1']?.outcome).toBe('created');
    expect(byId['GH-5']?.outcome).toBe('rejected');
    expect(byId['GH-5']?.reason).toStartWith('cross_scope_reference');
    const dependent = await taskRepository(db, ws).getByExternalId('github', 'GH-1');
    expect(dependent?.task.dependencies).toEqual([base.id]);
  });

  test('a task of another scope from the source is rejected, not written', async () => {
    const { db, ws, pj, project, source, task } = await setup(10);
    const other = await project('api');
    source.addTask(task('GH-1'));
    // The fake filters by scope, so a misbehaving source is simulated by wrapping it.
    const leaky = Object.assign(Object.create(source), {
      listTasks: async () => ({ items: [task('GH-1'), task('GH-2', {}, other.id)] }),
    });
    const report = await pollProject(db, leaky, ws, pj.id, { workflows: WORKFLOWS, clock });
    expect(report.items.map(i => `${i.externalId}:${i.outcome}`)).toEqual([
      'GH-1:created',
      'GH-2:rejected',
    ]);
    expect(await taskRepository(db, ws).listByProject(other.id)).toEqual([]);
  });

  test('no workflow for the profile, or a disabled project: refused before the source is read', async () => {
    const { db, ws, project, source } = await setup();
    let reads = 0;
    const counting = Object.assign(Object.create(source), {
      listTasks: async () => {
        reads++;
        return { items: [] };
      },
    });
    const content = await project('blog', { workflowProfile: 'content' });
    await failsWith(
      pollProject(db, counting, ws, content.id, { workflows: WORKFLOWS, clock }),
      'missing_capability'
    );
    const off = await project('old', { enabled: false });
    await failsWith(
      pollProject(db, counting, ws, off.id, { workflows: WORKFLOWS, clock }),
      'policy_denied'
    );
    await failsWith(
      pollProject(db, counting, ws, content.id, {
        workflows: { content: { workflow: 'Bad Name', version: '1' } },
        clock,
      }),
      'validation_failed'
    );
    expect(reads).toBe(0);
  });

  test('a cursor another poller moved rolls the page back with a retryable conflict', async () => {
    const { db, ws, pj, source, task, count } = await setup(10);
    source.addTask(task('GH-1'));
    const racing = Object.assign(Object.create(source), {
      listTasks: async (...args: Parameters<FakeTaskSource['listTasks']>) => {
        const page = await source.listTasks(...args);
        // Another poller commits the same scope while this one is reading.
        await db.query(
          `INSERT INTO owf_intake_cursors (workspace_id, source, scope_key, cursor, version, updated_at)
           VALUES ($1, 'github', $2, NULL, 1, $3)`,
          [ws, pj.id, clock().toISOString()]
        );
        return page;
      },
    });
    const error = await failsWith(
      pollProject(db, racing, ws, pj.id, { workflows: WORKFLOWS, clock }),
      'version_conflict'
    );
    expect(error.retryable).toBe(true);
    expect(await count('owf_tasks')).toBe(0);
    expect(await count('owf_inbox')).toBe(0);
  });

  test('pollSource polls only its own enabled projects and isolates a failing one', async () => {
    const { db, ws, pj, project, source, task } = await setup(10);
    const blog = await project('blog', { workflowProfile: 'content' });
    await project('linear-only', { sourceRef: 'linear:team' });
    source.addTask(task('GH-1'));
    source.addTask(task('GH-2', {}, blog.id));
    const { reports, failures } = await pollSource(db, source, ws, {
      workflows: WORKFLOWS,
      clock,
    });
    expect(reports.map(r => r.projectId)).toEqual([pj.id]);
    expect(reports[0]?.items.map(i => i.externalId)).toEqual(['GH-1']);
    expect(failures.map(f => [f.projectId, f.error.code])).toEqual([
      [blog.id, 'missing_capability'],
    ]);
  });
});
