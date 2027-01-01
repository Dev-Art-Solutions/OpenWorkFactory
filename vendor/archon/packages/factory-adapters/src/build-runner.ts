import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  type BuildPolicy,
  type EngineeringEvidence,
  type EngineeringGate,
  FactoryError,
  GATE_ROW_STATUS,
  type GateVerdict,
  buildPolicySchema,
  canonicalJson,
  engineeringEvidenceSchema,
  newId,
} from '@archon/factory-contracts';
import type { ArtifactRepository, FactoryDb } from '@archon/factory-store';
import { execFileAsync } from '@archon/git';

/**
 * Run a project's trusted build policy (gate G2) in a task run's worktree at an exact
 * commit, and keep the evidence: per step, its real exit code (or the signal that killed
 * it), its log, its declared reports, and an engineering evidence record, each saved as an
 * artifact of the run, with a row in `owf_gate_results`.
 *
 * Trust comes from the policy, not from the agent: the policy must hash to the one a human
 * approved, its commands are argument vectors run without a shell, and the steps see only a
 * minimal environment plus the policy's own variables, so the process's secrets do not
 * reach them; they run with a fresh home and temp folder, never the runner's. The worktree
 * must be clean at the commit before the first step, and still at it, with no tracked file
 * changed, after the last.
 */

export interface BuildRunInput {
  projectId: string;
  taskId: string;
  runId: string;
  /** The run's worktree. */
  worktree: string;
  /** The commit the evidence is about: the worktree's HEAD. */
  commit: string;
  policy: unknown;
  /** sha256 of the approved policy (`buildPolicyHash`). */
  approvedPolicyHash: string;
  /**
   * Variables the trusted executor sets for this run (an isolated home and temp folder, a
   * port, where browsers live). They override the policy's, so a policy cannot undo them.
   */
  executorEnv?: Record<string, string>;
}

export interface BuildStepResult {
  step: string;
  gate: EngineeringGate;
  evidence: EngineeringEvidence;
  logArtifactId: string;
  reportArtifactIds: string[];
  evidenceArtifactId: string;
}

export interface BuildRunResult {
  /** PASS when every required step passed and the tree held still; FAIL or BLOCKED otherwise. */
  status: GateVerdict;
  policyVersion: string;
  steps: BuildStepResult[];
  /** Why the run is not PASS, when a step did not say it already. */
  reason?: 'tracked_files_changed' | 'head_moved';
}

/** The approved form of a policy: sha256 over its canonical JSON. */
export function buildPolicyHash(policy: BuildPolicy): string {
  return createHash('sha256').update(canonicalJson(policy)).digest('hex');
}

/**
 * What the steps inherit from the runner's own environment, by name; nothing else. Not the
 * home or temp folders: the runner's home holds its SSH keys, Git and forge credentials and
 * cloud configs, so a step gets a fresh home and temp folder of its own (`freshHome`).
 */
const INHERITED_ENV = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'LANG'];
/** Only the `INHERITED_ENV` names of `parent`: what a trusted step may see of the runner. */
export function inheritedEnv(parent: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of INHERITED_ENV) {
    const value = parent[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/**
 * A fresh, empty home and temp folder for one build, outside the worktree, removed after it.
 * Both spellings are set (HOME and USERPROFILE, TMP/TEMP/TMPDIR) so no tool falls back to
 * the runner's own.
 */
export function freshHome(): { env: Record<string, string>; dispose(): void } {
  const root = mkdtempSync(join(tmpdir(), 'owf-build-'));
  const home = join(root, 'home');
  const tmp = join(root, 'tmp');
  mkdirSync(home);
  mkdirSync(tmp);
  return {
    env: { HOME: home, USERPROFILE: home, TMP: tmp, TEMP: tmp, TMPDIR: tmp },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

const LOG_LIMIT = 5 * 1024 * 1024;

const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const quote = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : JSON.stringify(arg));

async function readCapped(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    if (size < LOG_LIMIT) chunks.push(Buffer.from(chunk.subarray(0, LOG_LIMIT - size)));
    size += chunk.length;
  }
  const out = Buffer.concat(chunks);
  return size > LOG_LIMIT
    ? Buffer.concat([out, Buffer.from(`\n[truncated: ${size - LOG_LIMIT} more bytes]\n`)])
    : out;
}

export function buildRunner(
  db: FactoryDb,
  workspaceId: string,
  options: {
    artifacts: ArtifactRepository;
    /** Who runs the steps: a trusted executor, never the agent being checked. */
    executor: { name: string; version: string };
    clock?: () => Date;
    /** The runner's environment, from which only `INHERITED_ENV` names are passed on. */
    env?: Record<string, string | undefined>;
  }
) {
  const clock = options.clock ?? (() => new Date());
  const parentEnv = options.env ?? process.env;

  const git = async (cwd: string, args: string[]) =>
    (await execFileAsync('git', ['-C', cwd, ...args])).stdout.trim();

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

  /** A declared report: a regular file inside the worktree, never through a link. */
  function readReport(worktree: string, path: string): Buffer | undefined {
    const full = join(worktree, ...path.split(/[\\/]/));
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(full);
    } catch {
      return undefined;
    }
    if (!stat.isFile()) return undefined;
    if (!realpathSync(full).startsWith(realpathSync(worktree) + sep)) return undefined;
    return readFileSync(full);
  }

  return {
    async run(input: BuildRunInput): Promise<BuildRunResult> {
      const parsed = buildPolicySchema.safeParse(input.policy);
      if (!parsed.success)
        throw new FactoryError(
          'validation_failed',
          `invalid build policy: ${parsed.error.message}`
        );
      const policy = parsed.data;
      const hash = buildPolicyHash(policy);
      if (hash !== input.approvedPolicyHash)
        throw new FactoryError(
          'policy_denied',
          `build policy ${policy.id}@${policy.version} is not the approved one`,
          false,
          { hash, approved: input.approvedPolicyHash }
        );
      const policyVersion = `${policy.id}@${policy.version}#${hash.slice(0, 12)}`;

      // Gate G1 before G2: the evidence is about this commit and nothing else.
      if ((await git(input.worktree, ['rev-parse', 'HEAD'])) !== input.commit)
        throw new FactoryError('gate_failed', `worktree is not at ${input.commit}`);
      if ((await git(input.worktree, ['status', '--porcelain'])) !== '')
        throw new FactoryError('gate_failed', `worktree has changes not in ${input.commit}`);

      // The executor's variables win over the policy's; a build without an executor-given home
      // still never sees the runner's.
      const home = input.executorEnv?.HOME ? undefined : freshHome();
      const env = inheritedEnv(parentEnv);
      Object.assign(env, policy.env, home?.env, input.executorEnv);
      try {
        const steps: BuildStepResult[] = [];
        let stopped = false;
        for (const step of policy.steps) {
          const command = step.argv.map(quote).join(' ');
          const startedAt = clock().toISOString();
          // Every branch below sets both; the defaults only satisfy the compiler.
          let status: GateVerdict = 'NOT_RUN';
          let exitCode: number | undefined;
          let signal: string | undefined;
          let log: Buffer = Buffer.alloc(0);
          const reports: { path: string; bytes: Buffer }[] = [];
          const missing: string[] = [];
          if (stopped) {
            status = 'NOT_RUN';
            log = Buffer.from('not run: an earlier required step failed\n');
          } else {
            let proc: ReturnType<typeof Bun.spawn> | undefined;
            try {
              proc = Bun.spawn(step.argv, {
                cwd: input.worktree,
                env,
                stdin: 'ignore',
                stdout: 'pipe',
                stderr: 'pipe',
              });
            } catch (error) {
              // The program could not be started: nothing ran, so there is no exit code.
              proc = undefined;
              status = 'NOT_RUN';
              log = Buffer.from(`could not start ${step.argv[0]}: ${(error as Error).message}\n`);
            }
            if (proc) {
              const running = proc;
              let timedOut = false;
              const timer = setTimeout(() => {
                timedOut = true;
                running.kill();
              }, step.timeoutMs);
              const [out, err] = await Promise.all([
                readCapped(running.stdout as ReadableStream<Uint8Array>),
                readCapped(running.stderr as ReadableStream<Uint8Array>),
                running.exited,
              ]);
              clearTimeout(timer);
              log = Buffer.concat([
                Buffer.from(`$ ${command}\n## stdout\n`),
                out,
                Buffer.from('\n## stderr\n'),
                err,
              ]);
              if (timedOut || running.signalCode) {
                status = 'BLOCKED';
                signal = String(running.signalCode ?? 'SIGTERM');
                log = Buffer.concat([
                  log,
                  Buffer.from(
                    timedOut ? `\n[killed after ${step.timeoutMs} ms]\n` : `\n[killed: ${signal}]\n`
                  ),
                ]);
              } else {
                exitCode = running.exitCode as number;
                status = exitCode === 0 ? 'PASS' : 'FAIL';
              }
              for (const path of step.reports) {
                const bytes = readReport(input.worktree, path);
                if (bytes) reports.push({ path, bytes });
                else missing.push(path);
              }
              if (missing.length > 0 && status === 'PASS') {
                status = 'FAIL';
                log = Buffer.concat([
                  log,
                  Buffer.from(`\n[declared reports missing: ${missing.join(', ')}]\n`),
                ]);
              }
            }
            if (status !== 'PASS' && step.required) stopped = true;
          }
          const finishedAt = clock().toISOString();
          const logArtifact = await save(input, 'build-log', `${step.name}.log`, 'text/plain', log);
          const reportArtifacts = [];
          for (const report of reports) {
            reportArtifacts.push(
              await save(
                input,
                'build-report',
                report.path,
                'application/octet-stream',
                report.bytes
              )
            );
          }
          const evidence = engineeringEvidenceSchema.parse({
            schemaVersion: 1,
            kind: 'evidence',
            id: newId(),
            taskId: input.taskId,
            gate: step.gate,
            status,
            commit: input.commit,
            executor: options.executor.name,
            executorVersion: options.executor.version,
            policyVersion,
            command,
            ...(exitCode !== undefined ? { exitCode } : {}),
            ...(signal !== undefined ? { signal } : {}),
            startedAt,
            finishedAt,
            outputHash: sha256(log),
            artifactRef: `artifact:${logArtifact.id}`,
          });
          const evidenceArtifact = await save(
            input,
            'gate-evidence',
            `${step.name}.evidence.json`,
            'application/json',
            new TextEncoder().encode(canonicalJson(evidence))
          );
          await db.query(
            `INSERT INTO owf_gate_results (id, workspace_id, project_id, run_id, gate_id, status,
            trusted_executor, command_ref, evidence_refs, target_commit, policy_version, timestamp)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [
              newId(),
              workspaceId,
              input.projectId,
              input.runId,
              `${step.gate}:${step.name}`,
              GATE_ROW_STATUS[status],
              `${options.executor.name}@${options.executor.version}`,
              `policy://build/${policy.id}@${policy.version}/${step.name}`,
              JSON.stringify([
                evidenceArtifact.id,
                logArtifact.id,
                ...reportArtifacts.map(r => r.id),
              ]),
              input.commit,
              policyVersion,
              finishedAt,
            ]
          );
          steps.push({
            step: step.name,
            gate: step.gate,
            evidence,
            logArtifactId: logArtifact.id,
            reportArtifactIds: reportArtifacts.map(r => r.id),
            evidenceArtifactId: evidenceArtifact.id,
          });
        }

        const required = policy.steps
          .map((s, i) => [s, steps[i]] as const)
          .filter(([s]) => s.required);
        let status: GateVerdict = required.every(([, r]) => r?.evidence.status === 'PASS')
          ? 'PASS'
          : required.some(([, r]) => r?.evidence.status === 'FAIL')
            ? 'FAIL'
            : 'BLOCKED';
        let reason: BuildRunResult['reason'];
        // A build that moved HEAD or changed tracked files is not evidence about the commit.
        if ((await git(input.worktree, ['rev-parse', 'HEAD'])) !== input.commit) {
          status = 'BLOCKED';
          reason = 'head_moved';
        } else if (
          (await git(input.worktree, ['status', '--porcelain', '--untracked-files=no'])) !== ''
        ) {
          status = 'BLOCKED';
          reason = 'tracked_files_changed';
        }
        return { status, policyVersion, steps, ...(reason ? { reason } : {}) };
      } finally {
        home?.dispose();
      }
    },
  };
}
