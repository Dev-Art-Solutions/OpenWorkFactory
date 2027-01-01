import { afterEach, describe, expect, test } from 'bun:test';
import { newId } from '@archon/factory-contracts';
import { transitionTask } from '@archon/factory-store';
import {
  type Admission,
  type AskInput,
  type AssistantGrant,
  assistantDecisionApi,
  decisionInbox,
  runAdmission,
  waitKindFor,
  waitService,
} from './index';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

afterEach(cleanupFixtures);

const CHOICE = {
  type: 'choice' as const,
  question: 'Which payment provider should checkout use?',
  options: [
    { id: 'stripe', label: 'Stripe' },
    { id: 'adyen', label: 'Adyen' },
  ],
  recommendation: 'stripe',
  consequence: 'Checkout tasks stay blocked until answered.',
};
const APPROVAL = {
  type: 'approval' as const,
  question: 'May the release go out on Friday?',
  options: [
    { id: 'yes', label: 'Yes' },
    { id: 'no', label: 'No' },
  ],
  recommendation: 'yes',
  consequence: 'The release waits.',
};
const ALICE = { id: 'alice@example.test', authenticated: true };
const CLAUDE = { clientId: 'assistant-claude', authenticated: true };

async function setup(grants?: (shop: string, blog: string) => AssistantGrant[]) {
  const f = await factoryFixture('assistant');
  const shop = await f.project('shop');
  const blog = await f.project('blog');
  const admission = runAdmission(f.db, f.ws, { clock: f.clock });
  const waits = waitService(f.db, f.ws, { clock: f.clock });
  const inbox = decisionInbox(f.db, f.ws, { clock: f.clock });
  const api = assistantDecisionApi(
    f.db,
    f.ws,
    inbox,
    grants?.(shop.id, blog.id) ?? [
      {
        clientId: CLAUDE.clientId,
        onBehalfOf: ALICE.id,
        projectIds: [shop.id],
        answerTypes: ['choice', 'clarification', 'approval'],
      },
    ],
    { clock: f.clock }
  );
  const version = async (taskId: string) =>
    (await f.db.query<{ version: number }>('SELECT version FROM owf_tasks WHERE id = $1', [taskId]))
      .rows[0]?.version ?? 0;
  const askAndWait = async (projectId: string, owner: string, input: Partial<AskInput> = {}) => {
    const taskId = await f.task(projectId);
    const started: Admission = await admission.start({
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
    f.advance(1000);
    const asked = await inbox.ask({ ...CHOICE, taskId, requestedBy: owner, ...input });
    await waits.park(started.claim, {
      kind: waitKindFor(asked.decision.type),
      wakeKey: asked.decision.id,
    });
    return asked;
  };
  return { ...f, shop, blog, inbox, api, askAndWait };
}

describe('external assistant decision API', () => {
  test('an assistant lists only its projects’ questions and answers a choice for its person', async () => {
    const { shop, blog, api, inbox, askAndWait } = await setup();
    const asked = await askAndWait(shop.id, 'agent-a');
    await askAndWait(blog.id, 'agent-b');
    await askAndWait(shop.id, 'agent-c', APPROVAL);

    const listed = await api.listQuestions(CLAUDE);
    expect(listed.map(q => [q.projectId, q.type, q.canAnswer])).toEqual([
      [shop.id, 'choice', true],
      [shop.id, 'approval', false], // human-only, whatever the grant says
    ]);
    expect(listed[0]?.tasks).toHaveLength(1);
    expect(await api.listQuestions(CLAUDE, { projectId: blog.id })).toEqual([]);

    const result = await api.answer(CLAUDE, asked.groupId, {
      answer: 'stripe',
      expectedRevision: 1,
    });
    expect(result.resumed.woken).toHaveLength(1);
    // The choice is settled; only the approval stays open for the assistant.
    expect((await api.listQuestions(CLAUDE)).map(q => q.type)).toEqual(['approval']);
    expect((await inbox.list({ projectId: blog.id })).flatMap(g => g.items)).toHaveLength(1);
  });

  test('approvals can only be proposed; the person confirms with their own session', async () => {
    const { db, shop, api, inbox, askAndWait } = await setup();
    const asked = await askAndWait(shop.id, 'agent-a', APPROVAL);
    await failsWith(
      api.answer(CLAUDE, asked.groupId, { answer: 'yes', expectedRevision: 1 }),
      'policy_denied'
    );
    const proposal = await api.propose(CLAUDE, asked.groupId, {
      answer: 'yes',
      expectedRevision: 1,
      rationale: 'CI is green and the change log is reviewed.',
    });
    expect(proposal).toMatchObject({
      groupId: asked.groupId,
      onBehalfOf: ALICE.id,
      clientId: CLAUDE.clientId,
      answer: 'yes',
    });
    // Proposing twice is one proposal; it answered nothing.
    expect(
      (await api.propose(CLAUDE, asked.groupId, { answer: 'yes', expectedRevision: 1 })).proposalId
    ).toBe(proposal.proposalId);
    expect((await inbox.list()).flatMap(g => g.items).map(i => i.groupId)).toEqual([asked.groupId]);

    // Nobody but Alice, authenticated, can confirm it.
    await failsWith(
      api.confirm({ id: ALICE.id, authenticated: false }, proposal.proposalId),
      'forbidden'
    );
    await failsWith(
      api.confirm({ id: 'mallory@example.test', authenticated: true }, proposal.proposalId),
      'not_found'
    );
    expect((await api.proposalsFor(ALICE)).map(p => p.proposalId)).toEqual([proposal.proposalId]);
    const result = await api.confirm(ALICE, proposal.proposalId);
    expect(result.resumed.woken).toHaveLength(1);
    const answered = await db.query<{ answered_by: string }>(
      'SELECT answered_by FROM owf_decision_groups WHERE id = $1',
      [asked.groupId]
    );
    expect(answered.rows[0]?.answered_by).toBe(ALICE.id);
    expect(await api.proposalsFor(ALICE)).toEqual([]);
  });

  test('a direct answer is recorded as the person via the assistant', async () => {
    const { db, shop, api, askAndWait } = await setup();
    const asked = await askAndWait(shop.id, 'agent-a');
    await api.answer(CLAUDE, asked.groupId, { answer: 'adyen', expectedRevision: 1 });
    const { rows } = await db.query<{ answered_by: string; answer: string }>(
      'SELECT answered_by, answer FROM owf_decision_groups WHERE id = $1',
      [asked.groupId]
    );
    expect(rows[0]).toEqual({
      answered_by: `${ALICE.id} via assistant:${CLAUDE.clientId}`,
      answer: 'adyen',
    });
  });

  test('scope, authentication, revisions, options and self-answers are enforced', async () => {
    const { shop, blog, api, inbox, askAndWait } = await setup((shopId, blogId) => [
      {
        clientId: CLAUDE.clientId,
        onBehalfOf: ALICE.id,
        projectIds: [shopId],
        answerTypes: ['choice'],
      },
      { clientId: 'agent-runner', onBehalfOf: 'bob@example.test', projectIds: [shopId, blogId] },
    ]);
    const shopQ = await askAndWait(shop.id, 'agent-runner');
    const blogQ = await askAndWait(blog.id, 'agent-b');

    // An unauthenticated or unknown client gets nothing.
    await failsWith(api.listQuestions({ ...CLAUDE, authenticated: false }), 'forbidden');
    await failsWith(api.listQuestions({ clientId: 'stranger', authenticated: true }), 'forbidden');
    // Another project's question does not exist for this assistant.
    await failsWith(
      api.answer(CLAUDE, blogQ.groupId, { answer: 'stripe', expectedRevision: 1 }),
      'not_found'
    );
    await failsWith(
      api.propose(CLAUDE, blogQ.groupId, { answer: 'stripe', expectedRevision: 1 }),
      'not_found'
    );
    // Only an option id is an answer.
    await failsWith(
      api.answer(CLAUDE, shopQ.groupId, { answer: 'paypal', expectedRevision: 1 }),
      'validation_failed'
    );
    // A revised question needs a fresh look.
    await inbox.revise(shopQ.groupId, 1, { recommendation: 'adyen' });
    await failsWith(
      api.answer(CLAUDE, shopQ.groupId, { answer: 'stripe', expectedRevision: 1 }),
      'version_conflict'
    );
    // The client that asked cannot answer or propose on its own question.
    await failsWith(
      api.propose({ clientId: 'agent-runner', authenticated: true }, shopQ.groupId, {
        answer: 'stripe',
        expectedRevision: 2,
      }),
      'policy_denied'
    );
    // Without answerTypes a grant can only propose.
    await failsWith(
      api.answer({ clientId: 'agent-runner', authenticated: true }, blogQ.groupId, {
        answer: 'stripe',
        expectedRevision: 1,
      }),
      'policy_denied'
    );
    expect(
      (await api.answer(CLAUDE, shopQ.groupId, { answer: 'stripe', expectedRevision: 2 })).answered
    ).toHaveLength(1);
  });

  test('a proposal for an old revision cannot be confirmed', async () => {
    const { shop, api, inbox, askAndWait } = await setup();
    const asked = await askAndWait(shop.id, 'agent-a', APPROVAL);
    const proposal = await api.propose(CLAUDE, asked.groupId, {
      answer: 'yes',
      expectedRevision: 1,
    });
    await inbox.revise(asked.groupId, 1, { consequence: 'The release waits a week.' });
    expect(await api.proposalsFor(ALICE)).toEqual([]);
    await failsWith(api.confirm(ALICE, proposal.proposalId), 'version_conflict');
  });
});
