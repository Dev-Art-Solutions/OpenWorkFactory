/**
 * Crash and recovery (P12-04a): the database goes away at every statement of a task's life,
 * and a worker process is killed in the middle of a transaction. Deterministic: a fake clock,
 * a fault injected at statement k for every k of a clean run, and a real SIGKILL at a point
 * the worker announces.
 *
 * After each fault the database comes back and the state must be whole (no run without its
 * lease, no slot without a running run, at most one live run per task), and the step that
 * failed, retried with inputs read afresh, must carry the task to the same end as a clean run.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { join } from 'node:path';
import {
  type Claim,
  type FactoryDb,
  type FactoryQuery,
  claimService,
  transitionTask,
} from '@archon/factory-store';
import { cancelTask, reconcile, runAdmission, waitService } from './index';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

setDefaultTimeout(120_000);
afterEach(cleanupFixtures);

const HOUR = 60 * 60_000;

/** A database that fails every statement from the `failAt`-th on, until `up()`. */
function outage(inner: FactoryDb) {
  let count = 0;
  let failAt = Number.POSITIVE_INFINITY;
  const guard =
    (q: FactoryQuery): FactoryQuery =>
    async (sql, params) => {
      count++;
      if (count >= failAt) throw new Error('database unavailable: connection lost');
      return q(sql, params);
    };
  const db: FactoryDb = {
    dialect: inner.dialect,
    query: guard((sql, params) => inner.query(sql, params)),
    withTransaction: fn => inner.withTransaction(q => fn(guard(q))),
  };
  return {
    db,
    count: () => count,
    downAt(k: number) {
      count = 0;
      failAt = k;
    },
    up() {
      failAt = Number.POSITIVE_INFINITY;
    },
  };
}

async function world(name: string) {
  const f = await factoryFixture(name);
  const web = await f.project('web', { maxActiveTasks: 2 });
  const id = await f.task(web.id);
  const faulty = outage(f.db);
  const db = faulty.db;
  const admission = runAdmission(db, f.ws, { clock: f.clock });
  const waits = waitService(db, f.ws, { clock: f.clock });
  const version = async () =>
    (await f.db.query<{ version: number }>('SELECT version FROM owf_tasks WHERE id = $1', [id]))
      .rows[0]?.version ?? 0;
  const ctx: { claim?: Claim; resumed?: Claim } = {};

  /** The task's life, each step reading what it needs afresh so it can be retried. */
  const steps: [string, () => Promise<unknown>][] = [
    [
      'claim and admit',
      async () => {
        ctx.claim = (
          await admission.start({
            taskId: id,
            owner: 'worker-1',
            expectedVersion: await version(),
            leaseMs: HOUR,
            contextSnapshotId: 'snap-1',
          })
        ).claim;
      },
    ],
    [
      'start executing',
      () =>
        transitionTask(
          db,
          f.ws,
          {
            taskId: id,
            expectedVersion: ctx.claim?.taskVersion as number,
            to: 'EXECUTING',
            claim: ctx.claim as Claim,
          },
          { clock: f.clock }
        ),
    ],
    ['park on CI', () => waits.park(ctx.claim as Claim, { kind: 'ci', wakeKey: 'ci:abc123' })],
    ['CI reports', () => waits.wake({ kind: 'ci', wakeKey: 'ci:abc123' }, 'ci')],
    [
      'resume',
      async () => {
        ctx.resumed = (
          await admission.start({
            taskId: id,
            owner: 'worker-2',
            expectedVersion: await version(),
            leaseMs: HOUR,
            contextSnapshotId: 'snap-2',
          })
        ).claim;
      },
    ],
    [
      'cancel',
      async () =>
        cancelTask(
          db,
          f.ws,
          {
            taskId: id,
            expectedVersion: await version(),
            by: 'owner',
            reason: 'owner stopped it',
            policy: 'policy://cancel/v1',
          },
          { clock: f.clock }
        ),
    ],
  ];

  /**
   * Invariants that must hold whenever the database is reachable. A slot whose lease has run
   * out is stale, not held: admission does not count it, and the next reconcile removes it.
   */
  const whole = async () => {
    const q = <T>(sql: string) => f.db.query<T>(sql, [f.ws]).then(r => r.rows);
    const task = (
      await q<{ status: string }>('SELECT status FROM owf_tasks WHERE workspace_id = $1')
    )[0];
    const runs = await q<{ id: string; status: string }>(
      'SELECT id, status FROM owf_task_runs WHERE workspace_id = $1'
    );
    const slots = await q<{ run_id: string }>(
      'SELECT run_id FROM owf_run_slots WHERE workspace_id = $1'
    );
    const live = await q<{ lease_key: string }>(
      `SELECT lease_key FROM owf_leases WHERE workspace_id = $1 AND owner IS NOT NULL AND expires_at > '${f.clock().toISOString()}'`
    );
    const owned = await q<{ lease_key: string }>(
      'SELECT lease_key FROM owf_leases WHERE workspace_id = $1 AND owner IS NOT NULL'
    );
    const waiting = await q<{ state: string }>(
      `SELECT state FROM owf_run_waits WHERE workspace_id = $1 AND state = 'waiting'`
    );
    const running = runs.filter(r => r.status === 'running' || r.status === 'pending');
    expect(running.length).toBeLessThanOrEqual(1);
    // A slot counts only under a live lease, and then only for the running run.
    const held = await runAdmission(f.db, f.ws, { clock: f.clock }).activeSlots();
    for (const s of held) expect(running.map(r => r.id)).toContain(s.runId);
    if (held.length > 0) expect(live.length).toBe(1);
    // An active run has its lease: live, or run out and not yet reclaimed by reconcile.
    if (running.length > 0) expect(owned.length).toBe(1);
    // A waiting run holds no slot.
    if (waiting.length > 0) expect(slots).toEqual([]);
    return {
      status: task?.status,
      runs: runs.map(r => r.status).sort(),
      slots: slots.length,
      live: live.length,
      waiting: waiting.length,
    };
  };
  return { ...f, id, faulty, steps, whole, ctx, version };
}

describe('database outage at every statement of a task life', () => {
  test('whole state after each fault; the failed step retried reaches the clean end', async () => {
    // The clean run: how many statements the life takes, and where it ends.
    const clean = await world('crash-clean');
    const perStep: number[] = [];
    for (const [, step] of clean.steps) {
      clean.faulty.downAt(Number.POSITIVE_INFINITY);
      await step();
      perStep.push(clean.faulty.count());
    }
    const end = await clean.whole();
    expect(end).toEqual({
      status: 'CANCELLED',
      runs: ['cancelled'],
      slots: 0,
      live: 0,
      waiting: 0,
    });
    const total = perStep.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(20);

    let faults = 0;
    for (let s = 0; s < clean.steps.length; s++) {
      for (let k = 1; k <= (perStep[s] as number); k++) {
        const w = await world(`crash-${s}-${k}`);
        for (let i = 0; i < s; i++) await (w.steps[i] as [string, () => Promise<unknown>])[1]();
        const [name, step] = w.steps[s] as [string, () => Promise<unknown>];
        w.faulty.downAt(k);
        const error = await step().then(
          () => undefined,
          (e: unknown) => e
        );
        w.faulty.up();
        expect(error, `${name}, statement ${k}`).toBeInstanceOf(Error);
        expect((error as Error).message).toContain('database unavailable');
        faults++;
        await w.whole();
        // Back up: the same step, retried, then the rest of the life.
        for (let i = s; i < w.steps.length; i++)
          await (w.steps[i] as [string, () => Promise<unknown>])[1]();
        expect(await w.whole(), `${name}, statement ${k}`).toEqual(end);
        await cleanupFixtures();
      }
    }
    expect(faults).toBe(total);
  });

  test('reconcile cut off at every statement finishes on the next pass, with the same outcome', async () => {
    const scenario = async (name: string) => {
      const w = await world(name);
      for (let i = 0; i < 2; i++) await (w.steps[i] as [string, () => Promise<unknown>])[1]();
      // The worker dies: its lease runs out.
      w.advance(HOUR + 1000);
      return w;
    };
    const opts = (w: Awaited<ReturnType<typeof scenario>>) => ({
      clock: w.clock,
      runTimeoutMs: 2 * HOUR,
      stallMs: 10 * 60_000,
      retryBaseMs: 60_000,
    });
    const clean = await scenario('reconcile-clean');
    clean.faulty.downAt(Number.POSITIVE_INFINITY); // counts from here
    const report = await reconcile(clean.faulty.db, clean.ws, opts(clean));
    const statements = clean.faulty.count();
    expect(report.leaseLost).toEqual([clean.id]);
    const end = await clean.whole();
    expect(end).toMatchObject({ status: 'RETRY_WAIT', runs: ['failed'], slots: 0, live: 0 });

    for (let k = 1; k <= statements; k++) {
      const w = await scenario(`reconcile-${k}`);
      w.faulty.downAt(k);
      const error = await reconcile(w.faulty.db, w.ws, opts(w)).then(
        () => undefined,
        (e: unknown) => e
      );
      w.faulty.up();
      expect(error, `statement ${k}`).toBeInstanceOf(Error);
      await w.whole();
      await reconcile(w.faulty.db, w.ws, opts(w));
      expect(await w.whole(), `statement ${k}`).toEqual(end);
      // And it recovers all the way: after the backoff the task is claimable again.
      w.advance(61_000);
      expect((await reconcile(w.faulty.db, w.ws, opts(w))).retried).toEqual([w.id]);
      await cleanupFixtures();
    }
  });
});

describe('a worker process killed mid-transaction', () => {
  test('SIGKILL inside a write: the database is intact, the half write is gone, the task is reclaimed under a new fencing token', async () => {
    const f = await factoryFixture('crash-kill');
    const web = await f.project('web');
    const id = await f.task(web.id);
    // The test preload's network guard, passed as an argument rather than in BUN_OPTIONS,
    // which splits on spaces and so breaks on a checkout path that has one.
    const { BUN_OPTIONS: _options, ...env } = process.env;
    const worker = Bun.spawn(
      [
        process.execPath,
        '--preload',
        require.resolve('@archon/paths/test-process-preload'),
        join(import.meta.dir, 'test', 'crash-worker.ts'),
        f.path,
        f.ws,
        id,
        f.clock().toISOString(),
      ],
      { env, stdout: 'pipe', stderr: 'pipe' }
    );
    // Wait for the worker to say it holds a claim and is inside an open write.
    const reader = (worker.stdout as ReadableStream<Uint8Array>).getReader();
    let said = '';
    while (!said.includes('in-transaction')) {
      const { value, done } = await reader.read();
      if (done) break;
      said += new TextDecoder().decode(value);
    }
    if (!said.includes('in-transaction'))
      throw new Error(`worker ended early: ${said}\n${await new Response(worker.stderr).text()}`);
    expect(said).toContain('claimed fencing=');
    expect(said).toContain('in-transaction');
    worker.kill(9);
    expect(await worker.exited).not.toBe(0);
    const fencing = Number(/claimed fencing=(\d+)/.exec(said)?.[1]);

    // A fresh connection, as after a restart.
    const db = f.reopen();
    expect(
      (await db.query<{ quick_check: string }>('SELECT quick_check FROM pragma_quick_check')).rows
    ).toEqual([{ quick_check: 'ok' }]);
    // The table was created before the transaction; its 500 rows were inside it.
    const half = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM crash_probe');
    expect(Number(half.rows[0]?.n)).toBe(0);
    const status = async () =>
      (await db.query<{ status: string }>('SELECT status FROM owf_tasks WHERE id = $1', [id]))
        .rows[0]?.status;
    expect(await status()).toBe('EXECUTING');

    // The dead worker's lease runs out; reconcile takes the task back, and a new worker
    // claims it with a higher fencing token, so anything the dead one left is fenced off.
    f.advance(HOUR + 1000);
    const opts = {
      clock: f.clock,
      runTimeoutMs: 2 * HOUR,
      stallMs: 10 * 60_000,
      retryBaseMs: 60_000,
    };
    expect((await reconcile(db, f.ws, opts)).leaseLost).toEqual([id]);
    expect(await status()).toBe('RETRY_WAIT');
    f.advance(61_000);
    expect((await reconcile(db, f.ws, opts)).retried).toEqual([id]);
    const version = (
      await db.query<{ version: number }>('SELECT version FROM owf_tasks WHERE id = $1', [id])
    ).rows[0]?.version as number;
    const next = await runAdmission(db, f.ws, { clock: f.clock }).start({
      taskId: id,
      owner: 'worker-2',
      expectedVersion: version,
      leaseMs: HOUR,
      contextSnapshotId: 'snap-2',
    });
    expect(next.claim.fencingToken).toBe(fencing + 1);
    const dead = {
      ...next.claim,
      owner: 'worker-1',
      fencingToken: fencing,
    };
    await failsWith(
      claimService(db, f.ws, { clock: f.clock }).fencedWrite(dead, async () => 'late write'),
      'stale_fencing_token'
    );
  });
});
