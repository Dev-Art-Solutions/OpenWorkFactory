import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { newId } from '@archon/factory-contracts';
import { notificationRepository } from '@archon/factory-store';
import { MATE, cleanupForgeFactories, factory, hook, prEvent } from './test/forge-factory';

/**
 * P08-GATE: pull request, feedback and merge end to end, over a sandbox forge on a real
 * temporary Git repository whose `main` refuses any push but the forge's own merge. The
 * evidence is the real final evidence gate over recorded gate rows at real commits; the
 * delivery, feedback, merge queue, webhook intake and recovery are the real components. The
 * humans (an approver and a reviewer) are scripted reviews on the forge.
 */

setDefaultTimeout(300_000);

afterEach(cleanupForgeFactories);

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
