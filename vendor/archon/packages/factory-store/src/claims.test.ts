import { afterEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FactoryError, type FactoryErrorCode, newId } from '@archon/factory-contracts';
import { type Claim, claimService, migrateFactoryStore, taskLeaseKey } from './index';
import { scratchDb, seedProject } from './test-utils';

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

async function failsWith(promise: Promise<unknown>, code: FactoryErrorCode): Promise<FactoryError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).code).toBe(code);
    return error as FactoryError;
  }
  throw new Error(`expected ${code}, but it succeeded`);
}

/** A clock the test moves by hand. */
function manualClock(start = '2026-12-31T12:00:00.000Z') {
  let now = new Date(start).getTime();
  return { clock: () => new Date(now), advance: (ms: number) => (now += ms) };
}

async function setup() {
  const s = scratchDb();
  cleanups.push(s.cleanup);
  const db = s.open();
  await migrateFactoryStore(db);
  const seed = await seedProject(db);
  const time = manualClock();
  return { s, db, seed, time, claims: claimService(db, seed.ws, { clock: time.clock }) };
}

const request = (taskId: string, owner: string, expectedVersion = 1) => ({
  taskId,
  owner,
  expectedVersion,
  leaseMs: 30_000,
  workflowVersion: 'engineering@1',
  contextSnapshotId: newId(),
});

async function row<T>(
  db: { query: (s: string, p?: unknown[]) => Promise<{ rows: readonly unknown[] }> },
  sql: string,
  params: unknown[]
) {
  return (await db.query(sql, params)).rows[0] as T;
}

describe('atomic claim', () => {
  test('only a READY task at the expected version with DONE dependencies can be claimed', async () => {
    const { db, seed, claims } = await setup();
    const draft = await seed.task('acme/web#1', 'DISCOVERED');
    const dep = await seed.task('acme/web#2', 'EXECUTING');
    const ready = await seed.task('acme/web#3', 'READY');
    await db.query(
      'INSERT INTO owf_task_dependencies (workspace_id, project_id, task_id, depends_on_task_id) VALUES ($1, $2, $3, $4)',
      [seed.ws, seed.pj, ready, dep]
    );

    const notReady = await failsWith(claims.claim(request(draft, 'w1')), 'invalid_transition');
    expect(notReady.details).toEqual({ status: 'DISCOVERED' });
    await failsWith(claims.claim(request(ready, 'w1', 7)), 'version_conflict');
    const waiting = await failsWith(claims.claim(request(ready, 'w1')), 'dependency_not_ready');
    expect(waiting.details).toEqual({ dependencies: [{ id: dep, status: 'EXECUTING' }] });
    await failsWith(claims.claim(request(newId(), 'w1')), 'not_found');
    await failsWith(claimService(db, newId()).claim(request(ready, 'w1')), 'not_found');
    // Refused claims changed nothing.
    expect(await row(db, 'SELECT count(*) AS n FROM owf_leases', [])).toEqual({ n: 0 });
    expect(await row(db, 'SELECT count(*) AS n FROM owf_task_runs', [])).toEqual({ n: 0 });

    await db.query("UPDATE owf_tasks SET status = 'DONE' WHERE id = $1", [dep]);
    const claim = await claims.claim(request(ready, 'w1'));
    expect(claim).toMatchObject({ taskId: ready, owner: 'w1', fencingToken: 1, taskVersion: 2 });
    expect(await row(db, 'SELECT status, version FROM owf_tasks WHERE id = $1', [ready])).toEqual({
      status: 'CLAIMED',
      version: 2,
    });
    expect(
      await row(db, 'SELECT run_id, fencing_token FROM owf_task_claims WHERE task_id = $1', [ready])
    ).toEqual({
      run_id: claim.runId,
      fencing_token: 1,
    });
    expect(
      await row(db, 'SELECT status, attempt FROM owf_task_runs WHERE id = $1', [claim.runId])
    ).toEqual({
      status: 'pending',
      attempt: 1,
    });
    // Already claimed: the second claimant loses.
    await failsWith(claims.claim(request(ready, 'w2', 2)), 'invalid_transition');
  });

  test('100 concurrent claims on one connection: one winner', async () => {
    const { db, seed, claims } = await setup();
    const t = await seed.task('acme/web#1');
    const results = await Promise.allSettled(
      Array.from({ length: 100 }, (_, i) => claims.claim(request(t, `w${i}`)))
    );
    const won = results.filter(r => r.status === 'fulfilled');
    expect(won.length).toBe(1);
    const codes = results
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map(r => (r.reason as FactoryError).code);
    expect(new Set(codes)).toEqual(new Set(['invalid_transition']));
    expect(
      await row(db, 'SELECT count(*) AS n FROM owf_task_runs WHERE task_id = $1', [t])
    ).toEqual({ n: 1 });
    expect(
      await row(db, 'SELECT fencing_token FROM owf_leases WHERE lease_key = $1', [taskLeaseKey(t)])
    ).toEqual({
      fencing_token: 1,
    });
  });

  test('100 concurrent claims from 4 processes on one database file: one winner', async () => {
    const { s, db, seed } = await setup();
    const t = await seed.task('acme/web#1');
    await db.close();
    const barrier = join(s.path, '..', 'go');
    const worker = join(import.meta.dir, 'test', 'claim-worker.ts');
    // The test run hands its preload to Bun children through BUN_OPTIONS, which
    // cannot carry a path with a space; pass the same preload as an argument instead.
    const preload = /^--preload=(.+)$/.exec(process.env.BUN_OPTIONS ?? '')?.[1];
    const { BUN_OPTIONS: _dropped, ...env } = process.env;
    const procs = Array.from({ length: 4 }, (_, i) =>
      Bun.spawn(
        [
          process.execPath,
          ...(preload ? ['--preload', preload] : []),
          worker,
          s.path,
          seed.ws,
          t,
          '1',
          '25',
          barrier,
          `p${i}`,
        ],
        { stdout: 'pipe', stderr: 'inherit', env }
      )
    );
    const readers = procs.map(p => p.stdout.getReader());
    const decoder = new TextDecoder();
    const buffers = procs.map(() => '');
    // Archon logs to stdout too; the worker's own lines start with "OWF ".
    const readLine = async (i: number): Promise<string> => {
      for (;;) {
        while (!buffers[i].includes('\n')) {
          const { value, done } = await readers[i].read();
          if (done) return buffers[i];
          buffers[i] += decoder.decode(value);
        }
        const [line, ...rest] = buffers[i].split('\n');
        buffers[i] = rest.join('\n');
        if (line.startsWith('OWF ')) return line.slice(4).trim();
      }
    };
    expect(await Promise.all(procs.map((_, i) => readLine(i)))).toEqual([
      'ready',
      'ready',
      'ready',
      'ready',
    ]);
    writeFileSync(barrier, '');
    const reports = (await Promise.all(procs.map((_, i) => readLine(i)))).map(
      l => JSON.parse(l) as { won: number; errors: Record<string, number> }
    );
    expect(await Promise.all(procs.map(p => p.exited))).toEqual([0, 0, 0, 0]);
    expect(reports.reduce((n, r) => n + r.won, 0)).toBe(1);
    const losses: Record<string, number> = {};
    for (const r of reports)
      for (const [k, v] of Object.entries(r.errors)) losses[k] = (losses[k] ?? 0) + v;
    expect(Object.keys(losses)).toEqual(['invalid_transition']);
    expect(losses.invalid_transition).toBe(99);

    const check = s.open();
    expect(
      await row(check, 'SELECT count(*) AS n FROM owf_task_runs WHERE task_id = $1', [t])
    ).toEqual({ n: 1 });
    expect(await row(check, 'SELECT status, version FROM owf_tasks WHERE id = $1', [t])).toEqual({
      status: 'CLAIMED',
      version: 2,
    });
  }, 60_000);
});

describe('fencing and expiry', () => {
  test('a stale writer is rejected after its lease expires and a new claim takes over', async () => {
    const { db, seed, time, claims } = await setup();
    const t = await seed.task('acme/web#1');
    const first = await claims.claim(request(t, 'worker-a'));
    const note = (claim: Claim, text: string) =>
      claims.fencedWrite(claim, q =>
        q('UPDATE owf_tasks SET description = $2 WHERE id = $1', [claim.taskId, text])
      );
    await note(first, 'a was here');

    // Renewal keeps the lease alive past its first expiry.
    time.advance(20_000);
    const renewed = await claims.renew(first, 30_000);
    time.advance(20_000);
    await note(renewed, 'a still here');
    expect(await claims.expireLeases()).toEqual([]);

    // worker-a stalls; its lease runs out.
    time.advance(31_000);
    await failsWith(note(renewed, 'late'), 'lease_lost');
    await failsWith(claims.renew(renewed, 30_000), 'lease_lost');
    expect(await claims.expireLeases()).toEqual([t]);
    expect(await row(db, 'SELECT status, version FROM owf_tasks WHERE id = $1', [t])).toEqual({
      status: 'RETRY_WAIT',
      version: 3,
    });
    expect(await row(db, 'SELECT status FROM owf_task_runs WHERE id = $1', [first.runId])).toEqual({
      status: 'failed',
    });
    expect(await row(db, 'SELECT count(*) AS n FROM owf_task_claims', [])).toEqual({ n: 0 });
    expect(
      await row(
        db,
        'SELECT owner, expires_at, fencing_token FROM owf_leases WHERE lease_key = $1',
        [first.leaseKey]
      )
    ).toEqual({ owner: null, expires_at: null, fencing_token: 1 });

    // Back to READY (the transition itself is P01-04); worker-b claims with token 2.
    await db.query("UPDATE owf_tasks SET status = 'READY', version = version + 1 WHERE id = $1", [
      t,
    ]);
    const second = await claims.claim(request(t, 'worker-b', 4));
    expect(second.fencingToken).toBe(2);
    expect(
      await row(db, 'SELECT attempt FROM owf_task_runs WHERE id = $1', [second.runId])
    ).toEqual({ attempt: 2 });

    // worker-a wakes up holding token 1: every write and renewal is refused.
    const stale = await failsWith(note(renewed, 'a overwrites b'), 'stale_fencing_token');
    expect(stale.details).toEqual({ presented: 1, current: 2 });
    await failsWith(claims.renew(renewed, 30_000), 'stale_fencing_token');
    // Even a forged claim with worker-b's token but another owner is not the holder.
    await failsWith(note({ ...second, owner: 'worker-a' }, 'forged'), 'lease_lost');
    await note(second, 'b was here');
    expect(await row(db, 'SELECT description FROM owf_tasks WHERE id = $1', [t])).toEqual({
      description: 'b was here',
    });
  });

  test('a failing fenced write rolls back with nothing applied', async () => {
    const { db, seed, claims } = await setup();
    const t = await seed.task('acme/web#1');
    const claim = await claims.claim(request(t, 'w'));
    await expect(
      claims.fencedWrite(claim, async q => {
        await q('UPDATE owf_tasks SET description = $2 WHERE id = $1', [t, 'half']);
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(await row(db, 'SELECT description FROM owf_tasks WHERE id = $1', [t])).toEqual({
      description: '',
    });
  });

  test('fencing tokens only grow, across expiry cycles and workspaces stay apart', async () => {
    const { db, seed, time, claims } = await setup();
    const t = await seed.task('acme/web#1');
    const tokens: number[] = [];
    for (let i = 0; i < 5; i++) {
      const version = (
        await row<{ version: number }>(db, 'SELECT version FROM owf_tasks WHERE id = $1', [t])
      ).version;
      tokens.push((await claims.claim(request(t, `w${i}`, version))).fencingToken);
      time.advance(31_000);
      await claims.expireLeases();
      await db.query("UPDATE owf_tasks SET status = 'READY', version = version + 1 WHERE id = $1", [
        t,
      ]);
    }
    expect(tokens).toEqual([1, 2, 3, 4, 5]);
    // Another workspace's sweep does not touch this one's leases.
    const other = await seedProject(db, 'globex');
    const version = (
      await row<{ version: number }>(db, 'SELECT version FROM owf_tasks WHERE id = $1', [t])
    ).version;
    await claims.claim(request(t, 'w9', version));
    time.advance(31_000);
    expect(await claimService(db, other.ws, { clock: time.clock }).expireLeases()).toEqual([]);
    expect(await claims.expireLeases()).toEqual([t]);
  });

  test('lease length must be a positive integer', async () => {
    const { seed, claims } = await setup();
    const t = await seed.task('acme/web#1');
    await failsWith(claims.claim({ ...request(t, 'w'), leaseMs: 0 }), 'validation_failed');
  });
});
