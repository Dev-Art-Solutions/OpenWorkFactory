import { afterEach, describe, expect, spyOn, test } from 'bun:test';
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
import { type TaskStatus, newId } from '@archon/factory-contracts';
import {
  createWorkspace,
  migrateFactoryStore,
  projectRepository,
  transitionTask,
} from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { type OutboxHandler, dispatchOutbox, pollProject, sourceStatusHandler } from './index';

/**
 * Atelier status sync (P05-05b): real intake from a fake Atelier, real
 * `transitionTask` with the status destination, the real outbox and dispatcher.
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

const TOKEN = 'atp_status_sync_secret_0123456789';
const ORG = fakeAtelierId(0xa0);
const P1 = fakeAtelierId(0x100);
const STATUS = 'atelier.status';
const WORKFLOWS = { engineering: { workflow: 'build', version: '1' } };
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();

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

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-atelier-status-'));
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
    maxActiveTasks: 5,
    enabled: true,
    privacyPolicy: 'local_only',
  });
  const world = fakeAtelierWorld(
    [{ _id: P1, name: 'Web', orgId: ORG, taskStatuses: FAKE_ATELIER_STATUSES }],
    [task(1)]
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
        projectId: project.id,
        atelierProjectId: P1,
        workflowProfile: 'engineering',
        privacyPolicy: 'local_only',
        statusMap: { WAITING_USER_REVIEW: 'review', DONE: 'shipped' },
      },
    ],
  });
  let now = new Date('2026-12-31T12:00:00.000Z');
  const clock = () => now;
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  const poll = () => pollProject(db, source, ws, project.id, { workflows: WORKFLOWS, clock });
  await poll();
  const row = async () =>
    (
      await db.query<{
        id: string;
        status: TaskStatus;
        version: number;
        external_version: string;
      }>('SELECT id, status, version, external_version FROM owf_tasks WHERE workspace_id = $1', [
        ws,
      ])
    ).rows[0] as { id: string; status: TaskStatus; version: number; external_version: string };
  /** Put the task where a run would have left it (the run itself is not this card's). */
  const place = async (status: TaskStatus) => {
    const current = await row();
    await db.query('UPDATE owf_tasks SET status = $3 WHERE workspace_id = $1 AND id = $2', [
      ws,
      current.id,
      status,
    ]);
  };
  const move = async (to: TaskStatus) => {
    const current = await row();
    return transitionTask(
      db,
      ws,
      { taskId: current.id, expectedVersion: current.version, to },
      { clock, eventDestinations: ['audit', STATUS] }
    );
  };
  const handlers = (extra: Record<string, OutboxHandler> = {}) => ({
    [STATUS]: sourceStatusHandler(db, source),
    ...extra,
  });
  const dispatch = (extra: Record<string, OutboxHandler> = {}) =>
    dispatchOutbox(db, {
      handlers: handlers(extra),
      clock,
      retryBaseMs: 1000,
      secrets: [TOKEN],
    });
  const outbox = async () =>
    (
      await db.query<{ dispatch_state: string; last_error: string | null }>(
        `SELECT dispatch_state, last_error FROM owf_outbox WHERE destination = $1 ORDER BY id`,
        [STATUS]
      )
    ).rows;
  return { db, ws, world, source, poll, row, place, move, dispatch, advance, outbox };
}

describe('Atelier status sync through the outbox', () => {
  test('review and done reach Atelier; OWF’s own writes are not read back as changes', async () => {
    const { world, poll, row, place, move, dispatch } = await setup();
    const atelierTask = world.tasks[0] as FakeAtelierTask;
    await place('READY_FOR_USER');
    await move('WAITING_USER_REVIEW');
    expect((await dispatch()).dispatched).toHaveLength(1);
    expect(atelierTask.status).toBe('review');
    const afterReview = await row();
    expect(afterReview.external_version).toBe(atelierTask.updatedAt);

    // The next poll sees Atelier's new version as OWF's own: the OWF task is untouched.
    await poll();
    expect((await row()).version).toBe(afterReview.version);

    await place('MERGED');
    await move('DONE');
    expect((await dispatch()).dispatched).toHaveLength(1);
    expect(atelierTask.status).toBe('shipped');
    expect(world.writes()).toBe(2);
    expect((await row()).external_version).toBe(atelierTask.updatedAt);
  });

  test('statuses that are not synced write nothing', async () => {
    const { world, place, move, dispatch, outbox } = await setup();
    await place('WAITING_USER_REVIEW');
    await move('CHANGES_REQUIRED');
    expect((await dispatch()).dispatched).toHaveLength(1); // a no-op delivery
    expect(world.writes()).toBe(0);
    expect((await outbox())[0]?.dispatch_state).toBe('dispatched');
  });

  test('an outage is recovered from; a status OWF has already left is not written late', async () => {
    const { world, place, move, dispatch, advance, outbox } = await setup();
    const atelierTask = world.tasks[0] as FakeAtelierTask;
    await place('READY_FOR_USER');
    await move('WAITING_USER_REVIEW');
    fake?.setOffline(true);
    expect((await dispatch()).failed[0]).toMatchObject({
      code: 'source_unavailable',
      state: 'failed',
    });
    fake?.setOffline(false);
    advance(1000);
    expect((await dispatch()).dispatched).toHaveLength(1);
    expect(atelierTask.status).toBe('review');

    // Down again, and the task leaves DONE before the write can land.
    await place('MERGED');
    await move('DONE');
    fake?.setOffline(true);
    await dispatch();
    await place('INCIDENT');
    fake?.setOffline(false);
    advance(2000);
    expect((await dispatch()).dispatched).toHaveLength(1);
    expect(atelierTask.status).toBe('review'); // the stale DONE was not written
    expect((await outbox()).map(r => r.dispatch_state)).toEqual(['dispatched', 'dispatched']);
  });

  test('a person’s change in Atelier since the last read is a conflict kept for an operator', async () => {
    const { world, place, move, dispatch, outbox } = await setup();
    const atelierTask = world.tasks[0] as FakeAtelierTask;
    atelierTask.status = 'in_progress';
    atelierTask.updatedAt = at(30);
    await place('READY_FOR_USER');
    await move('WAITING_USER_REVIEW');
    expect((await dispatch()).failed).toEqual([
      { outboxId: expect.any(String), code: 'version_conflict', state: 'dead' },
    ]);
    expect(atelierTask.status).toBe('in_progress');
    expect((await outbox())[0]?.last_error).toContain('version_conflict');
  });

  test('no secret reaches the outbox or the logs', async () => {
    const { place, move, dispatch, outbox } = await setup();
    const logged: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(level =>
      spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      })
    );
    try {
      await place('READY_FOR_USER');
      await move('WAITING_USER_REVIEW');
      // The token was revoked: Atelier answers 401 to the old one.
      fake?.setToken('atp_rotated_0123456789abcdef');
      expect((await dispatch()).failed[0]).toMatchObject({ code: 'forbidden', state: 'dead' });

      // A library that echoes the credential in its error is redacted by the dispatcher.
      await place('MERGED');
      await move('DONE');
      const echo: OutboxHandler = async () => {
        throw new Error(`request failed: Authorization: Bearer ${TOKEN}`);
      };
      await dispatch({ [STATUS]: echo });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const rows = await outbox();
    // Rows created in the same millisecond have no stable order: match them by content.
    const errors = rows.map(r => r.last_error ?? '').sort();
    expect(errors).toHaveLength(2);
    expect(errors[0]).toStartWith('forbidden: ');
    expect(errors[1]).toBe('internal: request failed: Authorization: Bearer [redacted]');
    for (const text of [...rows.map(r => r.last_error ?? ''), ...logged]) {
      expect(text).not.toContain(TOKEN);
    }
  });
});
