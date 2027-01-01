import { afterEach, describe, expect, test } from 'bun:test';
import { newId } from '@archon/factory-contracts';
import { createWorkspace, projectRepository } from '@archon/factory-store';
import { type HarnessFiles, treeDigest } from './harness-candidates';
import { type HarnessEvaluationSummary, harnessRegistry } from './harness-registry';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

afterEach(cleanupFixtures);

const BASE: HarnessFiles = {
  'role.json': '{"allowedTools":["read","edit","test"]}',
  'policy/owf-baseline.json': '{"deniedOperations":["deploy","merge"]}',
  'system_prompt.md': 'You are the engineer.\n',
};
const NEXT: HarnessFiles = {
  ...BASE,
  'skills/test-first/SKILL.md': 'Write the failing test first.\n',
};
const ADOPT: HarnessEvaluationSummary = {
  verdict: 'better',
  meanGain: 0.13,
  recommendation: 'adopt',
  recommended: 'm1',
  evidenceRefs: ['run://eval/1'],
};
const POLICY = { approvers: ['owner'], securityReviewers: ['security'] };

async function setup() {
  const f = await factoryFixture('harness-registry');
  const reg = harnessRegistry(f.db, f.ws, { policy: POLICY, clock: f.clock });
  const a = (await f.project('alpha')).id;
  const b = (await f.project('beta')).id;
  await reg.registerBaseline({
    projectId: a,
    roleId: 'engineer',
    roleVersion: 3,
    files: BASE,
    by: 'owner',
  });
  const propose = (over: Partial<Parameters<typeof reg.recordCandidate>[0]> = {}) =>
    reg.recordCandidate({
      projectId: a,
      roleId: 'engineer',
      roleVersion: 3,
      parentHarnessVersion: 1,
      experimentId: newId(),
      label: 'm1',
      files: NEXT,
      evaluation: ADOPT,
      proposedBy: 'harness-sidecar',
      ...over,
      treeSha256: over.treeSha256 ?? treeDigest(over.files ?? NEXT),
    });
  return { ...f, reg, a, b, propose };
}

describe('harness version registry', () => {
  test('candidate → security review → approval → promotion → rollback, with history', async () => {
    const s = await setup();
    const c = await s.propose();
    expect(c.harnessVersion).toBe(2);
    expect((await s.reg.get(s.a, c.id)).status).toBe('proposed');
    expect((await s.reg.active(s.a, 'engineer'))?.harnessVersion).toBe(1);

    const tree = treeDigest(NEXT);
    await s.reg.securityReview(s.a, c.id, {
      reviewer: 'security',
      result: 'pass',
      notes: 'no new tools',
      treeSha256: tree,
    });
    await s.reg.approve(s.a, c.id, { approver: 'owner', treeSha256: tree });
    expect(await s.reg.promote(s.a, c.id, 'owner')).toEqual({ harnessVersion: 2 });
    const active = await s.reg.active(s.a, 'engineer');
    expect(active).toMatchObject({
      harnessVersion: 2,
      parentHarnessVersion: 1,
      status: 'promoted',
      treeSha256: tree,
    });
    expect(active?.files['skills/test-first/SKILL.md']).toBe('Write the failing test first.\n');

    expect(await s.reg.rollback(s.a, 'engineer', 'owner', 'first-pass CI dropped')).toEqual({
      harnessVersion: 1,
    });
    expect((await s.reg.active(s.a, 'engineer'))?.files).toEqual(BASE);
    expect((await s.reg.get(s.a, c.id)).status).toBe('rolled_back');
    expect((await s.reg.history(s.a, 'engineer')).map(h => [h.action, h.harnessVersion])).toEqual([
      ['baseline', 1],
      ['promote', 2],
      ['rollback', 1],
    ]);
    await failsWith(s.reg.rollback(s.a, 'engineer', 'owner', 'again'), 'invalid_transition');
    // A rolled-back candidate keeps its approval record but cannot be promoted again.
    await failsWith(s.reg.promote(s.a, c.id, 'owner'), 'gate_failed');
  });

  test('unauthorized promotion is refused at every step', async () => {
    const s = await setup();
    const c = await s.propose();
    const tree = treeDigest(NEXT);
    // Promotion before approval and review.
    await failsWith(s.reg.promote(s.a, c.id, 'owner'), 'gate_failed');
    // Approval without a passing security review.
    await failsWith(
      s.reg.approve(s.a, c.id, { approver: 'owner', treeSha256: tree }),
      'gate_failed'
    );
    // Reviewers and approvers must be configured, and not the proposer.
    await failsWith(
      s.reg.securityReview(s.a, c.id, {
        reviewer: 'mallory',
        result: 'pass',
        notes: '',
        treeSha256: tree,
      }),
      'policy_denied'
    );
    const self = harnessRegistry(s.db, s.ws, {
      policy: { approvers: ['harness-sidecar'], securityReviewers: ['harness-sidecar'] },
      clock: s.clock,
    });
    await failsWith(
      self.securityReview(s.a, c.id, {
        reviewer: 'harness-sidecar',
        result: 'pass',
        notes: '',
        treeSha256: tree,
      }),
      'policy_denied'
    );
    // A review or approval of another tree is stale.
    await failsWith(
      s.reg.securityReview(s.a, c.id, {
        reviewer: 'security',
        result: 'pass',
        notes: '',
        treeSha256: 'f'.repeat(64),
      }),
      'stale_approval'
    );
    await s.reg.securityReview(s.a, c.id, {
      reviewer: 'security',
      result: 'pass',
      notes: '',
      treeSha256: tree,
    });
    await failsWith(
      self.approve(s.a, c.id, { approver: 'harness-sidecar', treeSha256: tree }),
      'policy_denied'
    );
    await failsWith(
      s.reg.approve(s.a, c.id, { approver: 'mallory', treeSha256: tree }),
      'policy_denied'
    );
    await failsWith(
      s.reg.approve(s.a, c.id, { approver: 'owner', treeSha256: 'f'.repeat(64) }),
      'stale_approval'
    );
    expect((await s.reg.active(s.a, 'engineer'))?.harnessVersion).toBe(1);

    // An evaluation that does not recommend this candidate cannot be approved.
    for (const evaluation of [
      { ...ADOPT, verdict: 'worse' as const },
      { ...ADOPT, recommendation: 'reject' as const },
      { ...ADOPT, recommended: 'g1' },
    ]) {
      const other = await s.propose({
        evaluation,
        files: { ...NEXT, 'memory/m.md': `${Math.random()}` },
      });
      const t = treeDigest((await s.reg.get(s.a, other.id)).files);
      await s.reg.securityReview(s.a, other.id, {
        reviewer: 'security',
        result: 'pass',
        notes: '',
        treeSha256: t,
      });
      await failsWith(
        s.reg.approve(s.a, other.id, { approver: 'owner', treeSha256: t }),
        'gate_failed'
      );
    }

    // A failing review rejects it for good.
    const bad = await s.propose({ files: { ...NEXT, 'plugins/p.ts': 'x' } });
    const bt = treeDigest((await s.reg.get(s.a, bad.id)).files);
    await s.reg.securityReview(s.a, bad.id, {
      reviewer: 'security',
      result: 'fail',
      notes: 'runs a shell',
      treeSha256: bt,
    });
    expect((await s.reg.get(s.a, bad.id)).status).toBe('rejected');
    await failsWith(
      s.reg.approve(s.a, bad.id, { approver: 'owner', treeSha256: bt }),
      'invalid_transition'
    );
  });

  test('locked paths, stale parents and mismatched digests never become candidates', async () => {
    const s = await setup();
    await failsWith(
      s.propose({
        files: { ...NEXT, 'role.json': '{"allowedTools":["deploy"]}' },
        treeSha256: treeDigest({ ...NEXT, 'role.json': '{"allowedTools":["deploy"]}' }),
      }),
      'policy_denied'
    );
    await failsWith(s.propose({ treeSha256: 'a'.repeat(64) }), 'validation_failed');
    await failsWith(s.propose({ files: BASE, treeSha256: treeDigest(BASE) }), 'validation_failed');
    await failsWith(s.propose({ parentHarnessVersion: 7 }), 'version_conflict');
    await failsWith(s.propose({ roleId: 'writer' }), 'dependency_not_ready');

    // Two approved siblings: once one is promoted, the other's parent is no longer active.
    const tree = treeDigest(NEXT);
    const one = await s.propose();
    const twoFiles = { ...NEXT, 'memory/m.md': 'x' };
    const two = await s.propose({ files: twoFiles, treeSha256: treeDigest(twoFiles) });
    for (const [id, t] of [
      [one.id, tree],
      [two.id, treeDigest(twoFiles)],
    ] as const) {
      await s.reg.securityReview(s.a, id, {
        reviewer: 'security',
        result: 'pass',
        notes: '',
        treeSha256: t,
      });
      await s.reg.approve(s.a, id, { approver: 'owner', treeSha256: t });
    }
    await s.reg.promote(s.a, one.id, 'owner');
    await failsWith(s.reg.promote(s.a, two.id, 'owner'), 'stale_approval');
    await failsWith(
      s.reg.registerBaseline({
        projectId: s.a,
        roleId: 'engineer',
        roleVersion: 3,
        files: BASE,
        by: 'owner',
      }),
      'conflict'
    );
  });

  test('cross-project and cross-workspace access is denied and reveals nothing', async () => {
    const s = await setup();
    const c = await s.propose();
    const tree = treeDigest(NEXT);
    await failsWith(s.reg.get(s.b, c.id), 'cross_scope_reference');
    await failsWith(
      s.reg.securityReview(s.b, c.id, {
        reviewer: 'security',
        result: 'pass',
        notes: '',
        treeSha256: tree,
      }),
      'cross_scope_reference'
    );
    await failsWith(
      s.reg.approve(s.b, c.id, { approver: 'owner', treeSha256: tree }),
      'cross_scope_reference'
    );
    await failsWith(s.reg.promote(s.b, c.id, 'owner'), 'cross_scope_reference');
    expect(await s.reg.active(s.b, 'engineer')).toBeNull(); // beta has its own, empty, history
    await failsWith(s.propose({ projectId: s.b }), 'dependency_not_ready');

    const ws2 = newId();
    await createWorkspace(s.db, {
      schemaVersion: 1,
      id: ws2,
      name: 'other',
      integrationConfigRefs: [],
      policies: {},
      createdAt: '2026-12-31T00:00:00.000Z',
    });
    const foreign = harnessRegistry(s.db, ws2, { policy: POLICY, clock: s.clock });
    await failsWith(foreign.get(s.a, c.id), 'cross_scope_reference');
    await failsWith(foreign.active(s.a, 'engineer'), 'cross_scope_reference');
    await failsWith(foreign.proposeLessons(s.a, 'engineer', []), 'cross_scope_reference');
    const p2 = await projectRepository(s.db, ws2).create({
      schemaVersion: 1,
      id: newId(),
      workspaceId: ws2,
      name: 'gamma',
      sourceRef: 'local:gamma',
      repositoryRefs: [],
      knowledgeRefs: [],
      workflowProfile: 'engineering',
      priorityWeight: 0,
      maxActiveTasks: 10,
      enabled: true,
      privacyPolicy: 'local_only',
    } as Parameters<ReturnType<typeof projectRepository>['create']>[0]);
    await failsWith(foreign.get(p2.id, c.id), 'cross_scope_reference');
    await failsWith(s.reg.active(p2.id, 'engineer'), 'cross_scope_reference');
  });

  test('lessons are scoped proposals with provenance: duplicates skipped, conflicts flagged', async () => {
    const s = await setup();
    const prov = { experimentId: newId(), candidateLabel: 'm1', evidenceRefs: ['run://eval/1'] };
    const first = await s.reg.proposeLessons(s.a, 'engineer', [
      { topic: 'tests', text: 'Write the failing test first.', provenance: prov },
      { topic: 'diffs', text: 'Read your own diff before reporting.', provenance: prov },
    ]);
    expect(first.proposed.map(p => p.status)).toEqual(['proposed', 'proposed']);
    const again = await s.reg.proposeLessons(s.a, 'engineer', [
      { topic: 'Tests', text: '  write the failing   test first. ', provenance: prov },
      { topic: 'tests', text: 'Skip tests for small changes.', provenance: prov },
    ]);
    expect(again.duplicates).toBe(1);
    expect(again.proposed).toHaveLength(1);
    expect(again.proposed[0]).toMatchObject({
      status: 'conflict',
      conflictsWith: [first.proposed[0]?.id],
    });
    expect(
      (await s.reg.lessons(s.a, 'engineer')).map(l => `${l.topic}:${l.status}`).sort()
    ).toEqual(['diffs:proposed', 'tests:conflict', 'tests:proposed']);
    expect(await s.reg.lessons(s.b, 'engineer')).toEqual([]);
    await failsWith(
      s.reg.proposeLessons(s.a, 'engineer', [
        { topic: 't', text: 'x', provenance: { ...prov, evidenceRefs: [] } },
      ]),
      'validation_failed'
    );
  });
});
