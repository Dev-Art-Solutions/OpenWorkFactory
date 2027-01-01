import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  existsSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import {
  type BuildPolicy,
  type QaInventory,
  buildPolicySchema,
  knowledgeCandidateSchema,
  newId,
  qaInventorySchema,
} from '@archon/factory-contracts';
import {
  LocalArtifactStore,
  artifactRepository,
  claimService,
  createWorkspace,
  migrateFactoryStore,
  projectRepository,
} from '@archon/factory-store';
import { execFileAsync } from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  LocalTaskSource,
  buildPolicyHash,
  coverageOf,
  parseJunit,
  regressionRunner,
} from './index';
import { failsWith } from './test/task-source-contract';

setDefaultTimeout(120_000);

const dbs: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close().catch(() => undefined);
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const WS = newId();
const PJ = newId();
const BUN = process.execPath;
const FIXTURE = resolve(import.meta.dir, 'test', 'fixtures', 'qa-api');
const IDENTITY = ['-c', 'user.name=owf-test', '-c', 'user.email=owf-test@example.invalid'];
const git = async (cwd: string, ...args: string[]) =>
  (await execFileAsync('git', ['-C', cwd, ...IDENTITY, ...args])).stdout.trim();

/** The project's QA policy: its two suites, each a required G4 step with a JUnit report. */
function policy(overrides: Partial<BuildPolicy> = {}): BuildPolicy {
  return buildPolicySchema.parse({
    id: 'api-qa',
    version: 1,
    steps: [
      {
        name: 'unit',
        gate: 'G4',
        argv: [BUN, 'tests/unit.ts'],
        timeoutMs: 60_000,
        required: true,
        reports: ['qa-report/unit.xml'],
      },
      {
        name: 'api',
        gate: 'G4',
        argv: [BUN, 'tests/api.ts'],
        timeoutMs: 60_000,
        required: true,
        reports: ['qa-report/api.xml'],
      },
    ],
    env: {},
    ...overrides,
  });
}

function inventory(extra: Partial<QaInventory> = {}): QaInventory {
  return qaInventorySchema.parse({
    schemaVersion: 1,
    projectId: PJ,
    version: 3,
    suites: [
      { id: 'unit', kind: 'unit', step: 'unit', report: 'qa-report/unit.xml' },
      { id: 'api', kind: 'api', step: 'api', report: 'qa-report/api.xml' },
    ],
    capabilities: [
      {
        id: 'invoice-list',
        description: 'an account lists only its own invoices',
        risk: 'high',
        needs: ['normal', 'isolation', 'permission'],
        tests: [
          { suite: 'api', name: 'lists own invoices', kind: 'normal' },
          { suite: 'api', name: "hides other accounts' invoices", kind: 'isolation' },
          { suite: 'api', name: 'refuses an unknown account', kind: 'permission' },
        ],
      },
      {
        id: 'invoice-create',
        description: 'an account creates invoices of a positive amount',
        risk: 'high',
        needs: ['normal', 'error'],
        tests: [
          { suite: 'api', name: 'creates an invoice', kind: 'normal' },
          { suite: 'api', name: 'rejects a non-positive amount', kind: 'error' },
        ],
      },
      {
        id: 'totals',
        description: 'invoice totals add up',
        risk: 'low',
        needs: ['normal'],
        tests: [{ suite: 'unit', name: 'sums amounts', kind: 'normal' }],
      },
      {
        id: 'export-csv',
        description: 'invoices export as CSV',
        risk: 'medium',
        needs: ['normal'],
        tests: [],
      },
    ],
    ...extra,
  });
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-regression-'));
  roots.push(root);
  const repo = join(root, 'repo');
  cpSync(FIXTURE, repo, { recursive: true });
  writeFileSync(join(repo, '.gitignore'), readFileSync(join(repo, 'gitignore.txt')));
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-q', '-m', 'invoices api');
  const good = await git(repo, 'rev-parse', 'HEAD');
  const app = join(repo, 'app.ts');
  writeFileSync(app, readFileSync(app, 'utf8').replace(' || cents <= 0)', ')'));
  await git(repo, 'commit', '-q', '-am', 'allow any amount');
  const bad = await git(repo, 'rev-parse', 'HEAD');
  await git(repo, 'checkout', '-q', good);

  const db = new SqliteAdapter(join(root, 'archon.db'));
  dbs.push(db);
  await migrateFactoryStore(db);
  await createWorkspace(db, {
    schemaVersion: 1,
    id: WS,
    name: 'w',
    integrationConfigRefs: [],
    policies: {},
    createdAt: '2026-12-31T00:00:00.000Z',
  });
  await projectRepository(db, WS).create({
    schemaVersion: 1,
    id: PJ,
    workspaceId: WS,
    name: 'api',
    sourceRef: 'local:api',
    repositoryRefs: [],
    knowledgeRefs: [],
    workflowProfile: 'engineering',
    priorityWeight: 0,
    maxActiveTasks: 1,
    enabled: true,
    privacyPolicy: 'local_only',
  });
  const source = new LocalTaskSource(db, WS);
  const ref = await source.createTask(
    PJ,
    {
      externalId: 'API-1',
      title: 'QA',
      type: 'feature',
      priority: 'p1',
      risk: 'low',
      status: 'READY',
    },
    'seed'
  );
  const task = await source.getTask(ref);
  const claim = await claimService(db, WS).claim({
    taskId: task.id,
    owner: 'qa',
    expectedVersion: Number(ref.version),
    leaseMs: 60_000,
    workflowVersion: 'engineering@1',
    contextSnapshotId: newId(),
  });
  const store = await LocalArtifactStore.open(join(root, 'artifacts'), { maxBytes: 50_000_000 });
  const artifacts = artifactRepository(db, store, WS);
  const runner = regressionRunner(db, WS, {
    artifacts,
    executor: { name: 'owf-qa-runner', version: '0.21.2' },
    env: { ...process.env, DATABASE_URL: 'postgres://prod.example.invalid/app' },
  });
  const scratchRoot = join(root, 'scratch');
  mkdirSync(scratchRoot);
  const changeId = newId();
  const run = (
    commit: string,
    extra: { policy?: BuildPolicy; inventory?: unknown; seed?: string } = {}
  ) => {
    const p = extra.policy ?? policy();
    return runner.run({
      projectId: PJ,
      taskId: task.id,
      runId: claim.runId,
      worktree: repo,
      commit,
      policy: p,
      approvedPolicyHash: buildPolicyHash(p),
      inventory: extra.inventory ?? inventory(),
      changeId,
      seed: extra.seed ?? 'db/seed.sql',
      scratchRoot,
    });
  };
  return { root, repo, good, bad, run, artifacts, scratchRoot, changeId };
}

describe('full configured regression with API and database integration', () => {
  test('every suite runs against a fresh seeded database and passes G4', async () => {
    const { run, good, scratchRoot, artifacts } = await setup();
    const first = await run(good);
    expect(first.status).toBe('PASS');
    expect(first.build.steps.map(s => [s.step, s.evidence.status])).toEqual([
      ['unit', 'PASS'],
      ['api', 'PASS'],
    ]);
    expect(first.results.filter(r => r.status === 'passed')).toHaveLength(7);
    expect(first.defects).toEqual([]);
    // The api suite created an invoice; a second run still starts from the seed.
    const second = await run(good);
    expect(second.status).toBe('PASS');
    const dbsMade = readdirSync(scratchRoot).filter(d => existsSync(join(scratchRoot, d, 'qa.db')));
    expect(dbsMade).toHaveLength(2);
    const stored = JSON.parse(
      new TextDecoder().decode(await artifacts.read(first.coverageArtifactId))
    );
    expect(stored).toMatchObject({ inventoryVersion: 3, commit: good });
  });

  test('a failed test becomes a structured defect with its evidence', async () => {
    const { run, repo, bad, changeId, artifacts } = await setup();
    await git(repo, 'checkout', '-q', bad);
    const r = await run(bad);
    expect(r.status).toBe('FAIL');
    expect(r.build.steps.find(s => s.step === 'api')?.evidence).toMatchObject({
      status: 'FAIL',
      exitCode: 1,
    });
    expect(r.defects).toHaveLength(1);
    const [d] = r.defects;
    expect(d).toMatchObject({
      kind: 'defect',
      source: 'qa',
      changeId,
      headSha: bad,
      severity: 'blocker',
      title: 'api: rejects a non-positive amount',
    });
    expect(d.actual).toContain('expected 400 for -500 cents, got 201');
    expect(d.expected).toContain('positive amount');
    expect(d.steps[0]).toContain(bad);
    expect(d.environment).toContain('fresh seeded database');
    for (const ref of d.evidenceRefs) {
      const id = ref.replace(/^artifact:/, '');
      expect((await artifacts.get(id))?.id).toBe(id);
    }
    const again = await run(bad);
    expect(again.defects[0].fingerprint).toBe(d.fingerprint);
    expect(again.defects[0].id).not.toBe(d.id);
  });
});

describe('a report outranks an exit code', () => {
  test('a failed test in the report fails G4 even when its step exits 0', async () => {
    const { run, good } = await setup();
    const p = policy();
    const xml =
      '<testsuite><testcase name="sums amounts"><failure message="3500 != 3600"/></testcase><testcase name="formats cents"/></testsuite>';
    p.steps[0].argv = [
      BUN,
      '-e',
      `require('node:fs').mkdirSync('qa-report',{recursive:true});require('node:fs').writeFileSync('qa-report/unit.xml',${JSON.stringify(xml)})`,
    ];
    const r = await run(good, { policy: p });
    expect(r.build.status).toBe('PASS');
    expect(r.status).toBe('FAIL');
    expect(r.defects.map(d => [d.title, d.severity])).toEqual([['unit: sums amounts', 'minor']]);
  });
});

describe('missing coverage evidence', () => {
  test('uncovered capabilities and unlisted tests are reported with a knowledge proposal', async () => {
    const { run, good } = await setup();
    const r = await run(good);
    expect(r.coverage.uncovered).toEqual([{ capability: 'export-csv', missingKinds: ['normal'] }]);
    expect(r.coverage.unlisted).toEqual([{ suite: 'unit', name: 'formats cents' }]);
    expect(r.coverage.notRun).toEqual([]);
    const proposal = knowledgeCandidateSchema.parse(r.knowledgeProposal);
    expect(proposal.category).toBe('test-inventory');
    expect(proposal.body).toContain('- export-csv: no normal test');
    expect(proposal.body).toContain('- unit: formats cents');
    expect(proposal.sourceRef).toBe(`commit:${good}`);
  });

  test('unlisted tests alone still propose an inventory update', async () => {
    const { run, good } = await setup();
    const inv = inventory();
    inv.capabilities = inv.capabilities.filter(c => c.id !== 'export-csv');
    const r = await run(good, { inventory: inv });
    expect(r.coverage.uncovered).toEqual([]);
    expect(r.knowledgeProposal?.body).toContain('- unit: formats cents');
    expect(r.knowledgeProposal?.body).not.toContain('Missing coverage');
  });

  test('a listed test that did not run blocks G4', async () => {
    const { run, good } = await setup();
    const inv = inventory();
    inv.capabilities[2].tests.push({ suite: 'unit', name: 'rounds half cents', kind: 'normal' });
    const r = await run(good, { inventory: inv });
    expect(r.status).toBe('BLOCKED');
    expect(r.reason).toBe('listed_tests_not_run');
    expect(r.coverage.notRun).toEqual([{ suite: 'unit', name: 'rounds half cents' }]);
  });

  test('a fully covered inventory proposes nothing', () => {
    const inv = inventory({
      capabilities: [
        {
          id: 'totals',
          description: 'totals',
          risk: 'low',
          needs: ['normal'],
          tests: [{ suite: 'unit', name: 'sums amounts', kind: 'normal' }],
        },
      ],
    });
    const coverage = coverageOf(inv, [
      { suite: 'unit', name: 'sums amounts', status: 'passed', message: '' },
    ]);
    expect(coverage).toEqual({ notRun: [], uncovered: [], unlisted: [] });
    const skipped = coverageOf(inv, [
      { suite: 'unit', name: 'sums amounts', status: 'skipped', message: '' },
    ]);
    expect(skipped.notRun).toEqual([{ suite: 'unit', name: 'sums amounts' }]);
  });
});

describe('what QA refuses', () => {
  test('a policy that leaves a configured suite out is not the regression', async () => {
    const { run, good } = await setup();
    const partial = policy();
    partial.steps = partial.steps.filter(s => s.name !== 'api');
    await failsWith(run(good, { policy: partial }), 'validation_failed');
    const optional = policy();
    optional.steps[1].required = false;
    await failsWith(run(good, { policy: optional }), 'validation_failed');
    const elsewhere = policy();
    elsewhere.steps[1].reports = ['qa-report/other.xml'];
    await failsWith(run(good, { policy: elsewhere }), 'validation_failed');
  });

  test('a policy that names a database server is refused, and the runner’s own never leaks', async () => {
    const { run, good } = await setup();
    await failsWith(
      run(good, { policy: policy({ env: { DATABASE_URL: 'postgres://prod/app' } }) }),
      'policy_denied'
    );
    await failsWith(run(good, { policy: policy({ env: { PGHOST: 'prod' } }) }), 'policy_denied');
    // The runner's DATABASE_URL (set in setup) is not passed on; the suites pass on the seed.
    expect((await run(good)).status).toBe('PASS');
  });

  test('the seed must be a committed file of the repository', async () => {
    const { run, good, root } = await setup();
    writeFileSync(join(root, 'prod.sql'), 'DROP TABLE invoices;');
    await failsWith(run(good, { seed: '../prod.sql' }), 'validation_failed');
    await failsWith(run(good, { seed: 'db/missing.sql' }), 'validation_failed');
  });

  test('an inventory test of an unknown suite is refused', () => {
    const inv = inventory();
    inv.capabilities[0].tests.push({ suite: 'e2e', name: 'x', kind: 'normal' });
    expect(qaInventorySchema.safeParse(inv).success).toBe(false);
  });
});

describe('JUnit reports', () => {
  test('passed, failed, errored and skipped cases, with entities', () => {
    const xml = `<?xml version="1.0"?>
<testsuites><testsuite name="s">
  <testcase classname="s" name="a &amp; b"/>
  <testcase classname="s" name="fails"><failure message="expected &quot;1&quot;">trace</failure></testcase>
  <testcase name="errors"><error>boom &lt;here&gt;</error></testcase>
  <testcase name="later"><skipped/></testcase>
</testsuite></testsuites>`;
    expect(parseJunit(xml, 'unit')).toEqual([
      { suite: 'unit', name: 'a & b', status: 'passed', message: '' },
      { suite: 'unit', name: 'fails', status: 'failed', message: 'expected "1"' },
      { suite: 'unit', name: 'errors', status: 'failed', message: 'boom <here>' },
      { suite: 'unit', name: 'later', status: 'skipped', message: '' },
    ]);
    expect(() => parseJunit('<testcase classname="x"/>', 'unit')).toThrow();
  });
});
