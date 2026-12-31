import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalKnowledgeProvider } from '@archon/factory-adapters';
import type { RefinementQuestion } from '@archon/factory-contracts';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  approvedAnswers,
  buildContextSnapshot,
  decisionInbox,
  installRoleDefaults,
  poRefinement,
  roleRegistry,
} from './index';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

const dirs: string[] = [];
afterEach(async () => {
  await cleanupFixtures();
  for (const d of dirs.splice(0)) await removeTempTree(d);
});

const OWNER = { id: 'owner@example.test', authenticated: true };
const DAY = 24 * 60 * 60 * 1000;

const PROVIDER: RefinementQuestion = {
  type: 'choice',
  criterion: 'scope',
  question: 'Which payment provider do retries go through?',
  options: [
    { id: 'stripe', label: 'Stripe' },
    { id: 'adyen', label: 'Adyen' },
  ],
  recommendation: 'Stripe: checkout already uses it.',
  impact: 'Adyen needs a new client.',
};

async function setup() {
  const f = await factoryFixture('answers');
  const web = await f.project('web');
  const registry = roleRegistry(f.db, f.ws, { clock: f.clock });
  await installRoleDefaults(registry, ['engineering']);
  const po = await registry.resolve('po');
  const refinement = poRefinement(f.db, f.ws, { clock: f.clock });
  const inbox = decisionInbox(f.db, f.ws, { clock: f.clock });
  const answers = approvedAnswers(f.db, f.ws, { clock: f.clock });
  /** A task of `web` asking these questions in a refinement round. */
  const ask = async (questions: RefinementQuestion[]) => {
    const taskId = await f.task(web.id, { status: 'REFINING' });
    const { stored } = await buildContextSnapshot(
      f.db,
      {
        workspaceId: f.ws,
        projectId: web.id,
        taskId,
        role: po,
        policy: { version: 'policy-1', rules: ['Never invent an answer.'] },
        tokenBudget: 4000,
      },
      { clock: f.clock }
    );
    const { runId } = await refinement.start(taskId, {
      role: po,
      contextSnapshotId: stored.snapshot.id,
    });
    f.advance(1000);
    return refinement.apply(
      runId,
      { schemaVersion: 1, outcome: 'questions', questions, evidence: [] },
      { requestedBy: 'po-1' }
    );
  };
  /** Ask the question and answer it as the owner; returns the answered decision. */
  const answered = async (question: RefinementQuestion, answer: string) => {
    const asked = await ask([question]);
    if (asked.outcome !== 'questions') throw new Error('expected a question');
    const group = asked.asked[0]?.groupId as string;
    await inbox.answer(group, { answer, expectedRevision: 1, principal: OWNER });
    return asked.asked[0]?.decisionId as string;
  };
  const inFuture = (ms: number) => new Date(f.clock().getTime() + ms).toISOString();
  const inboxAnswer = (groupId: string, answer: string) =>
    inbox.answer(groupId, { answer, expectedRevision: 1, principal: OWNER });
  return { ...f, web, refinement, inbox, answers, ask, answered, inFuture, inboxAnswer };
}

describe('approved answers', () => {
  test('a human answer is kept once, versioned, and found only by the exact question', async () => {
    const { web, answers, answered, inFuture } = await setup();
    const decisionId = await answered(PROVIDER, 'stripe');
    const kept = await answers.record(decisionId, { kind: 'fact', principal: OWNER });
    expect(kept).toMatchObject({
      version: 1,
      kind: 'fact',
      answer: 'stripe',
      decisionId,
      approvedBy: OWNER.id,
      state: 'current',
    });
    expect(kept.sha256).toMatch(/^[0-9a-f]{64}$/);
    // The inbox's key: wording up to case and whitespace; options are part of it.
    expect(
      (
        await answers.find(web.id, {
          ...PROVIDER,
          question: ' which PAYMENT provider do retries go through? ',
        })
      )?.id
    ).toBe(kept.id);
    expect(
      await answers.find(web.id, { ...PROVIDER, options: [{ id: 'stripe', label: 'Stripe' }] })
    ).toBeUndefined();
    // Once: the same record again is the same answer; a different one is a conflict.
    expect((await answers.record(decisionId, { kind: 'fact', principal: OWNER })).id).toBe(kept.id);
    await failsWith(
      answers.record(decisionId, {
        kind: 'assumption',
        expiresAt: inFuture(DAY),
        principal: OWNER,
      }),
      'conflict'
    );
  });

  test('an assumption must expire; an expired answer is asked again; a new answer is a new version', async () => {
    const { web, answers, answered, ask, advance, inFuture, inboxAnswer } = await setup();
    const decisionId = await answered(PROVIDER, 'stripe');
    await failsWith(
      answers.record(decisionId, { kind: 'assumption', principal: OWNER }),
      'validation_failed'
    );
    await failsWith(
      answers.record(decisionId, {
        kind: 'assumption',
        expiresAt: inFuture(-DAY),
        principal: OWNER,
      }),
      'validation_failed'
    );
    const v1 = await answers.record(decisionId, {
      kind: 'assumption',
      expiresAt: inFuture(DAY),
      principal: OWNER,
    });
    // While it holds, refinement reuses it, and says it is an assumption.
    const reused = await ask([PROVIDER]);
    expect(reused).toMatchObject({
      outcome: 'answered_from_history',
      reused: [{ answerId: v1.id, kind: 'assumption', version: 1, answer: 'stripe' }],
    });
    advance(2 * DAY);
    expect(await answers.find(web.id, PROVIDER)).toBeUndefined();
    expect((await answers.latest(web.id, v1.dedupKey))?.state).toBe('expired');
    // Expired: asked again, although the old decision is still answered.
    const again = await ask([PROVIDER]);
    expect(again).toMatchObject({ outcome: 'questions', reused: [] });
    if (again.outcome !== 'questions') throw new Error('expected a question');
    await inboxAnswer(again.asked[0]?.groupId as string, 'adyen');
    const v2 = await answers.record(again.asked[0]?.decisionId as string, {
      kind: 'fact',
      principal: OWNER,
    });
    expect(v2).toMatchObject({ version: 2, answer: 'adyen', kind: 'fact', state: 'current' });
    expect((await answers.history(web.id, PROVIDER)).map(a => [a.version, a.state])).toEqual([
      [1, 'superseded'],
      [2, 'current'],
    ]);
    expect((await answers.find(web.id, PROVIDER))?.id).toBe(v2.id);
  });

  test('no self-approval: not the asker, not unauthenticated, not an open question', async () => {
    const { answers, answered, ask } = await setup();
    const decisionId = await answered(PROVIDER, 'stripe');
    await failsWith(
      answers.record(decisionId, { kind: 'fact', principal: { id: 'po-1', authenticated: true } }),
      'policy_denied'
    );
    await failsWith(
      answers.record(decisionId, {
        kind: 'fact',
        principal: { id: OWNER.id, authenticated: false },
      }),
      'forbidden'
    );
    const open = await ask([{ ...PROVIDER, question: 'Do retries cover bank transfers?' }]);
    if (open.outcome !== 'questions') throw new Error('expected a question');
    await failsWith(
      answers.record(open.asked[0]?.decisionId as string, { kind: 'fact', principal: OWNER }),
      'invalid_transition'
    );
  });

  test('a similar question gets suggestions, never an answer', async () => {
    const { web, answers, answered, ask } = await setup();
    const kept = await answers.record(await answered(PROVIDER, 'stripe'), {
      kind: 'fact',
      principal: OWNER,
    });
    const alike = { ...PROVIDER, question: 'Which payment provider handles the retries?' };
    const suggestions = await answers.similar(web.id, alike.question);
    expect(suggestions).toEqual([
      {
        answer: expect.objectContaining({ id: kept.id }),
        score: expect.any(Number),
        suggestion: true,
      },
    ]);
    expect(suggestions[0]?.score as number).toBeGreaterThan(0);
    expect(await answers.find(web.id, alike)).toBeUndefined();
    // Refinement asks the look-alike instead of taking the near answer.
    expect(await ask([alike])).toMatchObject({ outcome: 'questions', reused: [] });
    expect(await answers.similar(web.id, 'deployment windows')).toEqual([]);
  });

  test('an answer becomes a knowledge proposal, not approved knowledge', async () => {
    const { db, ws, web, answers, answered, advance, inFuture, clock } = await setup();
    const root = mkdtempSync(join(tmpdir(), 'owf-answers-knowledge-'));
    dirs.push(root);
    const knowledge = new LocalKnowledgeProvider(root, {
      workspaceId: ws,
      projects: [{ id: web.id, name: 'web' }],
      clock,
    });
    const kept = await answers.record(await answered(PROVIDER, 'stripe'), {
      kind: 'assumption',
      expiresAt: inFuture(DAY),
      principal: OWNER,
    });
    const ref = await answers.propose(kept.id, knowledge, { author: 'po-1' });
    expect(await answers.propose(kept.id, knowledge, { author: 'po-1' })).toEqual(ref);
    expect((await answers.find(web.id, PROVIDER))?.knowledgeRef).toBe(
      `${ref.source}:${ref.externalId}`
    );
    const scope = { workspaceId: ws, projectId: web.id };
    expect(
      await knowledge.search(scope, 'payment provider retries', { approvedOnly: true })
    ).toEqual([]);
    const proposed = await knowledge.get(scope, ref.externalId);
    expect(proposed.status).toBe('proposed');
    expect(proposed.body).toContain('Answer: stripe');
    expect(proposed.body).toContain('Kind: assumption, to be revisited by');
    // Expired answers are not proposed; a stored answer edited in storage is detected.
    advance(2 * DAY);
    await failsWith(answers.propose(kept.id, knowledge, { author: 'po-1' }), 'invalid_transition');
    await db.query(`UPDATE owf_approved_answers SET answer = 'adyen' WHERE workspace_id = $1`, [
      ws,
    ]);
    await failsWith(answers.history(web.id, PROVIDER), 'internal');
  });
});
