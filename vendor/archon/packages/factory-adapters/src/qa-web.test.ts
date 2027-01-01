import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { type BuildPolicy, buildPolicySchema, newId } from '@archon/factory-contracts';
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
  defaultBrowsersPath,
  qaPreflight,
  qaWebRunner,
  webDefects,
} from './index';

setDefaultTimeout(180_000);

const dbs: SqliteAdapter[] = [];
const roots: string[] = [];
/** Links to the installed runner; unlinked first, so cleanup never walks into it. */
const links: string[] = [];
function link(modules: string) {
  const at = join(modules, '@playwright', 'test');
  mkdirSync(join(modules, '@playwright'), { recursive: true });
  symlinkSync(RUNNER, at, 'junction');
  links.push(at);
}
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close().catch(() => undefined);
  for (const at of links.splice(0)) if (existsSync(at)) unlinkSync(at);
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const WS = newId();
const PJ = newId();
const FIXTURE = resolve(import.meta.dir, 'test', 'fixtures', 'qa-web');
/** This package's installed runner: the fixture project links it into its node_modules. */
const RUNNER = realpathSync(resolve(import.meta.dir, '..', 'node_modules', '@playwright', 'test'));
const IDENTITY = ['-c', 'user.name=owf-test', '-c', 'user.email=owf-test@example.invalid'];
const git = async (cwd: string, ...args: string[]) =>
  (await execFileAsync('git', ['-C', cwd, ...IDENTITY, ...args])).stdout.trim();

/** The project's QA policy: an isolation probe, then its Playwright suite. */
function qaPolicy(): BuildPolicy {
  return buildPolicySchema.parse({
    id: 'web-qa',
    version: 1,
    steps: [
      {
        name: 'isolation',
        gate: 'G4',
        argv: [
          'node',
          '-e',
          'console.log(JSON.stringify({home: process.env.HOME, port: process.env.OWF_QA_PORT, secret: process.env.OWF_TEST_SECRET ?? null}))',
        ],
        timeoutMs: 30_000,
        required: true,
      },
      {
        name: 'web',
        gate: 'G4',
        argv: ['node', 'node_modules/@playwright/test/cli.js', 'test'],
        timeoutMs: 150_000,
        required: true,
        reports: ['qa-report/report.json'],
      },
    ],
    // A policy cannot point the run at another home: the executor's isolation wins.
    env: { HOME: 'policy-home' },
  });
}

/** A git repo of the fixture app with a good commit and a commit that breaks the total. */
async function project(root: string, withModules = true) {
  const repo = join(root, 'repo');
  cpSync(FIXTURE, repo, { recursive: true });
  writeFileSync(join(repo, '.gitignore'), readFileSync(join(repo, 'gitignore.txt')));
  if (withModules) link(join(repo, 'node_modules'));
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-q', '-m', 'invoices');
  const good = await git(repo, 'rev-parse', 'HEAD');
  const html = join(repo, 'index.html');
  writeFileSync(html, readFileSync(html, 'utf8').replace('total += 25;', 'total += 20;'));
  await git(repo, 'commit', '-q', '-am', 'change the increment');
  const bad = await git(repo, 'rev-parse', 'HEAD');
  await git(repo, 'checkout', '-q', good);
  return { repo, good, bad };
}

async function setup(options: { withModules?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'owf-qa-'));
  roots.push(root);
  const { repo, good, bad } = await project(root, options.withModules ?? true);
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
    name: 'web',
    sourceRef: 'local:web',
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
      externalId: 'WEB-2',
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
  const runner = qaWebRunner(db, WS, {
    artifacts,
    executor: { name: 'owf-qa-runner', version: '0.21.2' },
    env: { ...process.env, OWF_TEST_SECRET: 's3cr3t' },
  });
  const scratchRoot = join(root, 'scratch');
  mkdirSync(scratchRoot);
  const run = (
    commit: string,
    extra: { browsersPath?: string; scratchRoot?: string; policy?: BuildPolicy } = {}
  ) => {
    const p = extra.policy ?? qaPolicy();
    return runner.run({
      projectId: PJ,
      taskId: task.id,
      runId: claim.runId,
      worktree: repo,
      commit,
      policy: p,
      approvedPolicyHash: buildPolicyHash(p),
      report: 'qa-report/report.json',
      scratchRoot: extra.scratchRoot ?? scratchRoot,
      browsersPath: extra.browsersPath,
    });
  };
  const bytes = (id: string) => artifacts.read(id);
  const rows = async () =>
    (
      await db.query<{ gate_id: string; status: string; target_commit: string }>(
        'SELECT gate_id, status, target_commit FROM owf_gate_results WHERE run_id = $1 ORDER BY timestamp, gate_id',
        [claim.runId]
      )
    ).rows;
  return { root, repo, good, bad, run, bytes, rows, artifacts, scratchRoot };
}

// Whether this host has the browser build the pinned runner expects.
const probeRoot = mkdtempSync(join(tmpdir(), 'owf-qa-probe-'));
const probeRepo = join(probeRoot, 'repo');
mkdirSync(probeRepo);
link(join(probeRepo, 'node_modules'));
const probe = await qaPreflight({ worktree: probeRepo, scratchRoot: join(probeRoot, 'scratch') });
for (const at of links.splice(0)) unlinkSync(at);
await removeTempTree(probeRoot);
const browserReady = probe.status === 'PASS';
if (!browserReady && process.env.OWF_QA_BROWSER === 'required')
  throw new Error(
    `OWF_QA_BROWSER=required but the QA preflight is blocked: ${probe.checks
      .filter(c => !c.ok)
      .map(c => c.detail)
      .join('; ')}`
  );
if (!browserReady)
  console.warn(
    `qa-web: browser tests skipped, preflight blocked (${probe.checks.find(c => !c.ok)?.detail})`
  );

describe('QA preflight', () => {
  test('a ready host passes every check and gets an isolated environment', async () => {
    const { repo, scratchRoot } = await setup();
    const pre = await qaPreflight({ worktree: repo, scratchRoot });
    expect(pre.checks.map(c => c.name)).toEqual(['runner', 'browser', 'scratch', 'port']);
    expect(pre.checks.find(c => c.name === 'runner')).toMatchObject({
      ok: true,
      detail: '@playwright/test 1.63.0',
    });
    expect(pre.runnerVersion).toBe('1.63.0');
    if (!browserReady) return;
    expect(pre.status).toBe('PASS');
    expect(pre.env.HOME.startsWith(scratchRoot)).toBe(true);
    expect(existsSync(pre.env.HOME)).toBe(true);
    expect(existsSync(pre.env.TMP)).toBe(true);
    expect(Number(pre.env.OWF_QA_PORT)).toBeGreaterThan(0);
    expect(pre.browser?.name).toBe('chromium-headless-shell');
    // Each preflight gets its own fresh folders.
    const again = await qaPreflight({ worktree: repo, scratchRoot });
    expect(again.env.HOME).not.toBe(pre.env.HOME);
  });

  test('a missing browser build blocks before anything runs', async () => {
    const { run, good, rows, bytes, root } = await setup();
    const empty = join(root, 'no-browsers');
    mkdirSync(empty);
    const r = await run(good, { browsersPath: empty });
    expect(r.status).toBe('BLOCKED');
    expect(r.reason).toBe('preflight_blocked');
    expect(r.build).toBeNull();
    expect(r.preflight.checks.find(c => c.name === 'browser')?.ok).toBe(false);
    expect(r.preflight.env).toEqual({});
    expect(await rows()).toEqual([]);
    const stored = JSON.parse(new TextDecoder().decode(await bytes(r.preflightArtifactId)));
    expect(stored.status).toBe('BLOCKED');
  });

  test('a project without the runner blocks', async () => {
    const { run, good } = await setup({ withModules: false });
    const r = await run(good);
    expect(r.status).toBe('BLOCKED');
    expect(r.preflight.checks.find(c => c.name === 'runner')?.ok).toBe(false);
    expect(r.preflight.checks.find(c => c.name === 'browser')?.ok).toBe(false);
  });

  test('a scratch folder inside the worktree blocks', async () => {
    const { repo, run, good } = await setup();
    const r = await run(good, { scratchRoot: join(repo, 'scratch') });
    expect(r.status).toBe('BLOCKED');
    expect(r.preflight.checks.find(c => c.name === 'scratch')?.ok).toBe(false);
    expect(existsSync(join(repo, 'scratch'))).toBe(false);
  });

  test('browsers live where Playwright looks for them', () => {
    expect(defaultBrowsersPath({ PLAYWRIGHT_BROWSERS_PATH: '/opt/pw' }, 'linux')).toBe('/opt/pw');
    expect(defaultBrowsersPath({ LOCALAPPDATA: 'C:\\L' }, 'win32')).toBe(
      join('C:\\L', 'ms-playwright')
    );
    expect(defaultBrowsersPath({ XDG_CACHE_HOME: '/c' }, 'linux')).toBe(
      join('/c', 'ms-playwright')
    );
  });
});

describe.skipIf(!browserReady)('Playwright web test in Chromium (G4)', () => {
  test('a passing suite passes G4 with its report, and runs isolated', async () => {
    const { run, good, rows, bytes, scratchRoot } = await setup();
    const r = await run(good);
    expect(r.status).toBe('PASS');
    expect(r.tests).toEqual({ passed: 2, failed: 0, skipped: 0, flaky: 0 });
    expect(r.failures).toEqual([]);
    const probeLog = new TextDecoder().decode(
      await bytes(r.build?.steps[0]?.logArtifactId as string)
    );
    const seen = JSON.parse(probeLog.split('\n').find(l => l.startsWith('{')) as string);
    expect(seen.home.startsWith(scratchRoot)).toBe(true);
    expect(seen.port).toBe(r.preflight.env.OWF_QA_PORT);
    expect(seen.secret).toBeNull();
    const web = r.build?.steps[1];
    expect(web?.reportArtifactIds).toHaveLength(1);
    expect((await rows()).map(x => [x.gate_id, x.status, x.target_commit])).toEqual([
      ['G4:isolation', 'passed', good],
      ['G4:web', 'passed', good],
    ]);
  });

  test('a failed test keeps its report entry, screenshot and trace', async () => {
    const { run, repo, bad, rows, bytes } = await setup();
    await git(repo, 'checkout', '-q', bad);
    const r = await run(bad);
    expect(r.status).toBe('FAIL');
    expect(r.build?.steps[1]?.evidence).toMatchObject({ status: 'FAIL', exitCode: 1, commit: bad });
    expect(r.tests).toEqual({ passed: 1, failed: 1, skipped: 0, flaky: 0 });
    expect(r.failures).toHaveLength(1);
    const [f] = r.failures;
    expect(f.title).toContain('adding an invoice raises the total');
    expect(f.file).toBe('invoices.pw.mjs');
    expect(f.line).toBeGreaterThan(0);
    expect(f.error).toContain('50');
    expect(f.missing).toEqual([]);
    const png = await bytes(f.screenshotArtifactId as string);
    expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    const zip = await bytes(f.traceArtifactId as string);
    expect(String.fromCharCode(zip[0], zip[1])).toBe('PK');
    expect((await rows()).map(x => [x.gate_id, x.status])).toEqual([
      ['G4:isolation', 'passed'],
      ['G4:web', 'failed'],
    ]);
    // The failure as a defect for the correction loop, with all of its evidence.
    const changeId = newId();
    const executor = { name: 'owf-qa-runner', version: '0.21.2' };
    const [d] = webDefects(r, { changeId, commit: bad, executor });
    const step = r.build?.steps[1];
    expect(d).toMatchObject({ source: 'qa', severity: 'major', headSha: bad, changeId });
    expect(d.title).toBe(`web: ${f.title}`);
    expect(d.steps[2]).toBe(`see test "${f.title}" at invoices.pw.mjs:${f.line}`);
    expect(d.actual).toBe(f.error);
    expect(d.environment).toContain(`chromium-headless-shell ${r.preflight.browser?.revision}`);
    expect(d.evidenceRefs).toEqual([
      `artifact:${step?.evidenceArtifactId}`,
      `artifact:${step?.logArtifactId}`,
      `artifact:${step?.reportArtifactIds[0]}`,
      `artifact:${f.screenshotArtifactId}`,
      `artifact:${f.traceArtifactId}`,
    ]);
    // The same test failing again is the same problem; a passing run has none.
    expect(webDefects(r, { changeId, commit: bad, executor })[0].fingerprint).toBe(d.fingerprint);
    expect(webDefects({ ...r, failures: [] }, { changeId, commit: bad, executor })).toEqual([]);
  });
});

/** A browsers folder that holds only the install marker of the runner's build. */
function fakeBrowsers(root: string) {
  const playwright = createRequire(join(RUNNER, 'package.json')).resolve('playwright/package.json');
  const core = dirname(createRequire(playwright).resolve('playwright-core/package.json'));
  const { browsers } = JSON.parse(readFileSync(join(core, 'browsers.json'), 'utf8')) as {
    browsers: { name: string; revision: string }[];
  };
  const shell = browsers.find(b => b.name === 'chromium-headless-shell');
  const dir = join(root, 'browsers', `chromium_headless_shell-${shell?.revision}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'INSTALLATION_COMPLETE'), '');
  return join(root, 'browsers');
}

/** A QA policy whose step writes `report` as the JSON report and exits with `code`. */
function reportPolicy(report: unknown, code = 0, extra = ''): BuildPolicy {
  const script = `const fs=require('node:fs');fs.mkdirSync('qa-report',{recursive:true});${extra}fs.writeFileSync('qa-report/report.json',${JSON.stringify(JSON.stringify(report))});process.exit(${code});`;
  return buildPolicySchema.parse({
    id: 'web-qa-synthetic',
    version: 1,
    steps: [
      {
        name: 'web',
        gate: 'G4',
        argv: ['node', '-e', script],
        timeoutMs: 30_000,
        required: true,
        reports: ['qa-report/report.json'],
      },
    ],
    env: {},
  });
}

const failedSpec = (attachments: unknown[]) => ({
  suites: [
    {
      title: 'invoices.pw.mjs',
      specs: [
        {
          title: 'total',
          file: 'invoices.pw.mjs',
          line: 9,
          tests: [
            {
              status: 'unexpected',
              results: [{ status: 'failed', error: { message: 'expected 50' }, attachments }],
            },
          ],
        },
      ],
    },
  ],
  stats: { expected: 0, unexpected: 1, skipped: 0, flaky: 0 },
});

describe('the QA report is checked, not trusted', () => {
  test('a report that lists a failure outranks an exit code of 0', async () => {
    const { run, good, root } = await setup();
    const r = await run(good, {
      browsersPath: fakeBrowsers(root),
      policy: reportPolicy(failedSpec([])),
    });
    expect(r.build?.status).toBe('PASS');
    expect(r.status).toBe('FAIL');
    expect(r.failures[0]).toMatchObject({
      title: 'invoices.pw.mjs › total',
      missing: ['screenshot', 'trace'],
    });
  });

  test('only unexpected results are failures; skipped and flaky tests are counted apart', async () => {
    const { run, good, root } = await setup();
    const report = failedSpec([]);
    report.suites[0].specs.push(
      {
        title: 'later',
        file: 'invoices.pw.mjs',
        line: 20,
        tests: [{ status: 'skipped', results: [] }],
      },
      {
        title: 'retried',
        file: 'invoices.pw.mjs',
        line: 30,
        tests: [{ status: 'flaky', results: [{ status: 'failed' }, { status: 'passed' }] }],
      } as never
    );
    report.stats = { expected: 0, unexpected: 1, skipped: 1, flaky: 1 };
    const r = await run(good, {
      browsersPath: fakeBrowsers(root),
      policy: reportPolicy(report, 1),
    });
    expect(r.tests).toEqual({ passed: 0, failed: 1, skipped: 1, flaky: 1 });
    expect(r.failures.map(f => f.title)).toEqual(['invoices.pw.mjs › total']);
  });

  test('an attachment outside the worktree is not taken', async () => {
    const { run, good, root } = await setup();
    const outside = join(root, 'outside.png');
    writeFileSync(outside, 'not evidence');
    const report = failedSpec([
      { name: 'screenshot', path: outside, contentType: 'image/png' },
      { name: 'trace', path: 'qa-report/trace.zip', contentType: 'application/zip' },
    ]);
    const r = await run(good, {
      browsersPath: fakeBrowsers(root),
      policy: reportPolicy(
        report,
        1,
        "fs.mkdirSync('qa-report',{recursive:true});fs.writeFileSync('qa-report/trace.zip','PK');"
      ),
    });
    expect(r.status).toBe('FAIL');
    expect(r.failures[0].missing).toEqual(['screenshot']);
    expect(r.failures[0].traceArtifactId).toBeDefined();
  });

  test('a report that counts other failures than it lists is refused', async () => {
    const { run, good, root } = await setup();
    const report = {
      ...failedSpec([]),
      stats: { expected: 0, unexpected: 2, skipped: 0, flaky: 0 },
    };
    await expect(
      run(good, { browsersPath: fakeBrowsers(root), policy: reportPolicy(report, 1) })
    ).rejects.toMatchObject({ code: 'validation_failed' });
  });

  test('an unreadable report blocks G4', async () => {
    const { run, good, root } = await setup();
    const policy = reportPolicy({}, 0);
    policy.steps[0].argv[2] =
      "require('node:fs').mkdirSync('qa-report',{recursive:true});require('node:fs').writeFileSync('qa-report/report.json','{not json');";
    const r = await run(good, { browsersPath: fakeBrowsers(root), policy });
    expect(r.status).toBe('BLOCKED');
    expect(r.reason).toBe('report_unreadable');
  });

  test('a step that writes no report fails, and no failures are invented', async () => {
    const { run, good, root } = await setup();
    const policy = reportPolicy({}, 0);
    policy.steps[0].argv[2] = 'process.exit(0)';
    const r = await run(good, { browsersPath: fakeBrowsers(root), policy });
    expect(r.build?.steps[0]?.evidence.status).toBe('FAIL');
    expect(r.status).toBe('BLOCKED');
    expect(r.reason).toBe('report_missing');
    expect(r.failures).toEqual([]);
  });
});
