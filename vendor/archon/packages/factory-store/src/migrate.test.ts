import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { newId, nowTimestamp } from '@archon/factory-contracts';
import { OWF_TABLES, PROJECT_TASK_STEP, SCHEMA_STEPS, migrateFactoryStore } from './index';
import type { FactoryDb } from './db';
import { scratchDb } from './test-utils';

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});
function scratch() {
  const s = scratchDb();
  cleanups.push(s.cleanup);
  return s;
}

async function objects(db: FactoryDb, prefix: string): Promise<string[]> {
  const rows = await db.query<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE name LIKE $1 AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    [`${prefix}%`]
  );
  return rows.rows.map(r => r.name);
}

async function seed(db: FactoryDb) {
  const ws = newId();
  const pj = newId();
  const now = nowTimestamp();
  await db.query(`INSERT INTO owf_workspaces (id, name, created_at) VALUES ($1, 'acme', $2)`, [
    ws,
    now,
  ]);
  await db.query(
    `INSERT INTO owf_projects (id, workspace_id, name, source_ref, workflow_profile, privacy_policy)
     VALUES ($1, $2, 'web', 'github:acme/web', 'engineering', 'approved_providers')`,
    [pj, ws]
  );
  const task = async (externalId: string, project = pj, workspace = ws) => {
    const id = newId();
    await db.query(
      `INSERT INTO owf_tasks (id, workspace_id, project_id, source_type, external_id, external_version, title, type,
        priority, risk, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'github', $4, '1', 't', 'feature', 'p1', 'low', 'READY', $5, $5)`,
      [id, workspace, project, externalId, now]
    );
    return id;
  };
  return { ws, pj, now, task };
}

describe('factory store migration', () => {
  test("a new Archon database gains every owf table and index, alongside Archon's own schema", async () => {
    const s = scratch();
    const db = s.open();
    const archonBefore = (
      await db.query<{ n: number }>(
        `SELECT count(*) AS n FROM sqlite_master WHERE tbl_name NOT LIKE 'owf_%'`
      )
    ).rows[0]?.n;
    expect(archonBefore).toBeGreaterThan(10);
    const report = await migrateFactoryStore(db);
    expect(report).toEqual({ applied: SCHEMA_STEPS.map(s => s.id), alreadyApplied: [] });
    const tables = await objects(db, 'owf_');
    for (const table of OWF_TABLES) expect(tables).toContain(table);
    expect(tables).toContain('owf_tasks_eligibility');
    expect(tables).toContain('owf_task_dependencies_reverse');
    const archonAfter = (
      await db.query<{ n: number }>(
        `SELECT count(*) AS n FROM sqlite_master WHERE tbl_name NOT LIKE 'owf_%'`
      )
    ).rows[0]?.n;
    expect(archonAfter).toBe(archonBefore);
    // The adapter returns no rows for EXPLAIN; read the plan on the same file directly.
    const raw = new Database(s.path, { readonly: true });
    const plan = raw
      .query<{ detail: string }, []>(
        `EXPLAIN QUERY PLAN SELECT id FROM owf_tasks WHERE workspace_id = 'w' AND project_id = 'p' AND status = 'READY' ORDER BY priority, created_at`
      )
      .all();
    raw.close();
    expect(plan.map(r => r.detail).join(' ')).toContain('owf_tasks_eligibility');
  });

  test('an existing database keeps its rows: rerun is a no-op, reopen and migrate again', async () => {
    const s = scratch();
    const first = s.open();
    await migrateFactoryStore(first);
    const { ws, task } = await seed(first);
    const a = await task('acme/web#1');
    const b = await task('acme/web#2');
    await first.query(
      `INSERT INTO owf_task_dependencies (workspace_id, project_id, task_id, depends_on_task_id)
      SELECT workspace_id, project_id, $1, $2 FROM owf_tasks WHERE id = $1`,
      [b, a]
    );
    expect(await migrateFactoryStore(first)).toEqual({
      applied: [],
      alreadyApplied: SCHEMA_STEPS.map(x => x.id),
    });
    await first.close();

    const second = s.open();
    expect(await migrateFactoryStore(second)).toEqual({
      applied: [],
      alreadyApplied: SCHEMA_STEPS.map(x => x.id),
    });
    const count = async (table: string) =>
      (
        await second.query<{ n: number }>(
          `SELECT count(*) AS n FROM ${table} WHERE workspace_id = $1`,
          [ws]
        )
      ).rows[0]?.n;
    expect(await count('owf_projects')).toBe(1);
    expect(await count('owf_tasks')).toBe(2);
    expect(await count('owf_task_dependencies')).toBe(1);
  });

  test('a database from before the factory store (Archon only, with Archon data) migrates in place', async () => {
    const s = scratch();
    const archonOnly = s.open();
    await archonOnly
      .query(
        `INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ('cb-1', 'legacy', '/tmp/legacy')`
      )
      .catch(async () => {
        // Column set differs between vintages; any Archon table row proves the point.
        await archonOnly.query(`CREATE TABLE IF NOT EXISTS legacy_probe (v TEXT)`);
        await archonOnly.query(`INSERT INTO legacy_probe (v) VALUES ('kept')`);
      });
    await archonOnly.close();
    const db = s.open();
    expect(await objects(db, 'owf_')).toEqual([]);
    expect((await migrateFactoryStore(db)).applied).toEqual(SCHEMA_STEPS.map(s => s.id));
    const kept = await db.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM sqlite_master WHERE name = 'legacy_probe') + (SELECT count(*) FROM remote_agent_codebases WHERE id = 'cb-1') AS n`
    );
    expect(kept.rows[0]?.n).toBeGreaterThanOrEqual(1);
  });

  test('a lost table is recreated on the next migration (statements always run)', async () => {
    const s = scratch();
    const db = s.open();
    await migrateFactoryStore(db);
    await db.query('DROP TABLE owf_task_external_mappings');
    await migrateFactoryStore(db);
    expect(await objects(db, 'owf_task_external')).toEqual(['owf_task_external_mappings']);
  });

  test('uniqueness and scoping constraints hold', async () => {
    const s = scratch();
    const db = s.open();
    await migrateFactoryStore(db);
    const { ws, pj, now, task } = await seed(db);
    const a = await task('acme/web#1');
    await expect(task('acme/web#1')).rejects.toThrow(/UNIQUE/);
    // Same external id in another workspace is fine.
    const ws2 = newId();
    const pj2 = newId();
    await db.query(`INSERT INTO owf_workspaces (id, name, created_at) VALUES ($1, 'other', $2)`, [
      ws2,
      now,
    ]);
    await db.query(
      `INSERT INTO owf_projects (id, workspace_id, name, source_ref, workflow_profile, privacy_policy)
      VALUES ($1, $2, 'web', 's', 'engineering', 'local_only')`,
      [pj2, ws2]
    );
    const foreign = await task('acme/web#1', pj2, ws2);
    // A task cannot claim a project of another workspace.
    await expect(task('acme/web#9', pj2, ws)).rejects.toThrow(/FOREIGN KEY/);
    // A dependency across workspaces/projects is refused by the composite keys.
    await expect(
      db.query(
        `INSERT INTO owf_task_dependencies (workspace_id, project_id, task_id, depends_on_task_id) VALUES ($1, $2, $3, $4)`,
        [ws, pj, a, foreign]
      )
    ).rejects.toThrow(/FOREIGN KEY/);
    await expect(
      db.query(
        `INSERT INTO owf_task_dependencies (workspace_id, project_id, task_id, depends_on_task_id) VALUES ($1, $2, $3, $3)`,
        [ws, pj, a]
      )
    ).rejects.toThrow(/CHECK/);
    // External mapping identity is unique per workspace and system.
    const b = await task('acme/web#2');
    const map = (taskId: string) =>
      db.query(
        `INSERT INTO owf_task_external_mappings (workspace_id, project_id, task_id, system, external_ref, created_at)
       VALUES ($1, $2, $3, 'linear', 'LIN-1', $4)`,
        [ws, pj, taskId, now]
      );
    await map(a);
    await expect(map(b)).rejects.toThrow(/UNIQUE/);
    await expect(
      db.query(`UPDATE owf_projects SET max_active_tasks = 0 WHERE id = $1`, [pj])
    ).rejects.toThrow(/CHECK/);
  });

  test('a failing step leaves nothing of itself behind', async () => {
    const s = scratch();
    const db = s.open();
    await migrateFactoryStore(db);
    const broken = {
      id: '9999_broken',
      statements: ['CREATE TABLE owf_half (id TEXT)', 'CREATE TABLE owf_half (id TEXT)'],
    };
    await expect(migrateFactoryStore(db, [...SCHEMA_STEPS, broken])).rejects.toThrow();
    expect(await objects(db, 'owf_half')).toEqual([]);
    const recorded = await db.query<{ id: string }>(
      `SELECT id FROM owf_schema_steps WHERE id = '9999_broken'`
    );
    expect(recorded.rows).toEqual([]);
    await expect(migrateFactoryStore(db, [PROJECT_TASK_STEP, PROJECT_TASK_STEP])).rejects.toThrow(
      'duplicate'
    );
  });
});
