import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FactoryError, type FactoryErrorCode } from '@archon/factory-contracts';
import {
  type FactoryDb,
  LocalArtifactStore,
  artifactRepository,
  migrateFactoryStore,
  retentionMs,
} from './index';
import { scratchDb, seedProject } from './test-utils';

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.reverse()) c();
  cleanups = [];
});

async function failsWith(promise: Promise<unknown>, code: FactoryErrorCode): Promise<FactoryError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).code).toBe(code);
    return error as FactoryError;
  }
  throw new Error(`expected ${code}, but it succeeded`);
}

const text = (s: string) => new TextEncoder().encode(s);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function setup() {
  const s = scratchDb();
  cleanups.push(s.cleanup);
  const root = join(s.path, '..', 'artifacts');
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const db = s.open();
  await migrateFactoryStore(db);
  const store = await LocalArtifactStore.open(root, { maxBytes: 1 << 20 });
  const a = await seedProject(db, 'web');
  const b = await seedProject(db, 'api');
  const taskA = await a.task('acme/web#1');
  const runA = await a.run(taskA);
  const taskB = await b.task('acme/api#1');
  const runB = await b.run(taskB);
  let now = Date.parse('2026-12-31T12:00:00.000Z');
  const clock = () => new Date(now);
  return {
    s,
    db,
    root,
    store,
    a,
    b,
    taskA,
    runA,
    taskB,
    runB,
    clock,
    advance: (ms: number) => {
      now += ms;
    },
    repoA: artifactRepository(db, store, a.ws, { clock }),
    repoB: artifactRepository(db, store, b.ws, { clock }),
  };
}

const input = (
  projectId: string,
  taskId: string,
  runId: string,
  body: string,
  retentionPolicy = '30d'
) => ({
  projectId,
  taskId,
  runId,
  type: 'log',
  name: 'build.log',
  mime: 'text/plain',
  sensitivity: 'internal' as const,
  createdBy: 'engineer@1',
  retentionPolicy,
  bytes: text(body),
});

function files(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? files(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`]
  );
}

describe('artifact metadata and ACL', () => {
  test('save persists metadata matching the bytes; read verifies them', async () => {
    const { a, taskA, runA, repoA, root } = await setup();
    const art = await repoA.save(input(a.pj, taskA, runA, 'compiled OK'));
    expect(art).toMatchObject({
      workspaceId: a.ws,
      projectId: a.pj,
      taskId: taskA,
      runId: runA,
      sha256: sha('compiled OK'),
      size: 11,
      createdAt: '2026-12-31T12:00:00.000Z',
      storageRef: `${a.ws}/${a.pj}/${runA}/${art.id}`,
    });
    expect(await repoA.get(art.id)).toEqual(art);
    expect(new TextDecoder().decode(await repoA.read(art.id))).toBe('compiled OK');
    expect((await repoA.listByRun(runA)).map(x => x.id)).toEqual([art.id]);
    expect(files(root)).toEqual([art.storageRef]);
  });

  test('another workspace cannot read, list, remove or attach to the artifact', async () => {
    const { a, b, taskA, runA, taskB, runB, repoA, repoB } = await setup();
    const art = await repoA.save(input(a.pj, taskA, runA, 'secret build output'));
    expect(await repoB.get(art.id)).toBeUndefined();
    await failsWith(repoB.read(art.id), 'not_found');
    expect(await repoB.listByRun(runA)).toEqual([]);
    expect(await repoB.remove(art.id)).toBe(false);
    expect(new TextDecoder().decode(await repoA.read(art.id))).toBe('secret build output');
    // Saving against a run of another workspace, or naming a mismatched project/task, is refused.
    await failsWith(repoB.save(input(a.pj, taskA, runA, 'x')), 'cross_scope_reference');
    await failsWith(repoA.save(input(b.pj, taskB, runB, 'x')), 'cross_scope_reference');
    await failsWith(repoA.save(input(a.pj, taskB, runA, 'x')), 'cross_scope_reference');
    expect((await repoA.listByRun(runA)).length).toBe(1);
  });

  test('metadata and bytes survive a restart of database and store', async () => {
    const { s, db, root, a, taskA, runA, repoA, clock } = await setup();
    const art = await repoA.save(input(a.pj, taskA, runA, 'persist me'));
    await db.close();
    const db2 = s.open();
    await migrateFactoryStore(db2);
    const store2 = await LocalArtifactStore.open(root, { maxBytes: 1 << 20 });
    const repo2 = artifactRepository(db2, store2, a.ws, { clock });
    expect(await repo2.get(art.id)).toEqual(art);
    expect(new TextDecoder().decode(await repo2.read(art.id))).toBe('persist me');
    // A file changed on disk while the service was down is caught on read.
    writeFileSync(join(root, ...art.storageRef.split('/')), 'tampered');
    await failsWith(repo2.read(art.id), 'validation_failed');
  });

  test('remove deletes metadata and bytes', async () => {
    const { a, taskA, runA, repoA, root } = await setup();
    const art = await repoA.save(input(a.pj, taskA, runA, 'temp'));
    expect(await repoA.remove(art.id)).toBe(true);
    expect(await repoA.get(art.id)).toBeUndefined();
    expect(files(root)).toEqual([]);
    expect(await repoA.remove(art.id)).toBe(false);
  });

  test('retention: expired artifacts go, forever and unexpired ones stay, other workspaces untouched', async () => {
    const { a, b, taskA, runA, taskB, runB, repoA, repoB, advance } = await setup();
    const hour = await repoA.save(input(a.pj, taskA, runA, 'h', '1h'));
    const day = await repoA.save(input(a.pj, taskA, runA, 'd', '2d'));
    const keep = await repoA.save(input(a.pj, taskA, runA, 'f', 'forever'));
    const otherHour = await repoB.save(input(b.pj, taskB, runB, 'bh', '1h'));
    advance(3_600_000 - 1);
    expect(await repoA.expire()).toEqual([]);
    advance(1);
    expect(await repoA.expire()).toEqual([hour.id]);
    advance(2 * 86_400_000);
    expect(await repoA.expire()).toEqual([day.id]);
    expect((await repoA.listByRun(runA)).map(x => x.id)).toEqual([keep.id]);
    expect(await repoB.get(otherHour.id)).toBeDefined();
    expect(await repoB.expire()).toEqual([otherHour.id]);
  });

  test('retention policy syntax', async () => {
    expect(retentionMs('forever')).toBeNull();
    expect(retentionMs('12h')).toBe(43_200_000);
    expect(retentionMs('90d')).toBe(7_776_000_000);
    for (const bad of ['', '0d', '1w', '-1d', '1.5d', 'never', '1d ']) {
      expect(() => retentionMs(bad)).toThrow(FactoryError);
    }
    const { a, taskA, runA, repoA, root } = await setup();
    await failsWith(repoA.save(input(a.pj, taskA, runA, 'x', '1w')), 'validation_failed');
    expect(files(root)).toEqual([]);
  });

  test('a failed metadata insert removes the bytes it just stored', async () => {
    const { db, store, root, a, taskA, runA, clock } = await setup();
    const failing: FactoryDb = {
      dialect: db.dialect,
      withTransaction: fn => db.withTransaction(fn),
      query: (sql, params) =>
        sql.includes('INSERT INTO owf_artifacts')
          ? Promise.reject(new Error('disk full (injected)'))
          : db.query(sql, params),
    };
    const repo = artifactRepository(failing, store, a.ws, { clock });
    await expect(repo.save(input(a.pj, taskA, runA, 'orphan?'))).rejects.toThrow(
      'disk full (injected)'
    );
    expect(files(root)).toEqual([]);
    expect((await db.query('SELECT count(*) AS n FROM owf_artifacts')).rows[0]).toEqual({ n: 0 });
  });
});
