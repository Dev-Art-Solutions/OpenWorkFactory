import { afterEach, describe, expect, test } from 'bun:test';
import { newId } from '@archon/factory-contracts';
import { taskRepository } from '@archon/factory-store';
import { type HarnessFiles, treeDigest } from './harness-candidates';
import { type ExperimentPolicy, harnessMetrics, type RunOutcome } from './harness-metrics';
import { harnessRegistry } from './harness-registry';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

afterEach(cleanupFixtures);

const BASE: HarnessFiles = { 'role.json': '{}', 'system_prompt.md': 'base\n' };
const NEXT: HarnessFiles = { ...BASE, 'skills/s/SKILL.md': 'skill\n' };
const POLICY: ExperimentPolicy = {
  enabled: true,
  maxExperimentsPerDay: 2,
  maxCostUsdPerDay: 5,
  minSamples: 3,
  maxReady: 2,
  maxWaitMs: 30 * 60_000,
  maxConsecutiveFailures: 2,
};

async function setup() {
  const f = await factoryFixture('harness-metrics');
  const metrics = harnessMetrics(f.db, f.ws, { clock: f.clock });
  const reg = harnessRegistry(f.db, f.ws, {
    policy: { approvers: ['owner'], securityReviewers: ['sec'] },
    clock: f.clock,
  });
  const a = (await f.project('alpha')).id;
  const b = (await f.project('beta')).id;
  let seq = 0;
  const run = (version: number, over: Partial<RunOutcome> = {}) =>
    metrics.record({
      projectId: a,
      roleId: 'engineer',
      harnessVersion: version,
      runRef: `run://${++seq}`,
      success: true,
      firstPassCi: true,
      humanInterventions: 0,
      acceptedOutputMs: 60_000,
      costUsd: 0.5,
      ...over,
    });
  const ready = async (projectId: string) => {
    const id = newId();
    const stamp = f.clock().toISOString();
    await taskRepository(f.db, f.ws).create({
      schemaVersion: 1,
      id,
      workspaceId: f.ws,
      projectId,
      sourceType: 'local',
      externalId: `T-${id}`,
      externalVersion: '1',
      title: 'fg',
      description: '',
      type: 'feature',
      priority: 'p1',
      risk: 'low',
      acceptanceCriteria: [],
      dependencies: [],
      status: 'READY',
      generation: 0,
      createdAt: stamp,
      updatedAt: stamp,
    });
    await f.db.query(
      `INSERT INTO owf_task_workflows (workspace_id, task_id, profile, workflow, workflow_version, mapped_at)
       VALUES ($1, $2, 'engineering', 'build', '1', $3)`,
      [f.ws, id, stamp]
    );
  };
  /** Baseline v1, then v2 promoted through the registry. */
  const promoteV2 = async () => {
    const c = await reg.recordCandidate({
      projectId: a,
      roleId: 'engineer',
      roleVersion: 1,
      parentHarnessVersion: 1,
      experimentId: newId(),
      label: 'm1',
      files: NEXT,
      treeSha256: treeDigest(NEXT),
      evaluation: {
        verdict: 'better',
        recommendation: 'adopt',
        recommended: 'm1',
        evidenceRefs: ['run://e'],
      },
      proposedBy: 'sidecar',
    });
    await reg.securityReview(a, c.id, {
      reviewer: 'sec',
      result: 'pass',
      notes: '',
      treeSha256: treeDigest(NEXT),
    });
    await reg.approve(a, c.id, { approver: 'owner', treeSha256: treeDigest(NEXT) });
    await reg.promote(a, c.id, 'owner');
  };
  return { ...f, metrics, reg, a, b, run, ready, promoteV2 };
}

describe('harness metrics and the experiment pause policy', () => {
  test('summaries: success, first-pass CI, interventions, accepted-output time and cost per version', async () => {
    const s = await setup();
    await s.run(1, { acceptedOutputMs: 10_000, costUsd: 1 });
    await s.run(1, {
      firstPassCi: false,
      humanInterventions: 2,
      acceptedOutputMs: 30_000,
      costUsd: 2,
    });
    await s.run(1, {
      success: false,
      firstPassCi: false,
      humanInterventions: 1,
      acceptedOutputMs: null,
      costUsd: 3,
    });
    await s.run(2, { acceptedOutputMs: 5_000 });
    const v1 = await s.metrics.summary(s.a, 'engineer', 1);
    expect(v1.samples).toBe(3);
    expect(v1.successRate).toBeCloseTo(2 / 3);
    expect(v1.firstPassCiRate).toBeCloseTo(1 / 3);
    expect(v1.interventionsPerRun).toBe(1);
    expect(v1.medianAcceptedMs).toBe(20_000);
    expect(v1.meanCostUsd).toBe(2);
    expect((await s.metrics.summary(s.a, 'engineer', 2)).samples).toBe(1);
    expect((await s.metrics.summary(s.b, 'engineer', 1)).samples).toBe(0);

    // Idempotent per run; a different record for the same run is a conflict.
    const again = {
      projectId: s.a,
      roleId: 'engineer',
      harnessVersion: 3,
      runRef: 'run://fixed',
      success: true,
      firstPassCi: true,
      humanInterventions: 0,
      acceptedOutputMs: 1,
      costUsd: 0,
    };
    expect(await s.metrics.record(again)).toEqual({ created: true });
    expect(await s.metrics.record(again)).toEqual({ created: false });
    await failsWith(s.metrics.record({ ...again, humanInterventions: 4 }), 'conflict');
    await failsWith(s.run(1, { success: false, acceptedOutputMs: 5 }), 'validation_failed');
    await failsWith(s.run(1, { humanInterventions: -1 }), 'validation_failed');
    await failsWith(s.run(1, { projectId: newId() }), 'cross_scope_reference');
  });

  test('comparison needs minimum samples, then reports gains and regressions in each metric direction', async () => {
    const s = await setup();
    for (let i = 0; i < 3; i++)
      await s.run(1, { firstPassCi: i === 0, acceptedOutputMs: 60_000, costUsd: 1 });
    for (let i = 0; i < 2; i++)
      await s.run(2, { acceptedOutputMs: 30_000, costUsd: 2, humanInterventions: 1 });
    const few = await s.metrics.compare(s.a, 'engineer', 1, 2, { minSamples: 3 });
    expect(few).toMatchObject({ enoughSamples: false, gains: [], regressions: [] });
    await s.run(2, { acceptedOutputMs: 30_000, costUsd: 2, humanInterventions: 1 });
    const cmp = await s.metrics.compare(s.a, 'engineer', 1, 2, { minSamples: 3 });
    expect(cmp.enoughSamples).toBe(true);
    expect(cmp.gains.sort()).toEqual(['firstPassCiRate', 'medianAcceptedMs']);
    expect(cmp.regressions.sort()).toEqual(['interventionsPerRun', 'meanCostUsd']);
    // Too few baseline runs is not enough either.
    expect((await s.metrics.compare(s.a, 'engineer', 1, 2, { minSamples: 4 })).enoughSamples).toBe(
      false
    );
    for (let i = 0; i < 2; i++) await s.run(2);
    expect((await s.metrics.compare(s.a, 'engineer', 1, 2, { minSamples: 4 })).enoughSamples).toBe(
      false
    );
    // Within tolerance nothing moves.
    expect(
      (await s.metrics.compare(s.a, 'engineer', 1, 1, { minSamples: 3, tolerance: 0.05 })).gains
    ).toEqual([]);
  });

  test('pause policy: disabled, no baseline, too few samples, foreground backlog and wait', async () => {
    const s = await setup();
    expect(
      (await s.metrics.experimentGate(s.a, 'engineer', { ...POLICY, enabled: false })).reasons
    ).toEqual(['disabled', 'no_baseline']);
    await s.reg.registerBaseline({
      projectId: s.a,
      roleId: 'engineer',
      roleVersion: 1,
      files: BASE,
      by: 'owner',
    });
    await s.run(1);
    expect(await s.metrics.experimentGate(s.a, 'engineer', POLICY)).toEqual({
      allowed: false,
      reasons: ['insufficient_samples'],
    });
    await s.run(1);
    await s.run(1);
    expect(await s.metrics.experimentGate(s.a, 'engineer', POLICY)).toEqual({
      allowed: true,
      reasons: [],
    });

    for (let i = 0; i < 3; i++) await s.ready(s.b); // foreground work anywhere in the workspace counts
    expect((await s.metrics.experimentGate(s.a, 'engineer', POLICY)).reasons).toEqual([
      'foreground_backlog',
    ]);
    s.advance(31 * 60_000);
    expect((await s.metrics.experimentGate(s.a, 'engineer', POLICY)).reasons).toEqual([
      'foreground_backlog',
      'foreground_wait',
    ]);
    expect(
      (
        await s.metrics.experimentGate(s.a, 'engineer', {
          ...POLICY,
          maxReady: 10,
          maxWaitMs: 60 * 60_000,
        })
      ).allowed
    ).toBe(true);
    await failsWith(s.metrics.startExperiment(s.a, 'engineer', POLICY), 'policy_denied');
  });

  test('background quotas and failure streaks pause experiments; the window rolls', async () => {
    const s = await setup();
    await s.reg.registerBaseline({
      projectId: s.a,
      roleId: 'engineer',
      roleVersion: 1,
      files: BASE,
      by: 'owner',
    });
    for (let i = 0; i < 3; i++) await s.run(1);
    const e1 = await s.metrics.startExperiment(s.a, 'engineer', POLICY);
    await s.metrics.finishExperiment(e1, { costUsd: 1, outcome: 'rejected' });
    s.advance(1000);
    const e2 = await s.metrics.startExperiment(s.a, 'engineer', POLICY);
    expect((await s.metrics.experimentGate(s.a, 'engineer', POLICY)).reasons).toEqual([
      'quota_experiments',
    ]);
    await s.metrics.finishExperiment(e2, { costUsd: 4.5, outcome: 'failed' });
    await failsWith(
      s.metrics.finishExperiment(e2, { costUsd: 0, outcome: 'adopted' }),
      'invalid_transition'
    );
    expect((await s.metrics.experimentGate(s.a, 'engineer', POLICY)).reasons).toEqual([
      'quota_experiments',
      'quota_cost',
      'failure_streak',
    ]);

    s.advance(25 * 60 * 60_000); // a day later the quotas have rolled, the streak has not
    expect((await s.metrics.experimentGate(s.a, 'engineer', POLICY)).reasons).toEqual([
      'failure_streak',
    ]);
    const relaxed = { ...POLICY, maxConsecutiveFailures: 3 };
    const e3 = await s.metrics.startExperiment(s.a, 'engineer', relaxed);
    await s.metrics.finishExperiment(e3, { costUsd: 0.1, outcome: 'adopted' });
    s.advance(1000);
    expect((await s.metrics.experimentGate(s.a, 'engineer', POLICY)).allowed).toBe(true);
    await failsWith(s.metrics.experimentGate(newId(), 'engineer', POLICY), 'cross_scope_reference');
  });

  test('post-promotion check: insufficient samples, then a regression recommends rollback', async () => {
    const s = await setup();
    await s.reg.registerBaseline({
      projectId: s.a,
      roleId: 'engineer',
      roleVersion: 1,
      files: BASE,
      by: 'owner',
    });
    expect((await s.metrics.postPromotionCheck(s.a, 'engineer', { minSamples: 2 })).status).toBe(
      'no_parent'
    );
    await s.promoteV2();
    for (let i = 0; i < 2; i++) await s.run(1);
    await s.run(2, { success: false, firstPassCi: false, acceptedOutputMs: null });
    expect((await s.metrics.postPromotionCheck(s.a, 'engineer', { minSamples: 2 })).status).toBe(
      'insufficient_samples'
    );
    await s.run(2, { success: true, firstPassCi: false });
    const check = await s.metrics.postPromotionCheck(s.a, 'engineer', { minSamples: 2 });
    expect(check).toMatchObject({ status: 'regressed', recommendRollback: true });
    expect(check.regressions).toContain('successRate');
    expect(check.regressions).toContain('firstPassCiRate');
  });
});
