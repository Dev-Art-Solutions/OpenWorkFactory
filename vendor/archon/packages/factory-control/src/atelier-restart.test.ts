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
import { createWorkspace, migrateFactoryStore } from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { dispatchOutbox, requestSourceUpdate, taskSourceWriteHandler } from './index';

/**
 * P05-GATE: a restart after a network outage delivers the outbox once. The
 * "restart" is a new database connection on the same file and a new Atelier
 * client and task source, so nothing survives in memory.
 */

const dbs: SqliteAdapter[] = [];
const roots: string[] = [];
let fake: FakeAtelier | undefined;
afterEach(async () => {
  await fake?.stop();
  fake = undefined;
  for (const db of dbs.splice(0)) await db.close().catch(() => undefined);
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const TOKEN = 'atp_restart_secret_0123456789';
const ORG = fakeAtelierId(0xa0);
const P1 = fakeAtelierId(0x100);
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();

describe('Atelier outbox across a restart', () => {
  test('an update queued during an outage lands exactly once after the process restarts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'owf-atelier-restart-'));
    roots.push(root);
    const path = join(root, 'archon.db');
    const first = new SqliteAdapter(path);
    dbs.push(first);
    await migrateFactoryStore(first);
    const ws = newId();
    await createWorkspace(first, {
      schemaVersion: 1,
      id: ws,
      name: 'atelier',
      integrationConfigRefs: [],
      policies: {},
      createdAt: '2026-12-31T00:00:00.000Z',
    });
    const task: FakeAtelierTask = {
      _id: fakeAtelierId(1),
      orgId: ORG,
      projectId: P1,
      title: 'Task 1',
      status: 'todo',
      createdAt: at(1),
      updatedAt: at(1),
    };
    const world = fakeAtelierWorld(
      [{ _id: P1, name: 'Web', orgId: ORG, taskStatuses: FAKE_ATELIER_STATUSES }],
      [task]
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
    const projectId = newId();
    const boot = async () => {
      const client = new AtelierMcpClient({ endpoint: fake?.url as string, token: TOKEN });
      const session = await connectAtelier(client, { organizationId: ORG, write: true });
      return new AtelierTaskSource({
        client,
        session,
        workspaceId: ws,
        projects: [
          {
            projectId,
            atelierProjectId: P1,
            workflowProfile: 'engineering',
            privacyPolicy: 'local_only',
          },
        ],
      });
    };
    let now = new Date('2026-12-31T12:00:00.000Z');
    const dispatch = (db: SqliteAdapter, source: AtelierTaskSource) =>
      dispatchOutbox(db, {
        handlers: { atelier: taskSourceWriteHandler(source) },
        clock: () => now,
        retryBaseMs: 1000,
      });

    // Process 1: the update is recorded, then Atelier goes away.
    const before = await boot();
    await first.withTransaction(query =>
      requestSourceUpdate(query, ws, {
        taskId: newId(),
        aggregateVersion: 1,
        destination: 'atelier',
        ref: { source: 'atelier', externalId: task._id },
        patch: { title: 'Ship checkout' },
        expectedVersion: at(1),
        idempotencyKey: 'restart-1',
        now: now.toISOString(),
      })
    );
    fake.setOffline(true);
    expect((await dispatch(first, before)).failed[0]).toMatchObject({
      code: 'source_unavailable',
      state: 'failed',
    });
    await first.close();

    // Process 2: a new connection and a new source, with an empty in-memory ledger.
    fake.setOffline(false);
    now = new Date(now.getTime() + 1000);
    const second = new SqliteAdapter(path);
    dbs.push(second);
    const after = await boot();
    expect((await dispatch(second, after)).dispatched).toHaveLength(1);
    expect(task.title).toBe('Ship checkout');
    expect(world.writes()).toBe(1);
    now = new Date(now.getTime() + 3_600_000);
    expect(await dispatch(second, after)).toMatchObject({ dispatched: [], failed: [] });
    expect(world.writes()).toBe(1);
    const rows = await second.query<{ dispatch_state: string; attempts: number }>(
      'SELECT dispatch_state, attempts FROM owf_outbox'
    );
    expect(rows.rows).toEqual([{ dispatch_state: 'dispatched', attempts: 2 }]);
  });
});
