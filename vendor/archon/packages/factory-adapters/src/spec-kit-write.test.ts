import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { newId } from '@archon/factory-contracts';
import {
  createWorkspace,
  migrateFactoryStore,
  projectRepository,
  taskRepository,
} from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  LocalTaskSource,
  discoverSpecKitFeature,
  fileRevision,
  importSpecKitFeature,
  initSpecKitFeature,
  setSpecKitChecks,
  specKitRevision,
  specKitTaskId,
  syncSpecKitStatus,
  writeIfRevision,
} from './index';
import { failsWith } from './test/task-source-contract';

const dbs: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close().catch(() => undefined);
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const FEATURE = 'specs/001-albums';
const TASKS = `# Tasks: Albums

## Phase 1: Setup

- [ ] T001 Create project structure
- [ ] T002 [P] Configure linting

## Phase 2: Core

- [ ] T003 [US1] Album model in src/album.ts
`;

function worktree(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'owf-skw-'));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const po = {
  title: 'Albums',
  summary: 'Users group photos into albums',
  stories: [
    {
      title: 'Create an album',
      priority: 'P1' as const,
      acceptance: ['**Given** photos, **When** I create an album, **Then** it lists them'],
    },
  ],
  requirements: ['Users MUST be able to create albums', 'Albums MUST keep photo order'],
  date: '2026-12-31',
};

describe('non-destructive initialization and PO spec', () => {
  test('creates only what is missing and keeps existing files byte for byte', () => {
    const constitution = '# Our constitution\nHand written.\n';
    const root = worktree({ '.specify/memory/constitution.md': constitution });
    const first = initSpecKitFeature(root, FEATURE, po);
    expect(first).toEqual({
      created: [`${FEATURE}/spec.md`, `${FEATURE}/checklists/requirements.md`],
      kept: ['.specify/memory/constitution.md'],
    });
    expect(readFileSync(join(root, '.specify/memory/constitution.md'), 'utf8')).toBe(constitution);
    const spec = readFileSync(join(root, FEATURE, 'spec.md'), 'utf8');
    expect(spec).toContain('# Feature Specification: Albums');
    expect(spec).toContain('**Status**: Draft');
    expect(spec).toContain('### User Story 1 - Create an album (Priority: P1)');
    expect(spec).toContain('- **FR-002**: Albums MUST keep photo order');
    // The PO edits the spec; a second init keeps everything.
    writeFileSync(join(root, FEATURE, 'spec.md'), spec.replace('Draft', 'Approved'));
    expect(initSpecKitFeature(root, FEATURE, { ...po, title: 'Other' })).toEqual({
      created: [],
      kept: [
        '.specify/memory/constitution.md',
        `${FEATURE}/spec.md`,
        `${FEATURE}/checklists/requirements.md`,
      ],
    });
    expect(discoverSpecKitFeature(root, FEATURE).spec).toMatchObject({
      status: 'Approved',
      title: 'Albums',
    });
    // No temporary or lock files are left behind.
    expect(readdirSync(join(root, FEATURE)).sort()).toEqual(['checklists', 'spec.md']);
  });

  test('refuses bad feature names and missing worktrees; a draft spec is not importable', async () => {
    const root = worktree();
    for (const bad of [
      'albums',
      'specs/1-x',
      'specs/001-Albums',
      '../specs/001-x',
      'specs/001-x/../../y',
    ]) {
      expect(() => initSpecKitFeature(root, bad, po)).toThrow('specs/<NNN-name>');
    }
    expect(() => initSpecKitFeature(join(root, 'nope'), FEATURE, po)).toThrow('does not exist');
    initSpecKitFeature(root, FEATURE, po);
    expect(discoverSpecKitFeature(root, FEATURE).spec.status).toBe('Draft');
  });
});

describe('checkbox status writes against the expected revision', () => {
  test('changes exactly the named boxes; the revision moves; no stray files', () => {
    const root = worktree({
      [`${FEATURE}/spec.md`]: '# S\n**Status**: Approved\n',
      [`${FEATURE}/tasks.md`]: TASKS,
    });
    const f = discoverSpecKitFeature(root, FEATURE);
    const rev = f.tasks?.sha256 as string;
    const result = setSpecKitChecks(f, { T002: true }, rev);
    expect(result.changed).toEqual(['T002']);
    const text = readFileSync(join(root, FEATURE, 'tasks.md'), 'utf8');
    expect(text).toBe(TASKS.replace('- [ ] T002', '- [x] T002'));
    expect(result.revision).toBe(specKitRevision(text));
    expect(discoverSpecKitFeature(root, FEATURE).tasks?.sha256).toBe(result.revision);
    // Already in that state: nothing written, same revision.
    expect(
      setSpecKitChecks(discoverSpecKitFeature(root, FEATURE), { T002: true }, result.revision)
    ).toEqual({
      revision: result.revision,
      changed: [],
    });
    expect(readdirSync(join(root, FEATURE)).sort()).toEqual(['spec.md', 'tasks.md']);
  });

  test('a manual edit since the read is a conflict, and the file is left as the person wrote it', async () => {
    const root = worktree({ [`${FEATURE}/spec.md`]: '# S\n', [`${FEATURE}/tasks.md`]: TASKS });
    const f = discoverSpecKitFeature(root, FEATURE);
    const stale = f.tasks?.sha256 as string;
    const manual = TASKS.replace('Album model', 'Album model with covers');
    writeFileSync(join(root, FEATURE, 'tasks.md'), manual);
    let error: unknown;
    try {
      setSpecKitChecks(f, { T001: true }, stale);
    } catch (e) {
      error = e;
    }
    expect((error as { code?: string }).code).toBe('version_conflict');
    expect((error as { details?: unknown }).details).toMatchObject({
      expected: stale,
      actual: specKitRevision(manual),
    });
    expect(readFileSync(join(root, FEATURE, 'tasks.md'), 'utf8')).toBe(manual);
    expect(() => setSpecKitChecks(f, { T999: true }, specKitRevision(manual))).toThrow(
      'no task T999'
    );
  });

  test('keeps CRLF line endings; refuses while another writer holds the lock; never overwrites with null', () => {
    const crlf = TASKS.replace(/\n/g, '\r\n');
    const root = worktree({ [`${FEATURE}/spec.md`]: '# S\n', [`${FEATURE}/tasks.md`]: crlf });
    const f = discoverSpecKitFeature(root, FEATURE);
    const path = join(root, FEATURE, 'tasks.md');
    writeFileSync(join(root, FEATURE, '.tasks.md.owf-lock'), '');
    expect(() => setSpecKitChecks(f, { T001: true }, f.tasks?.sha256 as string)).toThrow(
      'another OWF process'
    );
    expect(readFileSync(path, 'utf8')).toBe(crlf);
    removeLock(root);
    const r = setSpecKitChecks(f, { T001: true }, f.tasks?.sha256 as string);
    expect(readFileSync(path, 'utf8')).toBe(crlf.replace('- [ ] T001', '- [x] T001'));
    expect(r.revision).toBe(fileRevision(path) as string);
    expect(() => writeIfRevision(path, 'x', null)).toThrow('never overwritten');
    expect(() => writeIfRevision(join(root, 'gone.md'), 'x', 'a'.repeat(64))).toThrow(
      'no longer exists'
    );
  });
});

function removeLock(root: string) {
  rmSync(join(root, FEATURE, '.tasks.md.owf-lock'));
}

describe('status sync from OWF', () => {
  test('marks [x] only for tasks OWF finished; never unchecks a person; stale revision refused', async () => {
    const WS = newId();
    const PJ = newId();
    const dbRoot = mkdtempSync(join(tmpdir(), 'owf-skw-db-'));
    roots.push(dbRoot);
    const db = new SqliteAdapter(join(dbRoot, 'archon.db'));
    dbs.push(db);
    await migrateFactoryStore(db);
    await createWorkspace(db, {
      schemaVersion: 1,
      id: WS,
      name: 's',
      integrationConfigRefs: [],
      policies: {},
      createdAt: '2026-12-31T00:00:00.000Z',
    });
    await projectRepository(db, WS).create({
      schemaVersion: 1,
      id: PJ,
      workspaceId: WS,
      name: 'albums',
      sourceRef: 'local:albums',
      repositoryRefs: [],
      knowledgeRefs: [],
      workflowProfile: 'engineering',
      priorityWeight: 0,
      maxActiveTasks: 1,
      enabled: true,
      privacyPolicy: 'local_only',
    });
    const root = worktree({
      [`${FEATURE}/spec.md`]: '# S\n**Status**: Approved\n',
      [`${FEATURE}/tasks.md`]: TASKS,
    });
    await importSpecKitFeature(
      db,
      new LocalTaskSource(db, WS),
      WS,
      PJ,
      discoverSpecKitFeature(root, FEATURE)
    );
    // OWF finished T001 (the gates are other milestones' work; set it directly here).
    const repo = taskRepository(db, WS);
    const t1 = await repo.getByExternalId('local', specKitTaskId(PJ, '001-albums', 'T001'));
    if (!t1) throw new Error('import');
    await repo.update({ ...t1.task, status: 'DONE' }, t1.version);
    // A person checked T003 by hand; OWF has not finished it.
    writeFileSync(join(root, FEATURE, 'tasks.md'), TASKS.replace('- [ ] T003', '- [x] T003'));
    const rev = discoverSpecKitFeature(root, FEATURE).tasks?.sha256 as string;
    const report = await syncSpecKitStatus(db, WS, PJ, root, FEATURE, rev);
    expect(report).toMatchObject({ checked: ['T001'], checkedButNotDone: ['T003'] });
    expect(readFileSync(join(root, FEATURE, 'tasks.md'), 'utf8')).toBe(
      TASKS.replace('- [ ] T001', '- [x] T001').replace('- [ ] T003', '- [x] T003')
    );
    await failsWith(syncSpecKitStatus(db, WS, PJ, root, FEATURE, rev), 'version_conflict');
    // Another project's import never counts.
    expect(
      (await syncSpecKitStatus(db, WS, newId(), root, FEATURE, report.revision)).checked
    ).toEqual([]);
  });
});
