import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { removeTempTree } from '@archon/paths/test-utils';
import { SCHEMA_STEPS } from '@archon/factory-store';
import { runFactoryCli } from './index';
import { upgradeFactoryStore } from './upgrade';
import { OWF_VERSION, renderVersion, versionInfo } from './version';

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await removeTempTree(r);
});

const repoRoot = resolve(import.meta.dir, '../../../../..');

describe('owf version', () => {
  test('reports the OWF version, the engine, the schema and every pinned upstream', () => {
    const info = versionInfo();
    const lock = JSON.parse(readFileSync(join(repoRoot, 'upstreams.lock.json'), 'utf8')) as {
      upstreams: { id: string; commitSha: string }[];
    };
    const engine = JSON.parse(readFileSync(join(repoRoot, 'vendor/archon/package.json'), 'utf8'))
      .version as string;
    expect(info.owf).toBe(OWF_VERSION);
    expect(OWF_VERSION).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/);
    expect(info.engine).toBe(engine);
    expect(info.schemaSteps).toBe(SCHEMA_STEPS.length);
    expect(info.latestSchemaStep).toBe(SCHEMA_STEPS[SCHEMA_STEPS.length - 1]?.id as string);
    expect(info.upstreams.map(u => [u.id, u.commitSha])).toEqual(
      lock.upstreams.map(u => [u.id, u.commitSha])
    );
    const lines = renderVersion(info);
    expect(lines[0]).toBe(`OpenWorkFactory ${OWF_VERSION}`);
    expect(lines.filter(l => l.includes('upstream'))).toHaveLength(lock.upstreams.length);
  });

  test('without the repository files (the container image) it still answers', () => {
    const info = versionInfo({
      archonPackage: '/nonexistent/p.json',
      upstreamsLock: '/nonexistent/u.json',
    });
    expect(info.owf).toBe(OWF_VERSION);
    expect(info.engine).toBeUndefined();
    expect(info.upstreams).toEqual([]);
    expect(renderVersion(info)[1]).toContain('unknown');
  });

  test('works before init and prints JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owf-version-'));
    roots.push(dir);
    const db = new SqliteAdapter(join(dir, 'archon.db'));
    try {
      await upgradeFactoryStore(db, { home: dir });
      const out: string[] = [];
      expect(
        await runFactoryCli(['version', '--json'], {
          db,
          home: dir,
          out: l => out.push(l),
          err: () => undefined,
        })
      ).toBe(0);
      expect(JSON.parse(out.join('\n'))).toMatchObject({ owf: OWF_VERSION });
      expect(
        await runFactoryCli(['version', 'extra'], {
          db,
          home: dir,
          out: () => undefined,
          err: () => undefined,
        })
      ).toBe(2);
    } finally {
      await db.close();
    }
  });
});
