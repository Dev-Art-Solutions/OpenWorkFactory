/**
 * Test-only worker for ../crash-recovery.test.ts: claims a task, starts executing it, then
 * opens a write transaction and waits inside it, to be killed there with SIGKILL.
 *
 *   bun crash-worker.ts <db path> <workspace id> <task id> <ISO time>
 */
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { transitionTask } from '@archon/factory-store';
import { runAdmission } from '../admission';

const [path, ws, taskId, now] = process.argv.slice(2) as [string, string, string, string];
const db = new SqliteAdapter(path);
const clock = () => new Date(now);
const version =
  (await db.query<{ version: number }>('SELECT version FROM owf_tasks WHERE id = $1', [taskId]))
    .rows[0]?.version ?? 0;
const { claim } = await runAdmission(db, ws, { clock }).start({
  taskId,
  owner: 'worker-1',
  expectedVersion: version,
  leaseMs: 60 * 60_000,
  contextSnapshotId: 'snap-1',
});
await transitionTask(
  db,
  ws,
  { taskId, expectedVersion: claim.taskVersion, to: 'EXECUTING', claim },
  { clock }
);
process.stdout.write(`claimed fencing=${claim.fencingToken}\n`);
await db.query('CREATE TABLE IF NOT EXISTS crash_probe (n INTEGER)');
// Keep the process alive while it waits inside the transaction.
setInterval(() => undefined, 1000);
await db.withTransaction(async query => {
  for (let i = 0; i < 500; i++) await query('INSERT INTO crash_probe (n) VALUES ($1)', [i]);
  process.stdout.write('in-transaction\n');
  await new Promise(() => undefined);
});
