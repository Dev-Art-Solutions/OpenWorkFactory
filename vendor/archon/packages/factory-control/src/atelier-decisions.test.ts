import { afterEach, describe, expect, test } from 'bun:test';
import {
  AtelierMcpClient,
  AtelierTaskSource,
  FAKE_ATELIER_STATUSES,
  type FakeAtelier,
  type FakeAtelierTask,
  atelierQuestionId,
  connectAtelier,
  decisionKey,
  fakeAtelierId,
  fakeAtelierWorld,
  startFakeAtelier,
  syncAtelierDecisions,
} from '@archon/factory-adapters';
import { newId } from '@archon/factory-contracts';
import { taskRepository, transitionTask } from '@archon/factory-store';
import { type Admission, decisionInbox, runAdmission, waitKindFor, waitService } from './index';
import { cleanupFixtures, factoryFixture } from './test-utils';

/**
 * Atelier questions and answers end to end (P05-05a): OWF's decision inbox with
 * real grouping, parking and waking, bridged to a fake Atelier MCP server.
 */

let fake: FakeAtelier | undefined;
afterEach(async () => {
  await fake?.stop();
  fake = undefined;
  await cleanupFixtures();
});

const TOKEN = 'atp_decisions_secret_0123456789';
const ORG = fakeAtelierId(0xa0);
const AGENT = fakeAtelierId(0xb0);
const ALICE = fakeAtelierId(0xc1);
const MALLORY = fakeAtelierId(0xc2);
const P1 = fakeAtelierId(0x100);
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

function atelierTask(n: number): FakeAtelierTask {
  const stamp = new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString();
  return {
    _id: fakeAtelierId(n),
    orgId: ORG,
    projectId: P1,
    title: `Task ${n}`,
    status: 'todo',
    createdAt: stamp,
    updatedAt: stamp,
  };
}

async function setup() {
  const f = await factoryFixture('atelier-decisions');
  const project = await f.project('web');
  const world = fakeAtelierWorld(
    [{ _id: P1, name: 'Web', orgId: ORG, taskStatuses: FAKE_ATELIER_STATUSES }],
    [atelierTask(1), atelierTask(2), atelierTask(3)],
    [],
    AGENT
  );
  fake = startFakeAtelier({
    token: TOKEN,
    identity: {
      userId: AGENT,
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
    workspaceId: f.ws,
    projects: [
      {
        projectId: project.id,
        atelierProjectId: P1,
        workflowProfile: 'engineering',
        privacyPolicy: 'local_only',
      },
    ],
    answerers: { [ALICE]: 'alice@example.test' },
  });

  const admission = runAdmission(f.db, f.ws, { clock: f.clock });
  const waits = waitService(f.db, f.ws, { clock: f.clock });
  const inbox = decisionInbox(f.db, f.ws, { clock: f.clock });
  const repo = taskRepository(f.db, f.ws);

  /** OWF's copy of Atelier task n, started and EXECUTING under `owner`. */
  const running = async (n: number, owner: string): Promise<Admission> => {
    const stamp = f.clock().toISOString();
    const created = await repo.create({
      schemaVersion: 1,
      id: newId(),
      workspaceId: f.ws,
      projectId: project.id,
      sourceType: 'atelier',
      externalId: fakeAtelierId(n),
      externalVersion: stamp,
      title: `Task ${n}`,
      description: '',
      type: 'feature',
      priority: 'p2',
      risk: 'low',
      acceptanceCriteria: [],
      dependencies: [],
      status: 'READY',
      generation: 0,
      createdAt: stamp,
      updatedAt: stamp,
    });
    // what intake records for a new task
    await f.db.query(
      `INSERT INTO owf_task_workflows (workspace_id, task_id, profile, workflow, workflow_version, mapped_at)
       VALUES ($1, $2, 'engineering', 'build', '1', $3)`,
      [f.ws, created.task.id, stamp]
    );
    const started = await admission.start({
      taskId: created.task.id,
      owner,
      expectedVersion: created.version,
      leaseMs: 3_600_000,
      contextSnapshotId: newId(),
    });
    await transitionTask(
      f.db,
      f.ws,
      {
        taskId: created.task.id,
        expectedVersion: started.claim.taskVersion,
        to: 'EXECUTING',
        claim: started.claim,
      },
      { clock: f.clock }
    );
    return started;
  };
  const askAndWait = async (started: Admission, question = QUESTION) => {
    f.advance(1000);
    const asked = await inbox.ask({
      ...question,
      taskId: started.claim.taskId,
      requestedBy: started.claim.owner,
    });
    await waits.park(started.claim, {
      kind: waitKindFor(asked.decision.type),
      wakeKey: asked.decision.id,
    });
    return asked;
  };
  const resolveTask = async (taskId: string) => {
    const found = await repo.get(taskId);
    return found
      ? { sourceType: found.task.sourceType, externalId: found.task.externalId }
      : undefined;
  };
  const sync = () => syncAtelierDecisions(source, inbox, resolveTask, { workspaceId: f.ws });
  return { ...f, world, source, inbox, running, askAndWait, sync };
}

describe('Atelier questions and answers end to end', () => {
  test('a grouped question is asked on each Atelier task once; one answer resumes every run that asked', async () => {
    const { world, running, askAndWait, sync, taskRow } = await setup();
    const one = await running(1, 'agent-a');
    const two = await running(2, 'agent-b');
    const other = await running(3, 'agent-c');
    const asked = await askAndWait(one);
    await askAndWait(two); // same question, same project: the same group
    await askAndWait(other, { ...QUESTION, question: 'Should refunds be partial?', options: [] });

    const first = await sync();
    expect(first.published.map(p => p.groupId).filter(g => g === asked.groupId)).toHaveLength(2);
    expect(first.published).toHaveLength(3);
    expect(world.comments).toHaveLength(3);

    const again = await sync(); // dedup: nothing new is posted, nothing answered
    expect(again).toEqual({ published: [], answered: [], refused: [] });
    expect(world.comments).toHaveLength(3);

    world.comment(fakeAtelierId(2), ALICE, '/owf Stripe');
    const answered = await sync();
    expect(answered.answered).toEqual([
      { groupId: asked.groupId, revision: 1, answer: 'stripe', principal: 'alice@example.test' },
    ]);
    // resume: both runs of the group are READY again; the other question still waits
    expect((await taskRow(one.claim.taskId))?.status).toBe('READY');
    expect((await taskRow(two.claim.taskId))?.status).toBe('READY');
    expect((await taskRow(other.claim.taskId))?.status).toBe('BLOCKED');

    // the answer is applied once: the group left the inbox
    expect(await sync()).toEqual({ published: [], answered: [], refused: [] });
  });

  test('an answer from someone who is not an answerer settles nothing', async () => {
    const { world, source, running, askAndWait, sync, taskRow } = await setup();
    const one = await running(1, 'agent-a');
    await askAndWait(one);
    await sync();
    world.comment(fakeAtelierId(1), MALLORY, '/owf adyen');
    expect((await sync()).answered).toEqual([]);
    expect(source.ignoredAnswers.get(fakeAtelierId(1))).toEqual([
      { commentId: expect.any(String), reason: 'not an answerer' },
    ]);
    expect((await taskRow(one.claim.taskId))?.status).toBe('BLOCKED');
  });

  test('a revised group is asked anew; an answer to the old revision is not applied', async () => {
    const { world, inbox, running, askAndWait, sync, taskRow, ws } = await setup();
    const one = await running(1, 'agent-a');
    const asked = await askAndWait(one);
    await sync();
    await inbox.revise(asked.groupId, 1, { question: 'Which provider, given SEPA is required?' });
    const second = await sync();
    expect(second.published).toEqual([
      { groupId: asked.groupId, revision: 2, externalId: expect.any(String) },
    ]);
    // Alice answers the first comment explicitly, then the current one
    const old = atelierQuestionId(ws, decisionKey(asked.groupId, 1), fakeAtelierId(1));
    world.comment(fakeAtelierId(1), ALICE, `/owf #${old.slice(0, 8)} adyen`);
    expect((await sync()).answered).toEqual([]);
    expect((await taskRow(one.claim.taskId))?.status).toBe('BLOCKED');
    world.comment(fakeAtelierId(1), ALICE, '/owf stripe');
    expect((await sync()).answered).toEqual([
      { groupId: asked.groupId, revision: 2, answer: 'stripe', principal: 'alice@example.test' },
    ]);
    expect((await taskRow(one.claim.taskId))?.status).toBe('READY');
  });

  test('an answerer who is also the asker is refused by the inbox', async () => {
    const { world, running, askAndWait, sync, taskRow } = await setup();
    const one = await running(1, 'alice@example.test'); // the run's worker shares Alice's principal
    await askAndWait(one);
    await sync();
    world.comment(fakeAtelierId(1), ALICE, '/owf stripe');
    const report = await sync();
    expect(report.answered).toEqual([]);
    expect(report.refused.map(r => r.code)).toEqual(['policy_denied']);
    expect((await taskRow(one.claim.taskId))?.status).toBe('BLOCKED');
  });
});
