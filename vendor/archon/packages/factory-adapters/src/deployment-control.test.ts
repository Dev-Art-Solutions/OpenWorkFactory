import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError, newId } from '@archon/factory-contracts';
import { deploymentControl } from './deployment-control';
import { envSecretResolver } from './registry';
import {
  AT,
  MERGED_AT,
  OTHER,
  POLICY,
  cleanupDeployFixtures,
  crashing,
  failsWith,
  setup,
} from './test/deploy-fixture';

afterEach(cleanupDeployFixtures);

describe('deployment control', () => {
  test('staging: the merge commit deploys, pending is not success, success hands over to verification', async () => {
    const t = await setup();
    const taskId = await t.task();
    const c = t.control();
    const started = await c.request({ taskId, environment: 'staging', artifactDigest: t.d1 });
    expect(started).toMatchObject({ outcome: 'started', status: 'pending' });
    const op = started.outcome === 'started' ? started.operationId : '';
    expect(await t.statusOf(taskId)).toBe('DEPLOYING');
    expect(t.staging.operations()[0]?.input).toEqual({
      taskId,
      environment: 'staging',
      targetCommit: MERGED_AT,
      artifactDigest: t.d1,
    });
    // Pending, then running: never success, the task stays DEPLOYING and the lock held.
    expect(await c.poll(taskId, 'staging')).toMatchObject({
      outcome: 'in_progress',
      status: 'pending',
    });
    t.staging.advance(op);
    expect(await c.poll(taskId, 'staging')).toMatchObject({
      outcome: 'in_progress',
      status: 'running',
    });
    expect(await t.rows()).toMatchObject([{ status: 'running', operation_id: op }]);
    expect(await t.statusOf(taskId)).toBe('DEPLOYING');
    expect(await t.locks()).toEqual([{ task_id: taskId }]);
    t.staging.advance(op);
    expect(await c.poll(taskId, 'staging')).toEqual({
      outcome: 'finished',
      taskId,
      operationId: op,
      status: 'succeeded',
      taskStatus: 'POST_DEPLOY_VERIFY',
    });
    expect(await t.locks()).toEqual([]);
    expect(t.staging.current('staging')?.artifactDigest).toBe(t.d1);
    // Asking again deploys nothing more.
    expect(await c.request({ taskId, environment: 'staging', artifactDigest: t.d1 })).toMatchObject(
      {
        outcome: 'finished',
        status: 'succeeded',
      }
    );
    expect(t.staging.operations()).toHaveLength(1);
  });

  test('duplicate deploy: a repeat resumes, another digest conflicts, one provider operation', async () => {
    const t = await setup();
    const taskId = await t.task();
    const c = t.control();
    const first = await c.request({ taskId, environment: 'staging', artifactDigest: t.d1 });
    const again = await c.request({ taskId, environment: 'staging', artifactDigest: t.d1 });
    expect(again).toMatchObject({
      outcome: 'in_progress',
      operationId: first.outcome === 'started' ? first.operationId : 'x',
    });
    await failsWith(
      c.request({ taskId, environment: 'staging', artifactDigest: t.d2 }),
      'conflict'
    );
    expect(t.staging.operations()).toHaveLength(1);
    expect(await t.rows()).toHaveLength(1);
  });

  test('a lost answer is reconciled before any retry: the provider is asked under the same key', async () => {
    const t = await setup();
    const taskId = await t.task();
    // The provider starts the deployment; the process dies before recording its operation.
    const dying = t.control({ db: crashing(t.db, /SET status = 'pending', operation_id/) });
    await expect(
      dying.request({ taskId, environment: 'staging', artifactDigest: t.d1 })
    ).rejects.toThrow('process killed');
    expect(await t.rows()).toMatchObject([{ status: 'starting', operation_id: null }]);
    expect(await t.statusOf(taskId)).toBe('DEPLOY_PENDING');
    expect(t.staging.operations()).toHaveLength(1);
    // The recovery sweep resumes it: same operation, nothing new started.
    const [resumed] = await t.control().reconcile();
    expect(resumed).toMatchObject({
      outcome: 'started',
      operationId: t.staging.operations()[0]?.id,
    });
    expect(t.staging.operations()).toHaveLength(1);
    expect(await t.statusOf(taskId)).toBe('DEPLOYING');
    // A plain retry after that is only a status read.
    expect(
      await t.control().request({ taskId, environment: 'staging', artifactDigest: t.d1 })
    ).toMatchObject({
      outcome: 'in_progress',
    });
    expect(t.staging.operations()).toHaveLength(1);
  });

  test('a lost provider answer leaves the row starting; the retry gets the same operation', async () => {
    const t = await setup();
    const taskId = await t.task();
    const lossy = deploymentControl(t.db, t.ws, {
      policy: POLICY,
      providers: {
        local: () => ({
          ...t.staging,
          async deploy(input, idem) {
            await t.staging.deploy(input, idem);
            throw new FactoryError('retryable', 'the answer was lost', true);
          },
        }),
      },
      secrets: envSecretResolver({}),
      clock: () => new Date(AT),
    });
    await failsWith(
      lossy.request({ taskId, environment: 'staging', artifactDigest: t.d1 }),
      'retryable'
    );
    expect(await t.rows()).toMatchObject([{ status: 'starting' }]);
    const retried = await t
      .control()
      .request({ taskId, environment: 'staging', artifactDigest: t.d1 });
    expect(retried).toMatchObject({
      outcome: 'started',
      operationId: t.staging.operations()[0]?.id,
    });
    expect(t.staging.operations()).toHaveLength(1);
  });

  test('only the exact merge commit deploys', async () => {
    const t = await setup();
    const c = t.control();
    const taskId = await t.task();
    await failsWith(
      c.request({ taskId, environment: 'staging', artifactDigest: t.d1, targetCommit: OTHER }),
      'policy_denied',
      `merged as ${MERGED_AT}`
    );
    const unmerged = await t.task('MERGED', null);
    await failsWith(
      c.request({ taskId: unmerged, environment: 'staging', artifactDigest: t.d1 }),
      'gate_failed'
    );
    // A queue entry that did not merge is no merge, whatever commit it carries.
    const removed = await t.task('MERGED', MERGED_AT, 'removed');
    await failsWith(
      c.request({ taskId: removed, environment: 'staging', artifactDigest: t.d1 }),
      'gate_failed'
    );
    const done = await t.task('DONE');
    await failsWith(
      c.request({ taskId: done, environment: 'staging', artifactDigest: t.d1 }),
      'invalid_transition'
    );
    await failsWith(
      c.request({ taskId, environment: 'staging', artifactDigest: 'latest' }),
      'validation_failed'
    );
    expect(await t.rows()).toEqual([]);
    expect(t.staging.operations()).toEqual([]);
    // Naming the right commit is fine.
    expect(
      await c.request({
        taskId,
        environment: 'staging',
        artifactDigest: t.d1,
        targetCommit: MERGED_AT,
      })
    ).toMatchObject({ outcome: 'started' });
  });

  test('production needs an approver’s approval of the exact commit, digest and policy version', async () => {
    const t = await setup();
    const c = t.control();
    const taskId = await t.task();
    const ask = (digest = t.d1, control = c) =>
      control.request({ taskId, environment: 'production', artifactDigest: digest });
    await failsWith(ask(), 'policy_denied', 'needs an approval');
    // Nobody else may approve.
    await failsWith(
      c.approve({ approver: 'developer', taskId, environment: 'production', artifactDigest: t.d1 }),
      'policy_denied'
    );
    await failsWith(ask(), 'policy_denied');
    const approved = await c.approve({
      approver: 'owner',
      taskId,
      environment: 'production',
      artifactDigest: t.d1,
    });
    expect(approved.targetCommit).toBe(MERGED_AT);
    // The approval is of d1: d2 is not approved; a new policy version voids it; so does removing the approver.
    await failsWith(ask(t.d2), 'policy_denied');
    await failsWith(ask(t.d1, t.control({ policy: { ...POLICY, version: 3 } })), 'policy_denied');
    await failsWith(
      ask(t.d1, t.control({ policy: { ...POLICY, approvers: ['someone-else'] } })),
      'policy_denied'
    );
    expect(t.remote.ops.size).toBe(0);
    expect(await t.rows()).toEqual([]);
    const started = await ask();
    expect(started).toMatchObject({ outcome: 'started' });
    expect(await t.rows()).toMatchObject([{ approval_id: approved.approvalId }]);
    // The provider was built with the resolved secret, which is stored nowhere.
    expect(t.remote.credentials.at(-1)).toBe('deploy-secret');
    const stored = JSON.stringify(
      (await t.db.query('SELECT * FROM owf_deployments')).rows.concat(
        (await t.db.query('SELECT * FROM owf_deploy_approvals')).rows
      )
    );
    expect(stored).not.toContain('deploy-secret');
    // An approval for staging does not reach production, and approving a merged-elsewhere commit is impossible.
    const other = await t.task('MERGED', null);
    await failsWith(
      c.approve({
        approver: 'owner',
        taskId: other,
        environment: 'production',
        artifactDigest: t.d1,
      }),
      'gate_failed'
    );
  });

  test('a missing credential or adapter stops before anything is recorded', async () => {
    const noSecret = await setup({ env: {} });
    const taskId = await noSecret.task();
    const c = noSecret.control();
    await c.approve({
      approver: 'owner',
      taskId,
      environment: 'production',
      artifactDigest: noSecret.d1,
    });
    await failsWith(
      c.request({ taskId, environment: 'production', artifactDigest: noSecret.d1 }),
      'validation_failed'
    );
    expect(await noSecret.rows()).toEqual([]);
    expect(await noSecret.statusOf(taskId)).toBe('MERGED');

    const t = await setup({
      policy: {
        ...POLICY,
        environments: [{ name: 'staging', kind: 'staging', provider: 'elsewhere' }],
      },
    });
    const id = await t.task();
    await failsWith(
      t.control().request({ taskId: id, environment: 'staging', artifactDigest: t.d1 }),
      'missing_capability'
    );
    expect(await t.rows()).toEqual([]);
  });

  test('policy: no-deploy and unknown environments are refused', async () => {
    const t = await setup({ policy: { id: 'lib', version: 1, mode: 'no_deploy' } });
    const taskId = await t.task();
    await failsWith(
      t.control().request({ taskId, environment: 'staging', artifactDigest: t.d1 }),
      'policy_denied',
      'is no-deploy'
    );
    await failsWith(
      t.control({ policy: POLICY }).request({ taskId, environment: 'qa', artifactDigest: t.d1 }),
      'policy_denied',
      'not in policy'
    );
    await failsWith(
      t
        .control()
        .approve({ approver: 'owner', taskId, environment: 'staging', artifactDigest: t.d1 }),
      'policy_denied'
    );
    expect(await t.rows()).toEqual([]);
  });

  test('a failed preflight starts nothing and leaves the task merged', async () => {
    const t = await setup();
    const taskId = await t.task();
    const refused = await t
      .control()
      .request({ taskId, environment: 'staging', artifactDigest: `sha256:${'0'.repeat(64)}` });
    expect(refused).toMatchObject({ outcome: 'refused', reason: 'preflight_failed' });
    expect(
      refused.outcome === 'refused' && refused.checks.filter(c => !c.ok).map(c => c.name)
    ).toEqual(['artifact']);
    expect(await t.rows()).toEqual([]);
    expect(await t.locks()).toEqual([]);
    expect(await t.statusOf(taskId)).toBe('MERGED');
  });

  test('one deployment at a time per environment; the next goes when the lock is released', async () => {
    const t = await setup();
    const c = t.control();
    const a = await t.task();
    const b = await t.task();
    const first = await c.request({ taskId: a, environment: 'staging', artifactDigest: t.d1 });
    // The provider's own lock check would refuse too; the factory's lock answers first and records nothing.
    const remoteFirst = await t.task();
    await c.approve({
      approver: 'owner',
      taskId: remoteFirst,
      environment: 'production',
      artifactDigest: t.d1,
    });
    expect(
      await c.request({ taskId: remoteFirst, environment: 'production', artifactDigest: t.d1 })
    ).toMatchObject({
      outcome: 'started',
    });
    const remoteSecond = await t.task();
    await c.approve({
      approver: 'owner',
      taskId: remoteSecond,
      environment: 'production',
      artifactDigest: t.d2,
    });
    expect(
      await c.request({ taskId: remoteSecond, environment: 'production', artifactDigest: t.d2 })
    ).toEqual({
      outcome: 'waiting',
      taskId: remoteSecond,
      reason: 'locked',
      holder: remoteFirst,
    });
    expect(await t.statusOf(remoteSecond)).toBe('MERGED');
    expect(t.remote.ops.size).toBe(1);
    // Staging: the first finishes, then b deploys.
    const op = first.outcome === 'started' ? first.operationId : '';
    t.staging.advance(op);
    t.staging.advance(op);
    expect(await c.poll(a, 'staging')).toMatchObject({ outcome: 'finished', status: 'succeeded' });
    expect(
      await c.request({ taskId: b, environment: 'staging', artifactDigest: t.d2 })
    ).toMatchObject({
      outcome: 'started',
    });
  });

  test('a failed deployment releases the lock and hands over to verification', async () => {
    const t = await setup();
    const taskId = await t.task();
    const c = t.control();
    const started = await c.request({ taskId, environment: 'staging', artifactDigest: t.d1 });
    t.staging.advance(started.outcome === 'started' ? started.operationId : '', 'failed');
    expect(await c.poll(taskId, 'staging')).toMatchObject({
      outcome: 'finished',
      status: 'failed',
      taskStatus: 'POST_DEPLOY_VERIFY',
    });
    expect(await t.locks()).toEqual([]);
    expect(await t.rows()).toMatchObject([{ status: 'failed' }]);
    await failsWith(c.poll(newId(), 'staging'), 'not_found');
    // A finished deployment is answered from the record: the provider is not asked again.
    const offline = deploymentControl(t.db, t.ws, {
      policy: POLICY,
      providers: {},
      secrets: envSecretResolver({}),
      clock: () => new Date(AT),
    });
    expect(await offline.poll(taskId, 'staging')).toMatchObject({
      outcome: 'finished',
      status: 'failed',
    });
  });
});
