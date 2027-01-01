/**
 * Test-only: logical agents for the load and concurrency suite (load-concurrency.test.ts).
 *
 * Each agent loops: take the best queued task it can start (the real queue and admission),
 * move it to EXECUTING, make model calls through a permit pool when one is given (held only
 * for the call), spend tool time without a permit, park on CI for every `ciEvery`-th task
 * (woken by a timer, resumed by whichever agent starts it next), then hand it to
 * verification, free its admission and mark it DONE. Every step is logged with a timestamp.
 */
import { FactoryError } from '@archon/factory-contracts';
import { type FactoryDb, transitionTask } from '@archon/factory-store';
import { readyQueue } from '../queue';
import { runAdmission } from '../admission';
import { waitService } from '../waits';

export interface LoadEvent {
  t: number;
  kind: 'start' | 'resume' | 'park' | 'done' | 'conflict';
  taskId: string;
  projectId: string;
  agent: string;
  runId?: string;
}

/** What a permit pool must offer; factory-inference's `PermitPool` does. */
export interface SlotPool {
  acquire(request: { keys: readonly string[]; project: string }): Promise<{ release(): void }>;
}

export interface LoadOptions {
  db: FactoryDb;
  ws: string;
  owner: string;
  agents: number;
  maxActiveRuns: number;
  pool?: SlotPool;
  modelKey?: string;
  modelMs: number;
  toolMs: number;
  ciMs: number;
  /** Tasks whose external id number is divisible by this wait on CI once. 0 = none. */
  ciEvery: number;
  log: (event: LoadEvent) => void;
  now?: () => number;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export async function runAgents(options: LoadOptions): Promise<void> {
  const { db, ws } = options;
  const now = options.now ?? (() => performance.now());
  const admission = runAdmission(db, ws, { maxActiveRuns: options.maxActiveRuns });
  const waits = waitService(db, ws);
  const ciPending = new Set<string>();
  const ciDone = new Set<string>();
  const timers = new Set<Promise<void>>();

  const version = async (taskId: string) =>
    (await db.query<{ version: number }>('SELECT version FROM owf_tasks WHERE id = $1', [taskId]))
      .rows[0]?.version ?? 0;
  const meta = async (taskId: string) =>
    (
      await db.query<{ project_id: string; external_id: string }>(
        'SELECT project_id, external_id FROM owf_tasks WHERE id = $1',
        [taskId]
      )
    ).rows[0] as { project_id: string; external_id: string };
  const open = async () =>
    Number(
      (
        await db.query<{ n: number }>(
          `SELECT COUNT(*) AS n FROM owf_tasks WHERE workspace_id = $1 AND status NOT IN ('DONE', 'CANCELLED')`,
          [ws]
        )
      ).rows[0]?.n ?? 0
    );

  const model = async (projectId: string): Promise<void> => {
    if (!options.pool) {
      await sleep(options.modelMs);
      return;
    }
    const permit = await options.pool.acquire({
      keys: [options.modelKey ?? 'model'],
      project: projectId,
    });
    try {
      await sleep(options.modelMs);
    } finally {
      permit.release();
    }
  };

  async function take(agent: string) {
    for (const entry of await readyQueue(db, ws)) {
      try {
        const started = await admission.start({
          taskId: entry.taskId,
          owner: `${options.owner}/${agent}`,
          expectedVersion: entry.version,
          leaseMs: 10 * 60_000,
          contextSnapshotId: `snap-${entry.taskId}`,
        });
        return { entry, started };
      } catch (error) {
        if (!(error instanceof FactoryError)) throw error;
        // Another agent took it, or admission is full for its project: try the next one.
        if (error.code === 'conflict')
          options.log({
            t: now(),
            kind: 'conflict',
            taskId: entry.taskId,
            projectId: entry.projectId,
            agent,
          });
      }
    }
    return undefined;
  }

  async function agentLoop(agent: string) {
    for (;;) {
      const next = await take(agent);
      if (!next) {
        if ((await open()) === 0) return;
        await sleep(2);
        continue;
      }
      const { entry, started } = next;
      const { claim } = started;
      const projectId = entry.projectId;
      options.log({
        t: now(),
        kind: started.resumed ? 'resume' : 'start',
        taskId: entry.taskId,
        projectId,
        agent,
        runId: claim.runId,
      });
      await transitionTask(db, ws, {
        taskId: entry.taskId,
        expectedVersion: claim.taskVersion,
        to: 'EXECUTING',
        claim,
      });
      await model(projectId);
      await sleep(options.toolMs); // tools, tests, reading: no model slot held
      const n = Number((await meta(entry.taskId)).external_id.replace(/\D/g, ''));
      if (options.ciEvery > 0 && n % options.ciEvery === 0 && !ciDone.has(entry.taskId)) {
        ciDone.add(entry.taskId);
        ciPending.add(entry.taskId);
        await waits.park(claim, { kind: 'ci', wakeKey: `ci:${entry.taskId}` });
        options.log({ t: now(), kind: 'park', taskId: entry.taskId, projectId, agent });
        const timer = sleep(options.ciMs).then(async () => {
          await waits.wake({ kind: 'ci', wakeKey: `ci:${entry.taskId}` }, 'ci');
          ciPending.delete(entry.taskId);
        });
        timers.add(timer);
        continue;
      }
      await model(projectId);
      await transitionTask(db, ws, {
        taskId: entry.taskId,
        expectedVersion: await version(entry.taskId),
        to: 'VERIFYING',
        claim,
      });
      await admission.release(claim);
      // Gates come from their own suites; verification passes at once here.
      await db.query(`UPDATE owf_tasks SET status = 'DONE' WHERE id = $1`, [entry.taskId]);
      options.log({ t: now(), kind: 'done', taskId: entry.taskId, projectId, agent });
    }
  }

  await Promise.all(
    Array.from({ length: options.agents }, (_, i) => agentLoop(`agent-${String(i + 1)}`))
  );
  await Promise.all(timers);
}
