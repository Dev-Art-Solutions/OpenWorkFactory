import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  checkSpecKitCli,
  discoverSpecKitFeature,
  importSpecKitFeature,
  parseSpecKitTasks,
  readSpecKitLock,
  specKitTaskId,
} from './index';
import { failsWith } from './test/task-source-contract';

const dbs: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close().catch(() => undefined);
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const WS = newId();
const PJ = newId();

const spec = (status: string, title = 'Photo albums') => `# Feature Specification: ${title}

**Feature Branch**: \`001-photo-albums\`
**Created**: 2026-12-30
**Status**: ${status}
**Input**: User description: "albums"

## User Scenarios & Testing
`;

const TASKS = `# Tasks: Photo albums

## Phase 1: Setup

- [ ] T001 Create project structure per implementation plan
- [x] T002 [P] Configure linting in .eslintrc

## Phase 2: Foundational

- [ ] T003 [P] Album model in src/models/album.ts
- [ ] T004 [P] [US1] Photo model in src/models/photo.ts

## Phase 3: User Story 1

- [ ] T005 [US1] Album list endpoint in src/api/albums.ts
- [ ] a checklist-style note without an id
`;

function worktree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'owf-speckit-'));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const FEATURE = 'specs/001-photo-albums';
const approved = {
  '.specify/memory/constitution.md': '# Constitution\nTests first.\n',
  [`${FEATURE}/spec.md`]: spec('Approved'),
  [`${FEATURE}/plan.md`]: '# Plan\n',
  [`${FEATURE}/tasks.md`]: TASKS,
  [`${FEATURE}/checklists/requirements.md`]: '- [x] one\n- [ ] two\n- [x] three\n',
};

async function store() {
  const root = mkdtempSync(join(tmpdir(), 'owf-speckit-db-'));
  roots.push(root);
  const path = join(root, 'archon.db');
  const db = new SqliteAdapter(path);
  dbs.push(db);
  await migrateFactoryStore(db);
  await createWorkspace(db, {
    schemaVersion: 1,
    id: WS,
    name: 'sk',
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
  return { db, path, source: new LocalTaskSource(db, WS) };
}

const id = (t: string, feature = '001-photo-albums') => specKitTaskId(PJ, feature, t);

describe('Spec Kit discovery', () => {
  test('reads constitution, spec status, plan, tasks and checklists from the named feature', () => {
    const root = worktree(approved);
    const f = discoverSpecKitFeature(root, FEATURE);
    expect(f).toMatchObject({
      feature: FEATURE,
      name: '001-photo-albums',
      spec: { status: 'Approved', title: 'Photo albums' },
      checklists: [{ total: 3, done: 2 }],
    });
    expect(f.constitution?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(f.plan).toBeDefined();
    expect(f.tasks?.items.map(t => [t.id, t.done, t.parallel, t.story ?? '', t.phase])).toEqual([
      ['T001', false, false, '', 'Phase 1: Setup'],
      ['T002', true, true, '', 'Phase 1: Setup'],
      ['T003', false, true, '', 'Phase 2: Foundational'],
      ['T004', false, true, 'US1', 'Phase 2: Foundational'],
      ['T005', false, false, 'US1', 'Phase 3: User Story 1'],
    ]);
    expect(f.tasks?.items[2]?.description).toBe('Album model in src/models/album.ts');
  });

  test('a file or folder in the feature that links outside the worktree is refused, never read', () => {
    const outside = mkdtempSync(join(tmpdir(), 'owf-speckit-outside-'));
    roots.push(outside);
    writeFileSync(
      join(outside, 'secret.md'),
      '# Feature Specification: STOLEN\n- [x] T001 leaked\n'
    );
    writeFileSync(join(outside, 'constitution.md'), 'outside constitution\n');
    const link = (root: string, rel: string, target: string, kind: 'file' | 'junction') => {
      rmSync(join(root, rel), { recursive: true, force: true });
      symlinkSync(target, join(root, rel), kind);
    };
    // A checklists folder that is a junction to a folder outside.
    const viaDir = worktree(approved);
    link(viaDir, `${FEATURE}/checklists`, outside, 'junction');
    expect(() => discoverSpecKitFeature(viaDir, FEATURE)).toThrow('points outside the worktree');
    // Even a linked folder with nothing to read is refused: its listing is outside too.
    const emptyOutside = mkdtempSync(join(tmpdir(), 'owf-speckit-empty-'));
    roots.push(emptyOutside);
    writeFileSync(join(emptyOutside, 'notes.txt'), 'not markdown\n');
    const viaEmpty = worktree(approved);
    link(viaEmpty, `${FEATURE}/checklists`, emptyOutside, 'junction');
    expect(() => discoverSpecKitFeature(viaEmpty, FEATURE)).toThrow('points outside the worktree');
    // The constitution's folder, the same way.
    const viaMemory = worktree(approved);
    link(viaMemory, '.specify/memory', outside, 'junction');
    expect(() => discoverSpecKitFeature(viaMemory, FEATURE)).toThrow('points outside the worktree');
    // spec.md and tasks.md themselves as file links.
    for (const file of ['spec.md', 'tasks.md', 'plan.md']) {
      const root = worktree(approved);
      link(root, `${FEATURE}/${file}`, join(outside, 'secret.md'), 'file');
      expect(() => discoverSpecKitFeature(root, FEATURE)).toThrow('points outside the worktree');
    }
  });

  test('the feature must be named, exist and stay inside the worktree', () => {
    const root = worktree(approved);
    expect(() => discoverSpecKitFeature(root, '')).toThrow('name the feature directory');
    expect(() => discoverSpecKitFeature(root, 'specs/999-nope')).toThrow('no feature directory');
    expect(() => discoverSpecKitFeature(root, '../outside')).toThrow('inside the worktree');
    expect(() => discoverSpecKitFeature(root, '.')).toThrow('inside the worktree');
    expect(() => discoverSpecKitFeature(join(root, 'missing'), FEATURE)).toThrow('does not exist');
    const noSpec = worktree({ 'specs/002-x/tasks.md': TASKS });
    expect(() => discoverSpecKitFeature(noSpec, 'specs/002-x')).toThrow('spec.md is missing');
    expect(() => parseSpecKitTasks('- [ ] T001 a\n- [ ] T001 b\n')).toThrow(
      'duplicate task id T001'
    );
    expect(() => parseSpecKitTasks('- [ ] T001\n')).toThrow('has no description');
  });
});

describe('Spec Kit import', () => {
  test('approved spec: open tasks imported with stable ids and phase order; a second import duplicates nothing', async () => {
    const { db, path, source } = await store();
    const f = discoverSpecKitFeature(worktree(approved), FEATURE);
    const first = await importSpecKitFeature(db, source, WS, PJ, f);
    expect(first.created.sort()).toEqual([id('T001'), id('T003'), id('T004'), id('T005')].sort());
    expect(first.skipped).toEqual([
      {
        externalId: id('T002'),
        reason: 'checked in tasks.md; OWF marks work done only after its gates',
      },
    ]);
    expect(first.sourceVersion).toBe(f.tasks?.sha256 as string);
    const repo = taskRepository(db, WS);
    const t5 = (await repo.getByExternalId('local', id('T005')))?.task;
    const t3 = (await repo.getByExternalId('local', id('T003')))?.task;
    const t4 = (await repo.getByExternalId('local', id('T004')))?.task;
    expect(t5).toMatchObject({
      status: 'READY',
      title: 'T005 Album list endpoint in src/api/albums.ts',
    });
    expect(t5?.dependencies.sort()).toEqual([t3?.id as string, t4?.id as string].sort());
    expect(t5?.description).toContain('Phase: Phase 3: User Story 1 · US1');

    const again = await importSpecKitFeature(db, source, WS, PJ, f);
    expect([again.created, again.updated, again.unchanged.length]).toEqual([[], [], 4]);

    // Editing one task changes only that task, also after a restart.
    await db.close();
    const reopened = new SqliteAdapter(path);
    dbs.push(reopened);
    const edited = discoverSpecKitFeature(
      worktree({
        ...approved,
        [`${FEATURE}/tasks.md`]: TASKS.replace('Album model', 'Album and cover model'),
      }),
      FEATURE
    );
    const third = await importSpecKitFeature(
      reopened,
      new LocalTaskSource(reopened, WS),
      WS,
      PJ,
      edited
    );
    expect([third.created, third.updated, third.unchanged.length]).toEqual([[], [id('T003')], 3]);
    expect((await taskRepository(reopened, WS).listByProject(PJ)).length).toBe(4);
  });

  test('only an Approved spec is imported, and only with tasks.md', async () => {
    const { db, source } = await store();
    const draft = discoverSpecKitFeature(
      worktree({ ...approved, [`${FEATURE}/spec.md`]: spec('Draft') }),
      FEATURE
    );
    const error = await failsWith(importSpecKitFeature(db, source, WS, PJ, draft), 'policy_denied');
    expect(error.message).toContain('status Draft');
    const noTasks = discoverSpecKitFeature(
      worktree({ [`${FEATURE}/spec.md`]: spec('Approved') }),
      FEATURE
    );
    await failsWith(importSpecKitFeature(db, source, WS, PJ, noTasks), 'not_found');
    expect(await taskRepository(db, WS).listByProject(PJ)).toEqual([]);
  });

  test('isolated worktrees and features: each import takes exactly its own tasks', async () => {
    const { db, source } = await store();
    // Worktree A has two features; worktree B has a third. Only the named one is read.
    const a = worktree({
      ...approved,
      'specs/002-sharing/spec.md': spec('Approved', 'Sharing'),
      'specs/002-sharing/tasks.md': '## Phase 1\n\n- [ ] T001 Share link endpoint\n',
    });
    const b = worktree({
      'specs/003-search/spec.md': spec('Approved', 'Search'),
      'specs/003-search/tasks.md': '## Phase 1\n\n- [ ] T001 Search index\n- [ ] T002 Search API\n',
    });
    await importSpecKitFeature(db, source, WS, PJ, discoverSpecKitFeature(a, 'specs/002-sharing'));
    await importSpecKitFeature(db, source, WS, PJ, discoverSpecKitFeature(b, 'specs/003-search'));
    await importSpecKitFeature(db, source, WS, PJ, discoverSpecKitFeature(a, FEATURE));
    const titles = (await taskRepository(db, WS).listByProject(PJ))
      .map(v => [v.task.externalId, v.task.title])
      .sort((x, y) => (x[0] as string).localeCompare(y[0] as string));
    expect(titles).toEqual(
      [
        [id('T001'), 'T001 Create project structure per implementation plan'],
        [id('T003'), 'T003 Album model in src/models/album.ts'],
        [id('T004'), 'T004 Photo model in src/models/photo.ts'],
        [id('T005'), 'T005 Album list endpoint in src/api/albums.ts'],
        [id('T001', '002-sharing'), 'T001 Share link endpoint'],
        [id('T001', '003-search'), 'T001 Search index'],
        [id('T002', '003-search'), 'T002 Search API'],
      ].sort((x, y) => (x[0] as string).localeCompare(y[0] as string))
    );
    // The same feature name in another project gets other ids.
    expect(specKitTaskId(newId(), '001-photo-albums', 'T001')).not.toBe(id('T001'));
    expect(specKitTaskId(PJ, 'x'.repeat(80), 'T001').length).toBeLessThanOrEqual(64);
  });
});

describe('Spec Kit CLI check (never installs)', () => {
  const lock = {
    version: '1.5.1',
    executable: 'specify',
    installCommand: 'uv tool install specify-cli --from git+…',
  };

  test('missing, wrong version and pinned version', async () => {
    const missing = await checkSpecKitCli(lock, {
      bin: join(tmpdir(), `no-such-specify-${newId()}`),
    });
    expect(missing).toEqual({ status: 'missing', pinned: '1.5.1', install: lock.installCommand });
    const enoent = Object.assign(new Error('spawn specify ENOENT'), { code: 'ENOENT' });
    expect((await checkSpecKitCli(lock, { run: () => Promise.reject(enoent) })).status).toBe(
      'missing'
    );
    expect(await checkSpecKitCli(lock, { run: async () => 'specify 1.4.0\n' })).toMatchObject({
      status: 'wrong_version',
      found: '1.4.0',
    });
    expect(await checkSpecKitCli(lock, { run: async () => 'specify 1.5.1\n' })).toMatchObject({
      status: 'ok',
      found: '1.5.1',
    });
    await failsWith(
      checkSpecKitCli(lock, {
        run: () => Promise.reject(Object.assign(new Error('boom'), { code: 1 })),
      }),
      'source_unavailable'
    );
  });

  test('reads the repository pin', () => {
    const pin = readSpecKitLock(
      join(import.meta.dir, '../../../../../integrations/spec-kit/spec-kit.lock.json')
    );
    expect(pin).toMatchObject({ version: '1.5.1', executable: 'specify' });
    expect(() => readSpecKitLock(join(tmpdir(), 'none.json'))).toThrow('is missing');
  });
});
