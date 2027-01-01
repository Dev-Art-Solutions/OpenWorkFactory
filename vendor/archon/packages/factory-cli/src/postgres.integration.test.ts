/**
 * The factory store and the local CLI flow on a real PostgreSQL, the Compose
 * `postgres` profile's database. Opt-in: set OWF_TEST_DATABASE_URL to a scratch
 * server (e.g. the digest-pinned postgres:17-alpine on loopback). The test
 * creates its own database there, runs everything in it and drops it; it never
 * touches the database the URL names beyond CREATE/DROP DATABASE.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgresAdapter } from '@archon/core/db/adapters/postgres';
import { migrateFactoryStore, SCHEMA_STEPS } from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import type { DoctorProbes } from './doctor';
import { runFactoryCli } from './index';

const URL_ENV = process.env.OWF_TEST_DATABASE_URL;
const name = `owf_it_${process.pid}_${Date.now()}`;
let admin: PostgresAdapter | undefined;
let db: PostgresAdapter | undefined;
let dir = '';

const probes: DoctorProbes = {
  run: async () => null,
  get: async () => null,
  writable: async () => true,
  installedPlugins: async () => [],
  platform: 'linux',
  bunVersion: process.versions.bun,
};

async function owf(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runFactoryCli(argv, {
    db: db as PostgresAdapter,
    home: dir,
    out: l => out.push(l),
    err: l => err.push(l),
    doctorProbes: probes,
    doctorEnv: {},
  });
  return { code, out, err, json: () => JSON.parse(out.join('\n')) };
}

describe.skipIf(!URL_ENV)('factory store on PostgreSQL (OWF_TEST_DATABASE_URL)', () => {
  beforeAll(async () => {
    admin = new PostgresAdapter(URL_ENV as string);
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(URL_ENV as string);
    url.pathname = `/${name}`;
    db = new PostgresAdapter(url.toString());
    dir = mkdtempSync(join(tmpdir(), 'owf-pg-'));
  });
  afterAll(async () => {
    await db?.close();
    await admin?.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin?.close();
    if (dir) await removeTempTree(dir);
  });

  test('migrations apply, then run again as a no-op', async () => {
    const first = await migrateFactoryStore(db as PostgresAdapter);
    expect(first.applied).toHaveLength(SCHEMA_STEPS.length);
    const again = await migrateFactoryStore(db as PostgresAdapter);
    expect([again.applied, again.alreadyApplied.length]).toEqual([[], SCHEMA_STEPS.length]);
  });

  test('the local flow: init, tasks, dependency, claim, attach, approve, deliver, stale digest refused, board, evidence, doctor', async () => {
    expect((await owf('init', '--name', 'pg')).code).toBe(0);
    expect((await owf('project', 'create', '--name', 'web')).code).toBe(0);
    expect(
      (await owf('task', 'create', '--project', 'web', '--title', 'Docs', '--ready')).code
    ).toBe(0);
    const id = (await owf('task', 'list', '--project', 'web', '--json')).json()[0]
      .externalId as string;
    expect(
      (
        await owf(
          'task',
          'create',
          '--project',
          'web',
          '--title',
          'Next',
          '--ready',
          '--depends-on',
          id
        )
      ).code
    ).toBe(0);
    expect((await owf('task', 'claim', id, '--owner', 'me')).code).toBe(0);
    const spec = join(dir, 'spec.md');
    writeFileSync(spec, '# spec\n');
    expect((await owf('task', 'attach', id, spec)).code).toBe(0);
    const { digest } = (await owf('delivery', 'manifest', id, '--json')).json();
    expect((await owf('delivery', 'approve', id, '--digest', digest, '--by', 'owner')).code).toBe(
      0
    );
    const out = join(dir, 'out');
    const done = await owf(
      'delivery',
      'deliver',
      id,
      '--digest',
      digest,
      '--target',
      `folder:${out}`,
      '--json'
    );
    expect([done.code, done.json().digest]).toEqual([0, digest]);

    writeFileSync(spec, '# spec v2\n');
    await owf('task', 'attach', id, spec);
    const stale = await owf(
      'delivery',
      'deliver',
      id,
      '--digest',
      digest,
      '--target',
      `folder:${out}`
    );
    expect([stale.code, stale.err.at(-1)?.startsWith('owf: stale_approval')]).toEqual([1, true]);

    const board = await owf('board');
    expect(board.out[0]).toBe('Project web: active; in flight 1, ready 1, waiting 0');
    const evidence = (await owf('board', 'evidence', id, '--json')).json();
    expect(evidence.actions.find((a: { action: string }) => a.action === 'deliver').enabled).toBe(
      false
    );

    const doctor = await owf('doctor', '--json');
    expect(doctor.code).toBe(0);
    expect(doctor.json().checks.find((c: { id: string }) => c.id === 'database').detail).toBe(
      `postgres; ${SCHEMA_STEPS.length} schema steps applied`
    );
  });
});
