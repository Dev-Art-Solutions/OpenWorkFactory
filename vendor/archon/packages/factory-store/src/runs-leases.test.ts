import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { newId } from '@archon/factory-contracts';
import { PROJECT_TASK_STEP, SCHEMA_STEPS, migrateFactoryStore } from './index';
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

describe('run and lease schema', () => {
  test('a populated database from the previous step migrates and keeps its rows', async () => {
    const s = scratch();
    const old = s.open();
    expect((await migrateFactoryStore(old, [PROJECT_TASK_STEP])).applied).toEqual([
      PROJECT_TASK_STEP.id,
    ]);
    const { ws, task } = await seedProject(old);
    const ids = [
      await task('acme/web#1'),
      await task('acme/web#2'),
      await task('acme/web#3', 'DISCOVERED'),
    ];
    await old.close();

    const db = s.open();
    const report = await migrateFactoryStore(db);
    expect(report).toEqual({
      applied: SCHEMA_STEPS.slice(1).map(x => x.id),
      alreadyApplied: [PROJECT_TASK_STEP.id],
    });
    const kept = await db.query<{ id: string; status: string }>(
      'SELECT id, status FROM owf_tasks WHERE workspace_id = $1 ORDER BY external_id',
      [ws]
    );
    expect(kept.rows.map(r => r.id)).toEqual(ids);
    expect(kept.rows.map(r => r.status)).toEqual(['READY', 'READY', 'DISCOVERED']);
    const steps = await db.query<{ id: string }>('SELECT id FROM owf_schema_steps ORDER BY id');
    expect(steps.rows.map(r => r.id)).toEqual(SCHEMA_STEPS.map(x => x.id));
  });

  test('run, step, lease and claim constraints', async () => {
    const s = scratch();
    const db = s.open();
    await migrateFactoryStore(db);
    const { ws, pj, now, task, run } = await seedProject(db);
    const t = await task('acme/web#1');
    const r = await run(t);
    // One run per (task, generation, attempt).
    await expect(run(t)).rejects.toThrow(/UNIQUE/);
    await run(t, 2);
    await expect(run(t, 0)).rejects.toThrow(/CHECK/);
    // A run must belong to a task of its own project.
    const other = await seedProject(db, 'api');
    const otherTask = await other.task('acme/api#1');
    await expect(
      db.query(
        `INSERT INTO owf_task_runs (id, workspace_id, project_id, task_id, generation, workflow_version, status,
        started_at, context_snapshot_id) VALUES ($1, $2, $3, $4, 0, 'w', 'running', $5, $6)`,
        [newId(), ws, pj, otherTask, now, newId()]
      )
    ).rejects.toThrow(/FOREIGN KEY/);
    // Steps are unique per (run, step, iteration).
    const step = (iteration: number) =>
      db.query(
        `INSERT INTO owf_step_runs (id, workspace_id, project_id, task_run_id, step_id, iteration, role_version, state, timestamp)
       VALUES ($1, $2, $3, $4, 'implement', $5, 'engineer@1', 'running', $6)`,
        [newId(), ws, pj, r, iteration, now]
      );
    await step(0);
    await step(1);
    await expect(step(1)).rejects.toThrow(/UNIQUE/);
    // Lease key is unique; owner and expiry come together; token >= 1.
    const lease = (key: string, owner: string | null, token: number, expires: string | null) =>
      db.query(
        `INSERT INTO owf_leases (lease_key, workspace_id, owner, fencing_token, expires_at, renewed_at) VALUES ($1, $2, $3, $4, $5, $6)`,
        [key, ws, owner, token, expires, now]
      );
    await lease(`task:${t}`, 'worker-a', 1, now);
    await expect(lease(`task:${t}`, 'worker-b', 2, now)).rejects.toThrow(/UNIQUE/);
    await expect(lease('task:x', 'worker-a', 0, now)).rejects.toThrow(/CHECK/);
    await expect(lease('task:y', 'worker-a', 1, null)).rejects.toThrow(/CHECK/);
    await lease('task:released', null, 4, null);
    // A claim names a lease, a task and a run of the same project.
    const claim = (taskId: string, runId: string) =>
      db.query(
        `INSERT INTO owf_task_claims (task_id, workspace_id, project_id, run_id, lease_key, fencing_token, claimed_at)
       VALUES ($1, $2, $3, $4, $5, 1, $6)`,
        [taskId, ws, pj, runId, `task:${t}`, now]
      );
    await claim(t, r);
    await expect(claim(t, r)).rejects.toThrow(/UNIQUE|PRIMARY/);
    await expect(
      db.query(
        `INSERT INTO owf_task_claims (task_id, workspace_id, project_id, run_id, lease_key, fencing_token, claimed_at)
        VALUES ($1, $2, $3, $4, 'no-such-lease', 1, $5)`,
        [await task('acme/web#2'), ws, pj, r, now]
      )
    ).rejects.toThrow(/FOREIGN KEY/);
  });

  test('the expiry index serves the expired-lease sweep', async () => {
    const s = scratch();
    const db = s.open();
    await migrateFactoryStore(db);
    const raw = new Database(s.path, { readonly: true });
    const plan = raw
      .query<{ detail: string }, []>(
        `EXPLAIN QUERY PLAN SELECT lease_key FROM owf_leases WHERE owner IS NOT NULL AND expires_at < '2026-12-31T00:00:00Z'`
      )
      .all();
    raw.close();
    expect(plan.map(r => r.detail).join(' ')).toContain('owf_leases_expiry');
  });
});
