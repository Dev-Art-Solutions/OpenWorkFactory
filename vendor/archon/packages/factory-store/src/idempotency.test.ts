import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError } from '@archon/factory-contracts';
import { migrateFactoryStore, sqlIdempotencyLedger } from './index';
import { scratchDb, seedProject } from './test-utils';

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

async function setup() {
  const s = scratchDb();
  cleanups.push(s.cleanup);
  const db = s.open();
  await migrateFactoryStore(db);
  const seed = await seedProject(db);
  return { s, db, seed };
}

describe('durable idempotency ledger', () => {
  test('replays across a restart; a reused key with other input conflicts', async () => {
    const { s, db, seed } = await setup();
    let calls = 0;
    const ledger = sqlIdempotencyLedger(db, seed.ws);
    expect(
      await ledger.run('update:T-1', 'k1', { title: 'a' }, async () => ({ n: ++calls }))
    ).toEqual({ n: 1 });
    await db.close();
    const reopened = sqlIdempotencyLedger(s.open(), seed.ws);
    expect(
      await reopened.run('update:T-1', 'k1', { title: 'a' }, async () => ({ n: ++calls }))
    ).toEqual({ n: 1 });
    const error = await reopened
      .run('update:T-1', 'k1', { title: 'b' }, async () => ({ n: ++calls }))
      .catch(e => e);
    expect((error as FactoryError).code).toBe('conflict');
    expect(calls).toBe(1);
    // void results replay too
    expect(await reopened.run('release:T-1', 'k2', {}, async () => undefined)).toBeUndefined();
    expect(await reopened.run('release:T-1', 'k2', {}, async () => 'never')).toBeUndefined();
  });

  test('a failed write frees the key; a pending key is busy until it goes stale', async () => {
    const { db, seed } = await setup();
    let now = Date.parse('2026-12-31T12:00:00.000Z');
    const ledger = sqlIdempotencyLedger(db, seed.ws, {
      clock: () => new Date(now),
      staleAfterMs: 60_000,
    });
    await expect(
      ledger.run('s', 'k', {}, async () => Promise.reject(new Error('flaky')))
    ).rejects.toThrow('flaky');
    expect(await ledger.run('s', 'k', {}, async () => 'second try')).toBe('second try');

    let release: (() => void) | undefined;
    const slow = ledger.run(
      's',
      'slow',
      {},
      () => new Promise<string>(r => (release = () => r('slow done')))
    );
    await Bun.sleep(10);
    const busy = (await ledger
      .run('s', 'slow', {}, async () => 'dup')
      .catch(e => e)) as FactoryError;
    expect([busy.code, busy.retryable]).toEqual(['conflict', true]);
    release?.();
    expect(await slow).toBe('slow done');
    expect(await ledger.run('s', 'slow', {}, async () => 'dup')).toBe('slow done');

    // A writer that crashed left a pending row; after staleAfterMs it is taken over.
    await db.query(
      `INSERT INTO owf_idempotency (workspace_id, scope, idem_key, input_fingerprint, state, created_at)
       VALUES ($1, 's', 'crashed', '{}', 'pending', $2)`,
      [seed.ws, new Date(now).toISOString()]
    );
    expect(
      ((await ledger.run('s', 'crashed', {}, async () => 'x').catch(e => e)) as FactoryError).code
    ).toBe('conflict');
    now += 61_000;
    expect(await ledger.run('s', 'crashed', {}, async () => 'taken over')).toBe('taken over');
  });

  test('keys are per workspace and validated', async () => {
    const { db, seed } = await setup();
    const other = await seedProject(db, 'globex');
    expect(await sqlIdempotencyLedger(db, seed.ws).run('s', 'k', 1, async () => 'a')).toBe('a');
    expect(await sqlIdempotencyLedger(db, other.ws).run('s', 'k', 2, async () => 'b')).toBe('b');
    const bad = (await sqlIdempotencyLedger(db, seed.ws)
      .run('s', 'has space', 1, async () => 'x')
      .catch(e => e)) as FactoryError;
    expect(bad.code).toBe('validation_failed');
  });
});
