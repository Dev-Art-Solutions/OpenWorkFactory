import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { newId } from '@archon/factory-contracts';
import {
  LocalArtifactStore,
  artifactRepository,
  claimService,
  createWorkspace,
  decisionRepository,
  migrateFactoryStore,
  projectRepository,
  taskRepository,
} from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { LocalTaskSource, importLocalTasks, parseTaskFile } from './index';
import { failsWith } from './test/task-source-contract';

const open: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.close().catch(() => undefined);
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const WS = newId();
const PJ = newId();

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-import-'));
  roots.push(root);
  const path = join(root, 'archon.db');
  const db = new SqliteAdapter(path);
  open.push(db);
  await migrateFactoryStore(db);
  await createWorkspace(db, {
    schemaVersion: 1,
    id: WS,
    name: 'import',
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
  return { db, path, root, source: new LocalTaskSource(db, WS) };
}

const YAML = `tasks:
  - id: PAY-1
    title: Payments epic
    type: epic
  - id: PAY-2
    title: Card checkout
    priority: p1
    risk: medium
    status: ready
    parent: PAY-1
    depends_on: [PAY-3]
    criteria:
      - 3DS works
  - id: PAY-3
    title: Provider account
    type: chore
    status: ready
`;

const MARKDOWN = `# Backlog

## DOC-1: Write the install guide
type: content
priority: p1
status: ready

Explain the install on Windows and Linux.

- [ ] covers Windows
- [x] covers Linux

## Tidy the README
depends: DOC-1
`;

describe('local import', () => {
  test('YAML: creates in dependency order with links; a second import changes nothing', async () => {
    const { db, source } = await setup();
    const first = await importLocalTasks(db, source, WS, PJ, 'backlog.yaml', YAML);
    expect(first.created.sort()).toEqual(['PAY-1', 'PAY-2', 'PAY-3']);
    const repo = taskRepository(db, WS);
    const card = (await repo.getByExternalId('local', 'PAY-2'))?.task;
    const epic = (await repo.getByExternalId('local', 'PAY-1'))?.task;
    const provider = (await repo.getByExternalId('local', 'PAY-3'))?.task;
    expect(card).toMatchObject({
      status: 'READY',
      priority: 'p1',
      risk: 'medium',
      parentEpicId: epic?.id,
      dependencies: [provider?.id],
      acceptanceCriteria: ['3DS works'],
      generation: 0,
    });
    const again = await importLocalTasks(db, source, WS, PJ, 'backlog.yaml', YAML);
    expect(again).toEqual({
      created: [],
      updated: [],
      unchanged: ['PAY-1', 'PAY-3', 'PAY-2'],
      skipped: [],
    });
    expect((await repo.listByProject(PJ)).length).toBe(3);
  });

  test('a changed task is updated with a new generation; one in progress is skipped', async () => {
    const { db, source } = await setup();
    await importLocalTasks(db, source, WS, PJ, 'backlog.yaml', YAML);
    const repo = taskRepository(db, WS);
    // PAY-3 is READY with no dependencies; claim it so it is in progress.
    const provider = await repo.getByExternalId('local', 'PAY-3');
    const card = await repo.getByExternalId('local', 'PAY-2');
    if (!card || !provider) throw new Error('import');
    await claimService(db, WS).claim({
      taskId: provider.task.id,
      owner: 'cli',
      expectedVersion: provider.version,
      leaseMs: 60_000,
      workflowVersion: 'engineering@1',
      contextSnapshotId: newId(),
    });
    const edited = YAML.replace(
      'title: Provider account',
      'title: Provider sandbox account'
    ).replace('3DS works', '3DS and refunds work');
    const report = await importLocalTasks(db, source, WS, PJ, 'backlog.yaml', edited);
    expect(report.updated).toEqual(['PAY-2']);
    expect(report.unchanged).toEqual(['PAY-1']);
    expect(report.skipped).toEqual([{ externalId: 'PAY-3', reason: 'in progress (CLAIMED)' }]);
    const after = await repo.getByExternalId('local', 'PAY-2');
    expect(after?.task).toMatchObject({
      acceptanceCriteria: ['3DS and refunds work'],
      generation: 1,
    });
    expect(after?.version).toBe(card.version + 1);
    expect((await repo.getByExternalId('local', 'PAY-3'))?.task.title).toBe('Provider account');
  });

  test('Markdown: ids, fields, criteria and a stable derived id that survives a restart', async () => {
    const { db, path, source } = await setup();
    const parsed = parseTaskFile('docs/backlog.md', MARKDOWN);
    expect(parsed.map(t => [t.externalId, t.status, t.type, t.dependsOn])).toEqual([
      ['DOC-1', 'READY', 'content', []],
      [parsed[1]?.externalId, 'DISCOVERED', 'feature', ['DOC-1']],
    ]);
    expect(parsed[0]).toMatchObject({
      description: 'Explain the install on Windows and Linux.',
      acceptanceCriteria: ['covers Windows', 'covers Linux'],
      origin: 'docs/backlog.md:3',
    });
    expect(parsed[1]?.externalId).toMatch(/^MD-[0-9a-f]{12}$/);
    expect(parseTaskFile('docs/backlog.md', MARKDOWN)[1]?.externalId).toBe(parsed[1]?.externalId);
    expect(
      (await importLocalTasks(db, source, WS, PJ, 'docs/backlog.md', MARKDOWN)).created.length
    ).toBe(2);

    await db.close();
    const reopened = new SqliteAdapter(path);
    open.push(reopened);
    const report = await importLocalTasks(
      reopened,
      new LocalTaskSource(reopened, WS),
      WS,
      PJ,
      'docs/backlog.md',
      MARKDOWN
    );
    expect(report.unchanged.length).toBe(2);
    expect((await taskRepository(reopened, WS).listByProject(PJ)).length).toBe(2);
  });

  test('bad files are refused before anything is written', async () => {
    const { db, source } = await setup();
    const cases: [string, string, RegExp][] = [
      ['a.yaml', 'tasks: [ {id: A-1} ]', /title is required/],
      ['a.yaml', 'tasks:\n  - {id: A-1, title: x}\n  - {id: A-1, title: y}', /duplicate id A-1/],
      [
        'a.yaml',
        'tasks:\n  - {id: A-1, title: x, depends_on: [A-2]}\n  - {id: A-2, title: y, depends_on: [A-1]}',
        /cycle/,
      ],
      ['a.yaml', 'tasks:\n  - {id: A-1, title: x, status: merged}', /status must be/],
      ['a.yaml', 'tasks:\n  - {id: A-1, title: x, priority: urgent}', /invalid priority/],
      ['a.yaml', 'tasks:\n  - {id: A-1, title: x, depends_on: [NOPE-1]}', /unknown task NOPE-1/],
      [
        'a.yaml',
        'tasks:\n  - {id: A-1, title: x}\n  - {id: A-2, title: y, depends_on: [NOPE-2]}',
        /unknown task NOPE-2/,
      ],
      ['a.yaml', 'tasks: : :', /not valid YAML/],
      ['a.txt', 'x', /reads \.yaml/],
    ];
    for (const [file, text, message] of cases) {
      const error = await failsWith(
        importLocalTasks(db, source, WS, PJ, file, text),
        'validation_failed'
      );
      expect(error.message).toMatch(message);
    }
    expect(await taskRepository(db, WS).listByProject(PJ)).toEqual([]);
  });
});

describe('local decisions and attachments', () => {
  test('ask on the latest run, list, answer; attach a stored artifact by digest', async () => {
    const { db, root, source } = await setup();
    await importLocalTasks(db, source, WS, PJ, 'backlog.yaml', YAML);
    const ref = await source.currentRef('PAY-3');
    const ask = {
      type: 'clarification' as const,
      question: 'Which PSP?',
      options: [{ id: 'stripe', label: 'Stripe' }],
    };
    await failsWith(source.requestDecision(ref, ask, 'd-0'), 'invalid_transition');

    const task = await source.getTask(ref);
    const claim = await claimService(db, WS).claim({
      taskId: task.id,
      owner: 'cli',
      expectedVersion: Number(ref.version),
      leaseMs: 60_000,
      workflowVersion: 'engineering@1',
      contextSnapshotId: newId(),
    });
    const decisionRef = await source.requestDecision(ref, ask, 'd-1');
    expect(await source.requestDecision(ref, ask, 'd-1')).toEqual(decisionRef);
    const listed = (await source.listDecisions(ref)).items;
    expect(listed.map(d => [d.runId, d.status])).toEqual([[claim.runId, 'open']]);
    expect(decisionRef.externalId).toBe(`PAY-3#decision-${listed[0]?.id}`);
    await decisionRepository(db, WS).answer(listed[0]?.id as string, {
      answer: 'stripe',
      resolvedBy: 'owner',
      expectedVersion: 1,
    });
    expect((await source.listDecisions(ref)).items[0]?.status).toBe('answered');

    const store = await LocalArtifactStore.open(join(root, 'artifacts'), { maxBytes: 1_000_000 });
    const bytes = new TextEncoder().encode('# spec\n');
    const artifact = await artifactRepository(db, store, WS).save({
      projectId: PJ,
      taskId: task.id,
      runId: claim.runId,
      type: 'spec',
      name: 'spec.md',
      mime: 'text/markdown',
      sensitivity: 'internal',
      createdBy: 'cli',
      retentionPolicy: 'forever',
      bytes,
    });
    const attachment = {
      artifactId: artifact.id,
      name: 'spec.md',
      mime: 'text/markdown',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
    };
    expect(await source.attachArtifact(ref, attachment, 'a-1')).toEqual({
      source: 'local',
      externalId: `PAY-3#artifact-${artifact.id}`,
    });
    await failsWith(
      source.attachArtifact(ref, { ...attachment, sha256: 'b'.repeat(64) }, 'a-2'),
      'validation_failed'
    );
    await failsWith(
      source.attachArtifact(ref, { ...attachment, artifactId: newId() }, 'a-3'),
      'not_found'
    );
    const other = await source.currentRef('PAY-2');
    await failsWith(source.attachArtifact(other, attachment, 'a-4'), 'cross_scope_reference');
  });
});
