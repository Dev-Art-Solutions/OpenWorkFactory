import { afterEach, describe, expect, test } from 'bun:test';
import { LocalTaskSource } from '@archon/factory-adapters';
import {
  type DecompositionChild,
  type DecompositionProposal,
  FactoryError,
  type NewTaskInput,
  type SourceRef,
} from '@archon/factory-contracts';
import { transitionTask } from '@archon/factory-store';
import {
  buildContextSnapshot,
  decisionInbox,
  epicDecomposition,
  installRoleDefaults,
  planDecomposition,
  poRefinement,
  roleRegistry,
} from './index';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

afterEach(cleanupFixtures);

const OWNER = { id: 'owner@example.test', authenticated: true };

const child = (
  key: string,
  dependsOn: string[] = [],
  extra: Partial<DecompositionChild> = {}
): DecompositionChild => ({
  key,
  title: `Checkout: ${key}`,
  description: `The ${key} part of the checkout epic.`,
  type: 'feature',
  priority: 'p2',
  risk: 'medium',
  acceptanceCriteria: [`${key} works end to end`],
  dependsOn,
  repository: 'web',
  inScope: [`${key} deliverable`],
  testImpact: `unit tests for ${key}`,
  ...extra,
});

/** Six children: schema first, api and worker on it, ui on api, docs on api and ui, monitoring alone. */
const SIX: DecompositionProposal = {
  schemaVersion: 1,
  children: [
    child('docs', ['api', 'ui'], { priority: 'p2' }),
    child('ui', ['api'], { priority: 'p2' }),
    child('api', ['schema'], { priority: 'p1' }),
    child('worker', ['schema'], { priority: 'p1' }),
    child('schema', [], { priority: 'p1' }),
    child('monitoring', [], { priority: 'p3' }),
  ],
  scopeChanges: [],
  evidence: ['knowledge:K-CHECKOUT@1'],
};

/** The local source, recording each child's idempotency key and failing where a test says. */
class RecordingSource extends LocalTaskSource {
  readonly keys: string[] = [];
  failOn?: { call: number; when: 'before' | 'after' };
  override async createChildTask(epic: SourceRef, input: NewTaskInput, idem: string) {
    this.keys.push(idem);
    const fail = this.failOn?.call === this.keys.length ? this.failOn : undefined;
    if (fail?.when === 'before')
      throw new FactoryError('source_unavailable', 'the source went away', true);
    const ref = await super.createChildTask(epic, input, idem);
    if (fail?.when === 'after')
      throw new FactoryError('source_unavailable', 'lost the answer after the write', true);
    return ref;
  }
}

async function setup() {
  const f = await factoryFixture('decomposition');
  const web = await f.project('web');
  const registry = roleRegistry(f.db, f.ws, { clock: f.clock });
  await installRoleDefaults(registry, ['engineering']);
  const po = await registry.resolve('po');
  const refinement = poRefinement(f.db, f.ws, { clock: f.clock });
  const decomposition = epicDecomposition(f.db, f.ws, { clock: f.clock });
  const source = new RecordingSource(f.db, f.ws, { clock: f.clock });
  const version = async (taskId: string) =>
    Number(
      (
        await f.db.query<{ version: number }>(
          'SELECT version FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
          [f.ws, taskId]
        )
      ).rows[0]?.version
    );
  /** A refinement run of a REFINING task, with a PO context snapshot. */
  const run = async (taskId: string) => {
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
    f.advance(1000);
    return (await refinement.start(taskId, { role: po, contextSnapshotId: stored.snapshot.id }))
      .runId;
  };
  const epic = async () => {
    const id = await f.task(web.id, { status: 'REFINING' });
    await f.db.query(`UPDATE owf_tasks SET type = 'epic' WHERE workspace_id = $1 AND id = $2`, [
      f.ws,
      id,
    ]);
    return { id, runId: await run(id) };
  };
  const childrenOf = async (epicId: string) =>
    (
      await f.db.query<{ id: string; status: string; title: string }>(
        `SELECT id, status, title FROM owf_tasks WHERE workspace_id = $1 AND parent_epic_id = $2`,
        [f.ws, epicId]
      )
    ).rows;
  return { ...f, web, po, refinement, decomposition, source, version, run, epic, childrenOf };
}

describe('epic decomposition', () => {
  test('six children: created once each, dependencies first, with their DAG, under the epic', async () => {
    const { db, ws, decomposition, source, epic, childrenOf, taskRow } = await setup();
    const { id, runId } = await epic();
    const outcome = await decomposition.decompose(runId, SIX, { source, requestedBy: 'po-1' });
    if (outcome.outcome !== 'created') throw new Error('expected children');
    expect(outcome.created).toBe(6);
    const order = outcome.children.map(c => c.key);
    expect(order).toHaveLength(6);
    for (const [first, then] of [
      ['schema', 'api'],
      ['schema', 'worker'],
      ['api', 'ui'],
      ['ui', 'docs'],
    ])
      expect(order.indexOf(first as string)).toBeLessThan(order.indexOf(then as string));
    // Created in that order, each with the epic + key idempotency key.
    expect(source.keys).toEqual(order.map(key => `${id}:${key}`));
    const tasks = await childrenOf(id);
    expect(tasks).toHaveLength(6);
    expect(tasks.every(t => t.status === 'DISCOVERED')).toBe(true);
    const taskOf = new Map(outcome.children.map(c => [c.key, c.taskId as string]));
    const deps = (
      await db.query<{ task_id: string; depends_on_task_id: string }>(
        'SELECT task_id, depends_on_task_id FROM owf_task_dependencies WHERE workspace_id = $1',
        [ws]
      )
    ).rows
      .map(r => {
        const key = (taskId: string) => [...taskOf].find(([, t]) => t === taskId)?.[0];
        return `${key(r.task_id)}->${key(r.depends_on_task_id)}`;
      })
      .sort();
    expect(deps).toEqual(['api->schema', 'docs->api', 'docs->ui', 'ui->api', 'worker->schema']);
    expect((await taskRow(id))?.status).toBe('BLOCKED');
    expect(await decomposition.children(id)).toHaveLength(6);
    // Done is done: the run is closed and nothing is created twice.
    await failsWith(
      decomposition.decompose(runId, SIX, { source, requestedBy: 'po-1' }),
      'invalid_transition'
    );
    expect(await childrenOf(id)).toHaveLength(6);
  });

  test('a cycle, overlap, bad dependency, priority inversion or missing test impact creates nothing', async () => {
    const { db, ws, decomposition, source, epic, childrenOf } = await setup();
    const { id, runId } = await epic();
    const proposal = (children: DecompositionChild[]): DecompositionProposal => ({
      ...SIX,
      children,
    });
    const reason = async (raw: unknown) => {
      const error = await failsWith(
        decomposition.decompose(runId, raw, { source, requestedBy: 'po-1' }),
        'validation_failed'
      );
      return error.details?.reason ?? 'schema';
    };
    const cycle = proposal([child('a', ['c']), child('b', ['a']), child('c', ['b'])]);
    expect(() => planDecomposition(cycle)).toThrow(FactoryError);
    const cycleError = await failsWith(
      decomposition.decompose(runId, cycle, { source, requestedBy: 'po-1' }),
      'validation_failed'
    );
    expect(cycleError.details).toEqual({ reason: 'cycle', cycle: ['a', 'c', 'b', 'a'] });
    expect(await reason(proposal([child('a'), child('a')]))).toBe('duplicate_key');
    expect(await reason(proposal([child('a', ['a'])]))).toBe('self_dependency');
    expect(await reason(proposal([child('a', ['ghost'])]))).toBe('unknown_dependency');
    expect(
      await reason(proposal([child('a'), child('b', [], { title: '  CHECKOUT:   a ' })]))
    ).toBe('overlap');
    expect(
      await reason(proposal([child('a'), child('b', [], { inScope: ['A deliverable'] })]))
    ).toBe('overlap');
    expect(
      await reason(
        proposal([child('a', [], { priority: 'p3' }), child('b', ['a'], { priority: 'p0' })])
      )
    ).toBe('priority_inversion');
    expect(await reason(proposal([child('a', [], { testImpact: '' })]))).toBe('schema');
    expect(await reason(proposal([child('a', [], { acceptanceCriteria: [] })]))).toBe('schema');
    expect(await reason(proposal([child('a', [], { type: 'epic' as never })]))).toBe('schema');
    expect(await childrenOf(id)).toHaveLength(0);
    expect(source.keys).toEqual([]);
    const records = await db.query('SELECT * FROM owf_decompositions WHERE workspace_id = $1', [
      ws,
    ]);
    expect(records.rows).toHaveLength(0);
  });

  test('retry: a failure part-way creates only the rest, never a duplicate', async () => {
    const { decomposition, source, epic, childrenOf, taskRow } = await setup();
    const { id, runId } = await epic();
    source.failOn = { call: 4, when: 'before' };
    await failsWith(
      decomposition.decompose(runId, SIX, { source, requestedBy: 'po-1' }),
      'source_unavailable'
    );
    expect(await childrenOf(id)).toHaveLength(3);
    expect(await decomposition.children(id)).toHaveLength(3);
    expect((await taskRow(id))?.status).toBe('REFINING');
    // The source wrote child 5 but the answer was lost: the retry gets the same child back.
    source.failOn = { call: 6, when: 'after' }; // the retry's second call: the fifth child
    await failsWith(
      decomposition.decompose(runId, SIX, { source, requestedBy: 'po-1' }),
      'source_unavailable'
    );
    expect(await childrenOf(id)).toHaveLength(5);
    expect(await decomposition.children(id)).toHaveLength(4);
    // A different plan cannot replace the one children already came from.
    await failsWith(
      decomposition.decompose(
        runId,
        { ...SIX, children: SIX.children.slice(1) },
        { source, requestedBy: 'po-1' }
      ),
      'conflict'
    );
    source.failOn = undefined;
    const done = await decomposition.decompose(runId, SIX, { source, requestedBy: 'po-1' });
    if (done.outcome !== 'created') throw new Error('expected children');
    expect(done.created).toBe(2);
    // 4 calls, then 2, then 2: a recorded child is never asked of the source again.
    expect(source.keys).toHaveLength(8);
    expect(await childrenOf(id)).toHaveLength(6);
    expect(new Set((await childrenOf(id)).map(t => t.title)).size).toBe(6);
    expect(done.children.every(c => c.taskId)).toBe(true);
    expect((await taskRow(id))?.status).toBe('BLOCKED');
  });

  test('a scope change waits for a human: approved it proceeds, rejected it creates nothing', async () => {
    const { db, ws, decomposition, refinement, source, epic, run, version, childrenOf, taskRow } =
      await setup();
    const inbox = decisionInbox(db, ws);
    const WIDER: DecompositionProposal = {
      ...SIX,
      scopeChanges: [{ item: 'Saved cards', reason: 'Retries need a stored payment method.' }],
    };
    const again = async (taskId: string) => {
      expect(await refinement.resumeAnswered()).toContain(taskId);
      await transitionTask(db, ws, {
        taskId,
        expectedVersion: await version(taskId),
        to: 'REFINING',
      });
      return run(taskId);
    };

    const approved = await epic();
    const waiting = await decomposition.decompose(approved.runId, WIDER, {
      source,
      requestedBy: 'po-1',
    });
    if (waiting.outcome !== 'awaiting_scope') throw new Error('expected a scope question');
    expect((await taskRow(approved.id))?.status).toBe('WAITING_CLARIFICATION');
    expect(await childrenOf(approved.id)).toHaveLength(0);
    const item = await inbox.get(waiting.groupId);
    expect(item?.type).toBe('scope_change');
    expect(item?.question).toContain('Saved cards');
    expect(item?.options.map(o => o.id)).toEqual(['approve', 'reject']);
    // The PO cannot confirm its own scope change.
    await failsWith(
      inbox.answer(waiting.groupId, {
        answer: 'approve',
        expectedRevision: 1,
        principal: { id: 'po-1', authenticated: true },
      }),
      'policy_denied'
    );
    await inbox.answer(waiting.groupId, {
      answer: 'approve',
      expectedRevision: 1,
      principal: OWNER,
    });
    const next = await again(approved.id);
    // The approval covers this proposal only.
    await failsWith(
      decomposition.decompose(
        next,
        { ...WIDER, evidence: ['something else'] },
        { source, requestedBy: 'po-1', scopeDecisionId: waiting.decisionId }
      ),
      'validation_failed'
    );
    const made = await decomposition.decompose(next, WIDER, {
      source,
      requestedBy: 'po-1',
      scopeDecisionId: waiting.decisionId,
    });
    expect(made.outcome).toBe('created');
    expect(await childrenOf(approved.id)).toHaveLength(6);

    const rejected = await epic();
    const asked = await decomposition.decompose(rejected.runId, WIDER, {
      source,
      requestedBy: 'po-1',
    });
    if (asked.outcome !== 'awaiting_scope') throw new Error('expected a scope question');
    await inbox.answer(asked.groupId, { answer: 'reject', expectedRevision: 1, principal: OWNER });
    const retry = await again(rejected.id);
    await failsWith(
      decomposition.decompose(retry, WIDER, {
        source,
        requestedBy: 'po-1',
        scopeDecisionId: asked.decisionId,
      }),
      'policy_denied'
    );
    expect(await childrenOf(rejected.id)).toHaveLength(0);
    // Within the epic as written, no confirmation is needed.
    expect(
      (await decomposition.decompose(retry, SIX, { source, requestedBy: 'po-1' })).outcome
    ).toBe('created');
  });

  test('only an epic in refinement is decomposed, into its own source', async () => {
    const { decomposition, source, web, task, run, epic } = await setup();
    const story = await task(web.id, { status: 'REFINING' });
    const storyRun = await run(story);
    await failsWith(
      decomposition.decompose(storyRun, SIX, { source, requestedBy: 'po-1' }),
      'validation_failed'
    );
    // Refused by the factory before the source is asked for anything.
    expect(source.keys).toEqual([]);
    const { runId } = await epic();
    const other = Object.assign(Object.create(source), { source: 'github' }) as RecordingSource;
    await failsWith(
      decomposition.decompose(runId, SIX, { source: other, requestedBy: 'po-1' }),
      'cross_scope_reference'
    );
  });
});
