import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import {
  type BuildPolicy,
  type Defect,
  FactoryError,
  type GateVerdict,
  type KnowledgeCandidate,
  type QaInventory,
  type QaTestKind,
  buildPolicySchema,
  defectSchema,
  newId,
  qaInventorySchema,
} from '@archon/factory-contracts';
import type { ArtifactRepository, FactoryDb } from '@archon/factory-store';
import { type BuildRunInput, type BuildRunResult, buildRunner } from './build-runner';
import { isolatedRun } from './qa-web';

/**
 * Backend and regression QA (roles §6.1 QA, §6.2 step 6, gate G4). QA runs the project's
 * full configured regression on the verified head, and says what it does not cover.
 *
 * - **Full regression.** Every suite in the project's test inventory must be a G4 step of the
 *   approved QA policy; a policy that leaves one out is refused, so a partial run cannot pass
 *   as the regression. Each step writes a JUnit report.
 * - **API and database integration.** Each run gets a fresh database file in its own scratch
 *   folder, seeded from a test fixture committed in the repository (`OWF_QA_DB`,
 *   `OWF_QA_SEED`), and a free loopback port. A policy that names a database server of its
 *   own (`DATABASE_URL`, `PGHOST` and the like) is refused: QA never reaches a real database.
 * - **Coverage evidence.** Results are matched to the inventory. A listed test that did not
 *   run blocks the gate (its evidence is missing). A capability with no test, or without a
 *   test of a kind it needs, is reported as missing coverage, with a knowledge proposal to
 *   update the inventory; so is a test that ran but is not listed.
 * - **Defects.** Each failed test becomes a structured defect: steps, expected, actual, the
 *   environment and its evidence, with a severity from its capability's risk and a
 *   fingerprint stable across runs.
 */

export interface JunitCase {
  suite: string;
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  message: string;
}

export interface CoverageEvidence {
  /** Listed tests that did not run: their evidence is missing. */
  notRun: { suite: string; name: string }[];
  /** Capabilities with no test, or without every kind they need. */
  uncovered: { capability: string; missingKinds: QaTestKind[] }[];
  /** Tests that ran but are not in the inventory. */
  unlisted: { suite: string; name: string }[];
}

export interface RegressionResult {
  status: GateVerdict;
  build: BuildRunResult;
  results: JunitCase[];
  defects: Defect[];
  coverage: CoverageEvidence;
  coverageArtifactId: string;
  /** A proposal to update the test inventory, when coverage is missing. */
  knowledgeProposal: KnowledgeCandidate | null;
  reason?: 'listed_tests_not_run' | 'report_missing';
}

const PRODUCTION_DB_ENV =
  /^(DATABASE_URL|DB_HOST|DB_URL|PG[A-Z]*|MYSQL_[A-Z_]*|MONGO[A-Z_]*|REDIS_URL)$/;

const unescape = (text: string) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&');

function attr(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
  return match ? unescape(match[1]) : undefined;
}

/**
 * The test cases of a JUnit XML report: each `<testcase>`, failed when it holds a `<failure>`
 * or `<error>`, skipped when it holds `<skipped>`. Enough of JUnit for test reports, not XML.
 */
export function parseJunit(xml: string, suite: string): JunitCase[] {
  const cases: JunitCase[] = [];
  const pattern = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const match of xml.matchAll(pattern)) {
    const head = `<testcase${match[1]}>`;
    const name = attr(head, 'name');
    if (name === undefined)
      throw new FactoryError('validation_failed', 'a JUnit test case has no name');
    const body = match[3] ?? '';
    const failure = body.match(/<(failure|error)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/);
    const skipped = /<skipped\b/.test(body);
    cases.push({
      suite,
      name,
      status: failure ? 'failed' : skipped ? 'skipped' : 'passed',
      message: failure
        ? (attr(`<x${failure[2]}>`, 'message') ?? unescape(failure[4] ?? '').trim()).slice(0, 4000)
        : '',
    });
  }
  return cases;
}

/** Which inventory tests ran, which did not, and what the inventory leaves uncovered. */
export function coverageOf(inventory: QaInventory, results: JunitCase[]): CoverageEvidence {
  const ran = new Set(
    results.filter(r => r.status !== 'skipped').map(r => `${r.suite}\0${r.name}`)
  );
  const listed = new Set(
    inventory.capabilities.flatMap(c => c.tests.map(t => `${t.suite}\0${t.name}`))
  );
  const notRun = inventory.capabilities
    .flatMap(c => c.tests)
    .filter(t => !ran.has(`${t.suite}\0${t.name}`))
    .map(t => ({ suite: t.suite, name: t.name }));
  const uncovered = inventory.capabilities
    .map(c => ({
      capability: c.id,
      missingKinds: c.needs.filter(k => !c.tests.some(t => t.kind === k)),
    }))
    .filter(u => u.missingKinds.length > 0);
  const unlisted = results
    .filter(r => !listed.has(`${r.suite}\0${r.name}`))
    .map(r => ({ suite: r.suite, name: r.name }));
  return { notRun, uncovered, unlisted };
}

function proposal(
  inventory: QaInventory,
  coverage: CoverageEvidence,
  commit: string
): KnowledgeCandidate | null {
  if (coverage.uncovered.length === 0 && coverage.unlisted.length === 0) return null;
  const lines = [
    `Test inventory v${inventory.version} of project ${inventory.projectId}, checked at ${commit}.`,
    '',
  ];
  if (coverage.uncovered.length > 0) {
    lines.push('Missing coverage:');
    for (const u of coverage.uncovered)
      lines.push(`- ${u.capability}: no ${u.missingKinds.join(', ')} test`);
    lines.push('');
  }
  if (coverage.unlisted.length > 0) {
    lines.push('Tests that ran but are not in the inventory:');
    for (const u of coverage.unlisted) lines.push(`- ${u.suite}: ${u.name}`);
  }
  return {
    category: 'test-inventory',
    title: `Test inventory gaps for ${inventory.projectId} at ${commit.slice(0, 12)}`,
    body: lines.join('\n').trim(),
    sourceRef: `commit:${commit}`,
    author: 'qa',
  };
}

const SEVERITY = { high: 'blocker', medium: 'major', low: 'minor' } as const;

export function regressionRunner(
  db: FactoryDb,
  workspaceId: string,
  options: {
    artifacts: ArtifactRepository;
    executor: { name: string; version: string };
    clock?: () => Date;
    env?: Record<string, string | undefined>;
  }
) {
  const builds = buildRunner(db, workspaceId, options);

  function repoFile(worktree: string, path: string): Buffer | undefined {
    const full = join(worktree, ...path.split(/[\\/]/));
    try {
      if (!lstatSync(full).isFile()) return undefined;
      if (!realpathSync(full).startsWith(realpathSync(worktree) + sep)) return undefined;
      return readFileSync(full);
    } catch {
      return undefined;
    }
  }

  return {
    async run(
      input: Omit<BuildRunInput, 'executorEnv'> & {
        inventory: unknown;
        /** The change the defects are about. */
        changeId: string;
        /** The committed test fixture the fresh database is seeded from, relative to the repo. */
        seed: string;
        scratchRoot: string;
      }
    ): Promise<RegressionResult> {
      const inventory = qaInventorySchema.parse(input.inventory);
      const policy: BuildPolicy = buildPolicySchema.parse(input.policy);
      for (const suite of inventory.suites) {
        const step = policy.steps.find(s => s.name === suite.step);
        if (
          !step ||
          step.gate !== 'G4' ||
          !step.required ||
          !(step.reports ?? []).includes(suite.report)
        )
          throw new FactoryError(
            'validation_failed',
            `the QA policy does not run suite ${suite.id} as a required G4 step reporting ${suite.report}`,
            false,
            { suite: suite.id }
          );
      }
      const banned = Object.keys(policy.env).filter(k => PRODUCTION_DB_ENV.test(k));
      if (banned.length > 0)
        throw new FactoryError('policy_denied', 'QA never reaches a real database', false, {
          banned,
        });

      const seed = repoFile(input.worktree, input.seed);
      if (!seed)
        throw new FactoryError(
          'validation_failed',
          `the seed ${input.seed} is not a file of the repository`
        );
      const isolated = await isolatedRun(input);
      if (!isolated.checks.every(c => c.ok))
        throw new FactoryError('gate_failed', 'the QA run cannot be isolated', false, {
          checks: isolated.checks,
        });
      const seedCopy = join(isolated.scratch, 'seed');
      copyFileSync(join(input.worktree, ...input.seed.split(/[\\/]/)), seedCopy);
      const executorEnv = {
        ...isolated.env,
        OWF_QA_DB: join(isolated.scratch, 'qa.db'),
        OWF_QA_SEED: seedCopy,
      };
      const build = await builds.run({ ...input, executorEnv });

      const results: JunitCase[] = [];
      let reportMissing = false;
      for (const suite of inventory.suites) {
        const step = build.steps.find(s => s.step === suite.step);
        if (!step || step.evidence.status === 'NOT_RUN' || step.evidence.signal) continue;
        const xml = repoFile(input.worktree, suite.report);
        if (!xml) {
          reportMissing = true;
          continue;
        }
        results.push(...parseJunit(xml.toString('utf8'), suite.id));
      }
      const coverage = coverageOf(inventory, results);

      const defects: Defect[] = [];
      for (const r of results.filter(x => x.status === 'failed')) {
        const suite = inventory.suites.find(s => s.id === r.suite);
        const step = build.steps.find(s => s.step === suite?.step);
        const capability = inventory.capabilities.find(c =>
          c.tests.some(t => t.suite === r.suite && t.name === r.name)
        );
        defects.push(
          defectSchema.parse({
            schemaVersion: 1,
            kind: 'defect',
            id: newId(),
            changeId: input.changeId,
            headSha: input.commit,
            source: 'qa',
            severity: capability ? SEVERITY[capability.risk] : 'major',
            title: `${r.suite}: ${r.name}`.slice(0, 500),
            steps: [
              `check out ${input.commit} in a clean worktree`,
              `run QA policy ${build.policyVersion}, step ${suite?.step}`,
              `see test "${r.name}" in ${suite?.report}`,
            ],
            expected: capability
              ? `the test passes: ${capability.description}`.slice(0, 4000)
              : 'the test passes',
            actual: (r.message || 'the test failed without a message').slice(0, 4000),
            environment: `commit ${input.commit}; ${options.executor.name} ${options.executor.version}; fresh seeded database`,
            evidenceRefs: [
              step?.evidence.artifactRef ?? `artifact:${step?.logArtifactId}`,
              ...(step?.reportArtifactIds ?? []).map(id => `artifact:${id}`),
            ],
            fingerprint: createHash('sha256').update(`qa\0${r.suite}\0${r.name}`).digest('hex'),
          })
        );
      }

      const knowledgeProposal = proposal(inventory, coverage, input.commit);
      const saved = await options.artifacts.save({
        projectId: input.projectId,
        taskId: input.taskId,
        runId: input.runId,
        type: 'qa-coverage',
        name: 'coverage.json',
        mime: 'application/json',
        sensitivity: 'internal',
        createdBy: options.executor.name,
        retentionPolicy: '90d',
        bytes: Buffer.from(
          JSON.stringify(
            { inventoryVersion: inventory.version, commit: input.commit, coverage, results },
            null,
            2
          )
        ),
      });

      let status = build.status;
      let reason: RegressionResult['reason'];
      if (status === 'PASS' && defects.length > 0) status = 'FAIL';
      if (status === 'PASS' && reportMissing) {
        status = 'BLOCKED';
        reason = 'report_missing';
      }
      if (status === 'PASS' && coverage.notRun.length > 0) {
        status = 'BLOCKED';
        reason = 'listed_tests_not_run';
      }
      return {
        status,
        build,
        results,
        defects,
        coverage,
        coverageArtifactId: saved.id,
        knowledgeProposal,
        ...(reason ? { reason } : {}),
      };
    },
  };
}
