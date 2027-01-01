import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import {
  AtelierMcpClient,
  AtelierTaskSource,
  FAKE_ATELIER_STATUSES,
  type FakeAtelier,
  type FakeAtelierTask,
  connectAtelier,
  fakeAtelierId,
  fakeAtelierWorld,
  startFakeAtelier,
} from '@archon/factory-adapters';
import { newId } from '@archon/factory-contracts';
import {
  createWorkspace,
  migrateFactoryStore,
  projectRepository,
  taskRepository,
} from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { pollProject } from './index';

/**
 * Atelier intake end to end (P05-03a): the Atelier task source behind a fake
 * Atelier MCP server, polled by the real durable intake into SQLite.
 */

const open: SqliteAdapter[] = [];
const roots: string[] = [];
let fake: FakeAtelier | undefined;
afterEach(async () => {
  await fake?.stop();
  fake = undefined;
  for (const db of open.splice(0)) await db.close().catch(() => undefined);
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const TOKEN = 'atp_intake_secret_0123456789';
const ORG = fakeAtelierId(0xa0);
const P1 = fakeAtelierId(0x100);
const WORKFLOWS = { engineering: { workflow: 'build', version: '1' } };
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();

function task(n: number, extra: Partial<FakeAtelierTask> = {}): FakeAtelierTask {
  return {
    _id: fakeAtelierId(n),
    orgId: ORG,
    projectId: P1,
    title: `Task ${n}`,
    status: 'todo',
    createdAt: at(n),
    updatedAt: at(n),
    ...extra,
  };
}

async function setup(tasks: FakeAtelierTask[]) {
  const root = mkdtempSync(join(tmpdir(), 'owf-atelier-intake-'));
  roots.push(root);
  const db = new SqliteAdapter(join(root, 'archon.db'));
  open.push(db);
  await migrateFactoryStore(db);
  const ws = newId();
  await createWorkspace(db, {
    schemaVersion: 1,
    id: ws,
    name: 'atelier',
    integrationConfigRefs: [],
    policies: {},
    createdAt: '2026-12-31T00:00:00.000Z',
  });
  const project = await projectRepository(db, ws).create({
    schemaVersion: 1,
    id: newId(),
    workspaceId: ws,
    name: 'web',
    sourceRef: `atelier:project:${P1}`,
    repositoryRefs: [],
    knowledgeRefs: [],
    workflowProfile: 'engineering',
    priorityWeight: 0,
    maxActiveTasks: 1,
    enabled: true,
    privacyPolicy: 'local_only',
  });
  const world = fakeAtelierWorld(
    [{ _id: P1, name: 'Web', orgId: ORG, taskStatuses: FAKE_ATELIER_STATUSES }],
    tasks
  );
  fake = startFakeAtelier({
    token: TOKEN,
    identity: {
      userId: fakeAtelierId(0xb0),
      organizationId: ORG,
      roleSlug: 'member',
      clientId: 'owf',
      scopes: ['mcp:read'],
    },
    handlers: world.handlers,
  });
  const client = new AtelierMcpClient({ endpoint: fake.url, token: TOKEN });
  const session = await connectAtelier(client, { organizationId: ORG, write: false });
  const source = new AtelierTaskSource({
    client,
    session,
    workspaceId: ws,
    projects: [
      {
        projectId: project.id,
        atelierProjectId: P1,
        workflowProfile: 'engineering',
        privacyPolicy: 'local_only',
      },
    ],
    pageSize: 2,
  });
  const poll = () =>
    pollProject(db, source, ws, project.id, {
      workflows: WORKFLOWS,
      clock: () => new Date('2026-12-31T12:00:00.000Z'),
    });
  return { db, ws, project, world, poll };
}

describe('Atelier intake end to end', () => {
  test('dependencies listed after their dependants are still ingested, in one poll', async () => {
    // Atelier lists newest first; every task depends on an older one.
    const tasks = [
      task(1),
      task(2, { blockedByTaskIds: [fakeAtelierId(1)] }),
      task(3, { blockedByTaskIds: [fakeAtelierId(2)] }),
      task(4, { blockedByTaskIds: [fakeAtelierId(3), fakeAtelierId(1)], priority: 'urgent' }),
      task(5, { status: 'shipped' }),
    ];
    const { db, ws, poll } = await setup(tasks);
    const report = await poll();
    expect(report.complete).toBe(true);
    expect(report.items.map(i => i.outcome)).toEqual(['created', 'created', 'created', 'created']);
    const repo = taskRepository(db, ws);
    const four = await repo.getByExternalId('atelier', fakeAtelierId(4));
    const one = await repo.getByExternalId('atelier', fakeAtelierId(1));
    const three = await repo.getByExternalId('atelier', fakeAtelierId(3));
    expect(four?.task.priority).toBe('p0');
    expect([...(four?.task.dependencies ?? [])].sort()).toEqual(
      [one?.task.id as string, three?.task.id as string].sort()
    );
    expect(await repo.getByExternalId('atelier', fakeAtelierId(5))).toBeUndefined();
  });

  test('a second poll is all duplicates; a change in Atelier is one update', async () => {
    const { poll, world } = await setup([task(1), task(2), task(3)]);
    await poll();
    const again = await poll();
    expect(again.items).toEqual([]);
    expect(again.duplicates).toBe(3);
    (world.tasks[0] as FakeAtelierTask).title = 'Task 1, renamed';
    (world.tasks[0] as FakeAtelierTask).updatedAt = at(40);
    const third = await poll();
    expect(third.items.map(i => [i.externalId, i.outcome])).toEqual([
      [fakeAtelierId(1), 'updated'],
    ]);
    expect(third.duplicates).toBe(2);
  });

  test('an outage fails the poll before anything is written; the next poll ingests everything', async () => {
    const { db, ws, poll } = await setup([task(1), task(2)]);
    fake?.setOffline(true);
    await expect(poll()).rejects.toMatchObject({ code: 'source_unavailable', retryable: true });
    expect(
      await taskRepository(db, ws).getByExternalId('atelier', fakeAtelierId(1))
    ).toBeUndefined();
    fake?.setOffline(false);
    const report = await poll();
    expect(report.items.map(i => i.outcome)).toEqual(['created', 'created']);
  });
});
