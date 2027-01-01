import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { LocalArtifactStore, artifactRepository, type FactoryDb } from '@archon/factory-store';
import { buildRunner, reviewSnapshot } from '@archon/factory-adapters';
import { execFileAsync } from '@archon/git';
import {
  FactoryError,
  type BuildPolicy,
  type Task,
  buildPolicySchema,
  findingSeveritySchema,
  newId,
} from '@archon/factory-contracts';
import {
  type ReviewAgent,
  type ReviewPacket,
  installRoleDefaults,
  roleRegistry,
  runIndependentReview,
  specContentHash,
} from '@archon/factory-control';
import {
  type ExecutionSummary,
  type ExecutorPort,
  type OpenCodePermissionRule,
  type OpenCodeWorkspace,
  type ResolvedProfile,
  collectExecution,
  openCodeProcessExecutor,
  parseProfile,
  prepareOpenCodeWorkspace,
  resolveProfile,
  withDeadline,
} from '@archon/factory-inference';

/**
 * The supervised pilot (P12-05): one claimed task, worked end to end on a local sandbox
 * forge, and stopped at approval.
 *
 * `owf pilot forge` makes the forge: a bare repository cloned from a source repository,
 * whose `main` refuses every push (a `pre-receive` hook); only a person merges. `owf pilot
 * work` takes one claimed task through the developer (OpenCode on the configured local
 * model, edits only: the agent gets no shell), the build gate G2 (the approved build policy,
 * run by the build runner, never by the agent), and an independent review G3 (a fresh
 * OpenCode session that sees only the review packet). A failed gate goes back to the
 * developer with its evidence, up to `maxRepairRounds`. When both gates pass, the branch is
 * pushed to the forge and a proposal record is written next to it: the pull request, which
 * waits for a person. Nothing is merged or deployed.
 */

export interface PilotTaskSpec {
  inScope: string[];
  outOfScope: string[];
  testImpact: string;
}

export interface PilotConfig {
  /** The directory `owf pilot forge` made. */
  sandbox: string;
  /** An inference profile (local-only); the developer and the reviewer use its first model. */
  profile: unknown;
  /** The OpenCode serve command with a `{port}` placeholder. */
  opencode: string[];
  buildPolicy: unknown;
  /** sha256 of the build policy a person approved (`buildPolicyHash`). */
  approvedPolicyHash: string;
  /** Who approved the task specs below. */
  specApprovedBy: string;
  specs: Record<string, PilotTaskSpec>;
  maxRepairRounds?: number;
  developerTimeoutMs?: number;
  reviewerTimeoutMs?: number;
  idleTimeoutMs?: number;
}

export interface PilotEnv {
  db: FactoryDb;
  workspaceId: string;
  home: string;
  clock?: () => Date;
  /** Replaces the OpenCode executor (tests). */
  executor?: (workspace: OpenCodeWorkspace, purpose: 'developer' | 'reviewer') => ExecutorPort;
}

export interface PilotRound {
  round: number;
  developer: PilotSession;
  headSha: string | null;
  build: string | null;
  review: string | null;
  reviewSummary?: string;
  findings?: number;
  reviewer?: PilotSession;
  reviewError?: string;
  /** The reviewer's own words, kept when G3 could not use them. */
  reviewerAnswer?: string;
}

interface PilotSession {
  ms: number;
  terminal: string;
  toolCalls: number;
  toolFailures: number;
  tokens: { input: number; output: number; reasoning: number };
}

export interface PilotResult {
  externalId: string;
  runId: string;
  outcome: 'awaiting_approval' | 'gates_failed' | 'no_change' | 'developer_failed';
  branch: string;
  baseSha: string;
  headSha: string | null;
  rounds: PilotRound[];
  leadTimeMs: number;
  proposal?: string;
}

const IDENTITY = ['-c', 'user.name=owf-pilot', '-c', 'user.email=owf-pilot@example.invalid'];
const HOOK = `#!/bin/sh
# OWF pilot sandbox forge: main is protected; only a person merges, outside the factory.
while read old new ref; do
  if [ "$ref" = "refs/heads/main" ]; then
    echo "main is protected in the pilot sandbox: merges are a person's decision" >&2
    exit 1
  fi
done
exit 0
`;

/** Clones and pushes of a real repository take longer than a plain git call's default bound. */
const GIT_OPTIONS = { maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60_000 };

async function git(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync('git', ['-C', cwd, ...IDENTITY, ...args], GIT_OPTIONS)).stdout.trim();
}

/** Make the sandbox forge: `<dir>/origin.git` from `from`'s branch, with a protected main. */
export async function pilotForge(dir: string, from: string, branch = 'main'): Promise<string> {
  const root = resolve(dir);
  if (existsSync(join(root, 'origin.git')))
    throw new FactoryError('conflict', `${root} already holds a pilot forge`);
  mkdirSync(root, { recursive: true });
  const origin = join(root, 'origin.git');
  await execFileAsync(
    'git',
    ['clone', '-q', '--bare', '--no-local', '--single-branch', '--branch', branch, from, origin],
    GIT_OPTIONS
  );
  if (branch !== 'main') {
    await git(origin, ['update-ref', 'refs/heads/main', `refs/heads/${branch}`]);
    await git(origin, ['update-ref', '-d', `refs/heads/${branch}`]);
  }
  await git(origin, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  writeFileSync(join(origin, 'hooks', 'pre-receive'), HOOK, { mode: 0o755 });
  for (const d of ['runs', 'proposals']) mkdirSync(join(root, d), { recursive: true });
  return await git(origin, ['rev-parse', 'main']);
}

export function readPilotConfig(file: string): PilotConfig {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as PilotConfig;
  for (const key of ['sandbox', 'approvedPolicyHash', 'specApprovedBy'] as const)
    if (typeof raw[key] !== 'string' || raw[key].length === 0)
      throw new FactoryError('validation_failed', `pilot config: ${key} is required`);
  if (!Array.isArray(raw.opencode) || !raw.opencode.some(a => a.includes('{port}')))
    throw new FactoryError('validation_failed', 'pilot config: opencode needs a {port} argument');
  if (!raw.specs || typeof raw.specs !== 'object')
    throw new FactoryError('validation_failed', 'pilot config: specs is required');
  return { ...raw, sandbox: isAbsolute(raw.sandbox) ? raw.sandbox : resolve(raw.sandbox) };
}

/** The agent edits files; it runs nothing (the build gate runs the checks). */
const DEVELOPER_PERMISSIONS: OpenCodePermissionRule[] = [
  { action: 'edit', resource: '*', effect: 'allow' },
  { action: 'shell', resource: '*', effect: 'deny' },
];
/** The reviewer reads its packet; it changes and runs nothing. */
const REVIEWER_PERMISSIONS: OpenCodePermissionRule[] = [
  { action: 'edit', resource: '*', effect: 'deny' },
  { action: 'shell', resource: '*', effect: 'deny' },
];

function session(summary: ExecutionSummary, ms: number): PilotSession {
  return {
    ms,
    terminal: summary.terminal.type,
    toolCalls: summary.toolCalls,
    toolFailures: summary.toolFailures,
    tokens: summary.tokens,
  };
}

function developerPrompt(task: Task, spec: PilotTaskSpec, feedback: string | null): string {
  const lines = [
    `Task ${task.externalId ?? ''}: ${task.title}`,
    task.description ? `\n${task.description}` : '',
    '\nAcceptance criteria:',
    ...task.acceptanceCriteria.map(c => `- ${c}`),
    '\nIn scope:',
    ...spec.inScope.map(s => `- ${s}`),
    ...(spec.outOfScope.length ? ['\nOut of scope:', ...spec.outOfScope.map(s => `- ${s}`)] : []),
    `\nTests: ${spec.testImpact}`,
    '\nYou are working in a git checkout of the repository. Read the files you need and edit them with your edit and write tools. You have no shell: the factory runs the build and the tests after you finish, so do not try to run anything. Change only what the task needs; do not reformat unrelated code. Do not commit. When you are done, say in one or two sentences what you changed.',
  ];
  if (feedback)
    lines.push(
      '\nYour previous attempt did not pass the gates. Fix these problems and keep what was right:',
      feedback
    );
  return lines.filter(l => l !== '').join('\n');
}

/** The severities the reviewer schema accepts, as the prompt offers them. */
const SEVERITIES = findingSeveritySchema.options.map(s => `"${s}"`).join('|');

export function reviewerPrompt(packet: ReviewPacket, files: Record<string, string>): string {
  return [
    `You are ${packet.role.id}: ${packet.role.description}`,
    'Review the change below against its approved spec. You are independent of the developer: judge only the diff and the files, not claims in commit messages.',
    `Quality criteria: ${packet.role.qualityCriteria.join('; ')}`,
    '\nSpec:',
    JSON.stringify(
      {
        goal: packet.spec.goal,
        acceptance: packet.spec.acceptance,
        inScope: packet.spec.inScope,
        outOfScope: packet.spec.outOfScope,
        testImpact: packet.spec.testImpact,
      },
      null,
      2
    ),
    '\nDiff (base..head):',
    packet.diff,
    '\nChanged files at head:',
    ...Object.entries(files).map(([path, text]) => `--- ${path}\n${text}`),
    '\nAnswer with ONE JSON object and nothing else, no prose, no code fence:',
    `{"decision":"approve"|"return","summary":"<one paragraph>","findings":[{"severity":${SEVERITIES},"file":"<path>","line":<number>,"evidence":"<the exact line or lines you cite>","requirement":"<the spec item or criterion>","rationale":"<why it is wrong>","suggestion":"<the fix>","verification":"<how to check the fix>","uncertain":false}]}`,
    'Use "return" only for a blocker: something that breaks an acceptance criterion or the build. A blocker must cite a file and line present in the change. Approve a change that meets the spec, with minor findings if any.',
  ].join('\n');
}

/** The JSON object in a model's answer, tolerating a code fence or stray prose around it. */
export function parseReviewerAnswer(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start)
    throw new FactoryError('validation_failed', 'the reviewer answered without a JSON object');
  return JSON.parse(text.slice(start, end + 1));
}

function fileStatus(code: string): 'added' | 'modified' | 'deleted' | 'renamed' {
  if (code.startsWith('A')) return 'added';
  if (code.startsWith('D')) return 'deleted';
  if (code.startsWith('R')) return 'renamed';
  return 'modified';
}

export async function pilotWork(
  env: PilotEnv,
  task: Task,
  runId: string,
  config: PilotConfig
): Promise<PilotResult> {
  const started = Date.now();
  const clock = env.clock ?? (() => new Date());
  const externalId = task.externalId ?? task.id;
  const spec = config.specs[externalId];
  if (!spec)
    throw new FactoryError('validation_failed', `pilot config has no spec for ${externalId}`);
  const policy: BuildPolicy = buildPolicySchema.parse(config.buildPolicy);
  const profile: ResolvedProfile = await resolveProfile(parseProfile(config.profile), {
    resolve: async () => '',
  });
  if (profile.profile.privacy !== 'local-only')
    throw new FactoryError('policy_denied', 'the pilot runs only on a local-only profile');
  const model = profile.profile.models[0]?.id as string;
  const origin = join(config.sandbox, 'origin.git');
  if (!existsSync(origin))
    throw new FactoryError('not_found', `no pilot forge at ${config.sandbox}: run owf pilot forge`);
  const runs = join(config.sandbox, 'runs');
  const maxRounds = 1 + (config.maxRepairRounds ?? 2);
  const executorFor = (ws: OpenCodeWorkspace, purpose: 'developer' | 'reviewer') =>
    withDeadline(
      env.executor?.(ws, purpose) ??
        openCodeProcessExecutor({
          workspace: ws,
          command: config.opencode,
          readyTimeoutMs: 60_000,
        }),
      {
        requestTimeoutMs:
          purpose === 'developer'
            ? (config.developerTimeoutMs ?? 20 * 60_000)
            : (config.reviewerTimeoutMs ?? 10 * 60_000),
        idleTimeoutMs: config.idleTimeoutMs ?? 5 * 60_000,
      }
    );

  // The developer's checkout is the OpenCode workspace itself.
  const dev = await prepareOpenCodeWorkspace({
    root: runs,
    runId,
    profile,
    permissions: DEVELOPER_PERMISSIONS,
  });
  const wt = dev.directory;
  await execFileAsync(
    'git',
    ['clone', '-q', '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', origin, wt],
    GIT_OPTIONS
  );
  const branch = `owf/${externalId.toLowerCase()}`;
  await git(wt, ['checkout', '-q', '-b', branch]);
  const baseSha = await git(wt, ['rev-parse', 'HEAD']);

  const artifacts = artifactRepository(
    env.db,
    await LocalArtifactStore.open(join(env.home, 'artifacts'), { maxBytes: 100 * 1024 * 1024 }),
    env.workspaceId,
    { clock }
  );
  const runner = buildRunner(env.db, env.workspaceId, {
    artifacts,
    executor: { name: 'owf-pilot', version: '1' },
    clock,
  });
  const registry = roleRegistry(env.db, env.workspaceId, { clock });
  await installRoleDefaults(registry, ['engineering']);
  const reviewer = await registry.resolve('pr_reviewer');
  const at = clock().toISOString();
  const specBody = {
    schemaVersion: 1 as const,
    kind: 'spec' as const,
    id: newId(),
    taskId: task.id,
    version: 1,
    goal: task.description ? `${task.title}\n\n${task.description}` : task.title,
    acceptance: task.acceptanceCriteria,
    inScope: spec.inScope,
    outOfScope: spec.outOfScope,
    risk: task.risk,
    testImpact: spec.testImpact,
    decisionRefs: [],
  };
  const approvedSpec = {
    ...specBody,
    contentHash: specContentHash({
      ...specBody,
      approvedBy: config.specApprovedBy,
      approvedAt: at,
    }),
    approvedBy: config.specApprovedBy,
    approvedAt: at,
  };

  const rounds: PilotRound[] = [];
  let feedback: string | null = null;
  let headSha: string | null = null;
  let outcome: PilotResult['outcome'] = 'gates_failed';
  for (let round = 1; round <= maxRounds; round += 1) {
    const t0 = Date.now();
    const devSummary = await collectExecution(
      executorFor(dev, 'developer').execute({
        runId,
        prompt: developerPrompt(task, spec, feedback),
        model,
        directory: wt,
      })
    );
    const record: PilotRound = {
      round,
      developer: session(devSummary, Date.now() - t0),
      headSha: null,
      build: null,
      review: null,
    };
    rounds.push(record);
    if (devSummary.terminal.type !== 'succeeded') {
      outcome = 'developer_failed';
      break;
    }
    if ((await git(wt, ['status', '--porcelain'])) === '') {
      if (round === 1) {
        outcome = 'no_change';
        break;
      }
      // The developer changed nothing in answer to the feedback: the gates stand as they were.
      outcome = 'gates_failed';
      break;
    }
    await git(wt, ['add', '-A']);
    await git(wt, ['commit', '-q', '-m', `${externalId}: ${task.title} (round ${round})`]);
    headSha = await git(wt, ['rev-parse', 'HEAD']);
    record.headSha = headSha;

    const build = await runner.run({
      projectId: task.projectId,
      taskId: task.id,
      runId,
      worktree: wt,
      commit: headSha,
      policy,
      approvedPolicyHash: config.approvedPolicyHash,
    });
    record.build = build.status;
    if (build.status !== 'PASS') {
      const failed = build.steps.filter(s => s.evidence.status !== 'PASS');
      const logs = await Promise.all(
        failed.map(async s => {
          const bytes = await artifacts.read(s.logArtifactId).catch(() => new Uint8Array());
          return `step ${s.step} ${s.evidence.status}:\n${Buffer.from(bytes).toString('utf8').slice(-4000)}`;
        })
      );
      feedback = `The build gate failed${build.reason ? ` (${build.reason})` : ''}.\n${logs.join('\n\n')}`;
      continue;
    }

    const files = (await git(wt, ['diff', '--name-status', baseSha, headSha]))
      .split('\n')
      .filter(Boolean)
      .map(line => {
        const [code = 'M', ...paths] = line.split('\t');
        return { path: paths.at(-1) as string, status: fileStatus(code) };
      });
    const change = {
      schemaVersion: 1,
      kind: 'change',
      id: newId(),
      taskId: task.id,
      runId,
      repo: 'pilot/origin',
      branch,
      baseSha,
      headSha,
      specId: approvedSpec.id,
      specHash: approvedSpec.contentHash,
      files,
      createdAt: clock().toISOString(),
    };
    const snapshot = await reviewSnapshot({
      repoPath: wt,
      root: join(runs, `${runId}-review-${round}`),
      headSha,
      baseSha,
    });
    const reviewWs = await prepareOpenCodeWorkspace({
      root: runs,
      runId: `${runId}-reviewer-${round}`,
      profile,
      permissions: REVIEWER_PERMISSIONS,
    });
    const reviewRunId = newId();
    const agent: ReviewAgent = {
      runId: reviewRunId,
      sessionId: `pilot-review-${reviewRunId}`,
      async review(packet, tools) {
        const texts: Record<string, string> = {};
        for (const f of packet.changedFiles) {
          const text = await tools.call('fs.read', { path: f }).catch(() => '(deleted)');
          texts[f] = String(text).slice(0, 12_000);
        }
        const t1 = Date.now();
        const summary = await collectExecution(
          executorFor(reviewWs, 'reviewer').execute({
            runId: reviewRunId,
            prompt: reviewerPrompt(packet, texts),
            model,
            directory: reviewWs.directory,
          })
        );
        record.reviewer = session(summary, Date.now() - t1);
        record.reviewerAnswer = summary.text.slice(0, 8000);
        if (summary.terminal.type !== 'succeeded')
          throw new FactoryError(
            'source_unavailable',
            `the reviewer ended ${summary.terminal.type}`
          );
        return parseReviewerAnswer(summary.text);
      },
    };
    try {
      const result = await runIndependentReview({
        change,
        spec: approvedSpec,
        reviewer,
        author: { roleId: 'developer', runId, sessionId: `pilot-dev-${runId}` },
        agent,
        tree: snapshot,
        clock,
      });
      record.review = result.gate.status;
      delete record.reviewerAnswer;
      record.reviewSummary = result.verdict.summary;
      record.findings = result.findings.length;
      if (result.gate.status === 'PASS') {
        outcome = 'awaiting_approval';
        break;
      }
      feedback = `The independent review returned the change: ${result.verdict.summary}\n${result.findings
        .map(
          f =>
            `- [${f.severity}] ${f.file ?? ''}:${f.line ?? ''} ${f.rationale} Fix: ${f.suggestion}`
        )
        .join('\n')}`;
    } catch (error) {
      // A malformed or ungrounded answer is the reviewer's failure, not the change's: G3 is
      // BLOCKED and the round ends without a verdict.
      record.review = 'BLOCKED';
      const issues = (error as FactoryError).details?.issues;
      record.reviewError = `${(error as Error).message}${Array.isArray(issues) ? `: ${issues.join('; ')}` : ''}`;
      break;
    } finally {
      snapshot.dispose();
      // A folder the stopped server still locks is left for the operator; it holds no verdict.
      await reviewWs.cleanup().catch(() => undefined);
    }
  }

  let proposal: string | undefined;
  if (outcome === 'awaiting_approval' && headSha) {
    await git(wt, ['push', '-q', 'origin', `${branch}:${branch}`]);
    const pushed = await git(origin, ['rev-parse', branch]);
    proposal = join(config.sandbox, 'proposals', `${externalId}.json`);
    writeFileSync(
      proposal,
      `${JSON.stringify(
        {
          task: externalId,
          title: task.title,
          branch,
          base: baseSha,
          head: pushed,
          state: 'awaiting_approval',
          gates: rounds.at(-1),
          note: "Merging and deploying are a person's decision; the factory stops here.",
        },
        null,
        2
      )}\n`
    );
  }
  return {
    externalId,
    runId,
    outcome,
    branch,
    baseSha,
    headSha,
    rounds,
    leadTimeMs: Date.now() - started,
    ...(proposal ? { proposal } : {}),
  };
}
