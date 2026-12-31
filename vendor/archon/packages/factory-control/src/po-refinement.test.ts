import { afterEach, describe, expect, test } from 'bun:test';
import { type RefinementQuestion, type RefinementSpec, newId } from '@archon/factory-contracts';
import {
  buildContextSnapshot,
  decisionInbox,
  installRoleDefaults,
  poRefinement,
  roleRegistry,
} from './index';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

afterEach(cleanupFixtures);

const OWNER = { id: 'owner@example.test', authenticated: true };
const PO = 'po-instance-1';

const SPEC: RefinementSpec = {
  goal: 'Failed card payments are retried so customers are not charged twice.',
  expectedBehavior: 'A failed payment is retried three times with backoff, idempotent by order id.',
  acceptanceCriteria: ['a failed payment is retried three times', 'no order is charged twice'],
  scope: { repositories: ['web'], inScope: ['payment retry worker'], outOfScope: ['refunds'] },
  dependencies: [],
  risk: 'medium',
  modelTier: 'medium',
  testImpact:
    'New unit tests for the retry worker; the payments integration test gains a retry case.',
  decisionRefs: [],
};

const PROVIDER: RefinementQuestion = {
  type: 'choice',
  criterion: 'scope',
  question: 'Which payment provider do retries go through?',
  options: [
    { id: 'stripe', label: 'Stripe' },
    { id: 'adyen', label: 'Adyen' },
  ],
  recommendation: 'Stripe: the current checkout already uses it.',
  impact: 'Adyen would need a new client and credentials.',
};

const ready = (spec: Partial<RefinementSpec> = {}, evidence: string[] = []) => ({
  schemaVersion: 1,
  outcome: 'ready',
  spec: { ...SPEC, ...spec },
  evidence,
});
const questions = (qs: RefinementQuestion[]) => ({
  schemaVersion: 1,
  outcome: 'questions',
  questions: qs,
  evidence: ['knowledge:K-PAY@2'],
});

async function setup() {
  const f = await factoryFixture('refinement');
  const web = await f.project('web');
  const shop = await f.project('shop');
  const registry = roleRegistry(f.db, f.ws, { clock: f.clock });
  await installRoleDefaults(registry, ['engineering']);
  const po = await registry.resolve('po');
  const refinement = poRefinement(f.db, f.ws, { clock: f.clock });
  const inbox = decisionInbox(f.db, f.ws, { clock: f.clock });
  /** A REFINING task with a PO context snapshot and an open refinement run. */
  const refining = async (projectId = web.id) => {
    const taskId = await f.task(projectId, { status: 'REFINING' });
    const { stored } = await buildContextSnapshot(
      f.db,
      {
        workspaceId: f.ws,
        projectId,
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
    return { taskId, runId, snapshotId: stored.snapshot.id };
  };
  const status = async (taskId: string) => (await f.taskRow(taskId))?.status;
  const runStatus = async (runId: string) =>
    (
      await f.db.query<{ status: string }>(
        'SELECT status FROM owf_task_runs WHERE workspace_id = $1 AND id = $2',
        [f.ws, runId]
      )
    ).rows[0]?.status;
  return { ...f, web, shop, registry, po, refinement, inbox, refining, status, runStatus };
}

describe('PO refinement', () => {
  test('a clear ticket is ready with no questions; the result is stored once with its evidence', async () => {
    const { refinement, refining, status, runStatus } = await setup();
    const { taskId, runId, snapshotId } = await refining();
    const outcome = await refinement.apply(runId, ready({}, ['knowledge:K-PAY@2']), {
      requestedBy: PO,
    });
    expect(outcome).toMatchObject({ outcome: 'ready', spec: SPEC });
    expect(await status(taskId)).toBe('READY');
    expect(await runStatus(runId)).toBe('succeeded');
    const latest = await refinement.latest(taskId);
    expect(latest).toMatchObject({ runId, contextSnapshotId: snapshotId });
    expect(latest?.result).toEqual(ready({}, ['knowledge:K-PAY@2']) as never);
    expect(latest?.sha256).toMatch(/^[0-9a-f]{64}$/);
    // Applied once: the run is closed, and a READY task is not refined again.
    await failsWith(refinement.apply(runId, ready(), { requestedBy: PO }), 'invalid_transition');
  });

  test('missing acceptance is not ready, whatever the PO says; asking for it is', async () => {
    const { db, ws, inbox, refinement, refining, status, runStatus } = await setup();
    const { taskId, runId } = await refining();
    const refused = await failsWith(
      refinement.apply(runId, ready({ acceptanceCriteria: [] }), { requestedBy: PO }),
      'validation_failed'
    );
    expect(refused.details).toEqual({ missing: ['acceptance'] });
    const many = await failsWith(
      refinement.apply(runId, ready({ acceptanceCriteria: [], goal: '', testImpact: '' }), {
        requestedBy: PO,
      }),
      'validation_failed'
    );
    expect(many.details).toEqual({ missing: ['goal', 'acceptance', 'test_impact'] });
    // Nothing changed: still refining, nothing stored.
    expect(await status(taskId)).toBe('REFINING');
    expect(await refinement.latest(taskId)).toBeUndefined();
    const asked = await refinement.apply(
      runId,
      questions([
        {
          type: 'clarification',
          criterion: 'acceptance',
          question: 'How many retries are acceptable before the order fails?',
          options: [],
          recommendation: 'Three, as the payments notes describe.',
          impact: 'More retries delay the failure notice to the customer.',
        },
      ]),
      { requestedBy: PO }
    );
    expect(asked).toMatchObject({ outcome: 'questions', reused: [] });
    expect(await status(taskId)).toBe('WAITING_CLARIFICATION');
    expect(await runStatus(runId)).toBe('paused');
    const [group] = (await inbox.list())[0]?.items ?? [];
    expect(group?.question).toBe('How many retries are acceptable before the order fails?');
    expect(group?.recommendation).toBe('Three, as the payments notes describe.');
    expect(group?.consequence).toBe('More retries delay the failure notice to the customer.');
    const decision = (
      await db.query<{ context_snapshot_id: string; evidence_refs: string }>(
        'SELECT context_snapshot_id, evidence_refs FROM owf_decisions WHERE workspace_id = $1 AND task_id = $2',
        [ws, taskId]
      )
    ).rows[0];
    expect(decision?.context_snapshot_id).toBeTruthy();
    expect(JSON.parse(decision?.evidence_refs as string)).toContain('knowledge:K-PAY@2');
  });

  test('the factory checks a ready spec: risk floor, model tier, dependencies, cited decisions', async () => {
    const { db, ws, shop, web, refinement, refining, status } = await setup();
    const { taskId, runId } = await refining();
    await db.query(`UPDATE owf_tasks SET risk = 'high' WHERE workspace_id = $1 AND id = $2`, [
      ws,
      taskId,
    ]);
    const apply = (spec: Partial<RefinementSpec>) =>
      refinement.apply(runId, ready({ risk: 'high', modelTier: 'large', ...spec }), {
        requestedBy: PO,
      });
    await failsWith(apply({ risk: 'low', modelTier: 'medium' }), 'validation_failed'); // below the task
    await failsWith(apply({ risk: 'critical', modelTier: 'medium' }), 'validation_failed'); // tier floor
    await failsWith(apply({ modelTier: 'small' }), 'validation_failed');
    const elsewhere = (await refining(shop.id)).taskId;
    await failsWith(apply({ dependencies: [elsewhere] }), 'cross_scope_reference');
    await failsWith(apply({ dependencies: [taskId] }), 'cross_scope_reference');
    // A decision nobody answered, or one that does not exist, is not something to rely on.
    const other = await refining(web.id);
    const open = await refinement.apply(other.runId, questions([PROVIDER]), { requestedBy: PO });
    if (open.outcome !== 'questions') throw new Error('expected questions');
    await failsWith(
      apply({ decisionRefs: [open.asked[0]?.decisionId as string] }),
      'validation_failed'
    );
    await failsWith(apply({ decisionRefs: [newId()] }), 'validation_failed');
    expect(await status(taskId)).toBe('REFINING');
    const sibling = (await refining(web.id)).taskId;
    expect(await apply({ dependencies: [sibling] })).toMatchObject({ outcome: 'ready' });
  });

  test('dedup: a question asked twice is asked once, and joins the same open question of another task', async () => {
    const { inbox, refinement, refining } = await setup();
    const a = await refining();
    const b = await refining();
    const first = await refinement.apply(
      a.runId,
      questions([
        PROVIDER,
        { ...PROVIDER, question: '  which payment PROVIDER do retries go through? ' },
      ]),
      { requestedBy: PO }
    );
    expect(first).toMatchObject({ outcome: 'questions' });
    if (first.outcome !== 'questions') throw new Error('expected questions');
    expect(first.asked).toHaveLength(1);
    const second = await refinement.apply(b.runId, questions([PROVIDER]), { requestedBy: 'po-2' });
    if (second.outcome !== 'questions') throw new Error('expected questions');
    expect(second.asked[0]).toMatchObject({ groupId: first.asked[0]?.groupId, deduplicated: true });
    const groups = (await inbox.list())[0]?.items ?? [];
    expect(groups).toHaveLength(1);
    expect(groups[0]?.impact.map(m => m.taskId).sort()).toEqual([a.taskId, b.taskId].sort());
  });

  test('an approved answer is reused instead of asked again, only in its own project', async () => {
    const { shop, inbox, refinement, refining, status, runStatus } = await setup();
    const a = await refining();
    const first = await refinement.apply(a.runId, questions([PROVIDER]), { requestedBy: PO });
    if (first.outcome !== 'questions') throw new Error('expected questions');
    // Not answered yet: nothing resumes.
    expect(await refinement.resumeAnswered()).toEqual([]);
    const group = first.asked[0]?.groupId as string;
    await inbox.answer(group, { answer: 'stripe', expectedRevision: 1, principal: OWNER });
    expect(await refinement.resumeAnswered()).toEqual([a.taskId]);
    expect(await status(a.taskId)).toBe('NEEDS_REFINEMENT');
    expect(await runStatus(a.runId)).toBe('succeeded');
    expect(await refinement.resumeAnswered()).toEqual([]); // once

    // The same question with a new one: the answer is reused, only the new one is asked.
    const c = await refining();
    const scope: RefinementQuestion = {
      ...PROVIDER,
      question: 'Do retries also cover bank transfers?',
      options: [
        { id: 'yes', label: 'Yes' },
        { id: 'no', label: 'No' },
      ],
    };
    const mixed = await refinement.apply(c.runId, questions([PROVIDER, scope]), {
      requestedBy: PO,
    });
    if (mixed.outcome !== 'questions') throw new Error('expected questions');
    expect(mixed.reused).toEqual([
      {
        question: PROVIDER.question,
        criterion: 'scope',
        decisionId: expect.any(String),
        answer: 'stripe',
        resolvedBy: OWNER.id,
      },
    ]);
    expect(mixed.asked).toHaveLength(1);
    expect((await inbox.get(mixed.asked[0]?.groupId as string))?.question).toBe(scope.question);

    // Only answered questions: nothing asked, the round goes on and can finish with the answer.
    const d = await refining();
    const known = await refinement.apply(d.runId, questions([PROVIDER]), { requestedBy: PO });
    expect(known).toMatchObject({ outcome: 'answered_from_history' });
    if (known.outcome !== 'answered_from_history') throw new Error('expected reuse');
    expect(await status(d.taskId)).toBe('REFINING');
    expect(await runStatus(d.runId)).toBe('running');
    const done = await refinement.apply(
      d.runId,
      ready({ decisionRefs: [known.reused[0]?.decisionId as string] }),
      { requestedBy: PO }
    );
    expect(done.outcome).toBe('ready');

    // Another project's answer is not this project's: asked there, not reused.
    const s = await refining(shop.id);
    const there = await refinement.apply(s.runId, questions([PROVIDER]), { requestedBy: PO });
    expect(there).toMatchObject({ outcome: 'questions', reused: [] });
  });

  test('no forced question count; blocked has a reason; only a refining role and its own snapshot', async () => {
    const { registry, refinement, refining, status } = await setup();
    const one = await refining();
    // An empty question list is neither ready nor a question: refused.
    await failsWith(
      refinement.apply(one.runId, questions([]), { requestedBy: PO }),
      'validation_failed'
    );
    // One question is enough; there is no minimum beyond that and no fixed number.
    expect(
      await refinement.apply(one.runId, questions([PROVIDER]), { requestedBy: PO })
    ).toMatchObject({ outcome: 'questions' });
    const two = await refining();
    expect(
      await refinement.apply(
        two.runId,
        {
          schemaVersion: 1,
          outcome: 'blocked',
          reason: 'conflicting_decisions',
          detail: 'Two approved decisions name different payment providers.',
          evidence: [],
        },
        { requestedBy: PO }
      )
    ).toMatchObject({ outcome: 'blocked', reason: 'conflicting_decisions' });
    expect(await status(two.taskId)).toBe('BLOCKED');
    // A free-form claim is not a result.
    const three = await refining();
    await failsWith(
      refinement.apply(three.runId, { outcome: 'ready', note: 'looks fine' }, { requestedBy: PO }),
      'validation_failed'
    );
    // A developer cannot refine, and a snapshot of another task does not count.
    const developer = await registry.resolve('developer');
    await failsWith(
      refinement.start(three.taskId, { role: developer, contextSnapshotId: three.snapshotId }),
      'policy_denied'
    );
    const po = await registry.resolve('po');
    await failsWith(
      refinement.start(three.taskId, { role: po, contextSnapshotId: one.snapshotId }),
      'cross_scope_reference'
    );
    // One refinement run at a time.
    await failsWith(
      refinement.start(three.taskId, { role: po, contextSnapshotId: three.snapshotId }),
      'conflict'
    );
  });

  test('a stored result edited in storage is detected', async () => {
    const { db, ws, refinement, refining } = await setup();
    const { taskId, runId } = await refining();
    await refinement.apply(runId, ready(), { requestedBy: PO });
    await db.query(
      `UPDATE owf_refinements SET result = REPLACE(result, 'three times', 'once') WHERE workspace_id = $1`,
      [ws]
    );
    await failsWith(refinement.latest(taskId), 'internal');
  });
});
