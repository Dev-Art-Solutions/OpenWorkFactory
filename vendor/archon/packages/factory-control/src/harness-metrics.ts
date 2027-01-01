import { FactoryError, newId } from '@archon/factory-contracts';
import { type FactoryDb, projectRepository } from '@archon/factory-store';
import { readyQueue } from './queue';

/**
 * Harness metrics and the adaptive experiment policy (P11-05).
 *
 * Each finished run of a role records what it achieved with the harness version it used:
 * success, first-pass CI, human interventions, time to an accepted output and cost. Versions
 * are compared on those numbers, in the direction that is better for each, and only once both
 * have at least `minSamples` runs; below that nothing is claimed either way.
 *
 * Experiments are background work. `experimentGate` lets one start only when all hold:
 *   - experiments are enabled for the workspace;
 *   - today's experiment count and cost are under their quotas (rolling 24 hours);
 *   - the active harness has at least `minSamples` measured runs (else there is no baseline);
 *   - the foreground is healthy: the ready queue is no longer than `maxReady` and nothing in it
 *     has waited longer than `maxWaitMs`;
 *   - the last `maxConsecutiveFailures` experiments did not all fail or get rejected.
 * Every reason that applies is reported, so a paused experiment says why.
 *
 * `postPromotionCheck` compares the active version with its parent; a regression recommends
 * a rollback, which still goes through the registry and its people (P11-04).
 */

export interface RunOutcome {
  projectId: string;
  roleId: string;
  harnessVersion: number;
  runRef: string;
  success: boolean;
  firstPassCi: boolean;
  humanInterventions: number;
  /** Null when no output was accepted. */
  acceptedOutputMs: number | null;
  costUsd: number;
}

export interface MetricsSummary {
  samples: number;
  successRate: number;
  firstPassCiRate: number;
  interventionsPerRun: number;
  medianAcceptedMs: number | null;
  meanCostUsd: number;
}

type MetricName = Exclude<keyof MetricsSummary, 'samples'>;
const HIGHER_IS_BETTER: Record<MetricName, boolean> = {
  successRate: true,
  firstPassCiRate: true,
  interventionsPerRun: false,
  medianAcceptedMs: false,
  meanCostUsd: false,
};

export interface VersionComparison {
  enoughSamples: boolean;
  baseline: MetricsSummary;
  candidate: MetricsSummary;
  gains: MetricName[];
  regressions: MetricName[];
}

export interface ExperimentPolicy {
  enabled: boolean;
  maxExperimentsPerDay: number;
  maxCostUsdPerDay: number;
  minSamples: number;
  maxReady: number;
  maxWaitMs: number;
  maxConsecutiveFailures: number;
}

export type PauseReason =
  | 'disabled'
  | 'quota_experiments'
  | 'quota_cost'
  | 'no_baseline'
  | 'insufficient_samples'
  | 'foreground_backlog'
  | 'foreground_wait'
  | 'failure_streak';

const DAY_MS = 24 * 60 * 60_000;

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

export function harnessMetrics(
  db: FactoryDb,
  workspaceId: string,
  options: { clock?: () => Date } = {}
) {
  const clock = options.clock ?? (() => new Date());
  const projects = projectRepository(db, workspaceId);

  async function requireProject(projectId: string): Promise<void> {
    if (!(await projects.get(projectId)))
      throw new FactoryError(
        'cross_scope_reference',
        `project ${projectId} is not in this workspace`
      );
  }

  async function summary(
    projectId: string,
    roleId: string,
    harnessVersion: number
  ): Promise<MetricsSummary> {
    await requireProject(projectId);
    const rows = (
      await db.query<{
        success: number;
        first_pass_ci: number;
        human_interventions: number;
        accepted_output_ms: number | null;
        cost_usd: number;
      }>(
        `SELECT success, first_pass_ci, human_interventions, accepted_output_ms, cost_usd FROM owf_harness_run_metrics
         WHERE workspace_id = $1 AND project_id = $2 AND role_id = $3 AND harness_version = $4`,
        [workspaceId, projectId, roleId, harnessVersion]
      )
    ).rows;
    const n = rows.length;
    const mean = (f: (r: (typeof rows)[number]) => number) =>
      n === 0 ? 0 : rows.reduce((a, r) => a + f(r), 0) / n;
    return {
      samples: n,
      successRate: mean(r => Number(r.success)),
      firstPassCiRate: mean(r => Number(r.first_pass_ci)),
      interventionsPerRun: mean(r => Number(r.human_interventions)),
      medianAcceptedMs: median(
        rows.filter(r => r.accepted_output_ms !== null).map(r => Number(r.accepted_output_ms))
      ),
      meanCostUsd: mean(r => Number(r.cost_usd)),
    };
  }

  async function compare(
    projectId: string,
    roleId: string,
    baselineVersion: number,
    candidateVersion: number,
    opts: { minSamples: number; tolerance?: number }
  ): Promise<VersionComparison> {
    const baseline = await summary(projectId, roleId, baselineVersion);
    const candidate = await summary(projectId, roleId, candidateVersion);
    const enoughSamples =
      baseline.samples >= opts.minSamples && candidate.samples >= opts.minSamples;
    const gains: MetricName[] = [];
    const regressions: MetricName[] = [];
    if (enoughSamples) {
      const tol = opts.tolerance ?? 0;
      for (const m of Object.keys(HIGHER_IS_BETTER) as MetricName[]) {
        const b = baseline[m];
        const c = candidate[m];
        if (b === null || c === null) continue;
        const delta = HIGHER_IS_BETTER[m] ? c - b : b - c;
        const scale = Math.max(Math.abs(b), 1e-9);
        if (delta / scale > tol) gains.push(m);
        else if (delta / scale < -tol) regressions.push(m);
      }
    }
    return { enoughSamples, baseline, candidate, gains, regressions };
  }

  async function activeAndParent(
    projectId: string,
    roleId: string
  ): Promise<{ active: number; parent: number | null } | null> {
    const row = (
      await db.query<{ harness_version: number }>(
        `SELECT harness_version FROM owf_harness_promotions
         WHERE workspace_id = $1 AND project_id = $2 AND role_id = $3 ORDER BY seq DESC LIMIT 1`,
        [workspaceId, projectId, roleId]
      )
    ).rows[0];
    if (!row) return null;
    const active = Number(row.harness_version);
    const parent = (
      await db.query<{ parent_harness_version: number | null }>(
        `SELECT parent_harness_version FROM owf_harness_candidates
         WHERE workspace_id = $1 AND project_id = $2 AND role_id = $3 AND harness_version = $4`,
        [workspaceId, projectId, roleId, active]
      )
    ).rows[0]?.parent_harness_version;
    return { active, parent: parent === null || parent === undefined ? null : Number(parent) };
  }

  return {
    /** One finished run. Recording the same run twice is a no-op; a different record for it is a conflict. */
    async record(o: RunOutcome): Promise<{ created: boolean }> {
      await requireProject(o.projectId);
      if (!Number.isInteger(o.humanInterventions) || o.humanInterventions < 0 || o.costUsd < 0)
        throw new FactoryError('validation_failed', 'interventions and cost must be non-negative');
      if (o.acceptedOutputMs !== null && (o.acceptedOutputMs < 0 || !o.success))
        throw new FactoryError(
          'validation_failed',
          'an accepted output time needs a successful run'
        );
      const values = [
        o.projectId,
        o.roleId,
        o.harnessVersion,
        o.success ? 1 : 0,
        o.firstPassCi ? 1 : 0,
        o.humanInterventions,
        o.acceptedOutputMs,
        o.costUsd,
      ];
      const existing = (
        await db.query<{
          project_id: string;
          role_id: string;
          harness_version: number;
          success: number;
          first_pass_ci: number;
          human_interventions: number;
          accepted_output_ms: number | null;
          cost_usd: number;
        }>(
          `SELECT project_id, role_id, harness_version, success, first_pass_ci, human_interventions, accepted_output_ms, cost_usd
           FROM owf_harness_run_metrics WHERE workspace_id = $1 AND run_ref = $2`,
          [workspaceId, o.runRef]
        )
      ).rows[0];
      if (existing) {
        const same = [
          existing.project_id,
          existing.role_id,
          Number(existing.harness_version),
          Number(existing.success),
          Number(existing.first_pass_ci),
          Number(existing.human_interventions),
          existing.accepted_output_ms === null ? null : Number(existing.accepted_output_ms),
          Number(existing.cost_usd),
        ].every((v, i) => v === values[i]);
        if (!same)
          throw new FactoryError('conflict', `run ${o.runRef} was already recorded differently`);
        return { created: false };
      }
      await db.query(
        `INSERT INTO owf_harness_run_metrics (id, workspace_id, project_id, role_id, harness_version, run_ref, success,
           first_pass_ci, human_interventions, accepted_output_ms, cost_usd, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          newId(),
          workspaceId,
          o.projectId,
          o.roleId,
          o.harnessVersion,
          o.runRef,
          ...values.slice(3),
          clock().toISOString(),
        ]
      );
      return { created: true };
    },

    summary,
    compare,

    /** Whether a background experiment may start now, and every reason it may not. */
    async experimentGate(
      projectId: string,
      roleId: string,
      policy: ExperimentPolicy
    ): Promise<{ allowed: boolean; reasons: PauseReason[] }> {
      await requireProject(projectId);
      const reasons: PauseReason[] = [];
      if (!policy.enabled) reasons.push('disabled');
      const since = new Date(clock().getTime() - DAY_MS).toISOString();
      const today = (
        await db.query<{ n: number; cost: number | null }>(
          'SELECT COUNT(*) AS n, SUM(cost_usd) AS cost FROM owf_harness_experiments WHERE workspace_id = $1 AND started_at >= $2',
          [workspaceId, since]
        )
      ).rows[0];
      if (Number(today?.n ?? 0) >= policy.maxExperimentsPerDay) reasons.push('quota_experiments');
      if (Number(today?.cost ?? 0) >= policy.maxCostUsdPerDay) reasons.push('quota_cost');

      const versions = await activeAndParent(projectId, roleId);
      if (!versions) reasons.push('no_baseline');
      else if ((await summary(projectId, roleId, versions.active)).samples < policy.minSamples)
        reasons.push('insufficient_samples');

      const queue = await readyQueue(db, workspaceId, { clock });
      if (queue.length > policy.maxReady) reasons.push('foreground_backlog');
      if (queue.some(e => e.waitedMs > policy.maxWaitMs)) reasons.push('foreground_wait');

      if (policy.maxConsecutiveFailures > 0) {
        const recent = (
          await db.query<{ outcome: string | null }>(
            `SELECT outcome FROM owf_harness_experiments
             WHERE workspace_id = $1 AND project_id = $2 AND role_id = $3 AND finished_at IS NOT NULL
             ORDER BY finished_at DESC, id DESC LIMIT $4`,
            [workspaceId, projectId, roleId, policy.maxConsecutiveFailures]
          )
        ).rows;
        if (
          recent.length === policy.maxConsecutiveFailures &&
          recent.every(r => r.outcome !== 'adopted')
        )
          reasons.push('failure_streak');
      }
      return { allowed: reasons.length === 0, reasons };
    },

    /** Start an experiment only if the gate allows it; it counts against today's quota at once. */
    async startExperiment(
      projectId: string,
      roleId: string,
      policy: ExperimentPolicy
    ): Promise<string> {
      const gate = await this.experimentGate(projectId, roleId, policy);
      if (!gate.allowed)
        throw new FactoryError(
          'policy_denied',
          `harness experiment paused: ${gate.reasons.join(', ')}`,
          false,
          {
            reasons: gate.reasons,
          }
        );
      const id = newId();
      await db.query(
        'INSERT INTO owf_harness_experiments (id, workspace_id, project_id, role_id, started_at) VALUES ($1, $2, $3, $4, $5)',
        [id, workspaceId, projectId, roleId, clock().toISOString()]
      );
      return id;
    },

    async finishExperiment(
      id: string,
      result: { costUsd: number; outcome: 'adopted' | 'rejected' | 'failed' }
    ): Promise<void> {
      const updated = await db.query(
        `UPDATE owf_harness_experiments SET finished_at = $1, cost_usd = $2, outcome = $3
         WHERE workspace_id = $4 AND id = $5 AND finished_at IS NULL`,
        [clock().toISOString(), result.costUsd, result.outcome, workspaceId, id]
      );
      if ((updated.rowCount ?? 0) === 0)
        throw new FactoryError('invalid_transition', `experiment ${id} is unknown or finished`);
    },

    /** Compare the active harness with its parent once both have enough runs. */
    async postPromotionCheck(
      projectId: string,
      roleId: string,
      opts: { minSamples: number; tolerance?: number }
    ) {
      await requireProject(projectId);
      const versions = await activeAndParent(projectId, roleId);
      if (!versions || versions.parent === null)
        return {
          status: 'no_parent' as const,
          gains: [] as MetricName[],
          regressions: [] as MetricName[],
        };
      const cmp = await compare(projectId, roleId, versions.parent, versions.active, opts);
      const status = !cmp.enoughSamples
        ? 'insufficient_samples'
        : cmp.regressions.length > 0
          ? 'regressed'
          : 'ok';
      return {
        status,
        gains: cmp.gains,
        regressions: cmp.regressions,
        recommendRollback: status === 'regressed',
      };
    },
  };
}
