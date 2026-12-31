import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { FactoryError } from '@archon/factory-contracts';
import { type FactoryDb, taskRepository } from '@archon/factory-store';
import {
  type SpecKitFeature,
  discoverSpecKitFeature,
  parseSpecKitTasks,
  specKitTaskId,
} from './spec-kit';

/**
 * Writing Spec Kit artifacts back, never blindly.
 *
 * Every write names the revision (sha256 of the file's current text) it was
 * prepared against: if the file changed since — a manual edit, another tool —
 * the write is refused with `version_conflict` and nothing changes. `null`
 * means the file must not exist yet. Writes hold a lock file beside the target
 * (`.<name>.owf-lock`, created exclusively) so two OWF writers never interleave,
 * and replace the file by renaming a fully written temporary file over it.
 *
 * Initialization is non-destructive: it creates only what is missing and
 * reports what it kept. The spec it writes is a PO draft (`**Status**: Draft`);
 * approving it is a human edit. Checkbox sync marks `[x]` only for tasks OWF has
 * finished (`DONE`, after its gates) and never unchecks what a person checked.
 */

export const specKitRevision = (text: string): string =>
  createHash('sha256').update(text).digest('hex');

function normalize(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

/** The file's current revision, or `null` when it does not exist. */
export function fileRevision(path: string): string | null {
  return existsSync(path) ? specKitRevision(normalize(readFileSync(path, 'utf8'))) : null;
}

/**
 * Replace `path` with `text` if its current revision is `expected` (`null`:
 * must not exist). Returns the new revision.
 */
export function writeIfRevision(path: string, text: string, expected: string | null): string {
  mkdirSync(dirname(path), { recursive: true });
  const lock = join(dirname(path), `.${basename(path)}.owf-lock`);
  let fd: number;
  try {
    fd = openSync(lock, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new FactoryError(
        'conflict',
        `${path} is being written by another OWF process (${lock})`,
        true
      );
    }
    throw error;
  }
  try {
    const actual = fileRevision(path);
    if (actual !== expected) {
      throw new FactoryError(
        'version_conflict',
        actual === null
          ? `${path} no longer exists`
          : expected === null
            ? `${path} already exists; it is never overwritten without its revision`
            : `${path} changed since revision ${expected.slice(0, 12)} (now ${actual.slice(0, 12)})`,
        false,
        { path, expected, actual }
      );
    }
    const temp = join(dirname(path), `.${basename(path)}.owf-${randomUUID()}`);
    try {
      writeFileSync(temp, text, { flag: 'wx' });
      renameSync(temp, path);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    return specKitRevision(normalize(text));
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
}

export interface PoSpecInput {
  title: string;
  /** The PO's statement of the need (Spec Kit's "Input"). */
  summary: string;
  stories?: { title: string; priority: 'P1' | 'P2' | 'P3'; acceptance: string[] }[];
  requirements?: string[];
  /** Branch name Spec Kit records; defaults to the feature directory name. */
  branch?: string;
  date: string;
}

/** A Spec Kit spec.md, in its template's structure, as a PO draft. */
export function renderPoSpec(feature: string, input: PoSpecInput): string {
  const name = feature.split('/').at(-1) as string;
  const lines = [
    `# Feature Specification: ${input.title}`,
    '',
    `**Feature Branch**: \`${input.branch ?? name}\``,
    `**Created**: ${input.date}`,
    '**Status**: Draft',
    `**Input**: User description: "${input.summary.replace(/"/g, "'")}"`,
    '',
    '## User Scenarios & Testing *(mandatory)*',
    '',
  ];
  (input.stories ?? []).forEach((story, i) => {
    lines.push(`### User Story ${i + 1} - ${story.title} (Priority: ${story.priority})`, '');
    lines.push('**Acceptance Scenarios**:', '');
    story.acceptance.forEach((a, j) => lines.push(`${j + 1}. ${a}`));
    lines.push('');
  });
  if (!input.stories?.length) lines.push('*To be written by the product owner.*', '');
  lines.push('## Requirements *(mandatory)*', '', '### Functional Requirements', '');
  (input.requirements ?? []).forEach((r, i) =>
    lines.push(`- **FR-${String(i + 1).padStart(3, '0')}**: ${r}`)
  );
  if (!input.requirements?.length) lines.push('*To be written by the product owner.*');
  lines.push('');
  return lines.join('\n');
}

const REQUIREMENTS_CHECKLIST = `# Specification Quality Checklist

- [ ] No implementation details (languages, frameworks, APIs)
- [ ] Focused on user value and business needs
- [ ] Requirements are testable and unambiguous
- [ ] Success criteria are measurable
- [ ] All acceptance scenarios are defined
`;

const CONSTITUTION = `# Project Constitution

*Draft created by OpenWorkFactory: the owner writes and approves the principles.*
`;

export interface InitReport {
  created: string[];
  kept: string[];
}

/**
 * Create a feature's Spec Kit layout, only where files are missing: the
 * constitution placeholder, `<feature>/spec.md` as a PO draft and its quality
 * checklist. Existing files are kept untouched and reported.
 */
export function initSpecKitFeature(
  worktree: string,
  feature: string,
  input: PoSpecInput
): InitReport {
  if (!/^specs\/[0-9]{3}-[a-z0-9][a-z0-9-]*$/.test(feature)) {
    throw new FactoryError(
      'validation_failed',
      'a new feature directory is specs/<NNN-name> (lowercase, digits, dashes)'
    );
  }
  if (!existsSync(worktree))
    throw new FactoryError('not_found', `worktree ${worktree} does not exist`);
  const files: [string, string][] = [
    ['.specify/memory/constitution.md', CONSTITUTION],
    [`${feature}/spec.md`, renderPoSpec(feature, input)],
    [`${feature}/checklists/requirements.md`, REQUIREMENTS_CHECKLIST],
  ];
  const report: InitReport = { created: [], kept: [] };
  for (const [rel, text] of files) {
    const path = join(worktree, rel);
    if (existsSync(path)) {
      report.kept.push(rel);
      continue;
    }
    try {
      writeIfRevision(path, text, null);
      report.created.push(rel);
    } catch (error) {
      // Created by someone else between the check and the write: keep theirs.
      if (error instanceof FactoryError && error.code === 'version_conflict') report.kept.push(rel);
      else throw error;
    }
  }
  return report;
}

/**
 * Set checkboxes of `T###` lines in tasks.md, against the revision the caller
 * read. Only the box of each named line changes; every other byte is kept.
 */
export function setSpecKitChecks(
  feature: SpecKitFeature,
  changes: Record<string, boolean>,
  expectedRevision: string
): { revision: string; changed: string[] } {
  if (!feature.tasks) throw new FactoryError('not_found', `${feature.feature}/tasks.md is missing`);
  const path = feature.tasks.path;
  const raw = readFileSync(path, 'utf8');
  // Revisions are taken over normalized text; the file keeps its own line endings and BOM.
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = normalize(raw);
  const current = specKitRevision(text);
  if (current !== expectedRevision) {
    throw new FactoryError(
      'version_conflict',
      `${feature.feature}/tasks.md changed since revision ${expectedRevision.slice(0, 12)} (now ${current.slice(0, 12)})`,
      false,
      { path, expected: expectedRevision, actual: current }
    );
  }
  const known = new Set(parseSpecKitTasks(text).map(t => t.id));
  for (const id of Object.keys(changes)) {
    if (!known.has(id))
      throw new FactoryError('not_found', `no task ${id} in ${feature.feature}/tasks.md`);
  }
  const changed: string[] = [];
  const out = text
    .split('\n')
    .map(line => {
      const m = /^(\s*[-*]\s+\[)([ xX])(\]\s+)(T\d{3,})\b(.*)$/.exec(line);
      if (!m) return line;
      const want = changes[m[4] as string];
      if (want === undefined) return line;
      const isDone = m[2] !== ' ';
      if (isDone === want) return line;
      changed.push(m[4] as string);
      return `${m[1]}${want ? 'x' : ' '}${m[3]}${m[4]}${m[5]}`;
    })
    .join(eol);
  if (changed.length === 0) return { revision: current, changed };
  return { revision: writeIfRevision(path, `${bom}${out}`, expectedRevision), changed };
}

export interface SpecKitSyncReport {
  revision: string;
  checked: string[];
  /** Checked in tasks.md though OWF has not finished them: left as they are. */
  checkedButNotDone: string[];
}

/** Mark `[x]` for the feature's tasks that OWF has finished (DONE). */
export async function syncSpecKitStatus(
  db: FactoryDb,
  workspaceId: string,
  projectId: string,
  worktree: string,
  featurePath: string,
  expectedRevision: string
): Promise<SpecKitSyncReport> {
  const feature = discoverSpecKitFeature(worktree, featurePath);
  if (!feature.tasks) throw new FactoryError('not_found', `${feature.feature}/tasks.md is missing`);
  const repo = taskRepository(db, workspaceId);
  const changes: Record<string, boolean> = {};
  const checkedButNotDone: string[] = [];
  for (const t of feature.tasks.items) {
    const found = await repo.getByExternalId('local', specKitTaskId(projectId, feature.name, t.id));
    const done = found?.task.projectId === projectId && found.task.status === 'DONE';
    if (done && !t.done) changes[t.id] = true;
    if (!done && t.done && found) checkedButNotDone.push(t.id);
  }
  const result = setSpecKitChecks(feature, changes, expectedRevision);
  return { revision: result.revision, checked: result.changed, checkedButNotDone };
}
