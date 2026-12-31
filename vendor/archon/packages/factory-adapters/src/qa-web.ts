import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  type Defect,
  FactoryError,
  type GateVerdict,
  defectSchema,
  newId,
} from '@archon/factory-contracts';
import type { ArtifactRepository, FactoryDb } from '@archon/factory-store';
import { type BuildRunInput, type BuildRunResult, buildRunner } from './build-runner';

/**
 * QA web testing (roles §6.2 step 6, gate G4): an isolated preflight, then the project's own
 * Playwright suite run as a trusted QA policy on the verified head, then the evidence of
 * every failed test (its report entry, screenshot and trace) kept as artifacts of the run.
 *
 * The preflight checks what a browser run needs before anything starts, and says BLOCKED,
 * never FAIL, when the environment is missing something:
 * - the project installs `@playwright/test` (the project's runner, at the project's version);
 * - the browser build that runner expects is installed (`INSTALLATION_COMPLETE`);
 * - a fresh home and temp folder outside the worktree, so no profile, cookie or cache of
 *   another run leaks in;
 * - a free loopback port for the app under test.
 *
 * The run itself goes through the build runner (P07-03a): the QA policy must be the approved
 * one, the worktree clean at the commit, the environment minimal, and the commit unchanged
 * afterwards. The preflight's variables are set by the executor and override the policy's.
 */

export interface QaCheck {
  name: 'runner' | 'browser' | 'scratch' | 'port';
  ok: boolean;
  detail: string;
}

export interface QaPreflight {
  status: 'PASS' | 'BLOCKED';
  checks: QaCheck[];
  /** What the executor sets for the run; empty when blocked. */
  env: Record<string, string>;
  runnerVersion?: string;
  browser?: { name: string; revision: string; path: string };
}

export interface QaFailure {
  title: string;
  file: string;
  line: number;
  status: string;
  error: string;
  screenshotArtifactId?: string;
  traceArtifactId?: string;
  /** Evidence the project's configuration did not produce for this failure. */
  missing: ('screenshot' | 'trace')[];
}

export interface QaRunResult {
  /** G4: the build runner's verdict, or BLOCKED when the preflight or the report fails. */
  status: GateVerdict;
  preflight: QaPreflight;
  preflightArtifactId: string;
  build: BuildRunResult | null;
  tests: { passed: number; failed: number; skipped: number; flaky: number };
  failures: QaFailure[];
  reason?: 'preflight_blocked' | 'report_missing' | 'report_unreadable';
}

/** Where Playwright keeps browsers on this host when `PLAYWRIGHT_BROWSERS_PATH` is unset. */
export function defaultBrowsersPath(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  if (env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0')
    return env.PLAYWRIGHT_BROWSERS_PATH;
  if (platform === 'win32')
    return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright');
  if (platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'ms-playwright');
  return join(env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'ms-playwright');
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** The package folder a bare specifier resolves to from `from`, following node's lookup. */
function packageDir(from: string, name: string): string | undefined {
  let dir = from;
  for (;;) {
    const candidate = join(dir, 'node_modules', ...name.split('/'));
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * A run's isolation on this host: a fresh home and temp folder outside the worktree, and a
 * free loopback port. The variables are for the executor to set; empty when a check fails.
 */
export async function isolatedRun(input: { worktree: string; scratchRoot: string }): Promise<{
  checks: QaCheck[];
  env: Record<string, string>;
  scratch: string;
}> {
  const checks: QaCheck[] = [];
  const scratch = join(input.scratchRoot, `qa-${newId()}`);
  const rel = relative(realpathSync(input.worktree), input.scratchRoot);
  const outside = rel.startsWith('..') || isAbsolute(rel);
  if (outside) {
    mkdirSync(join(scratch, 'home'), { recursive: true });
    mkdirSync(join(scratch, 'tmp'), { recursive: true });
    checks.push({ name: 'scratch', ok: true, detail: 'fresh home and temp folder' });
  } else {
    checks.push({
      name: 'scratch',
      ok: false,
      detail: 'the scratch folder is inside the worktree',
    });
  }
  const port = await freePort();
  checks.push({
    name: 'port',
    ok: port > 0,
    detail: port > 0 ? `127.0.0.1:${port}` : 'no free port',
  });
  const home = join(scratch, 'home');
  const tmp = join(scratch, 'tmp');
  return {
    checks,
    scratch,
    env: checks.every(c => c.ok)
      ? {
          HOME: home,
          USERPROFILE: home,
          TMP: tmp,
          TEMP: tmp,
          TMPDIR: tmp,
          OWF_QA_PORT: String(port),
          CI: '1',
        }
      : {},
  };
}

export async function qaPreflight(input: {
  worktree: string;
  /** A folder for this run's scratch home and temp; must be outside the worktree. */
  scratchRoot: string;
  browsersPath?: string;
  env?: Record<string, string | undefined>;
}): Promise<QaPreflight> {
  const checks: QaCheck[] = [];
  const result: Omit<QaPreflight, 'status' | 'checks' | 'env'> = {};

  // The project's own runner, found the way its tests will find it.
  const testPkg = existsSync(
    join(input.worktree, 'node_modules', '@playwright', 'test', 'package.json')
  )
    ? realpathSync(join(input.worktree, 'node_modules', '@playwright', 'test'))
    : undefined;
  const playwright = testPkg ? packageDir(testPkg, 'playwright') : undefined;
  const core = playwright ? packageDir(playwright, 'playwright-core') : undefined;
  const version = testPkg
    ? (readJson(join(testPkg, 'package.json'))?.version as string)
    : undefined;
  if (testPkg && core && version) {
    result.runnerVersion = version;
    checks.push({ name: 'runner', ok: true, detail: `@playwright/test ${version}` });
  } else {
    checks.push({
      name: 'runner',
      ok: false,
      detail: 'the project does not install @playwright/test (node_modules/@playwright/test)',
    });
  }

  // The browser build that runner expects.
  if (core) {
    const browsers = (readJson(join(core, 'browsers.json'))?.browsers ?? []) as {
      name: string;
      revision: string;
    }[];
    const shell = browsers.find(b => b.name === 'chromium-headless-shell');
    const root = input.browsersPath ?? defaultBrowsersPath(input.env);
    const path = shell ? join(root, `chromium_headless_shell-${shell.revision}`) : '';
    if (shell && existsSync(join(path, 'INSTALLATION_COMPLETE'))) {
      result.browser = { name: shell.name, revision: shell.revision, path: root };
      checks.push({ name: 'browser', ok: true, detail: `${shell.name} ${shell.revision}` });
    } else {
      checks.push({
        name: 'browser',
        ok: false,
        detail: shell
          ? `${shell.name} ${shell.revision} is not installed under ${root}`
          : 'the runner names no chromium-headless-shell build',
      });
    }
  } else {
    checks.push({ name: 'browser', ok: false, detail: 'no runner to name a browser build' });
  }

  const isolated = await isolatedRun(input);
  checks.push(...isolated.checks);
  const ok = checks.every(c => c.ok);
  return {
    status: ok ? 'PASS' : 'BLOCKED',
    checks,
    env: ok ? { ...isolated.env, PLAYWRIGHT_BROWSERS_PATH: result.browser?.path ?? '' } : {},
    ...result,
  };
}

interface ReportResult {
  status?: string;
  error?: { message?: string };
  errors?: { message?: string }[];
  attachments?: { name?: string; path?: string; contentType?: string }[];
}
interface ReportTest {
  status?: string;
  results?: ReportResult[];
}
interface ReportSpec {
  title?: string;
  file?: string;
  line?: number;
  tests?: ReportTest[];
}
interface ReportSuite {
  title?: string;
  specs?: ReportSpec[];
  suites?: ReportSuite[];
}

function* specsOf(suites: ReportSuite[], path: string[] = []): Generator<[string[], ReportSpec]> {
  for (const suite of suites) {
    const here = suite.title ? [...path, suite.title] : path;
    for (const spec of suite.specs ?? []) yield [here, spec];
    yield* specsOf(suite.suites ?? [], here);
  }
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

export function qaWebRunner(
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

  async function save(
    input: BuildRunInput,
    type: string,
    name: string,
    mime: string,
    bytes: Uint8Array
  ) {
    return options.artifacts.save({
      projectId: input.projectId,
      taskId: input.taskId,
      runId: input.runId,
      type,
      name,
      mime,
      sensitivity: 'internal',
      createdBy: options.executor.name,
      retentionPolicy: '90d',
      bytes,
    });
  }

  /** An attachment the report names: a regular file inside the worktree, never via a link. */
  function attachment(worktree: string, path: string | undefined): Buffer | undefined {
    if (!path) return undefined;
    const full = isAbsolute(path) ? path : join(worktree, path);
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
        /** The declared report the policy's G4 step writes (Playwright's JSON reporter). */
        report: string;
        scratchRoot: string;
        browsersPath?: string;
      }
    ): Promise<QaRunResult> {
      const preflight = await qaPreflight({
        worktree: input.worktree,
        scratchRoot: input.scratchRoot,
        browsersPath: input.browsersPath,
        env: options.env,
      });
      const preflightArtifact = await save(
        input,
        'qa-preflight',
        'preflight.json',
        'application/json',
        Buffer.from(
          JSON.stringify({ ...preflight, env: Object.keys(preflight.env).sort() }, null, 2)
        )
      );
      const empty = { passed: 0, failed: 0, skipped: 0, flaky: 0 };
      if (preflight.status !== 'PASS')
        return {
          status: 'BLOCKED',
          preflight,
          preflightArtifactId: preflightArtifact.id,
          build: null,
          tests: empty,
          failures: [],
          reason: 'preflight_blocked',
        };

      const build = await builds.run({ ...input, executorEnv: preflight.env });
      const base = { preflight, preflightArtifactId: preflightArtifact.id, build };
      const step = build.steps.find(s => s.gate === 'G4');
      if (!step || step.evidence.status === 'NOT_RUN' || step.evidence.signal)
        return { ...base, status: build.status, tests: empty, failures: [] };
      const bytes = attachment(input.worktree, input.report);
      if (!bytes)
        return { ...base, status: 'BLOCKED', tests: empty, failures: [], reason: 'report_missing' };
      let report: { suites?: ReportSuite[]; stats?: Record<string, number> };
      try {
        report = JSON.parse(bytes.toString('utf8'));
      } catch {
        return {
          ...base,
          status: 'BLOCKED',
          tests: empty,
          failures: [],
          reason: 'report_unreadable',
        };
      }

      const failures: QaFailure[] = [];
      for (const [path, spec] of specsOf(report.suites ?? [])) {
        for (const test of spec.tests ?? []) {
          if (test.status !== 'unexpected') continue;
          const results = test.results ?? [];
          const last = results[results.length - 1] ?? {};
          const title = [...path, spec.title ?? ''].filter(Boolean).join(' › ');
          const failure: QaFailure = {
            title,
            file: spec.file ?? '',
            line: spec.line ?? 0,
            status: last.status ?? 'failed',
            error: (last.error?.message ?? last.errors?.[0]?.message ?? '')
              .replace(ANSI, '')
              .slice(0, 4000),
            missing: [],
          };
          for (const kind of ['screenshot', 'trace'] as const) {
            const found = (last.attachments ?? []).find(a => a.name === kind);
            const data = attachment(input.worktree, found?.path);
            if (!data) {
              failure.missing.push(kind);
              continue;
            }
            const digest = createHash('sha256').update(data).digest('hex').slice(0, 12);
            const saved = await save(
              input,
              `qa-${kind}`,
              `${kind}-${digest}${kind === 'trace' ? '.zip' : '.png'}`,
              found?.contentType ?? (kind === 'trace' ? 'application/zip' : 'image/png'),
              data
            );
            if (kind === 'screenshot') failure.screenshotArtifactId = saved.id;
            else failure.traceArtifactId = saved.id;
          }
          failures.push(failure);
        }
      }
      const stats = report.stats ?? {};
      const tests = {
        passed: stats.expected ?? 0,
        failed: stats.unexpected ?? 0,
        skipped: stats.skipped ?? 0,
        flaky: stats.flaky ?? 0,
      };
      if (tests.failed !== failures.length)
        throw new FactoryError(
          'validation_failed',
          'the QA report counts other failures than it lists',
          false,
          {
            counted: tests.failed,
            listed: failures.length,
          }
        );
      // A report that lists failures outranks an exit code of 0.
      const status: GateVerdict =
        failures.length > 0 && build.status === 'PASS' ? 'FAIL' : build.status;
      return { ...base, status, tests, failures };
    },
  };
}

/**
 * The failed browser tests of a QA web run as structured defects for the correction loop
 * (roles §6.2 step 6): how to reproduce each, what was expected and what happened, the
 * environment, and its evidence (the step's log and report, the screenshot and the trace).
 * The fingerprint is the test, so the same failure on a later head is recognised as a repeat.
 */
export function webDefects(
  result: QaRunResult,
  input: { changeId: string; commit: string; executor: { name: string; version: string } }
): Defect[] {
  // The failures come from the report, so their evidence is the step that wrote it.
  const step = result.build?.steps.find(s => s.gate === 'G4' && s.reportArtifactIds.length > 0);
  if (!step) return [];
  const browser = result.preflight.browser;
  return result.failures.map(failure =>
    defectSchema.parse({
      schemaVersion: 1,
      kind: 'defect',
      id: newId(),
      changeId: input.changeId,
      headSha: input.commit,
      source: 'qa',
      severity: 'major',
      title: `web: ${failure.title}`.slice(0, 500),
      steps: [
        `check out ${input.commit} in a clean worktree`,
        `run QA policy ${result.build?.policyVersion}, step ${step.step}`,
        `see test "${failure.title}" at ${failure.file}:${failure.line}`,
      ],
      expected: 'the test passes',
      actual: (failure.error || `the test ended ${failure.status} without a message`).slice(
        0,
        4000
      ),
      environment: `commit ${input.commit}; ${input.executor.name} ${input.executor.version}; ${
        browser ? `${browser.name} ${browser.revision}` : 'no browser recorded'
      }`.slice(0, 1000),
      evidenceRefs: [
        `artifact:${step.evidenceArtifactId}`,
        `artifact:${step.logArtifactId}`,
        ...step.reportArtifactIds.map(id => `artifact:${id}`),
        ...(failure.screenshotArtifactId ? [`artifact:${failure.screenshotArtifactId}`] : []),
        ...(failure.traceArtifactId ? [`artifact:${failure.traceArtifactId}`] : []),
      ],
      fingerprint: createHash('sha256')
        .update(`qa\0web\0${failure.file}\0${failure.title}`)
        .digest('hex'),
    })
  );
}
