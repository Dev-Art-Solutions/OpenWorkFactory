import { afterEach, describe, expect, test } from 'bun:test';
import { newId } from '@archon/factory-contracts';
import { createWorkspace, transitionTask } from '@archon/factory-store';
import {
  type Admission,
  type AskInput,
  decisionInbox,
  runAdmission,
  waitKindFor,
  waitService,
} from './index';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

afterEach(cleanupFixtures);

const QUESTION = {
  type: 'clarification' as const,
  question: 'Which payment provider should checkout use?',
  options: [
    { id: 'stripe', label: 'Stripe' },
    { id: 'adyen', label: 'Adyen' },
  ],
  recommendation: 'stripe',
  consequence: 'Checkout tasks stay blocked until answered.',
};
const OPERATOR = { id: 'operator@example.test', authenticated: true };

async function setup() {
  const f = await factoryFixture('inbox');
  const shop = await f.project('shop');
  const blog = await f.project('blog');
  const admission = runAdmission(f.db, f.ws, { clock: f.clock });
  const waits = waitService(f.db, f.ws, { clock: f.clock });
  const inbox = decisionInbox(f.db, f.ws, { clock: f.clock });
  const version = async (taskId: string) =>
    (await f.db.query<{ version: number }>('SELECT version FROM owf_tasks WHERE id = $1', [taskId]))
      .rows[0]?.version ?? 0;
  /** A task of `projectId`, started and EXECUTING under worker `owner`. */
  const running = async (projectId: string, owner: string): Promise<Admission> => {
    const taskId = await f.task(projectId);
    const started = await admission.start({
      taskId,
      owner,
      expectedVersion: await version(taskId),
      leaseMs: 60 * 60_000,
      contextSnapshotId: newId(),
    });
    await transitionTask(
      f.db,
      f.ws,
      { taskId, expectedVersion: started.claim.taskVersion, to: 'EXECUTING', claim: started.claim },
      { clock: f.clock }
    );
    return started;
  };
  /** The run asks, then waits for the answer (keyed by its decision). */
  const askAndWait = async (started: Admission, input: Partial<AskInput> = {}) => {
    f.advance(1000); // asks are ordered by time
    const asked = await inbox.ask({
      ...QUESTION,
      taskId: started.claim.taskId,
      requestedBy: started.claim.owner,
      ...input,
    });
    await waits.park(started.claim, {
      kind: waitKindFor(asked.decision.type),
      wakeKey: asked.decision.id,
    });
    return asked;
  };
  return { ...f, shop, blog, admission, waits, inbox, running, askAndWait };
}

describe('decision inbox', () => {
  test('the same question from tasks of one project is one item; another project gets its own', async () => {
    const { shop, blog, inbox, running, askAndWait } = await setup();
    const a = await askAndWait(await running(shop.id, 'agent-a'), {
      evidenceRefs: ['artifact://spec/1'],
    });
    const b = await askAndWait(await running(shop.id, 'agent-b'), {
      question: '  which PAYMENT provider   should checkout use? ',
    });
    const c = await askAndWait(await running(blog.id, 'agent-c'));
    expect(a.deduplicated).toBe(false);
    expect(b.deduplicated).toBe(true);
    expect(b.groupId).toBe(a.groupId);
    expect(c.deduplicated).toBe(false);
    expect(c.groupId).not.toBe(a.groupId);

    const listed = await inbox.list();
    expect(listed.map(g => [g.projectId, g.items.length]).sort()).toEqual(
      [
        [shop.id, 1],
        [blog.id, 1],
      ].sort()
    );
    const shopItem = listed.find(g => g.projectId === shop.id)?.items[0];
    expect(shopItem).toMatchObject({
      revision: 1,
      type: 'clarification',
      question: QUESTION.question,
      options: QUESTION.options,
      recommendation: 'stripe',
      consequence: QUESTION.consequence,
    });
    expect(shopItem?.impact.map(m => [m.requestedBy, m.taskStatus, m.evidenceRefs])).toEqual([
      ['agent-a', 'BLOCKED', ['artifact://spec/1']],
      ['agent-b', 'BLOCKED', []],
    ]);
  });

  test('an answer resumes exactly the runs that asked it', async () => {
    const { shop, inbox, running, askAndWait, taskRow } = await setup();
    const one = await running(shop.id, 'agent-a');
    const two = await running(shop.id, 'agent-b');
    const other = await running(shop.id, 'agent-c');
    const asked = await askAndWait(one);
    await askAndWait(two);
    await askAndWait(other, { question: 'Should refunds be partial?', options: [] });
    const result = await inbox.answer(asked.groupId, {
      answer: 'stripe',
      expectedRevision: 1,
      principal: OPERATOR,
    });
    expect(result.answered.length).toBe(2);
    expect(result.resumed.woken.map(w => w.taskId).sort()).toEqual(
      [one.claim.taskId, two.claim.taskId].sort()
    );
    expect((await taskRow(one.claim.taskId))?.status).toBe('READY');
    expect((await taskRow(two.claim.taskId))?.status).toBe('READY');
    expect((await taskRow(other.claim.taskId))?.status).toBe('BLOCKED');
    // The answered group leaves the inbox; the other question stays.
    const left = (await inbox.list()).flatMap(g => g.items.map(i => i.question));
    expect(left).toEqual(['Should refunds be partial?']);
  });

  test('no self-approval, no unauthenticated answer, no answer outside the options', async () => {
    const { shop, inbox, running, askAndWait, taskRow } = await setup();
    const started = await running(shop.id, 'agent-a');
    const asked = await askAndWait(started, { type: 'approval', question: 'Ship the migration?' });
    const answer = (principal: { id: string; authenticated: boolean }, value = 'stripe') =>
      inbox.answer(asked.groupId, { answer: value, expectedRevision: 1, principal });
    await failsWith(answer({ id: 'agent-a', authenticated: true }), 'policy_denied');
    await failsWith(answer({ id: 'operator@example.test', authenticated: false }), 'forbidden');
    await failsWith(answer(OPERATOR, 'paypal'), 'validation_failed');
    // Every refusal rolled back: still open, still blocked.
    expect((await inbox.get(asked.groupId))?.impact[0]?.taskStatus).toBe('BLOCKED');
    expect((await inbox.list()).length).toBe(1);
    expect((await taskRow(started.claim.taskId))?.status).toBe('BLOCKED');
    const ok = await answer(OPERATOR);
    expect(ok.resumed.woken.map(w => w.taskId)).toEqual([started.claim.taskId]);
    await failsWith(answer(OPERATOR), 'invalid_transition');
  });

  test('a revision bumps every member; an answer to the old revision is refused', async () => {
    const { db, ws, shop, inbox, running, askAndWait } = await setup();
    const a = await askAndWait(await running(shop.id, 'agent-a'));
    await askAndWait(await running(shop.id, 'agent-b'));
    const revised = await inbox.revise(a.groupId, 1, {
      options: [...QUESTION.options, { id: 'mollie', label: 'Mollie' }],
    });
    expect(revised.revision).toBe(2);
    expect(revised.options.map(o => o.id)).toEqual(['stripe', 'adyen', 'mollie']);
    const versions = await db.query<{ decision_version: number; options: string }>(
      'SELECT decision_version, options FROM owf_decisions WHERE workspace_id = $1 ORDER BY created_at',
      [ws]
    );
    expect(versions.rows.map(r => r.decision_version)).toEqual([2, 2]);
    await failsWith(
      inbox.answer(a.groupId, { answer: 'mollie', expectedRevision: 1, principal: OPERATOR }),
      'version_conflict'
    );
    await failsWith(inbox.revise(a.groupId, 1, { question: 'x?' }), 'version_conflict');
    const done = await inbox.answer(a.groupId, {
      answer: 'mollie',
      expectedRevision: 2,
      principal: OPERATOR,
    });
    expect(done.answered.length).toBe(2);
  });

  test('a later ask of an answered question opens a new item; another workspace sees nothing', async () => {
    const { db, clock, shop, inbox, running, askAndWait } = await setup();
    const first = await askAndWait(await running(shop.id, 'agent-a'));
    await inbox.answer(first.groupId, {
      answer: 'adyen',
      expectedRevision: 1,
      principal: OPERATOR,
    });
    const again = await askAndWait(await running(shop.id, 'agent-b'));
    expect(again.groupId).not.toBe(first.groupId);
    expect(again.deduplicated).toBe(false);

    const otherWs = newId();
    await createWorkspace(db, {
      schemaVersion: 1,
      id: otherWs,
      name: 'other',
      integrationConfigRefs: [],
      policies: {},
      createdAt: '2026-12-31T00:00:00.000Z',
    });
    const foreign = decisionInbox(db, otherWs, { clock });
    expect(await foreign.list()).toEqual([]);
    await failsWith(
      foreign.answer(again.groupId, { answer: 'stripe', expectedRevision: 1, principal: OPERATOR }),
      'not_found'
    );
    expect(await foreign.get(again.groupId)).toBeUndefined();
  });
});
