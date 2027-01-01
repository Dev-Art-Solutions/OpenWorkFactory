import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { FactoryError, newId } from '@archon/factory-contracts';
import { createWorkspace, migrateFactoryStore } from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  LocalNotificationAdapter,
  envSecretResolver,
  forgeAccess,
  mergeQueue,
  prDelivery,
  prFeedback,
} from './index';
import {
  BASE_SHA,
  ENV,
  FACTORY,
  H1,
  H2,
  MATE,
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

const H3 = '3'.repeat(40);
const REVIEW_POLICY = {
  id: 'acme-review',
  version: 1,
  approvers: [{ host: 'github.com', id: OWNER.id }],
  reviewers: [{ host: 'github.com', id: MATE.id }],
  factoryAccounts: [{ host: 'github.com', id: FACTORY.id }],
};
const MERGE_POLICY = { id: 'acme-merge', version: 1 };
const AT = '2026-12-31T12:00:00.000Z';

async function setup(mergePolicy: unknown = MERGE_POLICY) {
  const root = mkdtempSync(join(tmpdir(), 'owf-merge-queue-'));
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
  const forge = fakeForge();
  /** The final evidence gate: passing evidence about the heads listed. */
  const evidence = fakeEvidence();
  const good = new Set<string>([H1, H3]);
  const base = fakeEvidence().requirer;
  evidence.requirer.require = async input => {
    if (!good.has(input.headSha))
      throw new FactoryError('gate_failed', `no passing evidence about ${input.headSha}`);
    const e = await base.require({ ...input, headSha: H1 });
    return { ...e, manifest: { ...e.manifest, headSha: input.headSha } };
  };
  const clock = () => new Date(AT);
  const access = forgeAccess(POLICY, { secrets: envSecretResolver(ENV) });
  const delivery = prDelivery(db, ws, {
    forge,
    access,
    evidence: evidence.requirer,
    notifier: new LocalNotificationAdapter(db, ws, { clock }),
    clock,
  });
  const feedback = prFeedback(db, ws, {
    forge,
    access,
    evidence: evidence.requirer,
    answerer: { answer: async () => null },
    policy: REVIEW_POLICY,
    clock,
  });
  const queue = mergeQueue(db, ws, {
    forge,
    access,
    approvals: feedback,
    evidence: evidence.requirer,
    policy: mergePolicy,
    clock,
  });

  /** A task delivered on its own branch at `head` and approved there by the owner. */
  const approvedTask = async (n: number, head: string) => {
    const taskId = newId();
    await db.query(
      `INSERT INTO owf_tasks (id, workspace_id, project_id, source_type, external_id, external_version, title, type,
        priority, risk, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'github', $4, '1', 'Change', 'feature', 'p1', 'low', 'READY_FOR_USER', $5, $5)`,
      [taskId, ws, projectId, `acme/web#${n}`, AT]
    );
    const branch = `owf/acme-web-${n}`;
    forge.branches.set(branch, head);
    const opened = await delivery.open({
      actor: developer,
      projectId,
      taskId,
      runId: `run-${n}`,
      repo: REPO,
      head: branch,
      base: 'main',
      headSha: head,
      title: `Change ${n}`,
      draft: false,
    });
    forge.review(opened.number, {
      kind: 'review',
      id: `approve-${n}`,
      author: OWNER,
      commit: head,
      state: 'APPROVED',
      body: '',
    });
    const synced = await feedback.sync({ actor: discussion, projectId, taskId, runId: `run-${n}` });
    expect(synced.status).toBe('APPROVED');
    const enqueue = () =>
      queue.enqueue({ projectId, taskId, runId: `run-${n}`, author: developer });
    return { taskId, branch, number: opened.number, enqueue };
  };
  const status = async (taskId: string) =>
    (
      await db.query<{ status: string }>(
        'SELECT status FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
        [ws, taskId]
      )
    ).rows[0]?.status;
  const process = (actor = releaser) => queue.process({ actor, repo: REPO, base: 'main' });
  const merges = () => forge.calls.filter(c => c.op === 'pr.merge');
  return {
    db,
    ws,
    projectId,
    forge,
    evidence,
    good,
    feedback,
    queue,
    approvedTask,
    status,
    process,
    merges,
  };
}

describe('merge queue', () => {
  test('merges the approved exact head once its checks are green', async () => {
    const t = await setup();
    const a = await t.approvedTask(1, H1);
    expect(await a.enqueue()).toEqual({ seq: 1, status: 'queued' });
    expect(await a.enqueue()).toEqual({ seq: 1, status: 'queued' });
    const merged = await t.process();
    expect(merged).toEqual({
      outcome: 'merged',
      taskId: a.taskId,
      mergeCommit: MERGE_SHA,
      status: 'MERGED',
    });
    expect(await t.status(a.taskId)).toBe('MERGED');
    expect(t.merges()).toEqual([{ op: 'pr.merge', credential: 'merge-token' }]);
    expect(t.forge.prs[0]?.state).toBe('merged');
    expect(await t.queue.list(REPO, 'main')).toEqual([
      { taskId: a.taskId, seq: 1, status: 'merged', reason: null },
    ]);
    expect(await t.process()).toEqual({ outcome: 'empty' });
  });

  test('the merge names the approved head and the checked base, squash by default', async () => {
    const t = await setup();
    const seen: unknown[] = [];
    const dispatch = t.forge.dispatch.bind(t.forge);
    t.forge.dispatch = async (request, grant) => {
      if (request.op === 'pr.merge')
        seen.push({ method: request.method, conditions: request.conditions });
      return dispatch(request, grant);
    };
    const a = await t.approvedTask(1, H1);
    await a.enqueue();
    await t.process();
    expect(seen).toEqual([{ method: 'squash', conditions: { head: H1, base: BASE_SHA } }]);
  });

  test('pending checks wait, and hold the queue behind them', async () => {
    const t = await setup();
    const a = await t.approvedTask(1, H1);
    const b = await t.approvedTask(2, H3);
    await a.enqueue();
    await b.enqueue();
    for (const stand of ['pending', 'runs-pending', 'no-required'] as const) {
      t.forge.checks.set(H1, stand);
      expect(await t.process()).toEqual({
        outcome: 'waiting',
        taskId: a.taskId,
        reason: 'ci_pending',
      });
    }
    expect(t.merges()).toEqual([]);
    expect(await t.status(a.taskId)).toBe('MERGE_PENDING');
    expect(await t.status(b.taskId)).toBe('APPROVED');
    t.forge.checks.set(H1, 'green');
    expect(await t.process()).toMatchObject({ outcome: 'merged', taskId: a.taskId });
    expect(await t.process()).toMatchObject({ outcome: 'merged', taskId: b.taskId });
    expect((await t.queue.list(REPO, 'main')).map(i => i.status)).toEqual(['merged', 'merged']);
  });

  test('red checks send it back for rework, gated ones to a human', async () => {
    const t = await setup();
    const a = await t.approvedTask(1, H1);
    const b = await t.approvedTask(2, H3);
    await a.enqueue();
    await b.enqueue();
    t.forge.checks.set(H1, 'red');
    t.forge.checks.set(H3, 'gated');
    expect(await t.process()).toEqual({
      outcome: 'removed',
      taskId: a.taskId,
      reason: 'ci_failed',
      status: 'CHANGES_REQUIRED',
    });
    expect(await t.process()).toEqual({
      outcome: 'removed',
      taskId: b.taskId,
      reason: 'ci_gated',
      status: 'BLOCKED',
    });
    expect(t.merges()).toEqual([]);
    expect(await t.queue.list(REPO, 'main')).toEqual([
      { taskId: a.taskId, seq: 1, status: 'removed', reason: 'ci_failed' },
      { taskId: b.taskId, seq: 2, status: 'removed', reason: 'ci_gated' },
    ]);
  });

  test('a conflict or a base it is behind goes back for rework', async () => {
    const t = await setup();
    const a = await t.approvedTask(1, H1);
    await a.enqueue();
    t.forge.mergeState.mergeable = 'conflict';
    expect(await t.process()).toMatchObject({ reason: 'conflict', status: 'CHANGES_REQUIRED' });

    const u = await setup();
    const b = await u.approvedTask(1, H1);
    await b.enqueue();
    u.forge.mergeState.mergeable = 'unknown';
    expect(await u.process()).toEqual({
      outcome: 'waiting',
      taskId: b.taskId,
      reason: 'mergeability_unknown',
    });
    u.forge.mergeState.mergeable = 'clean';
    u.forge.mergeState.behind = 2;
    expect(await u.process()).toMatchObject({ reason: 'behind_base', status: 'CHANGES_REQUIRED' });
    expect(u.merges()).toEqual([]);

    // A policy that allows a head behind its base merges it.
    const v = await setup({ ...MERGE_POLICY, requireUpToDate: false, method: 'merge' });
    const c = await v.approvedTask(1, H1);
    await c.enqueue();
    v.forge.mergeState.behind = 2;
    expect(await v.process()).toMatchObject({ outcome: 'merged' });
  });

  test('a stale approval never merges', async () => {
    const t = await setup();
    const a = await t.approvedTask(1, H1);
    await a.enqueue();
    // A reviewer asks for changes after the approval: it is void.
    t.forge.review(a.number, {
      kind: 'review',
      id: 'late',
      author: MATE,
      commit: H1,
      state: 'CHANGES_REQUESTED',
      body: 'One more thing.',
    });
    await t.feedback.sync({
      actor: discussion,
      projectId: t.projectId,
      taskId: a.taskId,
      runId: 'run-1',
    });
    expect(await t.process()).toEqual({
      outcome: 'removed',
      taskId: a.taskId,
      reason: 'stale_approval',
      status: 'CHANGES_REQUIRED',
    });
    expect(t.merges()).toEqual([]);

    // A new head after the approval: refused when queued, and removed when already queued.
    const u = await setup();
    const b = await u.approvedTask(1, H1);
    u.forge.branches.set(b.branch, H2);
    await u.feedback.sync({
      actor: discussion,
      projectId: u.projectId,
      taskId: b.taskId,
      runId: 'run-1',
    });
    await expect(b.enqueue()).rejects.toMatchObject({ code: 'stale_approval' });
    const c = await u.approvedTask(2, H3);
    await c.enqueue();
    u.forge.branches.set(c.branch, H2);
    expect(await u.process()).toMatchObject({ reason: 'head_moved', status: 'CHANGES_REQUIRED' });
    expect(u.merges()).toEqual([]);
    expect(u.forge.calls.some(x => x.op === 'checks.state')).toBe(false);
  });

  test('stale evidence never merges', async () => {
    const t = await setup();
    const a = await t.approvedTask(1, H1);
    await a.enqueue();
    t.good.delete(H1);
    expect(await t.process()).toMatchObject({
      reason: 'stale_evidence',
      status: 'CHANGES_REQUIRED',
    });
    expect(t.merges()).toEqual([]);
  });

  test('no self-merge, and only the merge role merges', async () => {
    const t = await setup();
    const a = await t.approvedTask(1, H1);
    await a.enqueue();
    await expect(t.process(developer)).rejects.toMatchObject({ code: 'policy_denied' });
    // A release manager in the author's own run is the author.
    await expect(
      t.process({ roleId: 'release_manager', runId: developer.runId })
    ).rejects.toMatchObject({ code: 'policy_denied', message: expect.stringContaining('author') });
    expect(t.forge.calls.filter(c => c.op === 'checks.state')).toEqual([]);
    expect(await t.status(a.taskId)).toBe('APPROVED');
    expect(await t.process()).toMatchObject({ outcome: 'merged' });
  });

  test('a lost merge answer is read back, never merged twice', async () => {
    const t = await setup();
    const a = await t.approvedTask(1, H1);
    await a.enqueue();
    t.forge.modes.set('pr.merge', 'lose-after');
    expect(await t.process()).toMatchObject({ outcome: 'merged', mergeCommit: MERGE_SHA });
    expect(t.merges()).toHaveLength(1);

    const u = await setup();
    const b = await u.approvedTask(1, H1);
    await b.enqueue();
    u.forge.modes.set('pr.merge', 'lose-before');
    await expect(u.process()).rejects.toMatchObject({ code: 'retryable' });
    expect(await u.status(b.taskId)).toBe('MERGE_PENDING');
    expect((await u.queue.list(REPO, 'main'))[0]?.status).toBe('merging');
    expect(await u.process()).toMatchObject({ outcome: 'merged' });
    expect(u.forge.prs[0]?.state).toBe('merged');
    expect(await u.process()).toEqual({ outcome: 'empty' });
  });

  test('a lost merge answer with other content merged is not taken as this merge', async () => {
    const t = await setup();
    const a = await t.approvedTask(1, H1);
    await a.enqueue();
    t.forge.dispatch = (orig => async (request, grant) => {
      if (request.op !== 'pr.merge') return orig(request, grant);
      // Someone pushed and merged other content while the answer was lost.
      t.forge.branches.set(a.branch, H2);
      const pr = t.forge.prs[0];
      if (pr) {
        pr.state = 'merged';
        pr.mergeCommit = MERGE_SHA;
      }
      return {
        operationId: request.operationId,
        ok: false,
        error: { kind: 'timeout', message: 'timed out' },
      };
    })(t.forge.dispatch.bind(t.forge));
    await expect(t.process()).rejects.toMatchObject({ code: 'retryable' });
    expect(await t.status(a.taskId)).toBe('MERGE_PENDING');
    expect(await t.process()).toMatchObject({ reason: 'merged_elsewhere', status: 'BLOCKED' });
  });

  test('a merge the forge refuses because the base moved goes back for rework', async () => {
    const t = await setup();
    const a = await t.approvedTask(1, H1);
    await a.enqueue();
    const dispatch = t.forge.dispatch.bind(t.forge);
    t.forge.dispatch = async (request, grant) => {
      const answer = await dispatch(request, grant);
      if (request.op === 'pr.merge-state') t.forge.mergeState.base = 'f'.repeat(40);
      return answer;
    };
    expect(await t.process()).toMatchObject({
      reason: 'merge_refused',
      status: 'CHANGES_REQUIRED',
    });
    expect(t.forge.prs[0]?.state).toBe('open');
  });

  test('a head that moves between the checks and the merge is caught before the merge', async () => {
    const t = await setup();
    const a = await t.approvedTask(1, H1);
    await a.enqueue();
    const dispatch = t.forge.dispatch.bind(t.forge);
    t.forge.dispatch = async (request, grant) => {
      if (request.op === 'pr.merge-state') t.forge.branches.set(a.branch, H2);
      return dispatch(request, grant);
    };
    expect(await t.process()).toMatchObject({ reason: 'head_moved', status: 'CHANGES_REQUIRED' });
    expect(t.merges()).toEqual([]);
  });

  test('checks reported for another commit are not believed', async () => {
    const t = await setup();
    const a = await t.approvedTask(1, H1);
    await a.enqueue();
    const dispatch = t.forge.dispatch.bind(t.forge);
    t.forge.dispatch = async (request, grant) => {
      const answer = (await dispatch(request, grant)) as {
        result?: { op: string; value: { revision: string } };
      };
      if (request.op === 'checks.state' && answer.result) answer.result.value.revision = H3;
      return answer;
    };
    await expect(t.process()).rejects.toMatchObject({ code: 'retryable' });
    expect(t.merges()).toEqual([]);
  });

  test('closed, merged elsewhere or not approved', async () => {
    const t = await setup();
    const a = await t.approvedTask(1, H1);
    await a.enqueue();
    const pr = t.forge.prs[0];
    if (pr) pr.state = 'closed';
    expect(await t.process()).toMatchObject({ reason: 'closed', status: 'BLOCKED' });

    const u = await setup();
    const b = await u.approvedTask(1, H1);
    await b.enqueue();
    const other = u.forge.prs[0];
    if (other) {
      other.state = 'merged';
      other.mergeCommit = MERGE_SHA;
    }
    u.forge.branches.set(b.branch, H2);
    expect(await u.process()).toMatchObject({ reason: 'merged_elsewhere', status: 'BLOCKED' });

    // Not approved: refused when queued; removed when it is no longer approved.
    const v = await setup();
    const c = await v.approvedTask(1, H1);
    await v.db.query("UPDATE owf_tasks SET status = 'WAITING_USER_REVIEW' WHERE id = $1", [
      c.taskId,
    ]);
    await expect(c.enqueue()).rejects.toMatchObject({ code: 'invalid_transition' });
    await v.db.query("UPDATE owf_tasks SET status = 'APPROVED' WHERE id = $1", [c.taskId]);
    await c.enqueue();
    await v.db.query("UPDATE owf_tasks SET status = 'CHANGES_REQUIRED' WHERE id = $1", [c.taskId]);
    expect(await v.process()).toMatchObject({
      outcome: 'removed',
      reason: 'task_not_approved',
      status: 'CHANGES_REQUIRED',
    });
  });

  test('another workspace sees nothing of the queue', async () => {
    const t = await setup();
    const a = await t.approvedTask(1, H1);
    await a.enqueue();
    const ws = newId();
    await createWorkspace(t.db, {
      schemaVersion: 1,
      id: ws,
      name: 'other',
      integrationConfigRefs: [],
      policies: {},
      createdAt: AT,
    });
    const theirs = mergeQueue(t.db, ws, {
      forge: t.forge,
      access: forgeAccess(POLICY, { secrets: envSecretResolver(ENV) }),
      approvals: t.feedback,
      evidence: t.evidence.requirer,
      policy: MERGE_POLICY,
    });
    expect(await theirs.process({ actor: releaser, repo: REPO, base: 'main' })).toEqual({
      outcome: 'empty',
    });
    await expect(
      theirs.enqueue({
        projectId: t.projectId,
        taskId: a.taskId,
        runId: 'run-1',
        author: developer,
      })
    ).rejects.toMatchObject({
      code: 'not_found',
      message: expect.stringContaining('not found in this project'),
    });
    expect(await t.status(a.taskId)).toBe('APPROVED');
  });
});
