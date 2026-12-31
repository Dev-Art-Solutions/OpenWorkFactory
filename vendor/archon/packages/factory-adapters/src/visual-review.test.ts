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
import { join, resolve } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { type DesignGuidance, designGuidanceSchema, newId } from '@archon/factory-contracts';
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
  type VisualPolicy,
  type VisualView,
  judgeViews,
  qaPreflight,
  visualPolicyHash,
  visualPolicySchema,
  visualReviewer,
} from './index';
import { failsWith } from './test/task-source-contract';

setDefaultTimeout(180_000);

const dbs: SqliteAdapter[] = [];
const roots: string[] = [];
const links: string[] = [];
const RUNNER = realpathSync(resolve(import.meta.dir, '..', 'node_modules', '@playwright', 'test'));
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
const FIXTURE = resolve(import.meta.dir, 'test', 'fixtures', 'design-ui');
const IDENTITY = ['-c', 'user.name=owf-test', '-c', 'user.email=owf-test@example.invalid'];
const git = async (cwd: string, ...args: string[]) =>
  (await execFileAsync('git', ['-C', cwd, ...IDENTITY, ...args])).stdout.trim();

const guidance: DesignGuidance = designGuidanceSchema.parse({
  schemaVersion: 1,
  kind: 'design-guidance',
  projectId: PJ,
  version: 1,
  brief: { specId: newId(), specHash: 'a'.repeat(64) },
  tokens: {
    color: { text: '#1a1a1a', surface: '#ffffff', accent: '#0b57d0', muted: '#6b6b6b' },
    space: { sm: 8, md: 16 },
    radius: { control: 8 },
    font: { body: { family: 'Inter, sans-serif', sizePx: 16, weight: 400, lineHeight: 1.5 } },
  },
  rules: [
    {
      id: 'large-contrast',
      area: 'accessibility',
      text: 'Large text meets 3:1.',
      check: { kind: 'min-contrast', ratio: 3, foreground: 'accent', background: 'surface' },
    },
    {
      id: 'text-contrast',
      area: 'accessibility',
      text: 'Text meets 4.5:1.',
      check: { kind: 'min-contrast', ratio: 4.5, foreground: 'text', background: 'surface' },
    },
    {
      id: 'targets',
      area: 'accessibility',
      text: 'Targets are at least 44px.',
      check: { kind: 'min-target', px: 44 },
    },
    {
      id: 'widths',
      area: 'responsive',
      text: 'Holds at 360, 768 and 1280px.',
      check: { kind: 'breakpoints', widths: [360, 768, 1280] },
    },
  ],
  examples: [],
});

const policy: VisualPolicy = visualPolicySchema.parse({
  id: 'invoices-ui',
  version: 1,
  serve: { argv: ['node', 'server.mjs'], readyPath: '/', timeoutMs: 15_000 },
  pages: [{ name: 'invoices', path: '/' }],
});

/** The fixture UI at a consistent commit, and a commit that breaks the design in five ways. */
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-visual-'));
  roots.push(root);
  const repo = join(root, 'repo');
  cpSync(FIXTURE, repo, { recursive: true });
  writeFileSync(join(repo, '.gitignore'), readFileSync(join(repo, 'gitignore.txt')));
  link(join(repo, 'node_modules'));
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-q', '-m', 'invoices ui');
  const good = await git(repo, 'rev-parse', 'HEAD');
  const page = join(repo, 'index.html');
  writeFileSync(
    page,
    readFileSync(page, 'utf8')
      .replace('.meta { color: #6b6b6b; }', '.meta { color: #a3a3a3; }')
      .replace(
        'min-width: 48px; min-height: 48px; padding: 0 16px; font: inherit;',
        'min-height: 24px; padding: 0 4px; font-size: 12px;'
      )
      .replace('.rows { max-width: 100%; }', '.rows { width: 600px; }')
      .replace(' alt="Acme"', '')
  );
  await git(repo, 'commit', '-q', '-am', 'restyle');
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
    name: 'ui',
    sourceRef: 'local:ui',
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
      externalId: 'UI-1',
      title: 'UI',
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
    owner: 'designer',
    expectedVersion: Number(ref.version),
    leaseMs: 600_000,
    workflowVersion: 'engineering@1',
    contextSnapshotId: newId(),
  });
  const store = await LocalArtifactStore.open(join(root, 'artifacts'), { maxBytes: 50_000_000 });
  const artifacts = artifactRepository(db, store, WS);
  const reviewer = visualReviewer(db, WS, {
    artifacts,
    executor: { name: 'owf-design-runner', version: '0.21.2' },
  });
  const scratchRoot = join(root, 'scratch');
  mkdirSync(scratchRoot);
  const changeId = newId();
  const run = (
    commit: string,
    extra: {
      policy?: VisualPolicy;
      approved?: string;
      browsersPath?: string;
      reviewerRun?: string;
      reviewerSession?: string;
    } = {}
  ) => {
    const p = extra.policy ?? policy;
    return reviewer.run({
      projectId: PJ,
      taskId: task.id,
      runId: claim.runId,
      changeId,
      worktree: repo,
      commit,
      policy: p,
      approvedPolicyHash: extra.approved ?? visualPolicyHash(p),
      guidance,
      designRef: 'prop-design@1#abc',
      scratchRoot,
      browsersPath: extra.browsersPath,
      reviewer: {
        runId: extra.reviewerRun ?? newId(),
        sessionId: extra.reviewerSession ?? 'sess-design',
      },
      author: { runId: claim.runId, sessionId: 'sess-dev' },
    });
  };
  const rows = async () =>
    (
      await db.query<{ gate_id: string; status: string; target_commit: string }>(
        'SELECT gate_id, status, target_commit FROM owf_gate_results WHERE run_id = $1',
        [claim.runId]
      )
    ).rows;
  return { root, repo, good, bad, run, artifacts, rows, changeId, runId: claim.runId };
}

const probeRoot = mkdtempSync(join(tmpdir(), 'owf-visual-probe-'));
link(join(probeRoot, 'node_modules'));
const probe = await qaPreflight({
  worktree: probeRoot,
  scratchRoot: join(tmpdir(), 'owf-visual-probe-scratch'),
});
for (const at of links.splice(0)) unlinkSync(at);
await removeTempTree(probeRoot);
await removeTempTree(join(tmpdir(), 'owf-visual-probe-scratch'));
const browserReady = probe.status === 'PASS';
if (!browserReady && process.env.OWF_QA_BROWSER === 'required')
  throw new Error(
    `OWF_QA_BROWSER=required but the preflight is blocked: ${probe.checks
      .filter(c => !c.ok)
      .map(c => c.detail)
      .join('; ')}`
  );

describe.skipIf(!browserReady)('independent visual review in Chromium (G5)', () => {
  test('a UI that follows the approved design passes, with a screenshot per breakpoint', async () => {
    const { run, good, artifacts, rows } = await setup();
    const r = await run(good);
    expect(r.findings).toEqual([]);
    expect(r.status).toBe('PASS');
    expect(Object.keys(r.screenshots).sort()).toEqual([
      'invoices-1280',
      'invoices-360',
      'invoices-768',
    ]);
    const png = await artifacts.read(r.screenshots['invoices-360']);
    expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect((await rows()).map(x => [x.gate_id, x.status, x.target_commit])).toEqual([
      ['G5:visual', 'passed', good],
    ]);
  });

  test('an inconsistent UI fails with a structured defect for each problem', async () => {
    const { run, repo, bad, changeId, artifacts, rows } = await setup();
    await git(repo, 'checkout', '-q', bad);
    const r = await run(bad);
    expect(r.status).toBe('FAIL');
    const kinds = r.findings.map(f => `${f.kind}@${f.width}:${f.selector}`);
    expect(kinds).toContain('contrast@360:body > p');
    expect(kinds).toContain('palette@360:body > p');
    expect(kinds).toContain('accessibility@360:body > img');
    expect(r.findings.some(f => f.kind === 'target' && f.selector === 'body > button')).toBe(true);
    // The fixed-width rows overflow the phone width only.
    expect(r.findings.filter(f => f.kind === 'overflow').map(f => f.width)).toEqual([360]);
    const contrastDefect = r.defects.find(d => d.title === 'contrast on invoices: body > p');
    expect(contrastDefect).toMatchObject({
      source: 'design',
      severity: 'major',
      changeId,
      headSha: bad,
    });
    expect(contrastDefect?.actual).toContain('#a3a3a3 on #ffffff');
    expect(contrastDefect?.expected).toContain('4.5:1 (design rule text-contrast)');
    expect(contrastDefect?.environment).toContain('design prop-design@1#abc');
    for (const d of r.defects) {
      const id = d.evidenceRefs[0].replace(/^artifact:/, '');
      expect((await artifacts.get(id))?.type).toBe('design-screenshot');
    }
    expect((await rows()).map(x => [x.gate_id, x.status])).toEqual([['G5:visual', 'failed']]);
  });
});

describe('what the visual review refuses', () => {
  test('an unapproved policy, the author reviewing, or a dirty worktree', async () => {
    const { run, good, repo, runId } = await setup();
    await failsWith(run(good, { approved: 'f'.repeat(64) }), 'policy_denied');
    await failsWith(run(good, { reviewerRun: runId }), 'policy_denied');
    await failsWith(run(good, { reviewerSession: 'sess-dev' }), 'policy_denied');
    writeFileSync(join(repo, 'index.html'), 'edited');
    await failsWith(run(good), 'gate_failed');
  });

  test('no browser build blocks the review', async () => {
    const { run, good, root } = await setup();
    const empty = join(root, 'no-browsers');
    mkdirSync(empty);
    const r = await run(good, { browsersPath: empty });
    expect(r).toMatchObject({ status: 'BLOCKED', reason: 'preflight_blocked', defects: [] });
  });

  test.skipIf(!browserReady)('an app that never answers blocks the review', async () => {
    const { run, good } = await setup();
    const dead = visualPolicySchema.parse({
      ...policy,
      serve: { ...policy.serve, argv: ['node', '-e', 'process.exit(0)'], timeoutMs: 2000 },
    });
    const r = await run(good, { policy: dead });
    expect(r).toMatchObject({ status: 'BLOCKED', reason: 'app_not_ready' });
  });
});

describe('judging views against the design', () => {
  const view = (over: Partial<VisualView>): VisualView => ({
    page: 'p',
    path: '/',
    width: 360,
    screenshot: 'x.png',
    texts: [],
    backgrounds: ['#ffffff'],
    targets: [],
    accessibility: [],
    overflow: false,
    scrollWidth: 360,
    ...over,
  });

  test('the strictest contrast rule applies to all text', () => {
    // #767676 meets 4.5:1 just; #8a8a8a meets 3:1 but not 4.5:1.
    const findings = judgeViews(guidance, [
      view({
        texts: [
          { selector: 'a', color: '#6b6b6b', background: '#ffffff', text: 'ok' },
          { selector: 'b', color: '#8a8a8a', background: '#ffffff', text: 'low' },
        ],
      }),
    ]);
    expect(findings.filter(f => f.kind === 'contrast').map(f => [f.selector, f.rule])).toEqual([
      ['b', 'text-contrast'],
    ]);
  });

  test('a problem is reported once per page and element, overflow once per width', () => {
    const t = { selector: 'b', color: '#8a8a8a', background: '#ffffff', text: 'low' };
    const findings = judgeViews(guidance, [
      view({ width: 360, texts: [t], overflow: true, scrollWidth: 632 }),
      view({ width: 768, texts: [t], overflow: true, scrollWidth: 800 }),
    ]);
    expect(findings.filter(f => f.kind === 'contrast')).toHaveLength(1);
    expect(findings.filter(f => f.kind === 'palette')).toHaveLength(1);
    expect(findings.filter(f => f.kind === 'overflow').map(f => f.width)).toEqual([360, 768]);
  });

  test('targets are checked on both sides, backgrounds against the palette', () => {
    const findings = judgeViews(guidance, [
      view({
        backgrounds: ['#ffffff', '#ff00ff'],
        targets: [
          { selector: 'wide', width: 120, height: 30 },
          { selector: 'tall', width: 30, height: 120 },
          { selector: 'ok', width: 44, height: 44 },
        ],
      }),
    ]);
    expect(findings.filter(f => f.kind === 'target').map(f => f.selector)).toEqual([
      'wide',
      'tall',
    ]);
    expect(findings.filter(f => f.kind === 'palette').map(f => f.actual)).toEqual([
      'background colour #ff00ff is not a design token',
    ]);
  });
});
