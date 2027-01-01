import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import {
  type BuildPolicy,
  buildPolicySchema,
  engineeringEvidenceSchema,
  newId,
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
import { LocalTaskSource, buildPolicyHash, buildRunner } from './index';
import { failsWith } from './test/task-source-contract';

setDefaultTimeout(60_000);

const dbs: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close().catch(() => undefined);
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const WS = newId();
const PJ = newId();
const BUN = process.execPath;
const IDENTITY = ['-c', 'user.name=owf-test', '-c', 'user.email=owf-test@example.invalid'];
const git = async (cwd: string, ...args: string[]) =>
  (await execFileAsync('git', ['-C', cwd, ...IDENTITY, ...args])).stdout.trim();

/** The fixture project: build, lint and unit scripts; outputs are ignored by git. */
const SCRIPTS: Record<string, string> = {
  '.gitignore': 'dist/\nreports/\n',
  'src.txt': 'source\n',
  'scripts/build.ts': `import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
writeFileSync('dist/out.txt', 'built');
console.log('built ok');
`,
  'scripts/lint.ts': `console.log('lint clean');\n`,
  'scripts/creds.ts': `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
const creds = join(homedir(), '.git-credentials');
console.log('home=' + homedir());
console.log('tmp=' + tmpdir());
console.log('creds=' + (existsSync(creds) ? readFileSync(creds, 'utf8').trim() : 'absent'));
writeFileSync(join(tmpdir(), 'scratch.txt'), 'x');
`,
  'scripts/unit.ts': `import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('reports', { recursive: true });
writeFileSync('reports/junit.xml', '<testsuite tests="3" failures="0"/>');
console.log('secret=' + (process.env.OWF_TEST_SECRET ?? 'absent'));
console.log('ci=' + (process.env.CI ?? 'unset'));
console.log('3 pass');
`,
};

function policy(overrides: Partial<BuildPolicy> = {}): BuildPolicy {
  return buildPolicySchema.parse({
    id: 'web-build',
    version: 1,
    steps: [
      {
        name: 'build',
        gate: 'G2',
        argv: [BUN, 'scripts/build.ts'],
        timeoutMs: 30_000,
        required: true,
      },
      {
        name: 'lint',
        gate: 'G2',
        argv: [BUN, 'scripts/lint.ts'],
        timeoutMs: 30_000,
        required: true,
      },
      {
        name: 'unit',
        gate: 'G2',
        argv: [BUN, 'scripts/unit.ts'],
        timeoutMs: 30_000,
        required: true,
        reports: ['reports/junit.xml'],
      },
    ],
    env: { CI: '1' },
    ...overrides,
  });
}

async function setup(parentEnv: Record<string, string | undefined> = process.env) {
  const root = mkdtempSync(join(tmpdir(), 'owf-build-'));
  roots.push(root);
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  for (const [path, text] of Object.entries(SCRIPTS)) writeFileSync(join(repo, path), text);
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-q', '-m', 'fixture');
  const commit = await git(repo, 'rev-parse', 'HEAD');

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
      externalId: 'WEB-1',
      title: 'Build',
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
    owner: 'dev',
    expectedVersion: Number(ref.version),
    leaseMs: 60_000,
    workflowVersion: 'engineering@1',
    contextSnapshotId: newId(),
  });
  const store = await LocalArtifactStore.open(join(root, 'artifacts'), { maxBytes: 10_000_000 });
  const artifacts = artifactRepository(db, store, WS);
  const runner = buildRunner(db, WS, {
    artifacts,
    executor: { name: 'owf-build-runner', version: '0.21.2' },
    env: { ...parentEnv, OWF_TEST_SECRET: 's3cr3t' },
  });
  const run = (
    p: BuildPolicy,
    extra: { commit?: string; approved?: string; executorEnv?: Record<string, string> } = {}
  ) =>
    runner.run({
      projectId: PJ,
      taskId: task.id,
      runId: claim.runId,
      worktree: repo,
      commit: extra.commit ?? commit,
      policy: p,
      approvedPolicyHash: extra.approved ?? buildPolicyHash(p),
      ...(extra.executorEnv ? { executorEnv: extra.executorEnv } : {}),
    });
  const text = async (id: string) => new TextDecoder().decode(await artifacts.read(id));
  const rows = async () =>
    (
      await db.query<{
        gate_id: string;
        status: string;
        target_commit: string;
        evidence_refs: string;
      }>(
        'SELECT gate_id, status, target_commit, evidence_refs FROM owf_gate_results WHERE run_id = $1 ORDER BY timestamp, gate_id',
        [claim.runId]
      )
    ).rows;
  return { repo, commit, run, text, rows, artifacts, runId: claim.runId };
}

describe('trusted build runner (G2)', () => {
  test('a step gets a fresh home and temp folder: the runner home and its credentials are out of reach', async () => {
    const hostHome = mkdtempSync(join(tmpdir(), 'owf-host-home-'));
    roots.push(hostHome);
    writeFileSync(join(hostHome, '.git-credentials'), 'https://owf:ghp_livehosttoken@github.com\n');
    const hostTmp = join(hostHome, 'tmp');
    mkdirSync(hostTmp);
    const { run, text } = await setup({
      ...process.env,
      HOME: hostHome,
      USERPROFILE: hostHome,
      TMP: hostTmp,
      TEMP: hostTmp,
      TMPDIR: hostTmp,
    });
    const creds = {
      name: 'creds',
      gate: 'G2' as const,
      argv: [BUN, 'scripts/creds.ts'],
      timeoutMs: 30_000,
      required: true,
      reports: [],
    };
    const result = await run(policy({ steps: [creds] }));
    expect(result.status).toBe('PASS');
    const log = await text(result.steps[0]?.logArtifactId as string);
    expect(log).toContain('creds=absent');
    expect(log).not.toContain('ghp_livehosttoken');
    const home = /home=(.+)/.exec(log)?.[1]?.trim() as string;
    const tmp = /tmp=(.+)/.exec(log)?.[1]?.trim() as string;
    expect(home).not.toBe(hostHome);
    expect(tmp.startsWith(hostTmp)).toBe(false);
    // The fresh folders are gone once the build is over.
    expect(existsSync(home)).toBe(false);
    expect(existsSync(join(tmp, 'scratch.txt'))).toBe(false);

    // An executor that gives the run its own home keeps it.
    const own = mkdtempSync(join(tmpdir(), 'owf-exec-home-'));
    roots.push(own);
    const r2 = await run(policy({ steps: [creds] }), {
      executorEnv: { HOME: own, USERPROFILE: own },
    });
    expect(r2.status).toBe('PASS');
    const log2 = await text(r2.steps[0]?.logArtifactId as string);
    expect(log2).toContain(`home=${own}`);
    expect(existsSync(own)).toBe(true);
  });

  test('a passing policy records real exit codes, logs, reports and evidence at the commit', async () => {
    const { commit, run, text, rows, artifacts } = await setup();
    const result = await run(policy());
    expect(result.status).toBe('PASS');
    expect(result.policyVersion).toMatch(/^web-build@1#[0-9a-f]{12}$/);
    expect(result.steps.map(s => [s.step, s.evidence.status, s.evidence.exitCode])).toEqual([
      ['build', 'PASS', 0],
      ['lint', 'PASS', 0],
      ['unit', 'PASS', 0],
    ]);
    for (const step of result.steps) {
      expect(step.evidence.commit).toBe(commit);
      expect(step.evidence.executor).toBe('owf-build-runner');
      // The stored evidence is the same record, and its hash covers the stored log.
      const stored = engineeringEvidenceSchema.parse(
        JSON.parse(await text(step.evidenceArtifactId))
      );
      expect(stored).toEqual(step.evidence);
      const log = await artifacts.get(step.logArtifactId);
      expect(log?.sha256).toBe(step.evidence.outputHash);
      expect(step.evidence.artifactRef).toBe(`artifact:${step.logArtifactId}`);
    }
    expect(await text(result.steps[0]?.logArtifactId as string)).toContain('built ok');
    const unit = result.steps[2];
    expect(unit?.reportArtifactIds).toHaveLength(1);
    expect(await text(unit?.reportArtifactIds[0] as string)).toContain('failures="0"');
    const stored = await rows();
    expect(stored.map(r => [r.gate_id, r.status, r.target_commit])).toEqual([
      ['G2:build', 'passed', commit],
      ['G2:lint', 'passed', commit],
      ['G2:unit', 'passed', commit],
    ]);
    expect(JSON.parse(stored[2]?.evidence_refs as string)).toEqual([
      unit?.evidenceArtifactId,
      unit?.logArtifactId,
      ...(unit?.reportArtifactIds ?? []),
    ]);
  });

  test("the steps see the policy's variables and none of the runner's secrets", async () => {
    const { run, text } = await setup();
    const result = await run(policy());
    const log = await text(result.steps[2]?.logArtifactId as string);
    expect(log).toContain('secret=absent');
    expect(log).toContain('ci=1');
    expect(log).not.toContain('s3cr3t');
  });

  test('a failing build is FAIL with its real exit code and output; later steps do not run', async () => {
    const { repo, run, text, rows } = await setup();
    writeFileSync(
      join(repo, 'scripts', 'build.ts'),
      "console.error('error TS2322: Type string is not assignable to number');\nprocess.exit(2);\n"
    );
    await git(repo, 'commit', '-q', '-am', 'break the build');
    const broken = await git(repo, 'rev-parse', 'HEAD');
    const result = await run(policy(), { commit: broken });
    expect(result.status).toBe('FAIL');
    const [build, lint, unit] = result.steps;
    expect(build?.evidence).toMatchObject({ status: 'FAIL', exitCode: 2, commit: broken });
    expect(await text(build?.logArtifactId as string)).toContain('error TS2322');
    for (const later of [lint, unit]) {
      expect(later?.evidence.status).toBe('NOT_RUN');
      expect(later?.evidence.exitCode).toBeUndefined();
    }
    expect((await rows()).map(r => [r.gate_id, r.status])).toEqual([
      ['G2:build', 'failed'],
      ['G2:lint', 'pending'],
      ['G2:unit', 'pending'],
    ]);
  });

  test('a failing optional step is recorded but does not fail the gate', async () => {
    const { run } = await setup();
    const p = policy();
    p.steps.push({
      name: 'flaky-lint',
      gate: 'G2',
      argv: [BUN, '-e', 'process.exit(1)'],
      timeoutMs: 30_000,
      required: false,
      reports: [],
    });
    const result = await run(p);
    expect(result.status).toBe('PASS');
    expect(result.steps[3]?.evidence).toMatchObject({ status: 'FAIL', exitCode: 1 });
  });

  test('a step that runs past its timeout is killed and BLOCKED, with no invented exit code', async () => {
    const { run, text } = await setup();
    const result = await run(
      policy({
        steps: [
          {
            name: 'hang',
            gate: 'G2',
            argv: [BUN, '-e', 'await Bun.sleep(60000)'],
            timeoutMs: 1000,
            required: true,
            reports: [],
          },
        ],
      })
    );
    expect(result.status).toBe('BLOCKED');
    const hang = result.steps[0]?.evidence;
    expect(hang?.status).toBe('BLOCKED');
    expect(hang?.exitCode).toBeUndefined();
    expect(hang?.signal).toBeDefined();
    expect(await text(result.steps[0]?.logArtifactId as string)).toContain('killed after 1000 ms');
  });

  test('a program that cannot start did not run; the gate is BLOCKED, not FAIL', async () => {
    const { run, text } = await setup();
    const result = await run(
      policy({
        steps: [
          {
            name: 'ghost',
            gate: 'G2',
            argv: ['owf-no-such-program-7f3a'],
            timeoutMs: 5000,
            required: true,
            reports: [],
          },
        ],
      })
    );
    expect(result.status).toBe('BLOCKED');
    expect(result.steps[0]?.evidence.status).toBe('NOT_RUN');
    expect(await text(result.steps[0]?.logArtifactId as string)).toContain('could not start');
  });

  test('a declared report that is missing fails a step that exited 0', async () => {
    const { run, text } = await setup();
    const p = policy();
    (p.steps[2] as { reports: string[] }).reports = ['reports/junit.xml', 'reports/coverage.xml'];
    const result = await run(p);
    expect(result.status).toBe('FAIL');
    expect(result.steps[2]?.evidence).toMatchObject({ status: 'FAIL', exitCode: 0 });
    expect(await text(result.steps[2]?.logArtifactId as string)).toContain(
      'declared reports missing: reports/coverage.xml'
    );
  });

  test('a build that changes tracked files is not evidence about the commit', async () => {
    const { run } = await setup();
    const result = await run(
      policy({
        steps: [
          {
            name: 'rewrite',
            gate: 'G2',
            argv: [
              BUN,
              '-e',
              "require('node:fs').writeFileSync('src.txt', 'changed by the build')",
            ],
            timeoutMs: 30_000,
            required: true,
            reports: [],
          },
        ],
      })
    );
    expect(result.steps[0]?.evidence.status).toBe('PASS');
    expect(result).toMatchObject({ status: 'BLOCKED', reason: 'tracked_files_changed' });
  });

  test('a policy that is not the approved one runs nothing', async () => {
    const { run, rows } = await setup();
    const approved = policy();
    const swapped = policy();
    (swapped.steps[0] as { argv: string[] }).argv = [BUN, '-e', "console.log('owned')"];
    await failsWith(run(swapped, { approved: buildPolicyHash(approved) }), 'policy_denied');
    expect(await rows()).toEqual([]);
  });

  test('a worktree that is dirty or not at the commit runs nothing', async () => {
    const { repo, commit, run, rows } = await setup();
    writeFileSync(join(repo, 'src.txt'), 'uncommitted\n');
    await failsWith(run(policy()), 'gate_failed');
    await git(repo, 'checkout', '--', 'src.txt');
    await git(repo, 'commit', '-q', '--allow-empty', '-m', 'move on');
    await failsWith(run(policy(), { commit }), 'gate_failed');
    expect(await rows()).toEqual([]);
  });

  test('a policy with an empty command, an outside report, duplicate steps or a bad variable name is invalid', () => {
    const base = policy();
    const step = base.steps[0];
    expect(() => buildPolicySchema.parse({ ...base, steps: [{ ...step, argv: [] }] })).toThrow();
    expect(() =>
      buildPolicySchema.parse({ ...base, steps: [{ ...step, reports: ['../../etc/passwd'] }] })
    ).toThrow();
    expect(() => buildPolicySchema.parse({ ...base, steps: [step, step] })).toThrow();
    expect(() => buildPolicySchema.parse({ ...base, env: { 'lower-case': 'x' } })).toThrow();
  });
});
