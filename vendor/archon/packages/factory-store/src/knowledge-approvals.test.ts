import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError, type FactoryErrorCode } from '@archon/factory-contracts';
import { knowledgeApprovalRepository, migrateFactoryStore } from './index';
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

const clock = () => new Date('2026-12-31T12:00:00.000Z');
const hash = (c: string) => c.repeat(64);

describe('knowledge approval ledger', () => {
  test('records a decision per content, idempotently, with an audit event; survives a reopen', async () => {
    const s = scratchDb();
    cleanups.push(s.cleanup);
    const db = s.open();
    await migrateFactoryStore(db);
    const seed = await seedProject(db);
    const ledger = knowledgeApprovalRepository(db, seed.ws, { clock });
    const input = {
      knowledgeId: 'K-1',
      version: '2',
      contentHash: hash('a'),
      decision: 'approved' as const,
      decidedBy: 'owner',
    };
    const first = await ledger.record(input);
    expect(first).toMatchObject({
      knowledgeId: 'K-1',
      version: '2',
      decision: 'approved',
      decidedBy: 'owner',
      reason: '',
    });
    expect(await ledger.record(input)).toEqual(first);
    await failsWith(ledger.record({ ...input, decision: 'rejected', reason: 'wrong' }), 'conflict');
    // New content is a new decision.
    const second = await ledger.record({
      ...input,
      contentHash: hash('b'),
      decision: 'rejected',
      reason: 'outdated',
    });
    expect(second.decision).toBe('rejected');
    const events = await db.query<{ kind: string; payload: string }>(
      'SELECT kind, payload FROM owf_events WHERE workspace_id = $1 ORDER BY timestamp, id',
      [seed.ws]
    );
    expect(events.rows.map(e => e.kind).sort()).toEqual([
      'knowledge.approved',
      'knowledge.rejected',
    ]);
    expect(
      JSON.parse(events.rows.find(e => e.kind === 'knowledge.approved')?.payload ?? '{}')
    ).toMatchObject({
      knowledgeId: 'K-1',
      version: '2',
      decidedBy: 'owner',
    });
    await db.close();
    const reopened = s.open();
    expect(
      (await knowledgeApprovalRepository(reopened, seed.ws).list()).map(d => d.id).sort()
    ).toEqual([first.id, second.id].sort());
  });

  test('validation and workspace isolation', async () => {
    const s = scratchDb();
    cleanups.push(s.cleanup);
    const db = s.open();
    await migrateFactoryStore(db);
    const a = await seedProject(db, 'a');
    const b = await seedProject(db, 'b');
    const ledger = knowledgeApprovalRepository(db, a.ws, { clock });
    const base = { knowledgeId: 'K-1', version: '1', contentHash: hash('c'), decidedBy: 'owner' };
    await failsWith(
      ledger.record({ ...base, contentHash: 'nope', decision: 'approved' }),
      'validation_failed'
    );
    await failsWith(
      ledger.record({ ...base, decidedBy: ' ', decision: 'approved' }),
      'validation_failed'
    );
    await failsWith(ledger.record({ ...base, decision: 'rejected' }), 'validation_failed');
    await ledger.record({ ...base, decision: 'approved' });
    expect(await knowledgeApprovalRepository(db, b.ws).list()).toEqual([]);
  });
});
