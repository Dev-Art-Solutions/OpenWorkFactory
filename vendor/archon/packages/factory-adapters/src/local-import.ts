import { createHash } from 'node:crypto';
import {
  FactoryError,
  type Priority,
  type Risk,
  type Task,
  type TaskType,
  canonicalJson,
  prioritySchema,
  riskSchema,
  taskTypeSchema,
} from '@archon/factory-contracts';
import { type FactoryDb, taskRepository } from '@archon/factory-store';
import { parse as parseYaml } from 'yaml';
import type { LocalTaskSource } from './local-task-source';

/**
 * Import tasks from a local YAML or Markdown file with stable ids.
 *
 * YAML: `tasks:` (or a top-level list) of `{id, title, type?, priority?, risk?,
 * status?, description?, criteria?: [..], depends_on?: [..], parent?}`.
 *
 * Markdown: each `## ID: Title` heading starts a task. `key: value` lines right
 * after it set type, priority, risk, status, depends (comma list) and parent;
 * `- [ ] text` / `- [x] text` items are acceptance criteria; other lines form the
 * description. A heading without `ID:` gets the id `MD-<hash of file and title>`,
 * stable while the title stays the same.
 *
 * The id is the task's external id, so importing the same file again never
 * duplicates a task: unchanged tasks are left alone, changed ones are updated
 * (with a new generation) while they have not started, and tasks already in
 * progress are reported as skipped.
 */

export interface ImportedTask {
  externalId: string;
  title: string;
  description: string;
  type: TaskType;
  priority: Priority;
  risk: Risk;
  status: 'DISCOVERED' | 'READY';
  acceptanceCriteria: string[];
  dependsOn: string[];
  parent?: string;
  /** Where it came from, for messages: `file:line` or `file#index`. */
  origin: string;
}

export interface ImportReport {
  created: string[];
  updated: string[];
  unchanged: string[];
  skipped: { externalId: string; reason: string }[];
}

const ID = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
/** Statuses whose content an import may still change. */
const EDITABLE: readonly Task['status'][] = [
  'DISCOVERED',
  'NEEDS_REFINEMENT',
  'REFINING',
  'WAITING_CLARIFICATION',
  'READY',
  'BLOCKED',
];

function invalid(origin: string, message: string): never {
  throw new FactoryError('validation_failed', `${origin}: ${message}`, false, { origin });
}

function pick<T>(
  schema: { safeParse(v: unknown): { success: boolean; data?: T } },
  value: unknown,
  fallback: T,
  origin: string,
  field: string
): T {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = schema.safeParse(typeof value === 'string' ? value.trim().toLowerCase() : value);
  if (!parsed.success) invalid(origin, `invalid ${field} ${JSON.stringify(value)}`);
  return parsed.data as T;
}

function status(value: unknown, origin: string): 'DISCOVERED' | 'READY' {
  if (value === undefined || value === null || value === '') return 'DISCOVERED';
  const s = String(value).trim().toUpperCase();
  if (s !== 'DISCOVERED' && s !== 'READY')
    invalid(origin, `status must be discovered or ready, not ${JSON.stringify(value)}`);
  return s;
}

function list(value: unknown, origin: string, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string')
    return value
      .split(',')
      .map(v => v.trim())
      .filter(Boolean);
  if (Array.isArray(value) && value.every(v => typeof v === 'string'))
    return value.map(v => v.trim()).filter(Boolean);
  return invalid(origin, `${field} must be a list of strings`);
}

function build(raw: Record<string, unknown>, origin: string, derivedId?: string): ImportedTask {
  const externalId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : derivedId;
  if (!externalId || !ID.test(externalId))
    invalid(origin, `id ${JSON.stringify(raw.id ?? '')} must match ${ID}`);
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title) invalid(origin, 'title is required');
  const parent =
    typeof raw.parent === 'string' && raw.parent.trim() ? raw.parent.trim() : undefined;
  return {
    externalId,
    title,
    description: typeof raw.description === 'string' ? raw.description.trim() : '',
    type: pick(taskTypeSchema, raw.type, 'feature' as TaskType, origin, 'type'),
    priority: pick(prioritySchema, raw.priority, 'p2' as Priority, origin, 'priority'),
    risk: pick(riskSchema, raw.risk, 'low' as Risk, origin, 'risk'),
    status: status(raw.status, origin),
    acceptanceCriteria: list(raw.criteria, origin, 'criteria'),
    dependsOn: list(raw.depends_on ?? raw.depends, origin, 'depends_on'),
    ...(parent ? { parent } : {}),
    origin,
  };
}

function parseMarkdown(file: string, text: string): ImportedTask[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const tasks: ImportedTask[] = [];
  let current:
    | {
        raw: Record<string, unknown>;
        line: number;
        description: string[];
        criteria: string[];
        meta: boolean;
        derived?: string;
      }
    | undefined;
  const flush = () => {
    if (!current) return;
    current.raw.description = current.description.join('\n').trim();
    current.raw.criteria = current.criteria;
    tasks.push(build(current.raw, `${file}:${current.line}`, current.derived));
    current = undefined;
  };
  lines.forEach((line, index) => {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      const text = heading[1] as string;
      const withId = /^([A-Za-z][A-Za-z0-9._-]*):\s+(.+)$/.exec(text);
      const title = withId ? (withId[2] as string) : text;
      current = {
        raw: withId ? { id: withId[1], title } : { title },
        line: index + 1,
        description: [],
        criteria: [],
        meta: true,
        ...(withId
          ? {}
          : {
              derived: `MD-${createHash('sha256').update(`${file}\n${title}`).digest('hex').slice(0, 12)}`,
            }),
      };
      return;
    }
    if (!current) return;
    const meta = /^(type|priority|risk|status|depends|parent):\s*(.*)$/i.exec(line);
    if (current.meta && meta) {
      current.raw[(meta[1] as string).toLowerCase()] = (meta[2] as string).trim();
      return;
    }
    if (line.trim() !== '') current.meta = false;
    const item = /^\s*[-*]\s+\[[ xX]\]\s+(.+)$/.exec(line);
    if (item) current.criteria.push((item[1] as string).trim());
    else current.description.push(line);
  });
  flush();
  return tasks;
}

function parseYamlFile(file: string, text: string): ImportedTask[] {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (error) {
    return invalid(file, `not valid YAML: ${(error as Error).message.split('\n')[0]}`);
  }
  const items = Array.isArray(doc) ? doc : (doc as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(items)) invalid(file, 'expected a list of tasks or a `tasks:` list');
  return items.map((raw, i) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      invalid(`${file}#${i}`, 'each task must be a mapping');
    return build(raw as Record<string, unknown>, `${file}#${i}`);
  });
}

/** Parse a task file by its extension (`.yaml`, `.yml`, `.md`, `.markdown`). */
export function parseTaskFile(file: string, text: string): ImportedTask[] {
  const lower = file.toLowerCase();
  const tasks =
    lower.endsWith('.md') || lower.endsWith('.markdown')
      ? parseMarkdown(file, text)
      : lower.endsWith('.yaml') || lower.endsWith('.yml')
        ? parseYamlFile(file, text)
        : invalid(file, 'import reads .yaml, .yml or .md files');
  const seen = new Map<string, string>();
  for (const t of tasks) {
    const before = seen.get(t.externalId);
    if (before) invalid(t.origin, `duplicate id ${t.externalId} (first at ${before})`);
    seen.set(t.externalId, t.origin);
  }
  return tasks;
}

/** The content fingerprint stored as the task's external version. */
export function importFingerprint(task: ImportedTask): string {
  const { origin: _origin, ...content } = task;
  return createHash('sha256').update(canonicalJson(content)).digest('hex').slice(0, 16);
}

/** Order tasks so parents and in-file dependencies come first; refuse cycles. */
function ordered(tasks: ImportedTask[]): ImportedTask[] {
  const byId = new Map(tasks.map(t => [t.externalId, t]));
  const out: ImportedTask[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (t: ImportedTask) => {
    const s = state.get(t.externalId);
    if (s === 'done') return;
    if (s === 'visiting') invalid(t.origin, `dependency cycle through ${t.externalId}`);
    state.set(t.externalId, 'visiting');
    for (const id of [...t.dependsOn, ...(t.parent ? [t.parent] : [])]) {
      const dep = byId.get(id);
      if (dep) visit(dep);
    }
    state.set(t.externalId, 'done');
    out.push(t);
  };
  tasks.forEach(visit);
  return out;
}

export async function importLocalTasks(
  db: FactoryDb,
  source: LocalTaskSource,
  workspaceId: string,
  projectId: string,
  file: string,
  text: string,
  options: { clock?: () => Date } = {}
): Promise<ImportReport> {
  return importParsedTasks(db, source, workspaceId, projectId, parseTaskFile(file, text), options);
}

/**
 * Import tasks already parsed (from a task file, a Spec Kit feature, ...) by
 * their stable external ids, with the same rules as `importLocalTasks`. Every
 * dependency and parent is checked before the first write, so a bad reference
 * anywhere leaves the store unchanged.
 */
export async function importParsedTasks(
  db: FactoryDb,
  source: LocalTaskSource,
  workspaceId: string,
  projectId: string,
  parsed: ImportedTask[],
  options: { clock?: () => Date } = {}
): Promise<ImportReport> {
  const tasks = ordered(parsed);
  const repo = taskRepository(db, workspaceId);
  const report: ImportReport = { created: [], updated: [], unchanged: [], skipped: [] };
  const inFile = new Set(tasks.map(t => t.externalId));
  for (const t of tasks) {
    for (const ref of [...t.dependsOn, ...(t.parent ? [t.parent] : [])]) {
      if (inFile.has(ref)) continue;
      const found = await repo.getByExternalId('local', ref);
      if (!found) invalid(t.origin, `unknown task ${ref}`);
      if (found.task.projectId !== projectId)
        invalid(t.origin, `${ref} belongs to another project`);
    }
  }
  const resolve = async (externalId: string, origin: string): Promise<string> => {
    const found = await repo.getByExternalId('local', externalId);
    if (!found) invalid(origin, `unknown task ${externalId}`);
    if (found.task.projectId !== projectId)
      invalid(origin, `${externalId} belongs to another project`);
    return found.task.id;
  };
  for (const t of tasks) {
    const fingerprint = importFingerprint(t);
    const dependencies: string[] = [];
    for (const dep of t.dependsOn) dependencies.push(await resolve(dep, t.origin));
    const parentEpicId = t.parent ? await resolve(t.parent, t.origin) : undefined;
    const existing = await repo.getByExternalId('local', t.externalId);
    if (!existing) {
      await source.createTask(
        projectId,
        {
          externalId: t.externalId,
          externalVersion: fingerprint,
          title: t.title,
          description: t.description,
          type: t.type,
          priority: t.priority,
          risk: t.risk,
          acceptanceCriteria: t.acceptanceCriteria,
          dependencies,
          status: t.status,
          ...(parentEpicId ? { parentEpicId } : {}),
        },
        `import:${projectId}:${t.externalId}:${fingerprint}`
      );
      report.created.push(t.externalId);
      continue;
    }
    if (existing.task.projectId !== projectId) {
      report.skipped.push({ externalId: t.externalId, reason: 'belongs to another project' });
      continue;
    }
    if (existing.task.externalVersion === fingerprint) {
      report.unchanged.push(t.externalId);
      continue;
    }
    if (!EDITABLE.includes(existing.task.status)) {
      report.skipped.push({
        externalId: t.externalId,
        reason: `in progress (${existing.task.status})`,
      });
      continue;
    }
    await repo.update(
      {
        ...existing.task,
        externalVersion: fingerprint,
        title: t.title,
        description: t.description,
        type: t.type,
        priority: t.priority,
        risk: t.risk,
        acceptanceCriteria: t.acceptanceCriteria,
        dependencies,
        ...(parentEpicId ? { parentEpicId } : {}),
        generation: existing.task.generation + 1,
        updatedAt: (options.clock ?? (() => new Date()))().toISOString(),
      },
      existing.version
    );
    report.updated.push(t.externalId);
  }
  return report;
}
