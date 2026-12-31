import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';

/** A scratch Archon SQLite database (Archon's own schema included) and its cleanup. */
export function scratchDb(): { path: string; open: () => SqliteAdapter; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'owf-store-'));
  const path = join(dir, 'archon.db');
  const opened: SqliteAdapter[] = [];
  return {
    path,
    open: () => {
      const db = new SqliteAdapter(path);
      opened.push(db);
      return db;
    },
    cleanup: () => {
      for (const db of opened) void db.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

import { newId, nowTimestamp } from '@archon/factory-contracts';
import type { FactoryDb } from './db';

/** Insert a workspace and project; returns their ids and a task inserter. */
export async function seedProject(db: FactoryDb, name = 'web') {
  const ws = newId();
  const pj = newId();
  const now = nowTimestamp();
  await db.query(`INSERT INTO owf_workspaces (id, name, created_at) VALUES ($1, $2, $3)`, [
    ws,
    `ws-${name}`,
    now,
  ]);
  await db.query(
    `INSERT INTO owf_projects (id, workspace_id, name, source_ref, workflow_profile, privacy_policy)
     VALUES ($1, $2, $3, 'github:acme/web', 'engineering', 'approved_providers')`,
    [pj, ws, name]
  );
  const task = async (externalId: string, status = 'READY') => {
    const id = newId();
    await db.query(
      `INSERT INTO owf_tasks (id, workspace_id, project_id, source_type, external_id, external_version, title, type,
        priority, risk, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'github', $4, '1', 't', 'feature', 'p1', 'low', $5, $6, $6)`,
      [id, ws, pj, externalId, status, now]
    );
    return id;
  };
  const run = async (taskId: string, attempt = 1, generation = 0) => {
    const id = newId();
    await db.query(
      `INSERT INTO owf_task_runs (id, workspace_id, project_id, task_id, generation, workflow_version, status, attempt,
        started_at, context_snapshot_id)
       VALUES ($1, $2, $3, $4, $5, 'engineering@1', 'running', $6, $7, $8)`,
      [id, ws, pj, taskId, generation, attempt, now, newId()]
    );
    return id;
  };
  return { ws, pj, now, task, run };
}
