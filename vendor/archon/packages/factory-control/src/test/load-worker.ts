/**
 * Test-only worker process for ../load-concurrency.test.ts: runs logical agents against a
 * shared PostgreSQL database and prints every event as `EVENT <json>` with wall-clock
 * times, so the test can put all processes on one time line.
 *
 *   bun load-worker.ts <database url> <workspace id> <worker name> <agents> <max active runs>
 */
import { PostgresAdapter } from '@archon/core/db/adapters/postgres';
import { runAgents } from './load-agents';

const [url, ws, name, agents, maxActiveRuns] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string,
];
const db = new PostgresAdapter(url);
try {
  await runAgents({
    db,
    ws,
    owner: name,
    agents: Number(agents),
    maxActiveRuns: Number(maxActiveRuns),
    modelMs: 10,
    toolMs: 30,
    ciMs: 50,
    ciEvery: 4,
    now: () => Date.now(),
    log: e =>
      process.stdout.write(`EVENT ${JSON.stringify({ ...e, agent: `${name}/${e.agent}` })}\n`),
  });
} finally {
  await db.close();
}
