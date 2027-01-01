import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { FactoryError } from '@archon/factory-contracts';
import type { FactoryDb } from '@archon/factory-store';
import { type ImportReport, type ImportedTask, importParsedTasks } from './local-import';
import type { LocalTaskSource } from './local-task-source';

/**
 * Spec Kit (github/spec-kit, pinned external CLI) feature artifacts, read from
 * files: no CLI is needed to discover or import.
 *
 * A feature is named explicitly, as a directory inside one worktree
 * (`specs/<NNN-name>`): the branch checked out is never used to guess it, so
 * two worktrees, or two features in one worktree, never cross over.
 *
 * Read: `.specify/memory/constitution.md` (optional), `<feature>/spec.md`
 * (required; its `**Status**:` line), `plan.md` (optional), `tasks.md`
 * (required to import) and `checklists/*.md` (counted).
 *
 * Tasks are Spec Kit checkbox lines, `- [ ] T001 [P] [US1] Description`, under
 * `## Phase …` headings. Import takes only a spec whose status is `Approved`
 * (`policy_denied` otherwise). Each `T###` becomes a local task with the stable
 * id `SK.<project8>.<feature>.<T###>`, so re-importing never duplicates. A task
 * already checked in tasks.md is not imported as done: OWF marks work done only
 * after its own gates, so it is reported as skipped. Each task depends on the
 * imported tasks of the phase before it (Spec Kit phases are sequential).
 */

export interface SpecKitTask {
  id: string;
  done: boolean;
  parallel: boolean;
  story?: string;
  phase: string;
  description: string;
  line: number;
}

export interface SpecKitFeature {
  worktree: string;
  /** The feature directory, relative to the worktree, with `/` separators. */
  feature: string;
  name: string;
  constitution?: { path: string; sha256: string };
  spec: { path: string; sha256: string; status: string; title: string };
  plan?: { path: string; sha256: string };
  tasks?: { path: string; sha256: string; items: SpecKitTask[] };
  checklists: { path: string; total: number; done: number }[];
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const read = (path: string) =>
  readFileSync(path, 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Parse Spec Kit task lines; refuses duplicate or malformed task ids. */
export function parseSpecKitTasks(text: string, origin = 'tasks.md'): SpecKitTask[] {
  const items: SpecKitTask[] = [];
  const seen = new Map<string, number>();
  let phase = '';
  text.split('\n').forEach((line, index) => {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      phase = (heading[1] as string).trim();
      return;
    }
    const box = /^\s*[-*]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (!box) return;
    let rest = (box[2] as string).trim();
    const id = /^(T\d{3,})\b\s*/.exec(rest);
    if (!id) return; // a checklist-style line without a task id is not a task
    rest = rest.slice((id[0] as string).length);
    let parallel = false;
    let story: string | undefined;
    for (;;) {
      const marker = /^\[(P|US\d+)\]\s*/.exec(rest);
      if (!marker) break;
      if (marker[1] === 'P') parallel = true;
      else story = marker[1];
      rest = rest.slice((marker[0] as string).length);
    }
    const taskId = id[1] as string;
    const before = seen.get(taskId);
    if (before !== undefined) {
      throw new FactoryError(
        'validation_failed',
        `${origin}:${index + 1}: duplicate task id ${taskId} (first on line ${before})`
      );
    }
    if (!rest)
      throw new FactoryError(
        'validation_failed',
        `${origin}:${index + 1}: ${taskId} has no description`
      );
    seen.set(taskId, index + 1);
    items.push({
      id: taskId,
      done: box[1] !== ' ',
      parallel,
      ...(story ? { story } : {}),
      phase,
      description: rest,
      line: index + 1,
    });
  });
  return items;
}

/** Read one Spec Kit feature from an explicit directory of one worktree. */
export function discoverSpecKitFeature(worktree: string, feature: string): SpecKitFeature {
  if (!feature.trim())
    throw new FactoryError('validation_failed', 'name the feature directory explicitly');
  const root = resolve(worktree);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new FactoryError('not_found', `worktree ${worktree} does not exist`);
  }
  const realRoot = realpathSync(root);
  const dir = resolve(root, feature);
  if (!inside(root, dir) || dir === root) {
    throw new FactoryError(
      'validation_failed',
      `feature ${feature} must be a directory inside the worktree`
    );
  }
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new FactoryError('not_found', `no feature directory ${feature} in ${worktree}`);
  }
  if (!inside(realRoot, realpathSync(dir))) {
    throw new FactoryError('validation_failed', `feature ${feature} points outside the worktree`);
  }
  const rel = relative(root, dir).split(sep).join('/');
  // The worktree is a repository, so any file in it may be a link. Nothing that resolves
  // outside the worktree is read: a link must not pull an outside file into a task.
  const guard = (path: string): string => {
    if (!inside(realRoot, realpathSync(path))) {
      throw new FactoryError(
        'validation_failed',
        `${relative(root, path).split(sep).join('/')} points outside the worktree`
      );
    }
    return path;
  };
  const readInside = (path: string) => read(guard(path));
  const specPath = join(dir, 'spec.md');
  if (!existsSync(specPath)) throw new FactoryError('not_found', `${rel}/spec.md is missing`);
  const specText = readInside(specPath);
  const status = /^\*\*Status\*\*:\s*(.+?)\s*$/m.exec(specText)?.[1] ?? 'unknown';
  const title = /^#\s+(?:Feature Specification:\s*)?(.+?)\s*$/m.exec(specText)?.[1] ?? rel;
  const optional = (path: string) =>
    existsSync(path) ? { path, sha256: sha(readInside(path)) } : undefined;
  const constitution = optional(join(root, '.specify', 'memory', 'constitution.md'));
  const plan = optional(join(dir, 'plan.md'));
  const tasksPath = join(dir, 'tasks.md');
  let tasks: SpecKitFeature['tasks'];
  if (existsSync(tasksPath)) {
    const text = readInside(tasksPath);
    tasks = {
      path: tasksPath,
      sha256: sha(text),
      items: parseSpecKitTasks(text, `${rel}/tasks.md`),
    };
  }
  const checklistDir = join(dir, 'checklists');
  const checklists = existsSync(checklistDir)
    ? readdirSync(guard(checklistDir))
        .filter(n => n.toLowerCase().endsWith('.md'))
        .sort()
        .map(n => {
          const lines = readInside(join(checklistDir, n)).split('\n');
          const boxes = lines.filter(l => /^\s*[-*]\s+\[[ xX]\]/.test(l));
          return {
            path: join(checklistDir, n),
            total: boxes.length,
            done: boxes.filter(l => /^\s*[-*]\s+\[[xX]\]/.test(l)).length,
          };
        })
    : [];
  return {
    worktree: root,
    feature: rel,
    name: rel.split('/').at(-1) as string,
    ...(constitution ? { constitution } : {}),
    spec: { path: specPath, sha256: sha(specText), status, title },
    ...(plan ? { plan } : {}),
    ...(tasks ? { tasks } : {}),
    checklists,
  };
}

/** The stable external id of one Spec Kit task in one project. */
export function specKitTaskId(projectId: string, featureName: string, taskId: string): string {
  const slug = featureName.replace(/[^A-Za-z0-9._-]/g, '-');
  const short = slug.length <= 36 ? slug : `${slug.slice(0, 29)}-${sha(featureName).slice(0, 6)}`;
  return `SK.${projectId.replace(/-/g, '').slice(0, 8)}.${short}.${taskId}`;
}

export interface SpecKitImportReport extends ImportReport {
  feature: string;
  sourceVersion: string;
}

export async function importSpecKitFeature(
  db: FactoryDb,
  source: LocalTaskSource,
  workspaceId: string,
  projectId: string,
  feature: SpecKitFeature,
  options: { clock?: () => Date } = {}
): Promise<SpecKitImportReport> {
  if (feature.spec.status.toLowerCase() !== 'approved') {
    throw new FactoryError(
      'policy_denied',
      `${feature.feature}/spec.md has status ${feature.spec.status}; only an Approved spec is imported`,
      false,
      { status: feature.spec.status }
    );
  }
  if (!feature.tasks) throw new FactoryError('not_found', `${feature.feature}/tasks.md is missing`);
  const items = feature.tasks.items;
  const open = items.filter(t => !t.done);
  const phases = [...new Set(items.map(t => t.phase))];
  const idOf = (t: SpecKitTask) => specKitTaskId(projectId, feature.name, t.id);
  const parsed: ImportedTask[] = open.map(t => {
    const index = phases.indexOf(t.phase);
    const previous = index > 0 ? open.filter(o => o.phase === phases[index - 1]) : [];
    return {
      externalId: idOf(t),
      title: `${t.id} ${t.description}`.slice(0, 500),
      description: [
        `Spec Kit task ${t.id} of ${feature.feature} (${feature.spec.title}).`,
        `Phase: ${t.phase || 'none'}${t.parallel ? ' · parallel' : ''}${t.story ? ` · ${t.story}` : ''}`,
        // No line number or file digest here: editing another task must not
        // change this task's content (and its generation).
        `Source: ${feature.feature}/tasks.md`,
      ].join('\n'),
      type: 'feature',
      priority: 'p2',
      risk: 'low',
      status: 'READY',
      acceptanceCriteria: [t.description],
      dependsOn: previous.map(idOf),
      origin: `${feature.feature}/tasks.md:${t.line}`,
    };
  });
  const report = await importParsedTasks(db, source, workspaceId, projectId, parsed, options);
  for (const t of items.filter(i => i.done)) {
    report.skipped.push({
      externalId: idOf(t),
      reason: 'checked in tasks.md; OWF marks work done only after its gates',
    });
  }
  return { ...report, feature: feature.feature, sourceVersion: feature.tasks.sha256 };
}

export interface SpecKitLock {
  version: string;
  executable: string;
  installCommand: string;
}

export interface SpecKitCliStatus {
  status: 'ok' | 'missing' | 'wrong_version';
  pinned: string;
  found?: string;
  install: string;
}

export function readSpecKitLock(path: string): SpecKitLock {
  if (!existsSync(path))
    throw new FactoryError('not_found', `Spec Kit lock file ${path} is missing`);
  const lock = JSON.parse(readFileSync(path, 'utf8')) as Partial<SpecKitLock>;
  if (!lock.version || !lock.executable || !lock.installCommand) {
    throw new FactoryError(
      'validation_failed',
      `${path} lacks version, executable or installCommand`
    );
  }
  return {
    version: lock.version,
    executable: lock.executable,
    installCommand: lock.installCommand,
  };
}

/**
 * Whether the pinned Spec Kit CLI is installed: runs `<bin> --version` and never
 * installs or fetches anything. `run` replaces the process call in tests.
 */
export async function checkSpecKitCli(
  lock: SpecKitLock,
  options: { bin?: string; run?: (bin: string) => Promise<string> } = {}
): Promise<SpecKitCliStatus> {
  const bin = options.bin ?? lock.executable;
  const run =
    options.run ??
    ((b: string) =>
      new Promise<string>((done, fail) => {
        execFile(
          b,
          ['--version'],
          { timeout: 15_000, windowsHide: true },
          (error, stdout, stderr) => (error ? fail(error) : done(`${stdout}${stderr}`))
        );
      }));
  let output: string;
  try {
    output = await run(bin);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM') {
      return { status: 'missing', pinned: lock.version, install: lock.installCommand };
    }
    throw new FactoryError(
      'source_unavailable',
      `${bin} --version failed: ${(error as Error).message}`
    );
  }
  const found = /specify[^0-9]*([0-9][0-9A-Za-z.+-]*)/.exec(output)?.[1];
  return found === lock.version
    ? { status: 'ok', pinned: lock.version, found, install: lock.installCommand }
    : {
        status: 'wrong_version',
        pinned: lock.version,
        ...(found ? { found } : { found: output.trim().slice(0, 200) }),
        install: lock.installCommand,
      };
}
