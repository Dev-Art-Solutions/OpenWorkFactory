import { afterEach, describe, expect, test } from 'bun:test';
import { type DomainEvent, FactoryError, newId } from '@archon/factory-contracts';
import {
  type FactoryDb,
  type FactoryQuery,
  appendEvent,
  claimService,
  dueOutbox,
  markDispatched,
  markFailed,
  migrateFactoryStore,
  mutateWithEvents,
} from './index';
import { scratchDb, seedProject } from './test-utils';

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

const NOW = '2026-12-31T12:00:00.000Z';

async function setup() {
  const s = scratchDb();
  cleanups.push(s.cleanup);
  const db = s.open();
  await migrateFactoryStore(db);
  const seed = await seedProject(db);
  const taskId = await seed.task('acme/web#1');
  return { db, seed, taskId };
}

function event(aggregateId: string, version: number, key = newId()): DomainEvent {
  return {
    schemaVersion: 1,
    id: newId(),
    aggregateId,
    aggregateVersion: version,
    correlationId: newId(),
    kind: 'task.retitled',
    timestamp: NOW,
    payload: { title: 'New title' },
    idempotencyKey: key,
  };
}

/** The same database, with a transaction statement matching `fail` throwing instead of running. */
function failing(db: FactoryDb, fail: (sql: string) => boolean): FactoryDb {
  return {
    dialect: db.dialect,
    query: (sql, params) => db.query(sql, params),
    withTransaction: fn =>
      db.withTransaction(query => {
        const guarded: FactoryQuery = (sql, params) => {
          if (fail(sql))
            return Promise.reject(
              new Error(`injected failure: ${sql.trim().split(/\s+/, 3).join(' ')}`)
            );
          return query(sql, params);
        };
        return fn(guarded);
      }),
  };
}

async function counts(db: FactoryDb) {
  const n = async (table: string) =>
    ((await db.query<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)).rows[0] as { n: number })
      .n;
  return { events: await n('owf_events'), outbox: await n('owf_outbox') };
}

const retitle =
  (taskId: string, destinations: string[] = ['audit', 'github']) =>
  async (query: FactoryQuery) => {
    await query(`UPDATE owf_tasks SET title = 'New title', version = version + 1 WHERE id = $1`, [
      taskId,
    ]);
    return { result: 'ok', events: [{ event: event(taskId, 2), destinations }] };
  };

describe('event and outbox in the mutation transaction', () => {
  test('a committed mutation leaves its event and one due outbox row per destination', async () => {
    const { db, seed, taskId } = await setup();
    const { appended } = await mutateWithEvents(db, seed.ws, retitle(taskId));
    expect(appended[0]?.outboxIds.length).toBe(2);
    expect(await counts(db)).toEqual({ events: 1, outbox: 2 });
    const due = await dueOutbox(db, NOW);
    expect(due.map(d => d.destination).sort()).toEqual(['audit', 'github']);
    expect(due[0]?.event).toMatchObject({
      aggregateId: taskId,
      aggregateVersion: 2,
      kind: 'task.retitled',
      payload: { title: 'New title' },
    });
  });

  for (const [name, predicate] of [
    ['the event insert', (sql: string) => sql.includes('INSERT INTO owf_events')],
    ['the first outbox insert', (sql: string) => sql.includes('INSERT INTO owf_outbox')],
  ] as const) {
    test(`a failure at ${name} leaves no change, no event and nothing to dispatch`, async () => {
      const { db, seed, taskId } = await setup();
      await expect(
        mutateWithEvents(failing(db, predicate), seed.ws, retitle(taskId))
      ).rejects.toThrow('injected failure');
      expect(await counts(db)).toEqual({ events: 0, outbox: 0 });
      expect(await dueOutbox(db, NOW)).toEqual([]);
      const task = (
        await db.query<{ title: string; version: number }>(
          'SELECT title, version FROM owf_tasks WHERE id = $1',
          [taskId]
        )
      ).rows[0];
      expect(task).toEqual({ title: 't', version: 1 });
    });
  }

  test('a failure at the second outbox row rolls back the first one too', async () => {
    const { db, seed, taskId } = await setup();
    let outboxInserts = 0;
    const second = (sql: string) => sql.includes('INSERT INTO owf_outbox') && ++outboxInserts === 2;
    await expect(mutateWithEvents(failing(db, second), seed.ws, retitle(taskId))).rejects.toThrow(
      'injected failure'
    );
    expect(outboxInserts).toBe(2);
    expect(await counts(db)).toEqual({ events: 0, outbox: 0 });
  });

  test('a mutation that throws after appending an event emits nothing', async () => {
    const { db, seed, taskId } = await setup();
    await expect(
      db.withTransaction(async query => {
        await appendEvent(query, seed.ws, { event: event(taskId, 2), destinations: ['audit'] });
        throw new Error('validation after append failed');
      })
    ).rejects.toThrow('validation after append failed');
    expect(await counts(db)).toEqual({ events: 0, outbox: 0 });
  });

  test('a failing claim writes neither the claim nor its task.claimed event', async () => {
    const { db, seed, taskId } = await setup();
    const req = {
      taskId,
      owner: 'w',
      expectedVersion: 1,
      leaseMs: 1000,
      workflowVersion: 'e@1',
      contextSnapshotId: newId(),
    };
    const broken = claimService(
      failing(db, sql => sql.includes('INSERT INTO owf_outbox')),
      seed.ws,
      {
        eventDestinations: ['audit', 'github'],
      }
    );
    await expect(broken.claim(req)).rejects.toThrow('injected failure');
    expect(await counts(db)).toEqual({ events: 0, outbox: 0 });
    const state = await db.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM owf_leases) + (SELECT count(*) FROM owf_task_runs) + (SELECT count(*) FROM owf_task_claims) AS n`
    );
    expect(state.rows[0]).toEqual({ n: 0 });
    expect(
      (await db.query<{ status: string }>('SELECT status FROM owf_tasks WHERE id = $1', [taskId]))
        .rows[0]
    ).toEqual({ status: 'READY' });

    // The same claim through the healthy database commits claim and event together.
    let now = Date.parse(NOW);
    const claims = claimService(db, seed.ws, {
      clock: () => new Date(now),
      eventDestinations: ['audit', 'github'],
    });
    const claim = await claims.claim(req);
    const due = await dueOutbox(db, NOW);
    expect(due.map(d => [d.destination, d.event.kind, d.event.aggregateVersion])).toEqual(
      expect.arrayContaining([
        ['audit', 'task.claimed', 2],
        ['github', 'task.claimed', 2],
      ])
    );
    expect(due[0]?.event.payload).toMatchObject({ runId: claim.runId, fencingToken: 1 });
    now += 2000;
    expect(await claims.expireLeases()).toEqual([taskId]);
    const kinds = (await dueOutbox(db, new Date(now).toISOString())).map(d => d.event.kind);
    expect(kinds.filter(k => k === 'task.lease_expired').length).toBe(2);
  });
});

describe('idempotency and dispatch bookkeeping', () => {
  test('a retried mutation with the same idempotency key emits once', async () => {
    const { db, seed, taskId } = await setup();
    const first = await mutateWithEvents(db, seed.ws, async () => ({
      result: 1,
      events: [{ event: event(taskId, 2, 'retitle-1'), destinations: ['audit'] }],
    }));
    const again = await mutateWithEvents(db, seed.ws, async () => ({
      result: 2,
      events: [{ event: event(taskId, 2, 'retitle-1'), destinations: ['audit'] }],
    }));
    expect(again.appended[0]).toEqual({
      eventId: first.appended[0]?.eventId,
      outboxIds: [],
      duplicate: true,
    });
    expect(await counts(db)).toEqual({ events: 1, outbox: 1 });
  });

  test('invalid events are refused before writing', async () => {
    const { db, seed, taskId } = await setup();
    for (const [pending, code] of [
      [
        { event: { ...event(taskId, 2), kind: 'Retitled' }, destinations: ['audit'] },
        'validation_failed',
      ],
      [{ event: event(taskId, 2), destinations: [] }, 'validation_failed'],
      [{ event: event(taskId, 2), destinations: ['audit', 'audit'] }, 'validation_failed'],
      [
        { event: { ...event(taskId, 2), schemaVersion: 9 as never }, destinations: ['audit'] },
        'unsupported_schema_version',
      ],
    ] as const) {
      const error = await mutateWithEvents(db, seed.ws, async () => ({
        result: 0,
        events: [pending],
      })).catch(e => e);
      expect(error).toBeInstanceOf(FactoryError);
      expect((error as FactoryError).code).toBe(code);
    }
    expect(await counts(db)).toEqual({ events: 0, outbox: 0 });
  });

  test('dispatched rows leave the queue; failures retry later and die at the limit', async () => {
    const { db, seed, taskId } = await setup();
    const { appended } = await mutateWithEvents(db, seed.ws, retitle(taskId));
    const [audit, github] = (await dueOutbox(db, NOW)).sort((a, b) =>
      a.destination.localeCompare(b.destination)
    );
    expect(appended[0]?.outboxIds.sort()).toEqual([audit?.id, github?.id].sort());
    expect(await markDispatched(db, audit?.id ?? '')).toBe(true);
    expect(await markDispatched(db, audit?.id ?? '')).toBe(false);
    const later = '2026-12-31T12:05:00.000Z';
    expect(await markFailed(db, github?.id ?? '', 'HTTP 502', later, 2)).toBe('failed');
    expect(await dueOutbox(db, NOW)).toEqual([]);
    expect((await dueOutbox(db, later)).map(d => [d.id, d.attempts])).toEqual([[github?.id, 1]]);
    expect(await markFailed(db, github?.id ?? '', 'HTTP 502', later, 2)).toBe('dead');
    expect(await dueOutbox(db, '2027-01-01T00:00:00.000Z')).toEqual([]);
    expect(await markFailed(db, github?.id ?? '', 'x', later, 2)).toBe('unchanged');
  });
});
