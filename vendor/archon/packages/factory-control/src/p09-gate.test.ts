import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type LocalStagingProvider,
  LocalNotificationAdapter,
  type SmokeRunner,
  type VersionProbe,
  deploymentControl,
  envSecretResolver,
  localStagingDeployment,
  postDeployVerification,
} from '@archon/factory-adapters';
import { type DeploymentProvider, FactoryError } from '@archon/factory-contracts';
import { notificationRepository } from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { cleanupForgeFactories, factory } from './test/forge-factory';
import { failsWith } from './test-utils';

const refusedWith = async (
  promise: Promise<unknown>,
  code: Parameters<typeof failsWith>[1],
  text: string
) => expect((await failsWith(promise, code)).message).toContain(text);

/**
 * P09-GATE: deployment and post-deploy verification end to end. Tasks are delivered,
 * reviewed, approved and merged through the real P08 components over the sandbox forge
 * (a real repository whose main only the forge's merge may change). The artifact is built
 * from the merge commit itself; the staging target is the real local staging provider (a
 * directory on this machine, the only environment anything deploys to); the version probe
 * reads the live release; the health check reads the deployed app. Production is a recording
 * fixture: no real target is reachable, and P09-02 (the Dev Art connector) is blocked.
 */

setDefaultTimeout(300_000);

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTempTree(root);
  await cleanupForgeFactories();
});

const ENV_POLICY = {
  id: 'web-env',
  version: 1,
  mode: 'deploy',
  approvers: ['owner'],
  environments: [
    { name: 'staging', kind: 'staging', provider: 'local-staging' },
    {
      name: 'production',
      kind: 'production',
      provider: 'prod-fixture',
      credential: 'env:OWF_PROD_TOKEN',
    },
  ],
};

/** A production fixture that only records: nothing here can reach a real environment. */
function productionFixture() {
  const calls: string[] = [];
  const make = (): DeploymentProvider => ({
    type: 'prod-fixture',
    async preflight() {
      calls.push('preflight');
      return { ok: true, checks: [{ name: 'fixture', ok: true }] };
    },
    async deploy() {
      calls.push('deploy');
      return { operationId: 'prod-op-1' };
    },
    async getStatus() {
      return 'pending';
    },
    async rollback() {
      calls.push('rollback');
      throw new FactoryError('policy_denied', 'the fixture never rolls back');
    },
  });
  return { calls, make };
}

async function gate() {
  const t = await factory();
  const root = mkdtempSync(join(tmpdir(), 'owf-p09-gate-'));
  roots.push(root);
  const byDigest = new Map<string, string>();
  /** The release artifact of a commit: every file of its tree, as the forge's repository has it. */
  const build = (commit: string) => {
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', t.forge.origin, ...args], { encoding: 'utf8' });
    const files: Record<string, string> = {};
    for (const path of git('ls-tree', '-r', '--name-only', commit).split('\n').filter(Boolean))
      files[path] = git('show', `${commit}:${path}`);
    const path = join(root, `release-${commit.slice(0, 12)}.json`);
    writeFileSync(path, JSON.stringify({ commit, files }));
    const digest = `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
    byDigest.set(digest, path);
    return digest;
  };
  let lose = false;
  const staging: LocalStagingProvider = localStagingDeployment({
    root: join(root, 'staging'),
    environments: ['staging'],
    artifact: d => byDigest.get(d),
    clock: t.f.clock,
  });
  const production = productionFixture();
  const control = deploymentControl(t.f.db, t.f.ws, {
    policy: ENV_POLICY,
    providers: {
      // The answer to the first deployment is lost once, after the provider started it.
      'local-staging': () => ({
        ...staging,
        async deploy(input, idem) {
          const answer = await staging.deploy(input, idem);
          if (lose) {
            lose = false;
            throw new FactoryError('retryable', 'the deployment answer was lost', true);
          }
          return answer;
        },
      }),
      'prod-fixture': production.make,
    },
    secrets: envSecretResolver({ OWF_PROD_TOKEN: 'prod-fixture-token' }),
    clock: t.f.clock,
  });
  /** The live release, read from the environment: its commit, and its file's digest. */
  const live = (environment: string) => {
    const current = staging.current(environment);
    if (!current) return undefined;
    const text = readFileSync(current.path, 'utf8');
    return {
      release: JSON.parse(text) as { commit: string; files: Record<string, string> },
      digest: `sha256:${createHash('sha256').update(text).digest('hex')}`,
    };
  };
  const probe: VersionProbe = {
    async running(environment) {
      const now = live(environment);
      return now && { commit: now.release.commit, digest: now.digest };
    },
  };
  /** The health check of the deployed app: its checkout label is set. Read-only. */
  let healthPending = false;
  const smoke: SmokeRunner = {
    async run({ environment }) {
      if (healthPending) return { status: 'pending', checks: [] };
      const label = /label = '([^']*)'/.exec(
        live(environment)?.release.files['checkout.js'] ?? ''
      )?.[1];
      const ok = typeof label === 'string' && label.length > 0;
      return {
        status: ok ? 'pass' : 'fail',
        checks: [
          {
            name: 'checkout label',
            ok,
            ...(ok ? {} : { detail: 'the checkout button has no label' }),
          },
        ],
      };
    },
  };
  const verifier = postDeployVerification(t.f.db, t.f.ws, {
    control,
    probe,
    smoke,
    notifier: new LocalNotificationAdapter(t.f.db, t.f.ws, { clock: t.f.clock }),
    clock: t.f.clock,
  });
  /** Deliver, approve and merge a change through the queue; returns the task and its merge commit. */
  const merged = async (branch: string, label: string) => {
    const a = await t.approvedTask(branch, { 'checkout.js': `export const label = '${label}';\n` });
    await t.enqueue(a.taskId, a.run);
    t.forge.ci.set(a.run.head, 'green');
    const result = await t.process();
    expect(result).toMatchObject({ outcome: 'merged', taskId: a.taskId, status: 'MERGED' });
    return { taskId: a.taskId, mergeCommit: result.outcome === 'merged' ? result.mergeCommit : '' };
  };
  return {
    ...t,
    build,
    staging,
    production,
    control,
    verifier,
    live,
    merged,
    loseNext: () => {
      lose = true;
    },
    holdHealth: (v: boolean) => {
      healthPending = v;
    },
  };
}

describe('P09-GATE', () => {
  test('one exact digest to staging, a lost answer, pending, a failed health check, rollback, production refused', async () => {
    const g = await gate();

    // 1. A merged change deploys its exact merge commit as one exact digest.
    const one = await g.merged('owf/label-secure', 'Pay securely');
    expect(one.mergeCommit).toBe(g.forge.rev('refs/heads/main'));
    const d1 = g.build(one.mergeCommit);
    // Not as a commit it was not merged as.
    await failsWith(
      g.control.request({
        taskId: one.taskId,
        environment: 'staging',
        artifactDigest: d1,
        targetCommit: g.forge.rev('refs/heads/main~1'),
      }),
      'policy_denied'
    );

    // 2. The provider starts it but the answer is lost: the retry reconciles, nothing duplicates.
    g.loseNext();
    await failsWith(
      g.control.request({ taskId: one.taskId, environment: 'staging', artifactDigest: d1 }),
      'retryable'
    );
    expect(g.staging.operations()).toHaveLength(1);
    expect(await g.status(one.taskId)).toBe('DEPLOY_PENDING');
    const resumed = await g.control.request({
      taskId: one.taskId,
      environment: 'staging',
      artifactDigest: d1,
    });
    const op1 = g.staging.operations()[0]?.id as string;
    expect(resumed).toMatchObject({ outcome: 'started', operationId: op1 });
    expect(await g.control.reconcile()).toMatchObject([
      { outcome: 'in_progress', operationId: op1 },
    ]);
    expect(g.staging.operations()).toHaveLength(1);
    expect(g.staging.operations()[0]?.input).toMatchObject({
      targetCommit: one.mergeCommit,
      artifactDigest: d1,
    });

    // 3. Pending and running are not success: the task is not done and verification waits.
    expect(await g.status(one.taskId)).toBe('DEPLOYING');
    expect(await g.verifier.verify({ taskId: one.taskId, environment: 'staging' })).toMatchObject({
      outcome: 'waiting',
      reason: 'deployment_in_progress',
    });
    g.staging.advance(op1);
    expect(await g.control.poll(one.taskId, 'staging')).toMatchObject({
      outcome: 'in_progress',
      status: 'running',
    });
    expect(await g.status(one.taskId)).toBe('DEPLOYING');
    g.staging.advance(op1);
    expect(await g.control.poll(one.taskId, 'staging')).toMatchObject({
      outcome: 'finished',
      status: 'succeeded',
      taskStatus: 'POST_DEPLOY_VERIFY',
    });
    g.holdHealth(true);
    expect(await g.verifier.verify({ taskId: one.taskId, environment: 'staging' })).toMatchObject({
      outcome: 'waiting',
      reason: 'smoke_pending',
    });
    expect(await g.status(one.taskId)).toBe('POST_DEPLOY_VERIFY');

    // 4. Successful verification marks the task done.
    g.holdHealth(false);
    expect(await g.verifier.verify({ taskId: one.taskId, environment: 'staging' })).toMatchObject({
      outcome: 'passed',
      taskStatus: 'DONE',
    });
    expect(await g.status(one.taskId)).toBe('DONE');
    expect(g.live('staging')?.release.commit).toBe(one.mergeCommit);

    // 5. A second change breaks the checkout: its health check fails, an incident opens,
    //    staging pauses, the task is not done, and a rollback to the first release is proposed.
    const two = await g.merged('owf/label-empty', '');
    const d2 = g.build(two.mergeCommit);
    const started = await g.control.request({
      taskId: two.taskId,
      environment: 'staging',
      artifactDigest: d2,
    });
    const op2 = started.outcome === 'started' ? started.operationId : '';
    g.staging.advance(op2);
    g.staging.advance(op2);
    await g.control.poll(two.taskId, 'staging');
    const failed = await g.verifier.verify({ taskId: two.taskId, environment: 'staging' });
    expect(failed).toMatchObject({
      outcome: 'incident',
      reason: 'smoke_failed',
      taskStatus: 'ROLLBACK_REQUIRED',
      rollback: { ref: op1, commit: one.mergeCommit, digest: d1 },
    });
    expect(await g.status(two.taskId)).toBe('ROLLBACK_REQUIRED');
    const incidentId = failed.outcome === 'incident' ? failed.incidentId : '';
    const notices = await notificationRepository(g.f.db, g.f.ws).list();
    expect(notices.filter(n => n.subject.startsWith('Incident on staging'))).toHaveLength(1);
    const three = await g.merged('owf/label-again', 'Pay now');
    await refusedWith(
      g.control.request({
        taskId: three.taskId,
        environment: 'staging',
        artifactDigest: g.build(three.mergeCommit),
      }),
      'policy_denied',
      'paused'
    );

    // 6. Rollback, on the staging fixture only, and only when an approver asks.
    await failsWith(g.verifier.rollback({ incidentId, approver: 'developer' }), 'policy_denied');
    const rb = await g.verifier.rollback({ incidentId, approver: 'owner' });
    g.staging.advance(rb.operationId);
    g.staging.advance(rb.operationId);
    expect(await g.verifier.followRollback(incidentId)).toMatchObject({ status: 'succeeded' });
    expect(g.live('staging')).toMatchObject({ release: { commit: one.mergeCommit }, digest: d1 });
    expect(await g.verifier.resume({ incidentId, approver: 'owner' })).toMatchObject({
      status: 'resolved',
    });

    // 7. Production is refused without an approver's approval of the exact commit and digest.
    const d3 = g.build(three.mergeCommit);
    await refusedWith(
      g.control.request({ taskId: three.taskId, environment: 'production', artifactDigest: d3 }),
      'policy_denied',
      'needs an approval'
    );
    await failsWith(
      g.control.approve({
        approver: 'developer',
        taskId: three.taskId,
        environment: 'production',
        artifactDigest: d3,
      }),
      'policy_denied'
    );
    await g.control.approve({
      approver: 'owner',
      taskId: three.taskId,
      environment: 'production',
      artifactDigest: d1,
    });
    await failsWith(
      g.control.request({ taskId: three.taskId, environment: 'production', artifactDigest: d3 }),
      'policy_denied'
    );
    expect(g.production.calls).toEqual([]);
    expect(await g.status(three.taskId)).toBe('MERGED');

    // Nothing else ever deployed: the staging provider saw two deployments and one rollback.
    expect(g.staging.operations().map(o => o.kind)).toEqual(['deploy', 'deploy', 'rollback']);
  });
});
