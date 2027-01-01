/**
 * Load and concurrency (P12-04b): five projects, twenty logical agents, two model slots.
 *
 * The real queue, admission and waits on SQLite, and factory-inference's real permit pool
 * for the model slots. Agents spend most of their time on tools and CI, which hold no
 * slot. Measured: fairness across projects (Jain's index over completions while every
 * project still had work), queue wait per project, slot utilization and wait, peak
 * concurrency, CPU, memory and database size. One `LOAD` line carries the numbers.
 *
 * With OWF_TEST_DATABASE_URL, three worker processes share one PostgreSQL database and
 * race for the same tasks: each task runs exactly once, and the per-project and global
 * admission limits hold across processes.
 */
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { PostgresAdapter } from '@archon/core/db/adapters/postgres';
import { FactoryError, newId } from '@archon/factory-contracts';
import { PermitPool } from '@archon/factory-inference';
import {
  type FactoryDb,
  type FactoryQuery,
  claimService,
  createWorkspace,
  migrateFactoryStore,
  projectRepository,
  taskRepository,
} from '@archon/factory-store';
import { runAdmission } from './index';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';
import { type LoadEvent, runAgents } from './test/load-agents';

setDefaultTimeout(180_000);
afterEach(cleanupFixtures);

const PROJECTS = ['shop', 'blog', 'api', 'docs', 'ops'];
const TASKS_PER_PROJECT = 12;
const PER_PROJECT_ACTIVE = 4;
const AGENTS = 20;
const SLOTS = 2;

/** Jain's fairness index: 1 when every share is equal, 1/n when one takes everything. */
const jain = (xs: number[]) => {
  const sum = xs.reduce((a, b) => a + b, 0);
  const squares = xs.reduce((a, b) => a + b * b, 0);
  return squares === 0 ? 1 : (sum * sum) / (xs.length * squares);
};

/** The most intervals open at once: [start, end) pairs. */
const peakOverlap = (spans: [number, number][]) => {
  const points = spans.flatMap(([s, e]) => [
    [s, 1],
    [e, -1],
  ]) as [number, number][];
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let open = 0;
  let peak = 0;
  for (const [, d] of points) {
    open += d;
    peak = Math.max(peak, open);
  }
  return peak;
};

/** Start-to-park or start-to-done spans per run, from the event log. */
function spans(events: LoadEvent[]) {
  const out: { projectId: string; span: [number, number] }[] = [];
  const openAt = new Map<string, LoadEvent>();
  for (const e of events) {
    if (e.kind === 'start' || e.kind === 'resume') openAt.set(e.taskId, e);
    if (e.kind === 'park' || e.kind === 'done') {
      const s = openAt.get(e.taskId);
      if (s) out.push({ projectId: e.projectId, span: [s.t, e.t] });
      openAt.delete(e.taskId);
    }
  }
  return out;
}

describe('load: 5 projects, 20 agents, 2 model slots (SQLite, one process)', () => {
  test('every task done once; at most 2 model calls in flight; fair progress; measured', async () => {
    const f = await factoryFixture('load');
    const projects: string[] = [];
    for (const name of PROJECTS)
      projects.push((await f.project(name, { maxActiveTasks: PER_PROJECT_ACTIVE })).id);
    // Interleaved creation, so no project is first in line by accident.
    const all: string[] = [];
    for (let i = 0; i < TASKS_PER_PROJECT; i++) for (const p of projects) all.push(await f.task(p));

    const pool = new PermitPool({ name: 'model', limit: () => SLOTS });
    const events: LoadEvent[] = [];
    const cpu0 = process.cpuUsage();
    const rss0 = process.memoryUsage().rss;
    const t0 = performance.now();
    await runAgents({
      db: f.db,
      ws: f.ws,
      owner: 'load',
      agents: AGENTS,
      maxActiveRuns: AGENTS,
      pool,
      modelMs: 15,
      toolMs: 40,
      ciMs: 60,
      ciEvery: 4,
      log: e => events.push({ ...e, t: e.t - t0 }),
    });
    const wallMs = performance.now() - t0;
    const cpu = process.cpuUsage(cpu0);
    const rss1 = process.memoryUsage().rss;
    const stats = pool.stats();

    // Exactly once: every task DONE, one run each, started once (plus one resume after CI).
    const rows = await f.db.query<{ status: string; n: number }>(
      'SELECT status, COUNT(*) AS n FROM owf_tasks WHERE workspace_id = $1 GROUP BY status',
      [f.ws]
    );
    expect(rows.rows.map(r => [r.status, Number(r.n)])).toEqual([['DONE', all.length]]);
    const runs = await f.db.query<{ task_id: string; n: number }>(
      'SELECT task_id, COUNT(*) AS n FROM owf_task_runs WHERE workspace_id = $1 GROUP BY task_id',
      [f.ws]
    );
    expect(runs.rows.length).toBe(all.length);
    expect(runs.rows.every(r => Number(r.n) === 1)).toBe(true);
    const starts = events.filter(e => e.kind === 'start');
    expect(new Set(starts.map(e => e.taskId)).size).toBe(all.length);
    expect(starts.length).toBe(all.length);
    const parked = events.filter(e => e.kind === 'park').length;
    expect(events.filter(e => e.kind === 'resume').length).toBe(parked);
    expect(parked).toBe((TASKS_PER_PROJECT / 4) * PROJECTS.length);

    // Model slots: never more than 2 calls in flight, and no permit left behind.
    expect(stats.peakActive).toBeLessThanOrEqual(SLOTS);
    expect(stats.peakActive).toBe(SLOTS);
    expect(stats.active).toBe(0);
    expect(stats.queued).toBe(0);
    // Two model calls per task, and one more for a task resumed after CI.
    expect(stats.granted).toBe(all.length * 2 + parked);

    // Admission: at most 20 runs at once, at most 4 per project, and 20 agents really ran
    // more tasks at once than there are model slots.
    const s = spans(events);
    const peakRuns = peakOverlap(s.map(x => x.span));
    expect(peakRuns).toBeLessThanOrEqual(AGENTS);
    expect(peakRuns).toBeGreaterThan(SLOTS);
    const peakByProject = projects.map(p =>
      peakOverlap(s.filter(x => x.projectId === p).map(x => x.span))
    );
    for (const peak of peakByProject) expect(peak).toBeLessThanOrEqual(PER_PROJECT_ACTIVE);

    // Fairness: completions per project while every project still had work left.
    const done = events.filter(e => e.kind === 'done');
    const firstFinished = projects
      .map(p => done.filter(e => e.projectId === p).at(-1)?.t ?? Number.POSITIVE_INFINITY)
      .reduce((a, b) => Math.min(a, b));
    const window = done.filter(e => e.t < firstFinished);
    const shares = projects.map(p => window.filter(e => e.projectId === p).length);
    const fairness = jain(shares);
    expect(fairness).toBeGreaterThan(0.9);
    // Queue wait: from the start of the run to each task's first start, per project.
    const firstStart = new Map<string, number>();
    for (const e of starts) if (!firstStart.has(e.taskId)) firstStart.set(e.taskId, e.t);
    const meanWait = projects.map(p => {
      const ts = starts.filter(e => e.projectId === p).map(e => e.t);
      return ts.reduce((a, b) => a + b, 0) / ts.length;
    });
    const spread = Math.max(...meanWait) / Math.min(...meanWait);
    expect(spread).toBeLessThan(1.5);

    const utilization = stats.heldMs / (SLOTS * wallMs);
    const report = {
      projects: PROJECTS.length,
      tasks: all.length,
      agents: AGENTS,
      slots: SLOTS,
      wallMs: Math.round(wallMs),
      peakRuns,
      peakByProject,
      parkedOnCi: parked,
      slot: {
        granted: stats.granted,
        peak: stats.peakActive,
        utilization: Number(utilization.toFixed(3)),
        meanWaitMs: Number((stats.totalWaitMs / stats.granted).toFixed(1)),
        maxWaitMs: Math.round(stats.maxWaitMs),
      },
      fairness: { jain: Number(fairness.toFixed(3)), sharesBeforeFirstProjectDone: shares },
      meanQueueWaitMsByProject: meanWait.map(Math.round),
      conflicts: events.filter(e => e.kind === 'conflict').length,
      cpuMs: Math.round((cpu.user + cpu.system) / 1000),
      rssDeltaMb: Number(((rss1 - rss0) / 1024 / 1024).toFixed(1)),
      dbKb: Math.round(
        (statSync(f.path).size +
          (() => {
            try {
              return statSync(`${f.path}-wal`).size;
            } catch {
              return 0;
            }
          })()) /
          1024
      ),
    };
    console.log(`LOAD ${JSON.stringify(report)}`);
    // With 2 slots and 20 agents doing mostly tool work, the slots are the bottleneck
    // only part of the time; they must still be kept busy while work is queued.
    expect(utilization).toBeGreaterThan(0.2);
  });
});

describe('a start that loses a race on a unique key', () => {
  /** The database answers one statement with a driver error carrying `code`. */
  const racing = (db: FactoryDb, match: RegExp, code: string): FactoryDb => {
    const guard =
      (q: FactoryQuery): FactoryQuery =>
      async (sql, params) => {
        if (match.test(sql)) throw Object.assign(new Error('duplicate key'), { code });
        return q(sql, params);
      };
    return {
      dialect: db.dialect,
      query: guard((sql, params) => db.query(sql, params)),
      withTransaction: fn => db.withTransaction(q => fn(guard(q))),
    };
  };
  const start = (db: FactoryDb, ws: string, taskId: string) =>
    runAdmission(db, ws, { maxActiveRuns: 2 }).start({
      taskId,
      owner: 'w',
      expectedVersion: 1,
      leaseMs: 60_000,
      contextSnapshotId: 's',
    });

  test('the same slot number (PostgreSQL 23505) or the same lease (SQLite) is a retryable conflict; nothing is left behind', async () => {
    const f = await factoryFixture('race');
    const p = await f.project('web');
    const id = await f.task(p.id);
    for (const [match, code] of [
      [/INSERT INTO owf_run_slots/, '23505'],
      [/INSERT INTO owf_leases/, 'SQLITE_CONSTRAINT_PRIMARYKEY'],
      [/INSERT INTO owf_leases/, 'SQLITE_CONSTRAINT_UNIQUE'],
    ] as const) {
      const error = await failsWith(start(racing(f.db, match, code), f.ws, id), 'conflict');
      expect(error.retryable).toBe(true);
      expect(error.details).toEqual({ concurrent: true });
      expect(error.message).toContain(id);
    }
    // The transaction rolled back every time: the task is still READY, unclaimed, slot-free.
    expect((await f.taskRow(id))?.status).toBe('READY');
    const held = await f.db.query<{ n: number }>('SELECT COUNT(*) AS n FROM owf_run_slots', []);
    expect(Number(held.rows[0]?.n)).toBe(0);
    // A claim on its own maps the lease race the same way.
    await failsWith(
      claimService(racing(f.db, /INSERT INTO owf_leases/, '23505'), f.ws).claim({
        taskId: id,
        owner: 'w',
        expectedVersion: 1,
        leaseMs: 60_000,
        workflowVersion: 'build@1',
        contextSnapshotId: 's',
      }),
      'conflict'
    );
    // Any other driver error is not dressed up as a conflict.
    const other = await start(racing(f.db, /INSERT INTO owf_run_slots/, '23503'), f.ws, id).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(other).not.toBeInstanceOf(FactoryError);
    expect((other as { code?: string }).code).toBe('23503');
    // And with nothing in the way, the same start succeeds.
    expect((await start(f.db, f.ws, id)).claim.taskId).toBe(id);
  });
});

const PG_URL = process.env.OWF_TEST_DATABASE_URL;

describe.skipIf(!PG_URL)('concurrency: worker processes on one PostgreSQL database', () => {
  const name = `owf_load_${process.pid}_${Date.now()}`;
  let admin: PostgresAdapter | undefined;
  let db: PostgresAdapter | undefined;
  afterAll(async () => {
    await db?.close();
    await admin?.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin?.close();
  });

  test('3 processes × 5 agents race for 60 tasks: each runs once; admission limits hold across processes', async () => {
    admin = new PostgresAdapter(PG_URL as string);
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(PG_URL as string);
    url.pathname = `/${name}`;
    db = new PostgresAdapter(url.toString());
    await migrateFactoryStore(db);
    const ws = newId();
    await createWorkspace(db, {
      schemaVersion: 1,
      id: ws,
      name: 'load',
      integrationConfigRefs: [],
      policies: {},
      createdAt: new Date().toISOString(),
    });
    const projects: string[] = [];
    for (const p of PROJECTS) {
      const id = newId();
      await projectRepository(db, ws).create({
        schemaVersion: 1,
        id,
        workspaceId: ws,
        name: p,
        sourceRef: `local:${p}`,
        repositoryRefs: [],
        knowledgeRefs: [],
        workflowProfile: 'engineering',
        priorityWeight: 0,
        maxActiveTasks: PER_PROJECT_ACTIVE,
        enabled: true,
        privacyPolicy: 'local_only',
      });
      projects.push(id);
    }
    let seq = 0;
    for (let i = 0; i < TASKS_PER_PROJECT; i++)
      for (const projectId of projects) {
        const id = newId();
        const stamp = new Date().toISOString();
        seq++;
        await taskRepository(db, ws).create({
          schemaVersion: 1,
          id,
          workspaceId: ws,
          projectId,
          sourceType: 'local',
          externalId: `T-${seq}`,
          externalVersion: '1',
          title: `T-${seq}`,
          description: '',
          type: 'feature',
          priority: 'p2',
          risk: 'low',
          acceptanceCriteria: [],
          dependencies: [],
          status: 'READY',
          generation: 0,
          createdAt: stamp,
          updatedAt: stamp,
        });
        await db.query(
          `INSERT INTO owf_task_workflows (workspace_id, task_id, profile, workflow, workflow_version, mapped_at)
           VALUES ($1, $2, 'engineering', 'build', '1', $3)`,
          [ws, id, stamp]
        );
      }

    const { BUN_OPTIONS: _options, ...env } = process.env;
    const workers = ['w1', 'w2', 'w3'].map(w =>
      Bun.spawn(
        [
          process.execPath,
          '--preload',
          require.resolve('@archon/paths/test-process-preload'),
          join(import.meta.dir, 'test', 'load-worker.ts'),
          url.toString(),
          ws,
          w,
          '5',
          String(PER_PROJECT_ACTIVE * PROJECTS.length - 5),
        ],
        { env, stdout: 'pipe', stderr: 'pipe' }
      )
    );
    const outputs = await Promise.all(
      workers.map(async w => {
        const [out, err, code] = await Promise.all([
          new Response(w.stdout).text(),
          new Response(w.stderr).text(),
          w.exited,
        ]);
        return { out, err, code };
      })
    );
    for (const o of outputs) expect(o.code, o.err.slice(-2000)).toBe(0);
    // Wall-clock events from all processes, on one time line.
    const events = outputs
      .flatMap(o => o.out.split('\n'))
      .filter(l => l.startsWith('EVENT '))
      .map(l => JSON.parse(l.slice(6)) as LoadEvent);

    const statuses = await db.query<{ status: string; n: number }>(
      'SELECT status, COUNT(*) AS n FROM owf_tasks WHERE workspace_id = $1 GROUP BY status',
      [ws]
    );
    expect(statuses.rows.map(r => [r.status, Number(r.n)])).toEqual([
      ['DONE', PROJECTS.length * TASKS_PER_PROJECT],
    ]);
    const runs = await db.query<{ n: number }>(
      'SELECT COUNT(*) AS n FROM owf_task_runs WHERE workspace_id = $1',
      [ws]
    );
    expect(Number(runs.rows[0]?.n)).toBe(PROJECTS.length * TASKS_PER_PROJECT);
    const starts = events.filter(e => e.kind === 'start');
    expect(starts.length).toBe(PROJECTS.length * TASKS_PER_PROJECT);
    expect(new Set(starts.map(e => e.taskId)).size).toBe(starts.length);
    // Every process did some of the work.
    const byProcess = ['w1', 'w2', 'w3'].map(
      w => starts.filter(e => e.agent.startsWith(`${w}/`)).length
    );
    for (const n of byProcess) expect(n).toBeGreaterThan(0);
    // The limits live in the database, so they hold across processes.
    const s = spans(events);
    const peakByProject = projects.map(p =>
      peakOverlap(s.filter(x => x.projectId === p).map(x => x.span))
    );
    for (const peak of peakByProject) expect(peak).toBeLessThanOrEqual(PER_PROJECT_ACTIVE);
    const peakRuns = peakOverlap(s.map(x => x.span));
    expect(peakRuns).toBeLessThanOrEqual(PER_PROJECT_ACTIVE * PROJECTS.length - 5);
    console.log(
      `PGLOAD ${JSON.stringify({
        processes: 3,
        agents: 15,
        tasks: starts.length,
        byProcess,
        peakRuns,
        maxActiveRuns: PER_PROJECT_ACTIVE * PROJECTS.length - 5,
        peakByProject,
        conflicts: events.filter(e => e.kind === 'conflict').length,
      })}`
    );
  });
});
