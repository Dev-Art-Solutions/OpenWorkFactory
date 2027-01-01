import { describe, expect, test } from 'bun:test';
import { FactoryError } from '@archon/factory-contracts';
import type { HarnessFiles, ProbeOutcome } from './harness-candidates';
import {
  BACKGROUND_PRIORITY,
  type CapacityPort,
  type EvaluationRequest,
  evaluateCandidates,
  type FixtureProbePort,
  type HeldOutFixture,
} from './harness-evaluation';

/** A permit pool like factory-inference's: a fixed limit, FIFO waiters, abortable waits. */
class FakePool implements CapacityPort {
  active = 0;
  peak = 0;
  granted: { label?: string; priority?: number }[] = [];
  private waiters: (() => void)[] = [];
  constructor(private limit: number) {}
  async acquire(request: Parameters<CapacityPort['acquire']>[0]) {
    while (this.active >= this.limit) {
      if (request.signal?.aborted) throw new FactoryError('retryable', 'cancelled while waiting');
      await new Promise<void>(resolve => {
        this.waiters.push(resolve);
        request.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    }
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
    this.granted.push({ label: request.label, priority: request.priority });
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.active -= 1;
        this.waiters.shift()?.();
      },
    };
  }
}

const FIXTURES: HeldOutFixture[] = [
  { id: 'fx-1', ref: 'fixture://1' },
  { id: 'fx-2', ref: 'fixture://2' },
  { id: 'fx-3', ref: 'fixture://3' },
];

const BASE: HarnessFiles = { 'system_prompt.md': 'base\n' };

/** Scores per harness label and fixture; delivered unless the score is null. */
function prober(
  table: Record<string, Record<string, number | null>>,
  opts: { delayMs?: number; throwOn?: string } = {}
) {
  const runs: string[] = [];
  const probe: FixtureProbePort = {
    async run(label, _files, fixture) {
      runs.push(`${label}@${fixture.id}`);
      await Bun.sleep(opts.delayMs ?? 3);
      if (opts.throwOn === `${label}@${fixture.id}`) throw new Error('executor crashed');
      const s = table[label]?.[fixture.id];
      const out: ProbeOutcome = {
        runRef: `run://${label}/${fixture.id}`,
        delivered: s !== null,
        metrics: { score: s ?? 0 },
        costUsd: 0.01,
      };
      return out;
    },
  };
  return { probe, runs };
}

const TABLE = {
  baseline: { 'fx-1': 0.5, 'fx-2': 0.6, 'fx-3': 0.4 },
  good: { 'fx-1': 0.7, 'fx-2': 0.7, 'fx-3': 0.5 },
  worse: { 'fx-1': 0.7, 'fx-2': 0.3, 'fx-3': 0.6 }, // mean gain > 0, one regression
  flat: { 'fx-1': 0.5, 'fx-2': 0.6, 'fx-3': 0.41 },
  broken: { 'fx-1': 0.9, 'fx-2': null, 'fx-3': 0.9 },
};

function request(
  over: Partial<EvaluationRequest> & Pick<EvaluationRequest, 'capacity' | 'probe'>
): EvaluationRequest {
  return {
    trainingTaskId: 'task-train',
    fixtures: FIXTURES,
    baseline: BASE,
    candidates: ['good', 'worse', 'flat', 'broken'].map(label => ({
      label,
      files: { 'system_prompt.md': `${label}\n` },
    })),
    slotKeys: ['profile:local', 'model:local:inkling'],
    project: 'p-1',
    maxRollouts: 100,
    minGain: 0.05,
    ...over,
  };
}

describe('held-out evaluation of harness candidates', () => {
  test('verdicts on held-out fixtures: better, worse, not better, gate failed; the best better one is recommended', async () => {
    const pool = new FakePool(4);
    const { probe, runs } = prober(TABLE);
    const report = await evaluateCandidates(request({ capacity: pool, probe }));
    const byLabel = Object.fromEntries(report.candidates.map(c => [c.label, c]));
    expect(byLabel.good?.verdict).toBe('better');
    expect(byLabel.good?.meanGain).toBeCloseTo(0.1333, 3);
    expect(byLabel.worse).toMatchObject({ verdict: 'worse', regressions: ['fx-2'] });
    expect(byLabel.flat?.verdict).toBe('not_better');
    expect(byLabel.broken).toMatchObject({ verdict: 'gate_failed', undelivered: ['fx-2'] });
    expect(report).toMatchObject({ recommendation: 'adopt', recommended: 'good', rollouts: 15 });
    expect(runs.filter(r => r.startsWith('baseline@'))).toHaveLength(3);
    expect(runs.some(r => r.includes('task-train'))).toBe(false);
    // Sequential by default, at background priority, and every permit released.
    expect(report.peakParallel).toBe(1);
    expect(pool.peak).toBe(1);
    expect(pool.active).toBe(0);
    expect(new Set(pool.granted.map(g => g.priority))).toEqual(new Set([BACKGROUND_PRIORITY]));
  });

  test('the larger gain wins; a fixture the baseline also failed does not gate', async () => {
    const table = {
      baseline: { 'fx-1': 0.5, 'fx-2': 0.6, 'fx-3': null },
      good: { 'fx-1': 0.7, 'fx-2': 0.7, 'fx-3': null },
      great: { 'fx-1': 0.9, 'fx-2': 0.9, 'fx-3': null },
    };
    const { probe } = prober(table);
    const report = await evaluateCandidates(
      request({
        capacity: new FakePool(1),
        probe,
        candidates: [
          { label: 'good', files: BASE },
          { label: 'great', files: BASE },
        ],
      })
    );
    expect(report.candidates.map(c => c.verdict)).toEqual(['better', 'better']);
    expect(report.recommended).toBe('great');
  });

  test('a probe that mutates its input cannot change the harness other runs see', async () => {
    const seen: string[] = [];
    const vandal: FixtureProbePort = {
      async run(label, files, fixture) {
        seen.push(files['system_prompt.md'] ?? '');
        files['system_prompt.md'] = 'vandalised';
        return {
          runRef: `run://${label}/${fixture.id}`,
          delivered: true,
          metrics: { score: 0.5 },
          costUsd: 0,
        };
      },
    };
    const baseline = { ...BASE };
    await evaluateCandidates(
      request({ capacity: new FakePool(1), probe: vandal, baseline, candidates: [] })
    );
    expect(seen).toEqual(['base\n', 'base\n', 'base\n']);
    expect(baseline).toEqual(BASE);
  });

  test('a worse-only field is rejected, never adopted', async () => {
    const { probe } = prober(TABLE);
    const report = await evaluateCandidates(
      request({ capacity: new FakePool(1), probe, candidates: [{ label: 'worse', files: BASE }] })
    );
    expect(report.recommendation).toBe('reject');
    expect(report.recommended).toBeUndefined();
    const none = await evaluateCandidates(
      request({ capacity: new FakePool(1), probe, candidates: [] })
    );
    expect(none).toMatchObject({ recommendation: 'none', rollouts: 3 });
  });

  test('bounded parallel use of shared capacity: never above maxParallel or the pool, waits for foreground', async () => {
    const pool = new FakePool(2);
    const { probe } = prober(TABLE, { delayMs: 5 });
    const report = await evaluateCandidates(request({ capacity: pool, probe, maxParallel: 3 }));
    expect(report.peakParallel).toBe(2); // the pool, not maxParallel, was the limit
    expect(pool.peak).toBe(2);
    expect(pool.active).toBe(0);

    const wide = new FakePool(10);
    const r2 = await evaluateCandidates(request({ capacity: wide, probe, maxParallel: 3 }));
    expect(r2.peakParallel).toBe(3);
    expect(wide.peak).toBe(3);

    // A foreground run holds the only slot: the experiment waits and starts after release.
    const busy = new FakePool(1);
    const fg = await busy.acquire({ keys: ['profile:local'], project: 'fg', priority: 0 });
    let done = false;
    const pending = evaluateCandidates(request({ capacity: busy, probe, candidates: [] })).then(
      r => {
        done = true;
        return r;
      }
    );
    await Bun.sleep(30);
    expect(done).toBe(false);
    expect(busy.granted).toHaveLength(1); // only the foreground permit
    fg.release();
    expect((await pending).rollouts).toBe(3);
    expect(busy.active).toBe(0);
  });

  test('budget limit: candidates beyond the rollout budget are skipped; a baseline over budget refuses', async () => {
    const { probe, runs } = prober(TABLE);
    const report = await evaluateCandidates(
      request({ capacity: new FakePool(1), probe, maxRollouts: 8 })
    );
    expect(report.rollouts).toBe(6); // baseline + one candidate × 3 fixtures
    expect(report.candidates.map(c => [c.label, c.verdict])).toEqual([
      ['good', 'better'],
      ['worse', 'skipped_budget'],
      ['flat', 'skipped_budget'],
      ['broken', 'skipped_budget'],
    ]);
    expect(runs).toHaveLength(6);
    await expect(
      evaluateCandidates(request({ capacity: new FakePool(1), probe, maxRollouts: 2 }))
    ).rejects.toMatchObject({
      code: 'budget_exceeded',
    });
  });

  test('held-out means held out; a crashed probe or a cancel still releases every slot', async () => {
    const { probe } = prober(TABLE);
    await expect(
      evaluateCandidates(
        request({
          capacity: new FakePool(1),
          probe,
          fixtures: [...FIXTURES, { id: 'task-train', ref: 'x' }],
        })
      )
    ).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(
      evaluateCandidates(request({ capacity: new FakePool(1), probe, fixtures: [] }))
    ).rejects.toMatchObject({
      code: 'validation_failed',
    });
    await expect(
      evaluateCandidates(
        request({ capacity: new FakePool(1), probe, fixtures: [FIXTURES[0]!, FIXTURES[0]!] })
      )
    ).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(
      evaluateCandidates(
        request({
          capacity: new FakePool(1),
          probe,
          candidates: [{ label: 'baseline', files: BASE }],
        })
      )
    ).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(
      evaluateCandidates(request({ capacity: new FakePool(1), probe, maxParallel: 0 }))
    ).rejects.toMatchObject({
      code: 'validation_failed',
    });

    const pool = new FakePool(2);
    const crash = prober(TABLE, { throwOn: 'worse@fx-2' });
    await expect(
      evaluateCandidates(request({ capacity: pool, probe: crash.probe, maxParallel: 2 }))
    ).rejects.toThrow('executor crashed');
    expect(pool.active).toBe(0);
    expect(crash.runs.length).toBeLessThan(15); // stopped early

    const cancelPool = new FakePool(1);
    const held = await cancelPool.acquire({ keys: ['k'], project: 'fg' });
    const ctl = new AbortController();
    const pending = evaluateCandidates(
      request({ capacity: cancelPool, probe, signal: ctl.signal })
    );
    setTimeout(() => ctl.abort(), 10);
    await expect(pending).rejects.toMatchObject({ code: 'retryable' });
    held.release();
    expect(cancelPool.active).toBe(0);
  });
});
