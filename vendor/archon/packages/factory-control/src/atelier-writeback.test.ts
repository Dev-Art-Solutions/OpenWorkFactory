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
import { type TaskPatch, newId } from '@archon/factory-contracts';
import { createWorkspace, migrateFactoryStore } from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { dispatchOutbox, requestSourceUpdate, taskSourceWriteHandler } from './index';

/**
 * Atelier write-back through the outbox (P05-03b): the real outbox and dispatcher
 * in SQLite, the Atelier task source, and a fake Atelier MCP server.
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

const TOKEN = 'atp_writeback_secret_0123456789';
const ORG = fakeAtelierId(0xa0);
const P1 = fakeAtelierId(0x100);
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();
const T0 = new Date('2026-12-31T12:00:00.000Z');

function task(n: number): FakeAtelierTask {
  return {
    _id: fakeAtelierId(n),
    orgId: ORG,
    projectId: P1,
    title: `Task ${n}`,
    status: 'todo',
    createdAt: at(n),
    updatedAt: at(n),
  };
}

async function setup(tasks: FakeAtelierTask[]) {
  const root = mkdtempSync(join(tmpdir(), 'owf-atelier-writeback-'));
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
      scopes: ['mcp:read', 'mcp:write'],
    },
    handlers: world.handlers,
  });
  const client = new AtelierMcpClient({ endpoint: fake.url, token: TOKEN });
  const session = await connectAtelier(client, { organizationId: ORG, write: true });
  const source = new AtelierTaskSource({
    client,
    session,
    workspaceId: ws,
    projects: [
      {
        projectId: newId(),
        atelierProjectId: P1,
        workflowProfile: 'engineering',
        privacyPolicy: 'local_only',
        statusMap: { READY_FOR_USER: 'review' },
      },
    ],
  });
  const taskId = newId();
  const request = (n: number, patch: TaskPatch, key: string, expectedVersion = at(n)) =>
    db.withTransaction(query =>
      requestSourceUpdate(query, ws, {
        taskId,
        aggregateVersion: 1,
        destination: 'atelier',
        ref: { source: 'atelier', externalId: fakeAtelierId(n) },
        patch,
        expectedVersion,
        idempotencyKey: key,
        now: T0.toISOString(),
      })
    );
  let now = T0;
  const dispatch = (extra: Partial<Parameters<typeof dispatchOutbox>[1]> = {}) =>
    dispatchOutbox(db, {
      handlers: { atelier: taskSourceWriteHandler(source) },
      clock: () => now,
      retryBaseMs: 1000,
      ...extra,
    });
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  const outbox = async () =>
    (
      await db.query<{ dispatch_state: string; attempts: number; last_error: string | null }>(
        'SELECT dispatch_state, attempts, last_error FROM owf_outbox ORDER BY id'
      )
    ).rows;
  return { db, world, source, request, dispatch, advance, outbox };
}

describe('Atelier write-back through the outbox', () => {
  test('a requested update is delivered once and marked dispatched', async () => {
    const { world, request, dispatch, outbox } = await setup([task(1)]);
    await request(1, { title: 'Ship checkout', status: 'READY_FOR_USER' }, 'wb-1');
    const report = await dispatch();
    expect(report.dispatched).toHaveLength(1);
    expect(world.tasks[0]).toMatchObject({ title: 'Ship checkout', status: 'review' });
    expect(world.writes()).toBe(1);
    expect(await outbox()).toEqual([
      { dispatch_state: 'dispatched', attempts: 1, last_error: null },
    ]);
    expect((await dispatch()).dispatched).toEqual([]);
  });

  test('a duplicate event (same key) is one outbox row and one write', async () => {
    const { world, request, dispatch, outbox } = await setup([task(1)]);
    expect((await request(1, { title: 'Once' }, 'wb-dup')).duplicate).toBe(false);
    expect((await request(1, { title: 'Once' }, 'wb-dup')).duplicate).toBe(true);
    await dispatch();
    expect(await outbox()).toHaveLength(1);
    expect(world.writes()).toBe(1);
  });

  test('redelivery after a crash between the write and the mark is a no-op', async () => {
    const { world, request, dispatch, outbox } = await setup([task(1)]);
    await request(1, { title: 'Landed' }, 'wb-crash');
    // the first delivery reached Atelier, then the dispatcher died before marking the row
    const stored = world.tasks[0] as FakeAtelierTask;
    stored.title = 'Landed';
    stored.updatedAt = at(20);
    const report = await dispatch();
    expect(report.dispatched).toHaveLength(1);
    expect(world.writes()).toBe(0);
    expect((await outbox())[0]?.dispatch_state).toBe('dispatched');
  });

  test('409: a task a person changed is a dead row with the conflict kept, not a retry', async () => {
    const { world, request, dispatch, advance, outbox } = await setup([task(1)]);
    await request(1, { title: 'Mine' }, 'wb-409');
    const stored = world.tasks[0] as FakeAtelierTask;
    stored.title = 'Theirs';
    stored.updatedAt = at(25);
    const report = await dispatch();
    expect(report.failed).toEqual([
      { outboxId: expect.any(String), code: 'version_conflict', state: 'dead' },
    ]);
    const [row] = await outbox();
    expect(row?.dispatch_state).toBe('dead');
    expect(row?.last_error).toContain('version_conflict');
    advance(3_600_000);
    expect((await dispatch()).failed).toEqual([]);
    expect(stored.title).toBe('Theirs');
  });

  test('an outage is retried with backoff and lands when Atelier is back', async () => {
    const { world, request, dispatch, advance, outbox } = await setup([task(1)]);
    await request(1, { title: 'Eventually' }, 'wb-retry');
    fake?.setOffline(true);
    expect((await dispatch()).failed[0]).toMatchObject({
      code: 'source_unavailable',
      state: 'failed',
    });
    expect((await dispatch()).failed).toEqual([]); // not due before the backoff
    advance(1000);
    expect((await dispatch()).failed[0]?.state).toBe('failed'); // second attempt, still down
    advance(1999);
    expect((await dispatch()).failed).toEqual([]); // backoff doubled to 2 s
    fake?.setOffline(false);
    advance(1);
    expect((await dispatch()).dispatched).toHaveLength(1);
    expect(world.tasks[0]?.title).toBe('Eventually');
    expect((await outbox())[0]).toMatchObject({ dispatch_state: 'dispatched', attempts: 3 });
  });

  test('a row that keeps failing goes dead after maxAttempts', async () => {
    const { request, dispatch, advance, outbox } = await setup([task(1)]);
    await request(1, { title: 'Never' }, 'wb-dead');
    fake?.setOffline(true);
    const states: string[] = [];
    for (let i = 0; i < 3; i++) {
      states.push(...(await dispatch({ maxAttempts: 3 })).failed.map(f => f.state));
      advance(3_600_000);
    }
    expect(states).toEqual(['failed', 'failed', 'dead']);
    expect((await outbox())[0]?.dispatch_state).toBe('dead');
  });

  test('cancellation stops before the next row; the rest stay due', async () => {
    const { world, source, request, dispatch, outbox } = await setup([task(1), task(2)]);
    await request(1, { title: 'First' }, 'wb-c1');
    await request(2, { title: 'Second' }, 'wb-c2');
    const controller = new AbortController();
    const deliver = taskSourceWriteHandler(source);
    const result = await dispatch({
      signal: controller.signal,
      handlers: {
        atelier: async entry => {
          controller.abort(); // cancelled while the first row is in flight
          await deliver(entry);
        },
      },
    });
    expect(result.cancelled).toBe(true);
    expect(result.dispatched).toHaveLength(1);
    expect(world.writes()).toBe(1);
    expect((await outbox()).map(r => r.dispatch_state).sort()).toEqual(['dispatched', 'pending']);
  });

  test('rows for other destinations are left alone', async () => {
    const { db, request, outbox } = await setup([task(1)]);
    await request(1, { title: 'x' }, 'wb-other');
    const report = await dispatchOutbox(db, {
      handlers: { github: async () => undefined },
      clock: () => T0,
    });
    expect(report.skipped).toHaveLength(1);
    expect((await outbox())[0]?.dispatch_state).toBe('pending');
  });
});
