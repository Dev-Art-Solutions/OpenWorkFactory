import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LocalNotificationAdapter,
  envSecretResolver,
  forgeAccess,
  forgeRecovery,
  gateRecorder,
  githubEvents,
  mergeQueue,
  prDelivery,
  prFeedback,
} from '@archon/factory-adapters';
import { finalEvidencePolicySchema, newId } from '@archon/factory-contracts';
import {
  LocalArtifactStore,
  artifactRepository,
  claimService,
  notificationRepository,
  transitionTask,
} from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { finalEvidenceGate, finalEvidencePolicyHash } from './index';
import { type SourceActor, sandboxForge } from './test/sandbox-forge';
import { cleanupFixtures, factoryFixture } from './test-utils';

/**
 * P08-GATE: pull request, feedback and merge end to end, over a sandbox forge on a real
 * temporary Git repository whose `main` refuses any push but the forge's own merge. The
 * evidence is the real final evidence gate over recorded gate rows at real commits; the
 * delivery, feedback, merge queue, webhook intake and recovery are the real components. The
 * humans (an approver and a reviewer) are scripted reviews on the forge.
 */

setDefaultTimeout(300_000);

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTempTree(root);
  await cleanupFixtures();
});

const V = '0.21.2';
const FACTORY_EXECUTOR = { name: 'owf-factory', version: V };
const FINAL_POLICY = finalEvidencePolicySchema.parse({
  id: 'web-final',
  version: 1,
  trustedExecutors: [`${FACTORY_EXECUTOR.name}@${V}`],
  required: ['G2:build', 'G3:review', 'G4:qa'].map(gateId => ({ gateId })),
});
const user = (id: string, login: string, type: SourceActor['type'] = 'user'): SourceActor => ({
  host: 'github.com',
  id,
  login,
  type,
});
const OWNER = user('1001', 'owner');
const MATE = user('1002', 'mate');
const FACTORY = user('9000', 'owf-factory');
const REPO = { host: 'github.com', path: 'acme/web' };
const ENV = {
  OWF_GH_READ: 'read-token',
  OWF_GH_PUSH: 'push-token',
  OWF_GH_COMMENT: 'comment-token',
  OWF_GH_MERGE: 'merge-token',
};
const FORGE_POLICY = {
  id: 'acme-forge',
  version: 1,
  repositories: [
    {
      ...REPO,
      credentials: {
        read: 'env:OWF_GH_READ',
        push: 'env:OWF_GH_PUSH',
        comment: 'env:OWF_GH_COMMENT',
        merge: 'env:OWF_GH_MERGE',
      },
      roles: {
        developer: ['read', 'push'],
        discussion: ['read', 'comment'],
        release_manager: ['read', 'merge'],
      },
    },
  ],
};
const REVIEW_POLICY = {
  id: 'acme-review',
  version: 1,
  approvers: [{ host: 'github.com', id: OWNER.id }],
  reviewers: [{ host: 'github.com', id: MATE.id }],
  factoryAccounts: [{ host: 'github.com', id: FACTORY.id }],
};
const MERGE_POLICY = { id: 'acme-merge', version: 1 };
const HOOK_SECRET = 'p08-gate-hook-secret';
const releaser = { roleId: 'release_manager', runId: 'run-release', sessionId: 'sess-release' };
const discussion = { roleId: 'discussion', runId: 'run-discussion' };

/** The factory over one fixture and one sandbox repository. */
async function factory() {
  const root = mkdtempSync(join(tmpdir(), 'owf-p08-gate-'));
  roots.push(root);
  const f = await factoryFixture('p08-gate');
  const project = await f.project('web');
  const store = await LocalArtifactStore.open(join(root, 'artifacts'), { maxBytes: 50_000_000 });
  const artifacts = artifactRepository(f.db, store, f.ws, { clock: f.clock });
  const recorder = gateRecorder(f.db, f.ws, {
    artifacts,
    executor: FACTORY_EXECUTOR,
    clock: f.clock,
  });
  const finalGate = finalEvidenceGate(f.db, f.ws, { artifacts });
  const forge = sandboxForge(root, FACTORY);
  const access = forgeAccess(FORGE_POLICY, { secrets: envSecretResolver(ENV) });
  const delivery = prDelivery(f.db, f.ws, {
    forge,
    access,
    evidence: finalGate,
    notifier: new LocalNotificationAdapter(f.db, f.ws, { clock: f.clock }),
    clock: f.clock,
  });
  const answered: string[] = [];
  const feedback = prFeedback(f.db, f.ws, {
    forge,
    access,
    evidence: finalGate,
    answerer: {
      async answer({ question, evidence }) {
        answered.push(question.id);
        return {
          body: 'The QA run at this head covers it.',
          citations: [`gate:G4:qa`, `artifact:${evidence.manifestArtifactId}`],
        };
      },
    },
    policy: REVIEW_POLICY,
    clock: f.clock,
  });
  const queue = mergeQueue(f.db, f.ws, {
    forge,
    access,
    approvals: feedback,
    evidence: finalGate,
    policy: MERGE_POLICY,
    clock: f.clock,
  });
  const recovery = forgeRecovery(f.db, f.ws, { delivery, queue, clock: f.clock });
  const events = githubEvents(f.db, f.ws, {
    secret: HOOK_SECRET,
    repositories: ['acme/web'],
    poller: {
      async pull() {
        throw new Error('not polled in this gate');
      },
    },
    clock: f.clock,
  });
  const status = async (taskId: string) => (await f.taskRow(taskId))?.status;
  const version = async (taskId: string) =>
    Number(
      (
        await f.db.query<{ version: number }>(
          'SELECT version FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
          [f.ws, taskId]
        )
      ).rows[0]?.version
    );
  const claims = claimService(f.db, f.ws, { clock: f.clock });
  const move = (request: Parameters<typeof transitionTask>[2]) =>
    transitionTask(f.db, f.ws, request, { clock: f.clock });

  /** One developer run: claim, commit on the branch, the gates at that head, then verified. */
  const developerRun = async (
    taskId: string,
    branch: string,
    files: Record<string, string>,
    message: string
  ) => {
    f.advance(1000);
    const claim = await claims.claim({
      taskId,
      owner: 'developer',
      leaseMs: 600_000,
      workflowVersion: 'engineering@1',
      contextSnapshotId: newId(),
      expectedVersion: await version(taskId),
    });
    await move({
      taskId,
      expectedVersion: claim.taskVersion,
      to: 'EXECUTING',
      claim,
    });
    const head = forge.commit(branch, files, message);
    const ids = { projectId: project.id, taskId, runId: claim.runId };
    // The reviewer and QA run at this head, as does the build.
    for (const [gate, check, by] of [
      ['G2', 'build', 'factory://build'],
      ['G3', 'review', 'factory://review/independent'],
      ['G4', 'qa', 'factory://qa/e2e'],
    ] as const) {
      f.advance(1000);
      await recorder.record({
        ...ids,
        gate,
        check,
        status: 'PASS',
        commit: head,
        policyVersion: `${check}@1`,
        commandRef: by,
        result: {},
      });
    }
    f.advance(1000);
    const verdict = await finalGate.evaluate({
      ...ids,
      headSha: head,
      policy: FINAL_POLICY,
      approvedPolicyHash: finalEvidencePolicyHash(FINAL_POLICY),
    });
    expect(verdict.status).toBe('PASS');
    await move({
      taskId,
      expectedVersion: await version(taskId),
      to: 'VERIFYING',
      claim,
    });
    await move({
      taskId,
      expectedVersion: await version(taskId),
      to: 'READY_FOR_USER',
    });
    return { head, runId: claim.runId, author: { roleId: 'developer', runId: claim.runId } };
  };
  const deliver = (
    taskId: string,
    run: { head: string; runId: string; author: object },
    branch: string
  ) =>
    delivery.open({
      actor: run.author as { roleId: string; runId: string },
      projectId: project.id,
      taskId,
      runId: run.runId,
      repo: REPO,
      head: branch,
      base: 'main',
      headSha: run.head,
      title: `Change on ${branch}`,
      draft: false,
    });
  const sync = (taskId: string, runId: string) =>
    feedback.sync({ actor: discussion, projectId: project.id, taskId, runId });
  const approve = (number: number, head: string, id = `approve-${head.slice(0, 7)}`) =>
    forge.review(number, {
      kind: 'review',
      id,
      author: OWNER,
      commit: head,
      state: 'APPROVED',
      body: '',
    });
  const process = (actor: { roleId: string; runId: string; sessionId?: string } = releaser) =>
    queue.process({ actor, repo: REPO, base: 'main' });
  const enqueue = (
    taskId: string,
    run: { runId: string; author: { roleId: string; runId: string } }
  ) => queue.enqueue({ projectId: project.id, taskId, runId: run.runId, author: run.author });
  /** A task delivered on `branch` and approved by the owner at its head. */
  const approvedTask = async (branch: string, files: Record<string, string>) => {
    const taskId = await f.task(project.id);
    const run = await developerRun(taskId, branch, files, `work on ${branch}`);
    const opened = await deliver(taskId, run, branch);
    approve(opened.number, run.head);
    expect((await sync(taskId, run.runId)).status).toBe('APPROVED');
    return { taskId, run, number: opened.number };
  };
  return {
    f,
    project,
    finalGate,
    forge,
    events,
    recovery,
    answered,
    status,
    version,
    developerRun,
    deliver,
    sync,
    approve,
    process,
    enqueue,
    approvedTask,
    feedback,
    move,
  };
}

const sign = (body: string) =>
  `sha256=${createHmac('sha256', HOOK_SECRET).update(body).digest('hex')}`;
const hook = (body: string, id = newId()) => ({
  headers: {
    'X-GitHub-Delivery': id,
    'X-GitHub-Event': 'pull_request',
    'X-Hub-Signature-256': sign(body),
  },
  body,
});
const prEvent = (action: string, head: string, updatedAt: string) =>
  JSON.stringify({
    action,
    repository: { full_name: 'acme/web' },
    pull_request: {
      number: 1,
      state: 'open',
      merged: false,
      head: { sha: head },
      updated_at: updatedAt,
    },
  });

describe('P08-GATE', () => {
  test('one PR despite a lost answer, a change cycle with review and QA rerun, exact-SHA merge through protected main', async () => {
    const t = await factory();
    const branch = 'owf/checkout-label';
    const taskId = await t.f.task(t.project.id);

    // The developer's first run: H1, its gates, verified.
    const first = await t.developerRun(
      taskId,
      branch,
      { 'checkout.js': "export const label = 'Pay now';\n" },
      'label'
    );

    // One pull request even when the create's answer is lost.
    t.forge.modes.set('pr.create', 'lose-after');
    const opened = await t.deliver(taskId, first, branch);
    expect(opened).toMatchObject({ number: 1, source: 'recovered', status: 'WAITING_USER_REVIEW' });
    expect(await t.deliver(taskId, first, branch)).toMatchObject({ number: 1, source: 'recorded' });
    expect(t.forge.prs).toHaveLength(1);
    expect(t.forge.calls.filter(c => c.op === 'pr.create')).toHaveLength(1);
    expect(t.forge.prs[0]?.body).toContain(`Head: \`${first.head}\``);

    // The webhook: applied once; a redelivery and a replay under a new id are ignored.
    const opening = prEvent('opened', first.head, '2026-12-31T12:00:10Z');
    const openId = newId();
    expect((await t.events.receive(hook(opening, openId))).outcome).toBe('applied');
    expect((await t.events.receive(hook(opening, openId))).outcome).toBe('duplicate');
    expect((await t.events.receive(hook(opening))).outcome).toBe('replayed');

    // The reviewer asks a question and requests a change: answered with evidence, back to the developer.
    t.forge.review(1, {
      kind: 'review',
      id: 'changes-1',
      author: MATE,
      commit: first.head,
      state: 'CHANGES_REQUESTED',
      body: 'Say "Pay securely" instead.',
    });
    t.forge.review(1, {
      kind: 'review_comment',
      id: 'q-1',
      author: MATE,
      commit: first.head,
      state: null,
      body: 'Is the button covered by QA?',
    });
    const changed = await t.sync(taskId, first.runId);
    expect(changed).toMatchObject({ outcome: 'changes_requested', status: 'CHANGES_REQUIRED' });
    expect(changed.changes.map(c => c.body)).toEqual(['Say "Pay securely" instead.']);
    expect(t.answered).toEqual(['review_comment:q-1']);

    // The developer reworks: a new run, a new head, and the review and QA run again there.
    await t.move({
      taskId,
      expectedVersion: await t.version(taskId),
      to: 'READY',
      context: { contentChanged: true, reason: 'changes_requested' },
    });
    const second = await t.developerRun(
      taskId,
      branch,
      { 'checkout.js': "export const label = 'Pay securely';\n" },
      'label per review'
    );
    expect(second.head).not.toBe(first.head);
    expect(second.runId).not.toBe(first.runId);
    // The first run's evidence is not evidence for the new head.
    await expect(
      t.finalGate.require({
        projectId: t.project.id,
        taskId,
        runId: first.runId,
        headSha: second.head,
      })
    ).rejects.toMatchObject({ code: 'gate_failed' });
    expect(await t.deliver(taskId, second, branch)).toMatchObject({
      number: 1,
      source: 'recorded',
      status: 'WAITING_USER_REVIEW',
    });
    expect(t.forge.prs[0]?.body).toContain(`Head: \`${second.head}\``);
    const sync2 = prEvent('synchronize', second.head, '2026-12-31T12:30:00Z');
    expect((await t.events.receive(hook(sync2))).outcome).toBe('applied');
    // A replayed old event cannot take the head back.
    expect((await t.events.receive(hook(opening))).outcome).toBe('replayed');
    expect(await t.events.current('acme/web', 1)).toMatchObject({ headSha: second.head });

    // An approval of the old head is not an approval; one of the new head is.
    t.approve(1, first.head, 'approve-old');
    expect(await t.sync(taskId, second.runId)).toMatchObject({
      outcome: 'waiting',
      status: 'WAITING_USER_REVIEW',
    });
    t.approve(1, second.head, 'approve-new');
    expect(await t.sync(taskId, second.runId)).toMatchObject({
      outcome: 'approved',
      status: 'APPROVED',
      approval: { headSha: second.head },
    });

    // Queued; CI still pending holds it.
    await t.enqueue(taskId, second);
    const mainBefore = t.forge.rev('refs/heads/main');
    expect(await t.process()).toMatchObject({ outcome: 'waiting', reason: 'ci_pending' });
    expect(t.forge.rev('refs/heads/main')).toBe(mainBefore);

    // Nobody without the merge role, and not the author, may merge.
    t.forge.ci.set(second.head, 'green');
    await expect(t.process(second.author)).rejects.toMatchObject({
      code: 'policy_denied',
      message: expect.stringContaining('does not hold merge'),
    });
    await expect(
      t.process({ roleId: 'release_manager', runId: second.runId })
    ).rejects.toMatchObject({
      code: 'policy_denied',
      message: expect.stringContaining('may not merge it'),
    });
    expect(t.forge.calls.some(c => c.op === 'pr.merge')).toBe(false);

    // The approved SHA merges, through the forge only.
    const merged = await t.process();
    expect(merged).toMatchObject({ outcome: 'merged', status: 'MERGED' });
    const mainAfter = t.forge.rev('refs/heads/main');
    expect(mainAfter).not.toBe(mainBefore);
    expect(merged.outcome === 'merged' && merged.mergeCommit).toBe(mainAfter);
    expect(t.forge.mainFile('checkout.js')).toBe("export const label = 'Pay securely';");
    const mergeCall = t.forge.calls.find(c => c.op === 'pr.merge');
    expect(mergeCall?.credential).toBe('merge-token');
    expect(mergeCall?.request).toMatchObject({
      method: 'squash',
      conditions: { head: second.head, base: mainBefore },
    });
    expect(Object.keys((mergeCall?.request as { conditions: object }).conditions).sort()).toEqual([
      'base',
      'head',
    ]);

    // main is protected: a direct push is refused, and the factory never pushed anything.
    const bypass = t.forge.pushMain();
    expect(bypass.status).not.toBe(0);
    expect(bypass.stderr).toContain('main is protected');
    expect(t.forge.rev('refs/heads/main')).toBe(mainAfter);
    expect(t.forge.calls.some(c => c.op === 'git.push')).toBe(false);

    // Nothing left to recover, nothing duplicated; the user was told at each review.
    expect(await t.recovery.reconcile()).toEqual({ resolved: [], waiting: [], failed: [] });
    expect(t.forge.prs).toHaveLength(1);
    expect(t.forge.calls.filter(c => c.op === 'pr.merge')).toHaveLength(1);
    expect((await notificationRepository(t.f.db, t.f.ws).list()).length).toBe(2);
  });

  test('red CI and conflicts are blocked, an old approval is denied after a head edit', async () => {
    const t = await factory();
    // Two changes to the same line: the first merges, the second then conflicts.
    const a = await t.approvedTask('owf/a', { 'checkout.js': "export const label = 'Pay A';\n" });
    const b = await t.approvedTask('owf/b', { 'checkout.js': "export const label = 'Pay B';\n" });
    // A third change to the same line, approved while main is still the base it branched from.
    const c = await t.approvedTask('owf/c', { 'checkout.js': "export const label = 'Pay C';\n" });
    await t.enqueue(a.taskId, a.run);
    await t.enqueue(b.taskId, b.run);
    // Red CI on the first: removed, back to the developer, main untouched.
    const main0 = t.forge.rev('refs/heads/main');
    t.forge.ci.set(a.run.head, 'red');
    expect(await t.process()).toMatchObject({
      taskId: a.taskId,
      reason: 'ci_failed',
      status: 'CHANGES_REQUIRED',
    });
    expect(t.forge.rev('refs/heads/main')).toBe(main0);
    // The second merges.
    t.forge.ci.set(b.run.head, 'green');
    expect(await t.process()).toMatchObject({ taskId: b.taskId, outcome: 'merged' });
    const main1 = t.forge.rev('refs/heads/main');

    // b landed on the same line c changes: c conflicts now and is sent back.
    await t.enqueue(c.taskId, c.run);
    t.forge.ci.set(c.run.head, 'green');
    expect(await t.process()).toMatchObject({
      taskId: c.taskId,
      reason: 'conflict',
      status: 'CHANGES_REQUIRED',
    });
    expect(t.forge.rev('refs/heads/main')).toBe(main1);

    // An approval, then someone edits the head: the old approval is denied.
    const d = await t.approvedTask('owf/d', { 'other.js': 'export const x = 1;\n' });
    const edited = t.forge.commit(
      'owf/d',
      { 'other.js': 'export const x = 2;\n' },
      'edit after approval'
    );
    expect(await t.sync(d.taskId, d.run.runId)).toMatchObject({
      outcome: 'head_moved',
      headSha: edited,
    });
    expect(await t.feedback.validApproval(d.taskId, d.run.head)).toBeUndefined();
    await expect(t.enqueue(d.taskId, d.run)).rejects.toMatchObject({ code: 'stale_approval' });
    expect(t.forge.rev('refs/heads/main')).toBe(main1);
    expect(t.forge.calls.filter(x => x.op === 'pr.merge')).toHaveLength(1);
  });
});
