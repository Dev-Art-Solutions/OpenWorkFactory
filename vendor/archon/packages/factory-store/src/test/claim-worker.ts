/**
 * A separate process racing for one task: opens its own connection, says
 * "ready", waits for the barrier file, then fires `count` claims at once and
 * prints how many it won and which error codes the rest got.
 */
import { existsSync } from 'node:fs';
import { FactoryError } from '@archon/factory-contracts';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { claimService } from '../claims';

const [dbPath, workspaceId, taskId, version, count, barrier, name] = process.argv.slice(2);
const db = new SqliteAdapter(dbPath);
const claims = claimService(db, workspaceId);
console.log('OWF ready');
while (!existsSync(barrier)) await Bun.sleep(2);
const results = await Promise.allSettled(
  Array.from({ length: Number(count) }, (_, i) =>
    claims.claim({
      taskId,
      owner: `${name}-${i}`,
      expectedVersion: Number(version),
      leaseMs: 60_000,
      workflowVersion: 'engineering@1',
      contextSnapshotId: crypto.randomUUID(),
    })
  )
);
const errors: Record<string, number> = {};
let won = 0;
for (const r of results) {
  if (r.status === 'fulfilled') won++;
  else {
    const code = r.reason instanceof FactoryError ? r.reason.code : String(r.reason);
    errors[code] = (errors[code] ?? 0) + 1;
  }
}
await db.close();
console.log(`OWF ${JSON.stringify({ won, errors })}`);
