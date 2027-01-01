import { FactoryError } from '@archon/factory-contracts';
import type { HarnessFiles, ProbeOutcome } from './harness-candidates';

/**
 * Held-out evaluation of harness candidates against the baseline (P11-03b).
 *
 * The candidates came out of one training task (P11-03a). Here the baseline and every
 * candidate run on the same held-out fixtures, which never include the training task
 * (that would score the candidate on the data it was tuned on).
 *
 * Shared capacity: every rollout holds one permit of the same pool the foreground uses
 * (factory-inference `PermitPool` satisfies `CapacityPort`), at background priority, and
 * releases it in `finally`. At most `maxParallel` rollouts run at once (default 1:
 * sequential). A busy pool means the experiment waits; it never pre-empts.
 *
 * Verdicts, per candidate:
 *   gate_failed  it failed to deliver on a fixture where the baseline delivered
 *   worse        it scored below the baseline on some fixture (beyond `maxRegression`), or
 *                lower on average
 *   not_better   no regression, but the mean gain is below `minGain`
 *   better       no regression, and the mean gain is at least `minGain`
 *   skipped_budget  not evaluated: the rollout budget ran out first (candidates are taken
 *                in the order given, so pass them best-first)
 * The recommendation is `adopt` for the best `better` candidate, `reject` when candidates
 * were evaluated and none is better, `none` when there was nothing to evaluate. Adoption
 * itself still needs the promotion approval of P11-04.
 */

export const BACKGROUND_PRIORITY = -10;

export interface CapacityPermit {
  release(): void;
}

export interface CapacityPort {
  acquire(request: {
    keys: readonly string[];
    project: string;
    priority?: number;
    signal?: AbortSignal;
    label?: string;
  }): Promise<CapacityPermit>;
}

export interface HeldOutFixture {
  id: string;
  ref: string;
}

export interface FixtureProbePort {
  run(label: string, files: HarnessFiles, fixture: HeldOutFixture): Promise<ProbeOutcome>;
}

export type CandidateVerdict = 'better' | 'not_better' | 'worse' | 'gate_failed' | 'skipped_budget';

export interface CandidateEvaluation {
  label: string;
  verdict: CandidateVerdict;
  meanGain?: number;
  regressions: string[];
  undelivered: string[];
  outcomes: Record<string, ProbeOutcome>;
}

export interface EvaluationReport {
  baseline: Record<string, ProbeOutcome>;
  candidates: CandidateEvaluation[];
  recommendation: 'adopt' | 'reject' | 'none';
  recommended?: string;
  rollouts: number;
  costUsd: number;
  peakParallel: number;
}

export interface EvaluationRequest {
  trainingTaskId: string;
  fixtures: readonly HeldOutFixture[];
  baseline: HarnessFiles;
  candidates: readonly { label: string; files: HarnessFiles }[];
  capacity: CapacityPort;
  slotKeys: readonly string[];
  project: string;
  probe: FixtureProbePort;
  maxParallel?: number;
  maxRollouts: number;
  minGain?: number;
  maxRegression?: number;
  signal?: AbortSignal;
}

const scoreOf = (p: ProbeOutcome) => p.metrics.score ?? 0;

export async function evaluateCandidates(req: EvaluationRequest): Promise<EvaluationReport> {
  const maxParallel = req.maxParallel ?? 1;
  const minGain = req.minGain ?? 0;
  const maxRegression = req.maxRegression ?? 0;
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > 8)
    throw new FactoryError('validation_failed', 'maxParallel must be an integer from 1 to 8');
  if (req.fixtures.length === 0)
    throw new FactoryError('validation_failed', 'held-out evaluation needs at least one fixture');
  const ids = req.fixtures.map(f => f.id);
  if (new Set(ids).size !== ids.length)
    throw new FactoryError('validation_failed', 'held-out fixtures repeat an id');
  if (ids.includes(req.trainingTaskId))
    throw new FactoryError(
      'validation_failed',
      `held-out fixtures include the training task ${req.trainingTaskId}`,
      false,
      {
        fixtureId: req.trainingTaskId,
      }
    );
  const labels = req.candidates.map(c => c.label);
  if (labels.includes('baseline') || new Set(labels).size !== labels.length)
    throw new FactoryError(
      'validation_failed',
      'candidate labels must be unique and not "baseline"'
    );

  const perRun = req.fixtures.length;
  if (perRun > req.maxRollouts)
    throw new FactoryError(
      'budget_exceeded',
      `the baseline alone needs ${perRun} rollouts; the budget is ${req.maxRollouts}`
    );
  const fit = Math.min(req.candidates.length, Math.floor((req.maxRollouts - perRun) / perRun));
  const evaluated = req.candidates.slice(0, fit);

  let active = 0;
  let peakParallel = 0;
  let rollouts = 0;
  let costUsd = 0;
  const jobs: { label: string; files: HarnessFiles; fixture: HeldOutFixture }[] = [];
  for (const c of [{ label: 'baseline', files: req.baseline }, ...evaluated])
    for (const fixture of req.fixtures) jobs.push({ label: c.label, files: c.files, fixture });
  const results = new Map<string, Record<string, ProbeOutcome>>();

  let next = 0;
  let failure: unknown;
  const worker = async () => {
    while (failure === undefined && next < jobs.length) {
      const job = jobs[next++];
      if (!job) return;
      let permit: CapacityPermit | undefined;
      try {
        permit = await req.capacity.acquire({
          keys: req.slotKeys,
          project: req.project,
          priority: BACKGROUND_PRIORITY,
          signal: req.signal,
          label: `harness:${job.label}:${job.fixture.id}`,
        });
        active += 1;
        peakParallel = Math.max(peakParallel, active);
        rollouts += 1;
        const out = await req.probe.run(job.label, { ...job.files }, job.fixture);
        costUsd += out.costUsd;
        const row = results.get(job.label) ?? {};
        row[job.fixture.id] = out;
        results.set(job.label, row);
      } catch (error) {
        failure ??= error;
      } finally {
        if (permit) {
          active -= 1;
          permit.release();
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(maxParallel, jobs.length) }, worker));
  if (failure !== undefined) throw failure;

  const base = results.get('baseline') ?? {};
  const candidates: CandidateEvaluation[] = evaluated.map(c => {
    const outcomes = results.get(c.label) ?? {};
    const undelivered = ids.filter(id => base[id]?.delivered && !outcomes[id]?.delivered);
    const gains = ids.map(
      id => scoreOf(outcomes[id] as ProbeOutcome) - scoreOf(base[id] as ProbeOutcome)
    );
    const regressions = ids.filter((_, i) => (gains[i] ?? 0) < -maxRegression);
    const meanGain = gains.reduce((a, b) => a + b, 0) / gains.length;
    const verdict: CandidateVerdict =
      undelivered.length > 0
        ? 'gate_failed'
        : regressions.length > 0 || meanGain < 0
          ? 'worse'
          : meanGain >= minGain && meanGain > 0
            ? 'better'
            : 'not_better';
    return { label: c.label, verdict, meanGain, regressions, undelivered, outcomes };
  });
  for (const c of req.candidates.slice(fit))
    candidates.push({
      label: c.label,
      verdict: 'skipped_budget',
      regressions: [],
      undelivered: [],
      outcomes: {},
    });

  const best = candidates
    .filter(c => c.verdict === 'better')
    .sort((a, b) => (b.meanGain ?? 0) - (a.meanGain ?? 0) || a.label.localeCompare(b.label))[0];
  return {
    baseline: base,
    candidates,
    recommendation: best ? 'adopt' : evaluated.length > 0 ? 'reject' : 'none',
    ...(best ? { recommended: best.label } : {}),
    rollouts,
    costUsd,
    peakParallel,
  };
}
