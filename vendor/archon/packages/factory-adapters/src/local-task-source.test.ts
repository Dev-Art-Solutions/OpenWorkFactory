import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { type Task, newId } from '@archon/factory-contracts';
import {
  claimService,
  createWorkspace,
  migrateFactoryStore,
  projectRepository,
  taskRepository,
} from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { LocalTaskSource, guardTaskSource } from './index';
import { describeTaskSourceContract, failsWith, fixture } from './test/task-source-contract';

const open: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.close().catch(() => undefined);
  for (const root of roots.splice(0)) await removeTempTree(root);
});

async function freshDb(): Promise<{ db: SqliteAdapter; path: string }> {
  const root = mkdtempSync(join(tmpdir(), 'owf-local-'));
  roots.push(root);
  const path = join(root, 'archon.db');
  const db = new SqliteAdapter(path);
  open.push(db);
  await migrateFactoryStore(db);
  return { db, path };
}

async function seededLocal() {
  const { db, path } = await freshDb();
  await createWorkspace(db, {
    schemaVersion: 1,
    id: fixture.workspaceId,
    name: 'fixture',
    integrationConfigRefs: [],
    policies: {},
    createdAt: '2026-12-31T00:00:00.000Z',
  });
  await projectRepository(db, fixture.workspaceId).create({
    schemaVersion: 1,
    id: fixture.projectId,
    workspaceId: fixture.workspaceId,
    name: 'web',
    sourceRef: 'local:web',
    repositoryRefs: [],
    knowledgeRefs: [],
    workflowProfile: 'engineering',
    priorityWeight: 0,
    maxActiveTasks: 1,
    enabled: true,
    privacyPolicy: 'local_only',
  });
  const adapter = new LocalTaskSource(db, fixture.workspaceId);
  const refs: Record<string, Awaited<ReturnType<LocalTaskSource['currentRef']>>> = {};
  for (const t of fixture.tasks) {
    refs[t.externalId] = await adapter.createTask(
      fixture.projectId,
      {
        externalId: t.externalId,
        title: t.title,
        type: t.type as Task['type'],
        priority: t.priority as Task['priority'],
        risk: t.risk as Task['risk'],
        status: t.status as Task['status'],
      },
      `seed-${t.externalId}`
    );
  }
  return {
    db,
    path,
    adapter,
    refs,
    scope: { workspaceId: fixture.workspaceId, projectId: fixture.projectId },
  };
}

describeTaskSourceContract('local (SQLite)', seededLocal);

describe('local task source', () => {
  test('projects, tasks and epics: create, list and get with no network', async () => {
    const { adapter, refs } = await seededLocal();
    expect((await adapter.listProjects()).items.map(p => p.name)).toEqual(['web']);
    const epic = refs['WEB-3'];
    if (!epic) throw new Error('fixture');
    const child = await adapter.createChildTask(
      epic,
      {
        title: 'Card payments',
        type: 'feature',
        priority: 'p1',
        risk: 'medium',
        acceptanceCriteria: ['3DS works'],
      },
      'child-1'
    );
    expect(
      await adapter.createChildTask(
        epic,
        {
          title: 'Card payments',
          type: 'feature',
          priority: 'p1',
          risk: 'medium',
          acceptanceCriteria: ['3DS works'],
        },
        'child-1'
      )
    ).toEqual(child);
    const children = await adapter.listChildren(epic);
    expect(children.map(c => [c.title, c.parentEpicId, c.status])).toEqual([
      ['Card payments', (await adapter.getTask(epic)).id, 'DISCOVERED'],
    ]);
    await failsWith(
      adapter.createChildTask(
        refs['WEB-1'] as never,
        { title: 'x', type: 'chore', priority: 'p3', risk: 'low' },
        'child-2'
      ),
      'validation_failed'
    );
  });

  test('status changes go through the state machine; fields and status are separate writes', async () => {
    const { adapter, refs } = await seededLocal();
    const epic = refs['WEB-3'];
    if (!epic) throw new Error('fixture');
    await failsWith(
      adapter.updateTask(epic, { status: 'READY' }, '1', 'st-1'),
      'invalid_transition'
    );
    const refining = await adapter.updateTask(epic, { status: 'NEEDS_REFINEMENT' }, '1', 'st-2');
    expect(refining.status).toBe('NEEDS_REFINEMENT');
    await failsWith(
      adapter.updateTask(epic, { status: 'REFINING', title: 'x' }, '2', 'st-3'),
      'validation_failed'
    );
    const retitled = await adapter.updateTask(epic, { title: 'Payments (EU)' }, '2', 'st-4');
    expect(retitled.title).toBe('Payments (EU)');
    expect((await adapter.currentRef('WEB-3')).version).toBe('3');
  });

  test('claim and update via the OWF claim service and repositories, persisted across reopen', async () => {
    const { db, path, adapter, refs } = await seededLocal();
    const guarded = guardTaskSource(adapter);
    await failsWith(
      guarded.claimTask(
        refs['WEB-1'] as never,
        { runId: 'r', fence: 1, expiresAt: '2999-01-01T00:00:00.000Z' },
        'c'
      ),
      'missing_capability'
    );
    const task = await adapter.getTask(refs['WEB-1'] as never);
    const claim = await claimService(db, fixture.workspaceId).claim({
      taskId: task.id,
      owner: 'cli',
      expectedVersion: 1,
      leaseMs: 60_000,
      workflowVersion: 'engineering@1',
      contextSnapshotId: newId(),
    });
    expect((await adapter.getTask(refs['WEB-1'] as never)).status).toBe('CLAIMED');
    await db.close();
    const reopened = new SqliteAdapter(path);
    open.push(reopened);
    const again = new LocalTaskSource(reopened, fixture.workspaceId);
    expect((await again.getTask(refs['WEB-1'] as never)).status).toBe('CLAIMED');
    expect((await taskRepository(reopened, fixture.workspaceId).get(task.id))?.version).toBe(
      claim.taskVersion
    );
    // Idempotent create survives the restart too.
    const replay = await again.createTask(
      fixture.projectId,
      {
        externalId: 'WEB-1',
        title: 'Add login form',
        type: 'feature',
        priority: 'p1',
        risk: 'low',
        status: 'READY',
      },
      'seed-WEB-1'
    );
    expect(replay.externalId).toBe('WEB-1');
  });

  test('another workspace sees none of it', async () => {
    const { db, refs } = await seededLocal();
    const otherWs = newId();
    await createWorkspace(db, {
      schemaVersion: 1,
      id: otherWs,
      name: 'other',
      integrationConfigRefs: [],
      policies: {},
      createdAt: '2026-12-31T00:00:00.000Z',
    });
    const other = new LocalTaskSource(db, otherWs);
    expect((await other.listProjects()).items).toEqual([]);
    expect(
      await other.listTasks({ workspaceId: fixture.workspaceId, projectId: fixture.projectId })
    ).toEqual({ items: [] });
    await failsWith(other.getTask(refs['WEB-1'] as never), 'not_found');
  });
});
