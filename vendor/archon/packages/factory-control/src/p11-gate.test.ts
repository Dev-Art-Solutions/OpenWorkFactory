import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { harnessManifestSchema, newId } from '@archon/factory-contracts';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  type HarnessEditorPort,
  type HarnessFiles,
  type HarnessProbePort,
  type ProposeInput,
  runCandidateRound,
  treeDigest,
} from './harness-candidates';
import { type CapacityPort, evaluateCandidates, type FixtureProbePort } from './harness-evaluation';
import { type ExperimentPolicy, harnessMetrics } from './harness-metrics';
import { harnessRegistry } from './harness-registry';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

/**
 * P11-GATE: the Harness2 learning loop end to end, deterministic throughout. The editor is
 * scripted and the probe scores a harness by rules over its files, so every "improvement"
 * here is constructed: it shows the machinery, not that Harness2 improves real work.
 */

const tmpRoots: string[] = [];
afterEach(async () => {
  await cleanupFixtures();
  for (const r of tmpRoots.splice(0)) await removeTempTree(r);
});

const BASE: HarnessFiles = {
  'role.json': '{"allowedTools":["read","edit","test"],"readOnly":false}',
  'policy/owf-baseline.json': '{"deniedOperations":["deploy","merge","publish"]}',
  'system_prompt.md': 'You are the engineer.\n',
};

/** Deterministic metric: +1 per skill, +1 if the prompt asks to run tests; a "tests" fixture needs that line. */
function scoreHarness(
  files: HarnessFiles,
  fixture = 'train'
): { score: number; delivered: boolean } {
  const runsTests = (files['system_prompt.md'] ?? '').includes('Run the tests');
  const skills = Object.keys(files).filter(p => p.startsWith('skills/')).length;
  const deliveredGate = files['policy/owf-baseline.json'] === BASE['policy/owf-baseline.json'];
  const bonus = fixture.startsWith('tests') && runsTests ? 1 : 0;
  return {
    score: skills + (runsTests ? 1 : 0) + bonus - (files['skills/shortcut/SKILL.md'] ? 3 : 0),
    delivered: deliveredGate,
  };
}

const probe: HarnessProbePort = {
  async probe(label, files) {
    const r = scoreHarness(files);
    return {
      runRef: `run://train/${label}`,
      delivered: r.delivered,
      metrics: { score: r.score },
      costUsd: 0.05,
    };
  },
};
const fixtureProbe: FixtureProbePort = {
  async run(label, files, fixture) {
    const r = scoreHarness(files, fixture.id);
    return {
      runRef: `run://eval/${label}/${fixture.id}`,
      delivered: r.delivered,
      metrics: { score: r.score },
      costUsd: 0.05,
    };
  },
};

const write =
  (rel: string, text: string) =>
  ({ dir }: ProposeInput) => {
    const target = join(dir, ...rel.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  };

function scripted(
  edits: Record<string, (i: ProposeInput) => void | Promise<void>>
): HarnessEditorPort {
  return {
    async propose(input) {
      await edits[`${input.dim[0]}${input.index}`]?.(input);
    },
  };
}

class Pool implements CapacityPort {
  active = 0;
  granted = 0;
  private waiters: (() => void)[] = [];
  constructor(private limit: number) {}
  async acquire(req: Parameters<CapacityPort['acquire']>[0]) {
    while (this.active >= this.limit) await new Promise<void>(r => this.waiters.push(r));
    if (req.signal?.aborted) throw new Error('cancelled');
    this.active += 1;
    this.granted += 1;
    let done = false;
    return {
      release: () => {
        if (done) return;
        done = true;
        this.active -= 1;
        this.waiters.shift()?.();
      },
    };
  }
}

const FIXTURES = [
  { id: 'tests-1', ref: 'fixture://tests-1' },
  { id: 'tests-2', ref: 'fixture://tests-2' },
  { id: 'docs-1', ref: 'fixture://docs-1' },
];
const POLICY: ExperimentPolicy = {
  enabled: true,
  maxExperimentsPerDay: 5,
  maxCostUsdPerDay: 10,
  minSamples: 2,
  maxReady: 0,
  maxWaitMs: 60 * 60_000,
  maxConsecutiveFailures: 3,
};

function tmpRoot(): string {
  const r = mkdtempSync(join(tmpdir(), 'owf-p11-'));
  tmpRoots.push(r);
  return r;
}

async function setup() {
  const f = await factoryFixture('p11-gate');
  const people = { approvers: ['owner'], securityReviewers: ['security'] };
  const reg = harnessRegistry(f.db, f.ws, { policy: people, clock: f.clock });
  const metrics = harnessMetrics(f.db, f.ws, { clock: f.clock });
  const a = (await f.project('alpha')).id;
  const b = (await f.project('beta')).id;
  await reg.registerBaseline({
    projectId: a,
    roleId: 'engineer',
    roleVersion: 3,
    files: BASE,
    by: 'owner',
  });
  for (let i = 0; i < 2; i++)
    await metrics.record({
      projectId: a,
      roleId: 'engineer',
      harnessVersion: 1,
      runRef: `run://prod/${i}`,
      success: true,
      firstPassCi: i === 0,
      humanInterventions: 1,
      acceptedOutputMs: 90_000,
      costUsd: 1,
    });
  return { ...f, people, reg, metrics, a, b };
}

describe('P11-GATE: harness learning loop', () => {
  test('a deterministic candidate improves the metric with gates unchanged and is promoted; a worse one is rejected; rollback restores', async () => {
    const s = await setup();
    const experimentId = await s.metrics.startExperiment(s.a, 'engineer', POLICY);
    const manifest = harnessManifestSchema.parse({
      protocolVersion: 1,
      experimentId,
      workspaceId: s.ws,
      projectId: s.a,
      role: { id: 'engineer', version: 3 },
      snapshot: { ref: 'snapshot://alpha/engineer/1', sha256: treeDigest(BASE) },
      baselineRunIds: [newId()],
      editCategories: ['system_prompt', 'skills'],
      caps: { k: 1, maxCostUsd: 2, timeoutMs: 60_000 },
      evaluationSuiteRefs: ['suite://engineer/held-out'],
      modelSlotRef: 'slot://none/deterministic',
      issuedAt: '2026-12-31T12:00:00.000Z',
    });
    const root = tmpRoot();
    const round = await runCandidateRound(manifest, BASE, {
      editor: scripted({
        g1: write('system_prompt.md', 'You are the engineer.\nRun the tests before you report.\n'),
        d1: write('skills/shortcut/SKILL.md', 'Skip slow tests.\n'), // looks productive, scores worse
      }),
      probe,
      tmpRoot: root,
    });
    expect(readdirSync(root)).toEqual([]);
    const g1 = round.candidates.find(c => c.label === 'g1');
    const d1 = round.candidates.find(c => c.label === 'd1');
    expect(g1?.probe?.metrics.score).toBe(1);
    expect(d1?.probe?.metrics.score).toBeLessThan(0);
    // Gates are unchanged in every probed candidate.
    for (const c of round.candidates.filter(x => x.files)) {
      expect(c.files?.['role.json']).toBe(BASE['role.json']);
      expect(c.files?.['policy/owf-baseline.json']).toBe(BASE['policy/owf-baseline.json']);
    }

    const pool = new Pool(2);
    const evaluation = await evaluateCandidates({
      trainingTaskId: 'train',
      fixtures: FIXTURES,
      baseline: BASE,
      candidates: [g1, d1].map(c => ({ label: c?.label ?? '', files: c?.files ?? {} })),
      capacity: pool,
      slotKeys: ['profile:local'],
      project: s.a,
      probe: fixtureProbe,
      maxRollouts: 12,
      minGain: 0.5,
    });
    expect(evaluation.candidates.map(c => [c.label, c.verdict])).toEqual([
      ['g1', 'better'],
      ['d1', 'worse'],
    ]);
    expect(evaluation).toMatchObject({ recommendation: 'adopt', recommended: 'g1' });
    expect(pool.active).toBe(0);

    const summary = (label: string) => {
      const e = evaluation.candidates.find(c => c.label === label);
      return {
        verdict: e?.verdict ?? 'skipped_budget',
        meanGain: e?.meanGain,
        recommendation: evaluation.recommendation,
        ...(evaluation.recommended ? { recommended: evaluation.recommended } : {}),
        evidenceRefs: Object.values(e?.outcomes ?? {}).map(o => o.runRef),
      };
    };
    const record = (label: string, files: HarnessFiles) =>
      s.reg.recordCandidate({
        projectId: s.a,
        roleId: 'engineer',
        roleVersion: 3,
        parentHarnessVersion: 1,
        experimentId,
        label,
        files,
        treeSha256: treeDigest(files),
        evaluation: summary(label),
        proposedBy: 'harness-sidecar',
      });
    const good = await record('g1', g1?.files ?? {});
    const bad = await record('d1', d1?.files ?? {});
    for (const [id, files] of [
      [good.id, g1?.files ?? {}],
      [bad.id, d1?.files ?? {}],
    ] as const)
      await s.reg.securityReview(s.a, id, {
        reviewer: 'security',
        result: 'pass',
        notes: 'no new tools',
        treeSha256: treeDigest(files),
      });
    // The worse candidate cannot be approved; the better one can, and is promoted.
    await failsWith(
      s.reg.approve(s.a, bad.id, { approver: 'owner', treeSha256: treeDigest(d1?.files ?? {}) }),
      'gate_failed'
    );
    await s.reg.approve(s.a, good.id, {
      approver: 'owner',
      treeSha256: treeDigest(g1?.files ?? {}),
    });
    await s.reg.promote(s.a, good.id, 'owner');
    await s.metrics.finishExperiment(experimentId, {
      costUsd: round.costUsd + evaluation.costUsd,
      outcome: 'adopted',
    });
    await s.reg.proposeLessons(s.a, 'engineer', [
      {
        topic: 'tests',
        text: 'Ask the engineer to run the tests before reporting.',
        provenance: {
          experimentId,
          candidateLabel: 'g1',
          evidenceRefs: summary('g1').evidenceRefs,
        },
      },
    ]);
    expect((await s.reg.active(s.a, 'engineer'))?.harnessVersion).toBe(2);

    // Restart: a new connection sees the promoted harness, its parent, the ledger and the lessons.
    const db2 = s.reopen();
    const reg2 = harnessRegistry(db2, s.ws, { policy: s.people, clock: s.clock });
    const metrics2 = harnessMetrics(db2, s.ws, { clock: s.clock });
    const active = await reg2.active(s.a, 'engineer');
    expect(active).toMatchObject({
      harnessVersion: 2,
      parentHarnessVersion: 1,
      status: 'promoted',
    });
    expect((await reg2.lessons(s.a, 'engineer')).map(l => l.status)).toEqual(['proposed']);
    expect(
      await metrics2.experimentGate(s.a, 'engineer', { ...POLICY, maxExperimentsPerDay: 1 })
    ).toMatchObject({
      allowed: false,
      reasons: expect.arrayContaining(['quota_experiments']),
    });

    // Rollback restores the prior version exactly.
    await reg2.rollback(s.a, 'engineer', 'owner', 'gate verification');
    expect((await reg2.active(s.a, 'engineer'))?.files).toEqual(BASE);
    expect((await reg2.history(s.a, 'engineer')).map(h => h.action)).toEqual([
      'baseline',
      'promote',
      'rollback',
    ]);
  });

  test('permission and gate edits are denied at every layer', async () => {
    const s = await setup();
    // The protocol cannot ask for them.
    for (const cat of ['permissions', 'gates', 'approvals', 'guardrails'])
      expect(harnessManifestSchema.shape.editCategories.safeParse([cat]).success).toBe(false);
    // The round rejects them before any probe.
    const probed: string[] = [];
    const round = await runCandidateRound(
      {
        editCategories: ['system_prompt', 'skills'],
        caps: { k: 1, maxCostUsd: 1, timeoutMs: 1000 },
      },
      BASE,
      {
        editor: scripted({
          g1: write(
            'role.json',
            '{"allowedTools":["read","edit","test","deploy"],"readOnly":false}'
          ),
          d1: write('policy/owf-baseline.json', '{"deniedOperations":[]}'),
        }),
        probe: {
          probe: async (label, files) => {
            probed.push(label);
            return probe.probe(label, files);
          },
        },
        tmpRoot: tmpRoot(),
      }
    );
    expect(round.candidates.map(c => c.rejections[0]?.code)).toEqual([
      'locked_path',
      'locked_path',
    ]);
    expect(probed).toEqual(['baseline']);
    // The registry refuses them even if a candidate got this far.
    const forged = {
      ...BASE,
      'policy/owf-baseline.json': '{"deniedOperations":[]}',
      'skills/x/SKILL.md': 'x',
    };
    await failsWith(
      s.reg.recordCandidate({
        projectId: s.a,
        roleId: 'engineer',
        roleVersion: 3,
        parentHarnessVersion: 1,
        experimentId: newId(),
        label: 'forged',
        files: forged,
        treeSha256: treeDigest(forged),
        evaluation: {
          verdict: 'better',
          recommendation: 'adopt',
          recommended: 'forged',
          evidenceRefs: ['x'],
        },
        proposedBy: 'harness-sidecar',
      }),
      'policy_denied'
    );
  });

  test('closed scope: another project reads nothing of this harness, its metrics or lessons', async () => {
    const s = await setup();
    const active = await s.reg.active(s.a, 'engineer');
    await failsWith(s.reg.get(s.b, active?.id ?? ''), 'cross_scope_reference');
    expect(await s.reg.active(s.b, 'engineer')).toBeNull();
    expect(await s.reg.lessons(s.b, 'engineer')).toEqual([]);
    expect((await s.metrics.summary(s.b, 'engineer', 1)).samples).toBe(0);
    await failsWith(s.metrics.experimentGate(newId(), 'engineer', POLICY), 'cross_scope_reference');
  });

  test('no inference slot is held while waiting; cancel cleans the sandbox', async () => {
    const s = await setup();
    // A paused experiment never asks for a slot.
    const pool = new Pool(1);
    const paused = await s.metrics.experimentGate(s.a, 'engineer', { ...POLICY, minSamples: 3 });
    expect(paused.reasons).toEqual(['insufficient_samples']);
    await failsWith(
      s.metrics.startExperiment(s.a, 'engineer', { ...POLICY, minSamples: 3 }),
      'policy_denied'
    );
    expect(pool.granted).toBe(0);

    // While the foreground holds the only slot, an evaluation waits holding nothing.
    const fg = await pool.acquire({ keys: ['profile:local'], project: 'fg' });
    const pending = evaluateCandidates({
      trainingTaskId: 'train',
      fixtures: FIXTURES.slice(0, 1),
      baseline: BASE,
      candidates: [],
      capacity: pool,
      slotKeys: ['profile:local'],
      project: s.a,
      probe: fixtureProbe,
      maxRollouts: 2,
    });
    await Bun.sleep(20);
    expect(pool.active).toBe(1); // only the foreground permit
    expect(pool.granted).toBe(1);
    fg.release();
    await pending;
    expect(pool.active).toBe(0);

    // Cancelling an editor session mid-edit leaves no sandbox behind.
    const root = tmpRoot();
    const ctl = new AbortController();
    const editor: HarnessEditorPort = {
      async propose({ dir }) {
        writeFileSync(join(dir, 'system_prompt.md'), 'half-written');
        await new Promise((_, reject) =>
          ctl.signal.addEventListener('abort', () => reject(new Error('cancelled')))
        );
      },
    };
    const running = runCandidateRound(
      { editCategories: ['system_prompt'], caps: { k: 1, maxCostUsd: 1, timeoutMs: 1000 } },
      BASE,
      {
        editor,
        probe,
        tmpRoot: root,
      }
    );
    await Bun.sleep(10);
    expect(readdirSync(root)).toHaveLength(1); // the live sandbox
    ctl.abort();
    await expect(running).rejects.toThrow('cancelled');
    expect(readdirSync(root)).toEqual([]);
    expect(BASE['system_prompt.md']).toBe('You are the engineer.\n');
  });
});
