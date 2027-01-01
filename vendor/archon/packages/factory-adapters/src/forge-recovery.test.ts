import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { FactoryError, newId } from '@archon/factory-contracts';
import {
  type FactoryDb,
  createWorkspace,
  migrateFactoryStore,
  notificationRepository,
} from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  LocalNotificationAdapter,
  dueForgeIntents,
  envSecretResolver,
  forgeAccess,
  forgeRecovery,
  mergeQueue,
  prDelivery,
  prFeedback,
  settleForgeIntents,
} from './index';
import {
  ENV,
  FACTORY,
  H1,
  MERGE_SHA,
  OWNER,
  POLICY,
  REPO,
  developer,
  discussion,
  fakeEvidence,
  fakeForge,
  releaser,
} from './test/fake-forge';

const roots: string[] = [];
const dbs: SqliteAdapter[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close();
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const AT = '2026-12-31T12:00:00.000Z';
const BRANCH = 'owf/acme-web-12';
const REVIEW_POLICY = {
  id: 'acme-review',
  version: 1,
  approvers: [{ host: 'github.com', id: OWNER.id }],
  factoryAccounts: [{ host: 'github.com', id: FACTORY.id }],
};

/** The database, as seen by a process that dies at the first statement matching `at`. */
function crashing(db: FactoryDb, at: RegExp): FactoryDb {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'query')
        return async (sql: string, params?: unknown[]) => {
          if (at.test(sql)) throw new Error('process killed');
          return target.query(sql, params);
        };
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-forge-recovery-'));
  roots.push(root);
  const db = new SqliteAdapter(join(root, 'archon.db'));
  dbs.push(db);
  await migrateFactoryStore(db);
  const ws = newId();
  await createWorkspace(db, {
    schemaVersion: 1,
    id: ws,
    name: 'w',
    integrationConfigRefs: [],
    policies: {},
    createdAt: AT,
  });
  const projectId = newId();
  await db.query(
    `INSERT INTO owf_projects (id, workspace_id, name, source_ref, workflow_profile, privacy_policy)
     VALUES ($1, $2, 'web', 'github:acme/web', 'engineering', 'approved_providers')`,
    [projectId, ws]
  );
  const taskId = newId();
  await db.query(
    `INSERT INTO owf_tasks (id, workspace_id, project_id, source_type, external_id, external_version, title, type,
      priority, risk, status, created_at, updated_at)
     VALUES ($1, $2, $3, 'github', 'acme/web#12', '1', 'Checkout', 'feature', 'p1', 'low', 'READY_FOR_USER', $4, $4)`,
    [taskId, ws, projectId, AT]
  );
  const forge = fakeForge();
  forge.branches.set(BRANCH, H1);
  const evidence = fakeEvidence();
  let now = new Date(AT);
  const clock = () => now;
  const access = forgeAccess(POLICY, { secrets: envSecretResolver(ENV) });
  /** The factory's components, as one process builds them over `on`. */
  const processOn = (on: FactoryDb) => {
    const delivery = prDelivery(on, ws, {
      forge,
      access,
      evidence: evidence.requirer,
      notifier: new LocalNotificationAdapter(on, ws, { clock }),
      clock,
    });
    const feedback = prFeedback(on, ws, {
      forge,
      access,
      evidence: evidence.requirer,
      answerer: { answer: async () => null },
      policy: REVIEW_POLICY,
      clock,
    });
    const queue = mergeQueue(on, ws, {
      forge,
      access,
      approvals: feedback,
      evidence: evidence.requirer,
      policy: { id: 'acme-merge', version: 1 },
      clock,
    });
    const recovery = forgeRecovery(on, ws, { delivery, queue, clock, maxAttempts: 3 });
    return { delivery, feedback, queue, recovery };
  };
  const input = {
    actor: developer,
    projectId,
    taskId,
    runId: 'run-1',
    repo: REPO,
    head: BRANCH,
    base: 'main',
    headSha: H1,
    title: 'Checkout',
    draft: false,
  };
  const status = async () =>
    (
      await db.query<{ status: string }>(
        'SELECT status FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
        [ws, taskId]
      )
    ).rows[0]?.status;
  const outbox = async () =>
    (
      await db.query<{ dispatch_state: string; kind: string }>(
        `SELECT o.dispatch_state, e.kind FROM owf_outbox o JOIN owf_events e ON e.id = o.event_id
          WHERE o.workspace_id = $1 AND o.destination = 'forge' ORDER BY e.timestamp, e.kind`,
        [ws]
      )
    ).rows;
  const count = (op: string) => forge.calls.filter(c => c.op === op).length;
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  return {
    db,
    ws,
    projectId,
    taskId,
    forge,
    evidence,
    processOn,
    input,
    status,
    outbox,
    count,
    advance,
  };
}

/** Approve the delivered head and queue it, in a healthy process. */
async function approveAndQueue(t: Awaited<ReturnType<typeof setup>>) {
  const p = t.processOn(t.db);
  t.forge.review(1, {
    kind: 'review',
    id: 'approve',
    author: OWNER,
    commit: H1,
    state: 'APPROVED',
    body: '',
  });
  await p.feedback.sync({
    actor: discussion,
    projectId: t.projectId,
    taskId: t.taskId,
    runId: 'run-1',
  });
  await p.queue.enqueue({
    projectId: t.projectId,
    taskId: t.taskId,
    runId: 'run-1',
    author: developer,
  });
}

describe('forge recovery', () => {
  test('a crash after the create: the pull request is found, not created again', async () => {
    const t = await setup();
    // The process dies right after the forge created the pull request, before recording it.
    const dying = t.processOn(crashing(t.db, /status, operation_id, number, url/));
    await expect(dying.delivery.open(t.input)).rejects.toThrow('process killed');
    expect(t.forge.prs).toHaveLength(1);
    expect(await t.status()).toBe('READY_FOR_USER');
    expect(await t.outbox()).toEqual([
      { dispatch_state: 'pending', kind: 'forge.pr_create_intended' },
    ]);

    // After the restart, recovery asks the forge and finishes the delivery.
    const report = await t.processOn(t.db).recovery.reconcile();
    expect(report).toEqual({
      resolved: [
        { taskId: t.taskId, kind: 'forge.pr_create_intended', outcome: 'pr #1 recovered' },
      ],
      waiting: [],
      failed: [],
    });
    expect(t.count('pr.create')).toBe(1);
    expect(t.forge.prs).toHaveLength(1);
    expect(await t.status()).toBe('WAITING_USER_REVIEW');
    expect(await notificationRepository(t.db, t.ws).list()).toHaveLength(1);
    expect(await t.outbox()).toEqual([
      { dispatch_state: 'dispatched', kind: 'forge.pr_create_intended' },
    ]);
    // Nothing is left to reconcile.
    expect(await t.processOn(t.db).recovery.reconcile()).toEqual({
      resolved: [],
      waiting: [],
      failed: [],
    });
    expect(t.count('pr.create')).toBe(1);
  });

  test('a crash before the create reached the forge: created once, on recovery', async () => {
    const t = await setup();
    t.forge.modes.set('pr.create', 'lose-before');
    await expect(t.processOn(t.db).delivery.open(t.input)).rejects.toMatchObject({
      code: 'retryable',
    });
    expect(t.forge.prs).toHaveLength(0);
    const report = await t.processOn(t.db).recovery.reconcile();
    expect(report.resolved).toEqual([
      { taskId: t.taskId, kind: 'forge.pr_create_intended', outcome: 'pr #1 created' },
    ]);
    expect(t.forge.prs).toHaveLength(1);
    expect(t.count('pr.create')).toBe(2);
  });

  test('a crash after the merge: the merge is read back, not sent again', async () => {
    const t = await setup();
    await t.processOn(t.db).delivery.open(t.input);
    await approveAndQueue(t);
    // The forge merged; the process dies before recording it.
    const dying = t.processOn(crashing(t.db, /merge_commit = COALESCE/));
    await expect(
      dying.queue.process({ actor: releaser, repo: REPO, base: 'main' })
    ).rejects.toThrow('process killed');
    expect(t.forge.prs[0]?.state).toBe('merged');
    expect(await t.status()).toBe('MERGE_PENDING');

    const report = await t.processOn(t.db).recovery.reconcile();
    expect(report.resolved).toEqual([
      { taskId: t.taskId, kind: 'forge.merge_intended', outcome: `merged ${MERGE_SHA}` },
    ]);
    expect(t.count('pr.merge')).toBe(1);
    expect(await t.status()).toBe('MERGED');
    expect((await t.outbox()).map(o => o.dispatch_state)).toEqual(['dispatched', 'dispatched']);
    expect((await t.processOn(t.db).recovery.reconcile()).resolved).toEqual([]);
  });

  test('a crash before the merge reached the forge: merged once, on recovery', async () => {
    const t = await setup();
    await t.processOn(t.db).delivery.open(t.input);
    await approveAndQueue(t);
    t.forge.modes.set('pr.merge', 'lose-before');
    await expect(
      t.processOn(t.db).queue.process({ actor: releaser, repo: REPO, base: 'main' })
    ).rejects.toMatchObject({ code: 'retryable' });
    expect(t.forge.prs[0]?.state).toBe('open');
    const report = await t.processOn(t.db).recovery.reconcile();
    expect(report.resolved).toEqual([
      { taskId: t.taskId, kind: 'forge.merge_intended', outcome: `merged ${MERGE_SHA}` },
    ]);
    expect(t.count('pr.merge')).toBe(2);
    expect(t.forge.prs[0]?.state).toBe('merged');
    expect(await t.status()).toBe('MERGED');
  });

  test('a merge whose checks now wait stays open; a removed one is settled', async () => {
    const t = await setup();
    await t.processOn(t.db).delivery.open(t.input);
    await approveAndQueue(t);
    t.forge.modes.set('pr.merge', 'lose-before');
    await expect(
      t.processOn(t.db).queue.process({ actor: releaser, repo: REPO, base: 'main' })
    ).rejects.toMatchObject({ code: 'retryable' });
    t.forge.checks.set(H1, 'pending');
    const waiting = await t.processOn(t.db).recovery.reconcile();
    expect(waiting).toEqual({
      resolved: [],
      waiting: [{ taskId: t.taskId, kind: 'forge.merge_intended' }],
      failed: [],
    });
    t.forge.checks.set(H1, 'red');
    const removed = await t.processOn(t.db).recovery.reconcile();
    expect(removed.resolved).toEqual([
      { taskId: t.taskId, kind: 'forge.merge_intended', outcome: 'removed ci_failed' },
    ]);
    expect(await t.status()).toBe('CHANGES_REQUIRED');
    expect(t.count('pr.merge')).toBe(1);
    expect((await t.outbox()).every(o => o.dispatch_state === 'dispatched')).toBe(true);
  });

  test('a replay that keeps failing backs off, then dies; a refusal dies at once', async () => {
    const t = await setup();
    t.forge.modes.set('pr.create', 'lose-before');
    await expect(t.processOn(t.db).delivery.open(t.input)).rejects.toMatchObject({
      code: 'retryable',
    });
    const r = t.processOn(t.db).recovery;
    // The forge stays unreachable: every read is lost.
    const dispatch = t.forge.dispatch.bind(t.forge);
    t.forge.dispatch = async (request, grant) =>
      request.op === 'pr.view'
        ? {
            operationId: request.operationId,
            ok: false,
            error: { kind: 'unavailable', message: '503' },
          }
        : dispatch(request, grant);
    expect((await r.reconcile()).failed).toMatchObject([{ state: 'failed' }]);
    // Not due again before its backoff.
    expect(await r.reconcile()).toEqual({ resolved: [], waiting: [], failed: [] });
    t.advance(60_000 * 2);
    expect((await r.reconcile()).failed).toMatchObject([{ state: 'failed' }]);
    // The backoff doubles: a minute later it is not yet due.
    t.advance(61_000);
    expect(await r.reconcile()).toEqual({ resolved: [], waiting: [], failed: [] });
    t.advance(60_000 * 4);
    expect((await r.reconcile()).failed).toMatchObject([{ state: 'dead' }]);
    t.advance(60_000 * 60);
    expect(await r.reconcile()).toEqual({ resolved: [], waiting: [], failed: [] });
    expect(t.forge.prs).toHaveLength(0);

    // Stale evidence by the time of recovery: never forced, dead for a human.
    const u = await setup();
    u.forge.modes.set('pr.create', 'lose-before');
    await expect(u.processOn(u.db).delivery.open(u.input)).rejects.toMatchObject({
      code: 'retryable',
    });
    u.evidence.state.head = null;
    expect((await u.processOn(u.db).recovery.reconcile()).failed).toMatchObject([
      { state: 'dead', kind: 'forge.pr_create_intended' },
    ]);
    expect(u.forge.prs).toHaveLength(0);
    expect(await dueForgeIntents(u.db, u.ws, '2100-01-01T00:00:00.000Z')).toEqual([]);
  });

  test('a crash between recording the merge and settling its intent costs nothing', async () => {
    const t = await setup();
    await t.processOn(t.db).delivery.open(t.input);
    await approveAndQueue(t);
    const dying = t.processOn(
      crashing(t.db, /UPDATE owf_outbox SET dispatch_state = 'dispatched'/)
    );
    await expect(
      dying.queue.process({ actor: releaser, repo: REPO, base: 'main' })
    ).rejects.toThrow('process killed');
    expect(await t.status()).toBe('MERGED');
    t.forge.calls.length = 0;
    const report = await t.processOn(t.db).recovery.reconcile();
    expect(report.resolved).toEqual([
      { taskId: t.taskId, kind: 'forge.merge_intended', outcome: 'already merged' },
    ]);
    expect(t.forge.calls).toEqual([]);
    expect((await t.outbox()).every(o => o.dispatch_state === 'dispatched')).toBe(true);
  });

  test('settling one task leaves the others in flight; a settled replay that fails is not reported', async () => {
    const t = await setup();
    const other = newId();
    await t.db.query(
      `INSERT INTO owf_tasks (id, workspace_id, project_id, source_type, external_id, external_version, title, type,
        priority, risk, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'github', 'acme/web#13', '1', 'Other', 'feature', 'p1', 'low', 'READY_FOR_USER', $4, $4)`,
      [other, t.ws, t.projectId, AT]
    );
    t.forge.branches.set('owf/acme-web-13', H1);
    const p = t.processOn(t.db);
    for (const [taskId, head] of [
      [t.taskId, BRANCH],
      [other, 'owf/acme-web-13'],
    ] as const) {
      t.forge.modes.set('pr.create', 'lose-before');
      await expect(p.delivery.open({ ...t.input, taskId, head })).rejects.toMatchObject({
        code: 'retryable',
      });
    }
    expect(await dueForgeIntents(t.db, t.ws, AT)).toHaveLength(2);
    await p.delivery.open(t.input);
    expect((await dueForgeIntents(t.db, t.ws, AT)).map(i => i.taskId)).toEqual([other]);

    // A replay that settles its intent and then fails leaves nothing to report.
    const r = forgeRecovery(t.db, t.ws, {
      delivery: {
        open: async input => {
          await settleForgeIntents(t.db, t.ws, input.taskId, 'forge.pr_create_intended');
          throw new FactoryError('retryable', 'lost after recording', true);
        },
      },
      queue: { process: async () => ({ outcome: 'empty' }) },
      clock: () => new Date(AT),
    });
    expect(await r.reconcile()).toEqual({ resolved: [], waiting: [], failed: [] });
  });

  test('each workspace reconciles only its own intents', async () => {
    const t = await setup();
    t.forge.modes.set('pr.create', 'lose-before');
    await expect(t.processOn(t.db).delivery.open(t.input)).rejects.toMatchObject({
      code: 'retryable',
    });
    const other = newId();
    await createWorkspace(t.db, {
      schemaVersion: 1,
      id: other,
      name: 'other',
      integrationConfigRefs: [],
      policies: {},
      createdAt: AT,
    });
    const theirs = forgeRecovery(t.db, other, {
      delivery: {
        open: async () => {
          throw new FactoryError('internal', 'must not be called');
        },
      },
      queue: {
        process: async () => {
          throw new FactoryError('internal', 'must not be called');
        },
      },
    });
    expect(await theirs.reconcile()).toEqual({ resolved: [], waiting: [], failed: [] });
    expect(await dueForgeIntents(t.db, other, '2100-01-01T00:00:00.000Z')).toEqual([]);
    expect(await dueForgeIntents(t.db, t.ws, '2100-01-01T00:00:00.000Z')).toHaveLength(1);
  });
});
