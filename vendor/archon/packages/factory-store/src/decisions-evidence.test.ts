import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { newId } from '@archon/factory-contracts';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import {
  PROJECT_TASK_STEP,
  RUN_LEASE_STEP,
  SCHEMA_STEPS,
  backupSqlite,
  migrateFactoryStore,
} from './index';
import { scratchDb, seedProject } from './test-utils';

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
const sha = (c: string) => c.repeat(64);

function planOf(path: string, sql: string): string {
  const raw = new Database(path, { readonly: true });
  const detail = raw
    .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
    .all()
    .map(r => r.detail)
    .join(' ');
  raw.close();
  return detail;
}

describe('decision and evidence schema', () => {
  test('scoped foreign keys and state checks', async () => {
    const s = scratch();
    const db = s.open();
    await migrateFactoryStore(db);
    const a = await seedProject(db, 'web');
    const b = await seedProject(db, 'api');
    const ta = await a.task('acme/web#1');
    const ra = await a.run(ta);
    const tb = await b.task('acme/api#1');
    const rb = await b.run(tb);

    const snapshot = (ws: string, pj: string, task: string) =>
      db.query(
        `INSERT INTO owf_context_snapshots (id, workspace_id, project_id, task_id, source_version, policy_version, created_at)
         VALUES ($1, $2, $3, $4, '1', 'policy@1', $5)`,
        [newId(), ws, pj, task, a.now]
      );
    await snapshot(a.ws, a.pj, ta);
    await expect(snapshot(a.ws, a.pj, tb)).rejects.toThrow(/FOREIGN KEY/);

    const decision = (run: string, status: string, answer: string | null, by: string | null) =>
      db.query(
        `INSERT INTO owf_decisions (id, workspace_id, project_id, task_id, run_id, type, question, blocking_scope, status,
          resolved_by, resolved_at, answer, created_at)
         VALUES ($1, $2, $3, $4, $5, 'approval', 'Ship it?', 'run', $6, $7, $8, $9, $10)`,
        [newId(), a.ws, a.pj, ta, run, status, by, by ? a.now : null, answer, a.now]
      );
    await decision(ra, 'open', null, null);
    await decision(ra, 'answered', 'approve', 'owner');
    await expect(decision(ra, 'answered', null, null)).rejects.toThrow(/CHECK/);
    await expect(decision(ra, 'open', 'approve', 'owner')).rejects.toThrow(/CHECK/);
    await expect(decision(rb, 'open', null, null)).rejects.toThrow(/FOREIGN KEY/);

    const artifact = (run: string, digest: string, size: number) =>
      db.query(
        `INSERT INTO owf_artifacts (id, workspace_id, project_id, task_id, run_id, type, name, mime, storage_ref, sha256,
          size, sensitivity, created_by, created_at, retention_policy)
         VALUES ($1, $2, $3, $4, $5, 'diff', 'patch', 'text/x-diff', 'runs/r/patch.diff', $6, $7, 'internal', 'agent', $8, '90d')`,
        [newId(), a.ws, a.pj, ta, run, digest, size, a.now]
      );
    await artifact(ra, sha('a'), 10);
    await expect(artifact(rb, sha('a'), 10)).rejects.toThrow(/FOREIGN KEY/);
    await expect(artifact(ra, 'abc', 10)).rejects.toThrow(/CHECK/);
    await expect(artifact(ra, sha('a'), -1)).rejects.toThrow(/CHECK/);

    const gate = (run: string, status: string) =>
      db.query(
        `INSERT INTO owf_gate_results (id, workspace_id, project_id, run_id, gate_id, status, trusted_executor, command_ref,
          policy_version, timestamp)
         VALUES ($1, $2, $3, $4, 'unit', $5, 'ci', 'cmd:test', 'policy@1', $6)`,
        [newId(), a.ws, a.pj, run, status, a.now]
      );
    await gate(ra, 'passed');
    await expect(gate(ra, 'green')).rejects.toThrow(/CHECK/);
    await expect(gate(rb, 'passed')).rejects.toThrow(/FOREIGN KEY/);

    const eventId = newId();
    const event = (id: string, ws: string, key: string) =>
      db.query(
        `INSERT INTO owf_events (id, workspace_id, aggregate_id, aggregate_version, correlation_id, kind, timestamp,
          idempotency_key) VALUES ($1, $2, $3, 1, $4, 'task.claimed', $5, $6)`,
        [id, ws, ta, newId(), a.now, key]
      );
    await event(eventId, a.ws, 'k1');
    await expect(event(newId(), a.ws, 'k1')).rejects.toThrow(/UNIQUE/);
    await event(newId(), b.ws, 'k1');

    const outbox = (ws: string, destination: string, key: string) =>
      db.query(
        `INSERT INTO owf_outbox (id, workspace_id, event_id, destination, dispatch_state, idempotency_key)
         VALUES ($1, $2, $3, $4, 'pending', $5)`,
        [newId(), ws, eventId, destination, key]
      );
    await outbox(a.ws, 'github', 'o1');
    await expect(outbox(a.ws, 'github', 'o1')).rejects.toThrow(/UNIQUE/);
    await outbox(a.ws, 'slack', 'o1');
    // An outbox row cannot point at another workspace's event.
    await expect(outbox(b.ws, 'github', 'o2')).rejects.toThrow(/FOREIGN KEY/);
  });

  test('inbox, evidence and dispatcher queries use their indexes', async () => {
    const s = scratch();
    const db = s.open();
    await migrateFactoryStore(db);
    await db.close();
    expect(
      planOf(
        s.path,
        `SELECT id FROM owf_decisions WHERE workspace_id = 'w' AND project_id = 'p' AND status = 'open' ORDER BY created_at`
      )
    ).toContain('owf_decisions_open');
    expect(
      planOf(s.path, `SELECT id FROM owf_artifacts WHERE run_id = 'r' AND type = 'diff'`)
    ).toContain('owf_artifacts_by_run');
    expect(
      planOf(
        s.path,
        `SELECT status FROM owf_gate_results WHERE run_id = 'r' AND gate_id = 'unit' ORDER BY timestamp DESC LIMIT 1`
      )
    ).toContain('owf_gate_results_latest');
    expect(
      planOf(
        s.path,
        `SELECT id FROM owf_outbox WHERE dispatch_state IN ('pending','failed') AND next_attempt_at <= '2026'`
      )
    ).toContain('owf_outbox_due');
    expect(
      planOf(
        s.path,
        `SELECT id FROM owf_events WHERE aggregate_id = 'x' ORDER BY aggregate_version`
      )
    ).toContain('owf_events_by_aggregate');
  });

  test('backup before migrating, rollback of a failing step, restore from the copy', async () => {
    const s = scratch();
    const old = s.open();
    await migrateFactoryStore(old, [PROJECT_TASK_STEP, RUN_LEASE_STEP]);
    const seed = await seedProject(old);
    const t = await seed.task('acme/web#1');
    await old.close();

    // A later step that fails halfway: its first table must not survive.
    const broken = {
      id: '0099_broken',
      statements: [
        'CREATE TABLE owf_half (id TEXT PRIMARY KEY)',
        'CREATE TABLE owf_half (id TEXT)',
      ],
    };
    const backupPath = join(s.path, '..', 'before-0003.db');
    const db = s.open();
    const seen: string[][] = [];
    await expect(
      migrateFactoryStore(db, [...SCHEMA_STEPS, broken], {
        beforeApply: async pending => {
          seen.push(pending);
          await backupSqlite(db, backupPath);
        },
      })
    ).rejects.toThrow(/already exists/);
    expect(seen).toEqual([[...SCHEMA_STEPS.slice(2).map(x => x.id), '0099_broken']]);
    const tables = async () =>
      (
        await db.query<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'owf_%'`
        )
      ).rows.map(r => r.name);
    // 0003 committed in its own transaction; the broken step left nothing.
    expect(await tables()).toContain('owf_outbox');
    expect(await tables()).not.toContain('owf_half');
    const steps = (
      await db.query<{ id: string }>('SELECT id FROM owf_schema_steps ORDER BY id')
    ).rows.map(r => r.id);
    expect(steps).toEqual(SCHEMA_STEPS.map(x => x.id));
    await db.close();

    // The backup is the database as it was before the migration, data included.
    expect(existsSync(backupPath)).toBe(true);
    const restored = new SqliteAdapter(backupPath);
    const backupTables = (
      await restored.query<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'owf_outbox'`
      )
    ).rows;
    expect(backupTables).toEqual([]);
    expect(
      (await restored.query<{ id: string }>('SELECT id FROM owf_tasks')).rows.map(r => r.id)
    ).toEqual([t]);
    // ...and it migrates forward again.
    expect((await migrateFactoryStore(restored)).applied).toEqual(
      SCHEMA_STEPS.slice(2).map(x => x.id)
    );
    await restored.close();
  });

  test('no backup hook call when nothing is pending', async () => {
    const s = scratch();
    const db = s.open();
    await migrateFactoryStore(db);
    let called = false;
    await migrateFactoryStore(db, SCHEMA_STEPS, {
      beforeApply: async () => {
        called = true;
      },
    });
    expect(called).toBe(false);
    // A failing hook stops the migration before any step runs.
    const fresh = scratch().open();
    await expect(
      migrateFactoryStore(fresh, SCHEMA_STEPS, {
        beforeApply: async () => {
          throw new Error('backup failed');
        },
      })
    ).rejects.toThrow('backup failed');
    const rows = await fresh.query<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE name = 'owf_tasks'`
    );
    expect(rows.rows).toEqual([]);
    await fresh.close();
  });
});
