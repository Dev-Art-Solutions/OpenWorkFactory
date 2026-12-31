import { afterEach, describe, expect, test } from 'bun:test';
import {
  FactoryError,
  type FactoryErrorCode,
  type Project,
  type Task,
  type Workspace,
  newId,
} from '@archon/factory-contracts';
import {
  createWorkspace,
  getWorkspace,
  migrateFactoryStore,
  projectRepository,
  taskRepository,
} from './index';
import { scratchDb } from './test-utils';

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

const T0 = '2026-12-31T10:00:00.000Z';
const T1 = '2026-12-31T11:00:00.000Z';

function workspace(name: string): Workspace {
  return {
    schemaVersion: 1,
    id: newId(),
    name,
    integrationConfigRefs: ['config://github/acme'],
    policies: { approvals: 'policy://approvals/v1' },
    createdAt: T0,
  };
}

function project(workspaceId: string, name: string): Project {
  return {
    schemaVersion: 1,
    id: newId(),
    workspaceId,
    name,
    sourceRef: `github:acme/${name}`,
    repositoryRefs: [`github:acme/${name}`],
    knowledgeRefs: [],
    workflowProfile: 'engineering',
    priorityWeight: 10,
    maxActiveTasks: 2,
    enabled: true,
    privacyPolicy: 'approved_providers',
  };
}

function task(p: Project, externalId: string, extra: Partial<Task> = {}): Task {
  return {
    schemaVersion: 1,
    id: newId(),
    workspaceId: p.workspaceId,
    projectId: p.id,
    sourceType: 'github',
    externalId,
    externalVersion: '1',
    title: `Task ${externalId}`,
    description: 'Do the thing',
    type: 'feature',
    priority: 'p1',
    risk: 'low',
    acceptanceCriteria: ['it works'],
    dependencies: [],
    status: 'DISCOVERED',
    generation: 0,
    createdAt: T0,
    updatedAt: T0,
    ...extra,
  };
}

async function setup() {
  const s = scratchDb();
  cleanups.push(s.cleanup);
  const db = s.open();
  await migrateFactoryStore(db);
  const wsA = await createWorkspace(db, workspace('acme'));
  const wsB = await createWorkspace(db, workspace('globex'));
  const projectsA = projectRepository(db, wsA.id);
  const projectsB = projectRepository(db, wsB.id);
  const web = await projectsA.create(project(wsA.id, 'web'));
  const api = await projectsA.create(project(wsA.id, 'api'));
  const other = await projectsB.create(project(wsB.id, 'web'));
  return {
    db,
    wsA,
    wsB,
    projectsA,
    projectsB,
    web,
    api,
    other,
    tasksA: taskRepository(db, wsA.id),
    tasksB: taskRepository(db, wsB.id),
  };
}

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

describe('workspace and project repositories', () => {
  test('create, read, list and update round-trip the contract', async () => {
    const { db, wsA, projectsA, web, api } = await setup();
    expect(await getWorkspace(db, wsA.id)).toEqual(wsA);
    await failsWith(createWorkspace(db, wsA), 'conflict');
    expect(await projectsA.get(web.id)).toEqual(web);
    expect((await projectsA.list()).map(p => p.name)).toEqual(['api', 'web']);
    const disabled = { ...web, enabled: false, maxActiveTasks: 5, knowledgeRefs: ['kb://web'] };
    await projectsA.update(disabled);
    expect(await projectsA.get(web.id)).toEqual(disabled);
    await failsWith(projectsA.create({ ...project(wsA.id, 'web') }), 'conflict');
    await failsWith(projectsA.update({ ...api, name: 'web' }), 'conflict');
    await failsWith(
      projectsA.create({ ...project(wsA.id, 'x'), maxActiveTasks: 0 }),
      'validation_failed'
    );
  });

  test("a workspace cannot see or change another workspace's projects", async () => {
    const { wsB, projectsA, projectsB, web, other } = await setup();
    expect(await projectsB.get(web.id)).toBeUndefined();
    expect((await projectsB.list()).map(p => p.id)).toEqual([other.id]);
    await failsWith(projectsB.update(web), 'cross_scope_reference');
    // Same id moved into B's scope: not B's project.
    await failsWith(projectsB.update({ ...web, workspaceId: wsB.id }), 'not_found');
    await failsWith(projectsA.create(project(wsB.id, 'sneaky')), 'cross_scope_reference');
  });
});

describe('task repository', () => {
  test('CRUD with dependencies and compare-and-set updates', async () => {
    const { tasksA, web } = await setup();
    const a = await tasksA.create(task(web, 'acme/web#1'));
    expect(a.version).toBe(1);
    const b = await tasksA.create(
      task(web, 'acme/web#2', { dependencies: [a.task.id], priority: 'p0' })
    );
    expect(await tasksA.get(b.task.id)).toEqual({ task: b.task, version: 1 });
    expect(await tasksA.getByExternalId('github', 'acme/web#2')).toEqual(b);
    expect((await tasksA.listByProject(web.id)).map(t => t.task.externalId)).toEqual([
      'acme/web#2',
      'acme/web#1',
    ]);

    const ready = { ...a.task, status: 'READY' as const, title: 'Refined', updatedAt: T1 };
    const updated = await tasksA.update(ready, 1);
    expect(updated.version).toBe(2);
    expect(await tasksA.get(a.task.id)).toEqual({ task: ready, version: 2 });
    expect((await tasksA.listByProject(web.id, { status: 'READY' })).map(t => t.task.id)).toEqual([
      a.task.id,
    ]);
    // A writer still holding version 1 loses.
    const stale = await failsWith(
      tasksA.update({ ...a.task, title: 'Stale' }, 1),
      'version_conflict'
    );
    expect(stale.retryable).toBe(true);
    expect(stale.details).toEqual({ currentVersion: 2, expectedVersion: 1 });
    await failsWith(tasksA.update({ ...ready, externalId: 'acme/web#9' }, 2), 'validation_failed');

    // A depends on nothing, B on A: A cannot be deleted while B needs it.
    await failsWith(tasksA.delete(a.task.id), 'conflict');
    await tasksA.update({ ...b.task, dependencies: [], updatedAt: T1 }, 1);
    expect((await tasksA.get(b.task.id))?.task.dependencies).toEqual([]);
    await tasksA.delete(a.task.id);
    expect(await tasksA.get(a.task.id)).toBeUndefined();
    await failsWith(tasksA.delete(a.task.id), 'not_found');
  });

  test('duplicate external identity is refused per workspace only', async () => {
    const { tasksA, tasksB, web, api, other } = await setup();
    const first = await tasksA.create(task(web, 'acme/web#7'));
    const dup = await failsWith(
      tasksA.create(task(web, 'acme/web#7')),
      'duplicate_external_identity'
    );
    expect(dup.details).toEqual({ existingTaskId: first.task.id });
    // Another project of the same workspace cannot reuse it either: identity is (workspace, source, id).
    await failsWith(tasksA.create(task(api, 'acme/web#7')), 'duplicate_external_identity');
    // A different source, or a different workspace, may.
    await tasksA.create(task(web, 'acme/web#7', { sourceType: 'linear' }));
    await tasksB.create(task(other, 'acme/web#7'));
    await failsWith(tasksA.create(first.task), 'conflict');
  });

  test('cross-workspace and cross-project references are denied', async () => {
    const { tasksA, tasksB, web, api, other } = await setup();
    const a = await tasksA.create(task(web, 'acme/web#1'));
    const inApi = await tasksA.create(task(api, 'acme/api#1'));
    // B cannot read A's task by id or by external id.
    expect(await tasksB.get(a.task.id)).toBeUndefined();
    expect(await tasksB.getByExternalId('github', 'acme/web#1')).toBeUndefined();
    expect(await tasksB.listByProject(web.id)).toEqual([]);
    // B cannot write a task into A's workspace or project, nor update or delete A's task.
    await failsWith(tasksB.create(task(web, 'acme/web#2')), 'cross_scope_reference');
    await failsWith(
      tasksB.create({ ...task(other, 'x#1'), projectId: web.id }),
      'cross_scope_reference'
    );
    await failsWith(tasksB.update({ ...a.task, title: 'hijack' }, 1), 'cross_scope_reference');
    await failsWith(tasksB.delete(a.task.id), 'not_found');
    // Dependencies and parent epics must stay inside the task's own project.
    await failsWith(
      tasksA.create(task(web, 'acme/web#3', { dependencies: [inApi.task.id] })),
      'cross_scope_reference'
    );
    await failsWith(
      tasksA.create(task(web, 'acme/web#4', { parentEpicId: inApi.task.id })),
      'cross_scope_reference'
    );
    const otherTask = await tasksB.create(task(other, 'globex#1'));
    await failsWith(
      tasksA.update({ ...a.task, dependencies: [otherTask.task.id] }, 1),
      'cross_scope_reference'
    );
    // Nothing was written by the refused calls.
    expect((await tasksA.get(a.task.id))?.version).toBe(1);
    expect((await tasksA.listByProject(web.id)).length).toBe(1);
  });

  test('records failing their contract are refused before any write', async () => {
    const { tasksA, web } = await setup();
    await failsWith(
      tasksA.create({ ...task(web, 'a#1'), status: 'DOING' as never }),
      'validation_failed'
    );
    await failsWith(
      tasksA.create({ ...task(web, 'a#2'), schemaVersion: 2 as never }),
      'unsupported_schema_version'
    );
    const t = task(web, 'a#3');
    await failsWith(tasksA.create({ ...t, dependencies: [t.id] }), 'validation_failed');
    expect(await tasksA.listByProject(web.id)).toEqual([]);
  });
});
