import { expect } from 'bun:test';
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
  transitionTask,
} from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { finalEvidenceGate, finalEvidencePolicyHash } from '../index';
import { type SourceActor, sandboxForge } from './sandbox-forge';
import { cleanupFixtures, factoryFixture } from '../test-utils';

/** Test-only: the P08 factory (real delivery, feedback, merge queue, evidence) over a sandbox forge, shared by the phase gates. */

export const roots: string[] = [];
/** Call from `afterEach`. */
export async function cleanupForgeFactories(): Promise<void> {
  for (const root of roots.splice(0)) await removeTempTree(root);
  await cleanupFixtures();
}

export const V = '0.21.2';
export const FACTORY_EXECUTOR = { name: 'owf-factory', version: V };
export const FINAL_POLICY = finalEvidencePolicySchema.parse({
  id: 'web-final',
  version: 1,
  trustedExecutors: [`${FACTORY_EXECUTOR.name}@${V}`],
  required: ['G2:build', 'G3:review', 'G4:qa'].map(gateId => ({ gateId })),
});
export const user = (
  id: string,
  login: string,
  type: SourceActor['type'] = 'user'
): SourceActor => ({
  host: 'github.com',
  id,
  login,
  type,
});
export const OWNER = user('1001', 'owner');
export const MATE = user('1002', 'mate');
export const FACTORY = user('9000', 'owf-factory');
export const REPO = { host: 'github.com', path: 'acme/web' };
export const ENV = {
  OWF_GH_READ: 'read-token',
  OWF_GH_PUSH: 'push-token',
  OWF_GH_COMMENT: 'comment-token',
  OWF_GH_MERGE: 'merge-token',
};
export const FORGE_POLICY = {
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
export const REVIEW_POLICY = {
  id: 'acme-review',
  version: 1,
  approvers: [{ host: 'github.com', id: OWNER.id }],
  reviewers: [{ host: 'github.com', id: MATE.id }],
  factoryAccounts: [{ host: 'github.com', id: FACTORY.id }],
};
export const MERGE_POLICY = { id: 'acme-merge', version: 1 };
export const HOOK_SECRET = 'p08-gate-hook-secret';
export const releaser = {
  roleId: 'release_manager',
  runId: 'run-release',
  sessionId: 'sess-release',
};
export const discussion = { roleId: 'discussion', runId: 'run-discussion' };

/** The factory over one fixture and one sandbox repository. */
export async function factory() {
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

export const sign = (body: string) =>
  `sha256=${createHmac('sha256', HOOK_SECRET).update(body).digest('hex')}`;
export const hook = (body: string, id = newId()) => ({
  headers: {
    'X-GitHub-Delivery': id,
    'X-GitHub-Event': 'pull_request',
    'X-Hub-Signature-256': sign(body),
  },
  body,
});
export const prEvent = (action: string, head: string, updatedAt: string) =>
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
