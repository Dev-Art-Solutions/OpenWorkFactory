import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { newId } from '@archon/factory-contracts';
import { deploymentControl } from './deployment-control';
import { envSecretResolver } from './registry';
import { notificationRepository } from '@archon/factory-store';
import { LocalNotificationAdapter } from './local-delivery';
import { type SmokeRunner, type VersionProbe, postDeployVerification } from './post-deploy';
import { AT, POLICY, cleanupDeployFixtures, failsWith, setup } from './test/deploy-fixture';

afterEach(cleanupDeployFixtures);

const C1 = '1'.repeat(40);
const C2 = '2'.repeat(40);

async function rig() {
  const t = await setup();
  const control = t.control();
  /** What runs in staging, read from the live release itself: its file's digest. */
  let probeOverride: { commit: string; digest: string } | undefined;
  const probed: string[] = [];
  const probe: VersionProbe = {
    async running(environment) {
      probed.push(environment);
      if (probeOverride) return probeOverride;
      const live = t.staging.current(environment);
      if (!live) return undefined;
      const digest = `sha256:${createHash('sha256').update(readFileSync(live.path)).digest('hex')}`;
      return { commit: live.targetCommit, digest };
    },
  };
  let smokeAnswer: Awaited<ReturnType<SmokeRunner['run']>> = {
    status: 'pass',
    checks: [{ name: 'GET /health', ok: true }],
  };
  const smoked: unknown[] = [];
  const smoke: SmokeRunner = {
    async run(input) {
      smoked.push(input);
      return smokeAnswer;
    },
  };
  const verifier = postDeployVerification(t.db, t.ws, {
    control,
    probe,
    smoke,
    notifier: new LocalNotificationAdapter(t.db, t.ws, { clock: () => new Date(AT) }),
    clock: () => new Date(AT),
  });
  /** Merge a task at `commit`, deploy `digest` to staging and let it finish as `end`. */
  const deployed = async (
    commit: string,
    digest: string,
    end: 'succeeded' | 'failed' = 'succeeded'
  ) => {
    const taskId = await t.task('MERGED', commit);
    const started = await control.request({
      taskId,
      environment: 'staging',
      artifactDigest: digest,
    });
    const op = started.outcome === 'started' ? started.operationId : '';
    if (end === 'failed') t.staging.advance(op, 'failed');
    else {
      t.staging.advance(op);
      t.staging.advance(op);
    }
    expect(await control.poll(taskId, 'staging')).toMatchObject({
      taskStatus: 'POST_DEPLOY_VERIFY',
    });
    return { taskId, op };
  };
  const notices = async () => notificationRepository(t.db, t.ws).list();
  const pauses = async () =>
    (await t.db.query<{ incident_id: string }>('SELECT incident_id FROM owf_environment_pauses'))
      .rows;
  return {
    ...t,
    controlled: control,
    verifier,
    deployed,
    notices,
    pauses,
    probed,
    smoked,
    setProbe: (p: typeof probeOverride) => {
      probeOverride = p;
    },
    setSmoke: (a: typeof smokeAnswer) => {
      smokeAnswer = a;
    },
  };
}

describe('post-deploy verification', () => {
  test('pending is never success; the right version with passing smoke checks is done', async () => {
    const t = await rig();
    const taskId = await t.task('MERGED', C1);
    const started = await t.controlled.request({
      taskId,
      environment: 'staging',
      artifactDigest: t.d1,
    });
    const op = started.outcome === 'started' ? started.operationId : '';
    expect(await t.verifier.verify({ taskId, environment: 'staging' })).toEqual({
      outcome: 'waiting',
      taskId,
      reason: 'deployment_in_progress',
    });
    t.staging.advance(op);
    await t.controlled.poll(taskId, 'staging');
    expect(await t.verifier.verify({ taskId, environment: 'staging' })).toMatchObject({
      reason: 'deployment_in_progress',
    });
    t.staging.advance(op);
    await t.controlled.poll(taskId, 'staging');
    // The checks are still running: the task waits in POST_DEPLOY_VERIFY.
    t.setSmoke({ status: 'pending', checks: [] });
    expect(await t.verifier.verify({ taskId, environment: 'staging' })).toMatchObject({
      outcome: 'waiting',
      reason: 'smoke_pending',
    });
    expect(await t.statusOf(taskId)).toBe('POST_DEPLOY_VERIFY');
    t.setSmoke({ status: 'pass', checks: [{ name: 'GET /health', ok: true }] });
    expect(await t.verifier.verify({ taskId, environment: 'staging' })).toEqual({
      outcome: 'passed',
      taskId,
      taskStatus: 'DONE',
    });
    expect(t.probed).toEqual(['staging', 'staging']);
    expect(t.smoked.at(-1)).toEqual({
      environment: 'staging',
      targetCommit: C1,
      artifactDigest: t.d1,
    });
    // A repeat answers the verdict; no second run, no incident, no pause, no notice.
    expect(await t.verifier.verify({ taskId, environment: 'staging' })).toMatchObject({
      outcome: 'passed',
    });
    expect(t.smoked).toHaveLength(2);
    expect(await t.pauses()).toEqual([]);
    expect(await t.notices()).toEqual([]);
  });

  test('a failed smoke check opens an incident, pauses the environment, and proposes rolling back', async () => {
    const t = await rig();
    const good = await t.deployed(C1, t.d1);
    expect(await t.verifier.verify({ taskId: good.taskId, environment: 'staging' })).toMatchObject({
      outcome: 'passed',
    });
    const bad = await t.deployed(C2, t.d2);
    t.setSmoke({
      status: 'fail',
      checks: [
        { name: 'GET /health', ok: true },
        { name: 'checkout total', ok: false, detail: 'expected 60.00, got 6000' },
      ],
    });
    const failed = await t.verifier.verify({ taskId: bad.taskId, environment: 'staging' });
    expect(failed).toMatchObject({
      outcome: 'incident',
      reason: 'smoke_failed',
      taskStatus: 'ROLLBACK_REQUIRED',
      rollback: { ref: good.op, commit: C1, digest: t.d1 },
    });
    const incidentId = failed.outcome === 'incident' ? failed.incidentId : '';
    expect(await t.pauses()).toEqual([{ incident_id: incidentId }]);
    const [notice] = await t.notices();
    expect(notice?.subject).toContain('Incident on staging');
    expect(notice?.body).toContain('checkout total: expected 60.00, got 6000');
    expect(notice?.body).toContain(`Proposed rollback to ${C1}`);
    // A repeat answers the same incident and tells nobody twice.
    expect(await t.verifier.verify({ taskId: bad.taskId, environment: 'staging' })).toMatchObject({
      incidentId,
    });
    expect(await t.notices()).toHaveLength(1);

    // Paused: no new deployment to staging.
    const next = await t.task('MERGED', '3'.repeat(40));
    await failsWith(
      t.controlled.request({ taskId: next, environment: 'staging', artifactDigest: t.d1 }),
      'policy_denied',
      `paused by incident ${incidentId}`
    );
    // Only an approver may roll back or resume.
    await failsWith(t.verifier.rollback({ incidentId, approver: 'developer' }), 'policy_denied');
    await failsWith(t.verifier.resume({ incidentId, approver: 'developer' }), 'policy_denied');
    expect(t.staging.operations().filter(o => o.kind === 'rollback')).toEqual([]);

    const rb = await t.verifier.rollback({ incidentId, approver: 'owner' });
    expect(rb).toMatchObject({ status: 'pending' });
    expect(await t.verifier.rollback({ incidentId, approver: 'owner' })).toMatchObject({
      operationId: rb.operationId,
    });
    expect(t.staging.operations().filter(o => o.kind === 'rollback')).toHaveLength(1);
    await failsWith(t.verifier.resume({ incidentId, approver: 'owner' }), 'conflict');
    expect(await t.verifier.followRollback(incidentId)).toMatchObject({ status: 'pending' });
    t.staging.advance(rb.operationId);
    expect(await t.verifier.followRollback(incidentId)).toMatchObject({ status: 'running' });
    t.staging.advance(rb.operationId);
    expect(await t.verifier.followRollback(incidentId)).toMatchObject({ status: 'succeeded' });
    expect(t.staging.current('staging')).toMatchObject({
      operationId: good.op,
      artifactDigest: t.d1,
    });
    // Asking again follows the finished rollback; it starts nothing, and the record answers
    // without the provider.
    expect(await t.verifier.rollback({ incidentId, approver: 'owner' })).toMatchObject({
      status: 'succeeded',
    });
    const offline = postDeployVerification(t.db, t.ws, {
      control: deploymentControl(t.db, t.ws, {
        policy: POLICY,
        providers: {},
        secrets: envSecretResolver({}),
      }),
      probe: { running: async () => undefined },
      smoke: { run: async () => ({ status: 'pass', checks: [] }) },
      notifier: new LocalNotificationAdapter(t.db, t.ws),
    });
    expect(await offline.followRollback(incidentId)).toMatchObject({ status: 'succeeded' });
    expect(t.staging.operations().filter(o => o.kind === 'rollback')).toHaveLength(1);
    expect(
      (
        await t.db.query<{ status: string }>(
          'SELECT status FROM owf_deployments WHERE task_id = $1',
          [bad.taskId]
        )
      ).rows[0]?.status
    ).toBe('rolled_back');
    // Resumed by an approver: the incident is resolved and staging takes deployments again.
    expect(await t.verifier.resume({ incidentId, approver: 'owner' })).toEqual({
      incidentId,
      status: 'resolved',
    });
    expect(await t.pauses()).toEqual([]);
    expect(
      await t.controlled.request({ taskId: next, environment: 'staging', artifactDigest: t.d1 })
    ).toMatchObject({
      outcome: 'started',
    });
    await failsWith(
      t.verifier.rollback({ incidentId, approver: 'owner' }),
      'policy_denied',
      'resolved'
    );
  });

  test('another version running is an incident; with nothing good before it, no rollback is proposed', async () => {
    const t = await rig();
    const first = await t.deployed(C1, t.d1);
    t.setProbe({ commit: C1, digest: t.d2 });
    const result = await t.verifier.verify({ taskId: first.taskId, environment: 'staging' });
    expect(result).toMatchObject({
      outcome: 'incident',
      reason: 'version_mismatch',
      taskStatus: 'INCIDENT',
    });
    expect(result.outcome === 'incident' && result.rollback).toBeUndefined();
    expect(t.smoked).toEqual([]);
    const incidentId = result.outcome === 'incident' ? result.incidentId : '';
    await failsWith(
      t.verifier.rollback({ incidentId, approver: 'owner' }),
      'validation_failed',
      'proposes no rollback'
    );
    await failsWith(t.verifier.followRollback(incidentId), 'not_found', 'has no rollback running');
    expect(
      (
        await t.db.query<{ observed_digest: string; status: string }>(
          'SELECT status, observed_digest FROM owf_deploy_verifications WHERE task_id = $1',
          [first.taskId]
        )
      ).rows[0]
    ).toEqual({ status: 'fail', observed_digest: t.d2 });
  });

  test('the running commit must be the deployed one, even with the same artifact', async () => {
    const t = await rig();
    const d = await t.deployed(C1, t.d1);
    t.setProbe({ commit: C2, digest: t.d1 });
    expect(await t.verifier.verify({ taskId: d.taskId, environment: 'staging' })).toMatchObject({
      outcome: 'incident',
      reason: 'version_mismatch',
    });
  });

  test('a failed deployment is an incident without probing; it never went live, so no rollback', async () => {
    const t = await rig();
    const good = await t.deployed(C1, t.d1);
    await t.verifier.verify({ taskId: good.taskId, environment: 'staging' });
    const bad = await t.deployed(C2, t.d2, 'failed');
    const result = await t.verifier.verify({ taskId: bad.taskId, environment: 'staging' });
    expect(result).toMatchObject({
      outcome: 'incident',
      reason: 'deployment_failed',
      taskStatus: 'INCIDENT',
    });
    expect(result.outcome === 'incident' && result.rollback).toBeUndefined();
    expect(t.probed).toEqual(['staging']);
    expect(t.staging.current('staging')?.operationId).toBe(good.op);
  });

  test('a rollback goes only to a deployment that passed verification', async () => {
    const t = await rig();
    // The first deployment itself failed verification: it is no rollback target for the next.
    const first = await t.deployed(C1, t.d1);
    t.setSmoke({ status: 'fail', checks: [{ name: 'GET /health', ok: false }] });
    const one = await t.verifier.verify({ taskId: first.taskId, environment: 'staging' });
    const incidentId = one.outcome === 'incident' ? one.incidentId : '';
    await t.verifier.resume({ incidentId, approver: 'owner' });
    const second = await t.deployed(C2, t.d2);
    const two = await t.verifier.verify({ taskId: second.taskId, environment: 'staging' });
    expect(two).toMatchObject({ outcome: 'incident', taskStatus: 'INCIDENT' });
    expect(two.outcome === 'incident' && two.rollback).toBeUndefined();
  });

  test('a check that failed fails the verdict, whatever status the runner reports', async () => {
    for (const answer of [
      { status: 'pass' as const, checks: [{ name: 'GET /health', ok: false }] },
      { status: 'fail' as const, checks: [{ name: 'GET /health', ok: true }] },
    ]) {
      const t = await rig();
      const d = await t.deployed(C1, t.d1);
      t.setSmoke(answer);
      expect(await t.verifier.verify({ taskId: d.taskId, environment: 'staging' })).toMatchObject({
        outcome: 'incident',
        reason: 'smoke_failed',
      });
    }
  });

  test('only a deployed task waiting for verification is verified', async () => {
    const t = await rig();
    const merged = await t.task('MERGED', C1);
    await failsWith(t.verifier.verify({ taskId: merged, environment: 'staging' }), 'not_found');
    await failsWith(t.verifier.verify({ taskId: merged, environment: 'qa' }), 'policy_denied');
    const done = await t.deployed(C2, t.d2);
    await t.db.query(`UPDATE owf_tasks SET status = 'CANCELLED' WHERE id = $1`, [done.taskId]);
    await failsWith(
      t.verifier.verify({ taskId: done.taskId, environment: 'staging' }),
      'invalid_transition'
    );
    await failsWith(t.verifier.rollback({ incidentId: newId(), approver: 'owner' }), 'not_found');
  });
});
