import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { migrateFactoryStore } from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { runFactoryCli } from './index';

const dbs: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close().catch(() => undefined);
  for (const r of roots.splice(0)) await removeTempTree(r);
});

async function home() {
  const dir = mkdtempSync(join(tmpdir(), 'owf-cli-'));
  roots.push(dir);
  return dir;
}

/** Run one command against `dir` the way main.ts does: open, migrate, run, close. */
async function owf(dir: string, ...argv: string[]) {
  const db = new SqliteAdapter(join(dir, 'archon.db'));
  dbs.push(db);
  await migrateFactoryStore(db);
  const out: string[] = [];
  const err: string[] = [];
  const code = await runFactoryCli(argv, {
    db,
    home: dir,
    out: l => out.push(l),
    err: l => err.push(l),
  });
  await db.close();
  return { code, out, err, json: () => JSON.parse(out.join('\n')) };
}

describe('owf factory commands on a temporary SQLite home', () => {
  test('init, projects, tasks, epics: create, list, get', async () => {
    const dir = await home();
    expect((await owf(dir, 'task', 'list', '--project', 'web')).code).toBe(2);
    const init = await owf(dir, 'init', '--name', 'acme', '--json');
    expect(init.json()).toMatchObject({ name: 'acme', created: true });
    expect((await owf(dir, 'init', '--json')).json()).toMatchObject({
      name: 'acme',
      created: false,
    });

    expect((await owf(dir, 'project', 'create', '--name', 'web')).out).toEqual([
      'project web (engineering) created',
    ]);
    expect(
      (await owf(dir, 'project', 'create', '--name', 'handbook', '--kind', 'content')).code
    ).toBe(0);
    expect((await owf(dir, 'project', 'list')).out).toEqual([
      'handbook\tcontent\tlocal:handbook',
      'web\tengineering\tlocal:web',
    ]);
    const dup = await owf(dir, 'project', 'create', '--name', 'web');
    expect([dup.code, dup.err[0]]).toEqual([
      1,
      'owf: conflict: a project named web already exists',
    ]);

    const login = (
      await owf(
        dir,
        'task',
        'create',
        '--project',
        'web',
        '--title',
        'Login form',
        '--priority',
        'p1',
        '--criterion',
        'email + password',
        '--ready',
        '--json'
      )
    ).json();
    expect(login).toMatchObject({
      title: 'Login form',
      status: 'READY',
      priority: 'p1',
      sourceType: 'local',
      version: 1,
    });
    const blocked = (
      await owf(
        dir,
        'task',
        'create',
        '--project',
        'web',
        '--title',
        'Remember me',
        '--depends-on',
        login.externalId,
        '--json'
      )
    ).json();
    expect(blocked.dependencies).toEqual([login.id]);
    const epic = (
      await owf(dir, 'epic', 'create', '--project', 'web', '--title', 'Accounts', '--json')
    ).json();
    expect(epic.type).toBe('epic');
    const child = (
      await owf(dir, 'epic', 'add', epic.externalId, '--title', 'Password reset', '--json')
    ).json();
    expect(child.parentEpicId).toBe(epic.id);
    expect(
      (await owf(dir, 'epic', 'children', epic.externalId, '--json'))
        .json()
        .map((t: { title: string }) => t.title)
    ).toEqual(['Password reset']);

    const list = await owf(dir, 'task', 'list', '--project', 'web');
    expect(list.out.length).toBe(4);
    expect(
      (await owf(dir, 'task', 'list', '--project', 'web', '--status', 'READY', '--json'))
        .json()
        .map((t: { title: string }) => t.title)
    ).toEqual(['Login form']);
    const got = await owf(dir, 'task', 'get', login.externalId);
    expect(got.out).toEqual([
      `${login.externalId}\tREADY\tp1\tfeature\tLogin form\tv1`,
      '  - email + password',
    ]);
    expect((await owf(dir, 'task', 'list', '--project', 'handbook', '--json')).json()).toEqual([]);
  });

  test('claim and update; stale versions and invalid moves are refused; state persists between runs', async () => {
    const dir = await home();
    await owf(dir, 'init');
    await owf(dir, 'project', 'create', '--name', 'web');
    const t = (
      await owf(dir, 'task', 'create', '--project', 'web', '--title', 'Header', '--ready', '--json')
    ).json();
    const claim = (await owf(dir, 'task', 'claim', t.externalId, '--owner', 'me', '--json')).json();
    expect(claim).toMatchObject({ fencingToken: 1, taskVersion: 2 });
    const again = await owf(dir, 'task', 'claim', t.externalId, '--owner', 'you');
    expect([again.code, again.err[0]]).toEqual([
      1,
      `owf: invalid_transition: task ${t.id} is CLAIMED, not READY`,
    ]);
    expect((await owf(dir, 'task', 'get', t.externalId, '--json')).json()).toMatchObject({
      status: 'CLAIMED',
      version: 2,
    });

    const stale = await owf(
      dir,
      'task',
      'update',
      t.externalId,
      '--version',
      '1',
      '--title',
      'Header v2'
    );
    expect([stale.code, stale.err[0]?.startsWith('owf: version_conflict')]).toEqual([1, true]);
    const retitled = (
      await owf(
        dir,
        'task',
        'update',
        t.externalId,
        '--version',
        '2',
        '--title',
        'Header v2',
        '--json'
      )
    ).json();
    expect(retitled).toMatchObject({ title: 'Header v2', version: 3 });
    // A claimed task moves on only with its claim (lease), which the CLI update does not hold.
    const move = await owf(
      dir,
      'task',
      'update',
      t.externalId,
      '--version',
      '3',
      '--status',
      'EXECUTING',
      '--json'
    );
    expect([move.code, JSON.parse(move.err[0] ?? '{}').code]).toEqual([1, 'lease_lost']);
  });

  test('usage errors exit 2 with the usage text', async () => {
    const dir = await home();
    await owf(dir, 'init');
    for (const argv of [
      ['task', 'create', '--project', 'web'],
      ['task', 'create', '--bogus'],
      ['frobnicate'],
      ['task', 'create', '--project', 'web', '--title', 'x', '--priority', 'urgent'],
    ]) {
      const r = await owf(dir, ...argv);
      expect([argv.join(' '), r.code]).toEqual([argv.join(' '), 2]);
      expect(r.err.join('\n')).toContain('Usage: owf');
    }
    const missing = await owf(dir, 'project', 'get', 'nope');
    expect([missing.code, missing.err[0]]).toEqual([1, 'owf: not_found: no project named nope']);
  });
});
