import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { removeTempTree } from '@archon/paths/test-utils';
import { type FactoryDb, SCHEMA_STEPS } from '@archon/factory-store';
import { POSTGRES_BACKUP_CONFIRMED, UpgradeRefused, upgradeFactoryStore } from './upgrade';

const dirs: string[] = [];
const dbs: SqliteAdapter[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) await removeTempTree(dir);
});

function home(): { home: string; db: SqliteAdapter } {
  const dir = mkdtempSync(join(tmpdir(), 'owf-upgrade-'));
  dirs.push(dir);
  const db = new SqliteAdapter(join(dir, 'archon.db'));
  dbs.push(db);
  return { home: dir, db };
}

const at = () => new Date('2027-01-01T05:08:14.123Z');
const older = SCHEMA_STEPS.slice(0, 3);

/** The same database seen as PostgreSQL, to drive the dialect branch without a server. */
function asPostgres(db: FactoryDb): FactoryDb {
  return {
    query: (sql, params) => db.query(sql, params),
    withTransaction: fn => db.withTransaction(fn),
    dialect: 'postgres',
  };
}

async function recorded(db: FactoryDb): Promise<string[]> {
  return (await db.query<{ id: string }>('SELECT id FROM owf_schema_steps ORDER BY id')).rows.map(
    r => r.id
  );
}

describe('upgradeFactoryStore', () => {
  test('a fresh database is migrated with no backup', async () => {
    const { home: h, db } = home();
    const lines: string[] = [];
    const report = await upgradeFactoryStore(db, { home: h, clock: at, log: l => lines.push(l) });
    expect(report.applied).toEqual(SCHEMA_STEPS.map(s => s.id));
    expect(report.backup).toBeUndefined();
    expect(existsSync(join(h, 'backups'))).toBe(false);
    expect(lines).toEqual([]);
  });

  test('an older SQLite database is copied before the new steps run, and the copy is the old schema', async () => {
    const { home: h, db } = home();
    await upgradeFactoryStore(db, { home: h, steps: older });
    await db.query(`INSERT INTO owf_workspaces (id, name, created_at) VALUES ('w1', 'acme', $1)`, [
      at().toISOString(),
    ]);
    const lines: string[] = [];
    const report = await upgradeFactoryStore(db, { home: h, clock: at, log: l => lines.push(l) });

    const pending = SCHEMA_STEPS.slice(3).map(s => s.id);
    expect(report.applied).toEqual(pending);
    expect(report.backup).toBe(
      join(h, 'backups', `archon-20270101T050814Z-before-${pending[0]}.db`)
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`before ${pending.length} schema step(s)`);

    const copy = new Database(report.backup as string, { readonly: true });
    try {
      const steps = copy.query('SELECT id FROM owf_schema_steps ORDER BY id').all() as {
        id: string;
      }[];
      expect(steps.map(s => s.id)).toEqual(older.map(s => s.id));
      expect(copy.query('SELECT name FROM owf_workspaces').all()).toEqual([{ name: 'acme' }]);
    } finally {
      copy.close();
    }
    expect(await recorded(db)).toEqual(SCHEMA_STEPS.map(s => s.id).sort());
  });

  test('a current database takes no second backup', async () => {
    const { home: h, db } = home();
    await upgradeFactoryStore(db, { home: h, steps: older });
    await upgradeFactoryStore(db, { home: h, clock: at });
    const again = await upgradeFactoryStore(db, { home: h, clock: () => new Date() });
    expect(again.applied).toEqual([]);
    expect(again.backup).toBeUndefined();
    expect(readdirSync(join(h, 'backups'))).toHaveLength(1);
  });

  test('a failed backup migrates nothing', async () => {
    const { home: h, db } = home();
    await upgradeFactoryStore(db, { home: h, steps: older });
    // The target already exists, and VACUUM INTO refuses to overwrite a file.
    mkdirSync(join(h, 'backups'));
    const target = join(h, 'backups', `archon-20270101T050814Z-before-${SCHEMA_STEPS[3]?.id}.db`);
    writeFileSync(target, 'not a database');
    await expect(upgradeFactoryStore(db, { home: h, clock: at })).rejects.toThrow();
    expect(await recorded(db)).toEqual(older.map(s => s.id).sort());
    expect(readFileSync(target, 'utf8')).toBe('not a database');
  });

  test('an older PostgreSQL database is refused until the backup is confirmed', async () => {
    const { home: h, db } = home();
    await upgradeFactoryStore(db, { home: h, steps: older });
    const pg = asPostgres(db);

    const refused = await upgradeFactoryStore(pg, { home: h, env: {} }).catch(e => e);
    expect(refused).toBeInstanceOf(UpgradeRefused);
    expect((refused as UpgradeRefused).pending).toEqual(SCHEMA_STEPS.slice(3).map(s => s.id));
    expect((refused as Error).message).toContain('pg_dump');
    expect((refused as Error).message).toContain('Nothing was changed');
    expect(await recorded(db)).toEqual(older.map(s => s.id).sort());
    expect(existsSync(join(h, 'backups'))).toBe(false);

    const lines: string[] = [];
    const report = await upgradeFactoryStore(pg, {
      home: h,
      env: { [POSTGRES_BACKUP_CONFIRMED]: '1' },
      log: l => lines.push(l),
    });
    expect(report.applied).toEqual(SCHEMA_STEPS.slice(3).map(s => s.id));
    expect(lines[0]).toContain('backup confirmed');
  });

  test('a fresh PostgreSQL database needs no confirmation', async () => {
    const { home: h, db } = home();
    const report = await upgradeFactoryStore(asPostgres(db), { home: h, env: {} });
    expect(report.applied).toHaveLength(SCHEMA_STEPS.length);
  });
});
