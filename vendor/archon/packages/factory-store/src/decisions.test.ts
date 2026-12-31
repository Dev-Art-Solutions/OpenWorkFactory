import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError, type FactoryErrorCode } from '@archon/factory-contracts';
import { decisionRepository, migrateFactoryStore } from './index';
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
const question = {
  type: 'clarification' as const,
  question: 'Which payment provider?',
  options: [
    { id: 'stripe', label: 'Stripe' },
    { id: 'adyen', label: 'Adyen' },
  ],
  recommendation: 'stripe',
  consequence: 'Blocks the checkout task.',
};

async function setup() {
  const s = scratchDb();
  cleanups.push(s.cleanup);
  const db = s.open();
  await migrateFactoryStore(db);
  const seed = await seedProject(db);
  return { s, db, seed, decisions: decisionRepository(db, seed.ws, { clock }) };
}

describe('decision repository', () => {
  test('a task with no run cannot ask; after a run it asks, lists and records an event', async () => {
    const { db, seed, decisions } = await setup();
    const task = await seed.task('WEB-1', 'EXECUTING');
    await failsWith(decisions.request(task, question), 'invalid_transition');
    const run = await seed.run(task);
    const asked = await decisions.request(task, question);
    expect(asked).toMatchObject({
      taskId: task,
      runId: run,
      status: 'open',
      decisionVersion: 1,
      blockingScope: 'task',
    });
    expect((await decisions.list({ taskId: task })).map(d => d.id)).toEqual([asked.id]);
    expect(await decisions.list({ status: 'answered' })).toEqual([]);
    const events = await db.query<{ kind: string }>(
      'SELECT kind FROM owf_events WHERE workspace_id = $1 ORDER BY timestamp, id',
      [seed.ws]
    );
    expect(events.rows.map(e => e.kind)).toEqual(['decision.requested']);
  });

  test('answering is a compare-and-set on the version and accepts only listed options', async () => {
    const { seed, decisions } = await setup();
    const task = await seed.task('WEB-1', 'EXECUTING');
    await seed.run(task);
    const asked = await decisions.request(task, question);
    await failsWith(
      decisions.answer('nope', { answer: 'stripe', resolvedBy: 'iliya', expectedVersion: 1 }),
      'not_found'
    );
    await failsWith(
      decisions.answer(asked.id, { answer: 'paypal', resolvedBy: 'iliya', expectedVersion: 1 }),
      'validation_failed'
    );
    await failsWith(
      decisions.answer(asked.id, { answer: 'stripe', resolvedBy: 'iliya', expectedVersion: 2 }),
      'version_conflict'
    );
    const answered = await decisions.answer(asked.id, {
      answer: 'stripe',
      resolvedBy: 'iliya',
      expectedVersion: 1,
    });
    expect(answered).toMatchObject({
      status: 'answered',
      answer: 'stripe',
      resolvedBy: 'iliya',
      decisionVersion: 2,
    });
    await failsWith(
      decisions.answer(asked.id, { answer: 'adyen', resolvedBy: 'iliya', expectedVersion: 2 }),
      'invalid_transition'
    );
  });

  test('a run of another task is refused; option ids must be unique', async () => {
    const { seed, decisions } = await setup();
    const a = await seed.task('WEB-1', 'EXECUTING');
    const b = await seed.task('WEB-2', 'EXECUTING');
    const runB = await seed.run(b);
    await failsWith(decisions.request(a, question, { runId: runB }), 'cross_scope_reference');
    await seed.run(a);
    await failsWith(
      decisions.request(a, {
        ...question,
        options: [question.options[0], question.options[0]],
      } as never),
      'validation_failed'
    );
  });

  test('another workspace sees nothing; decisions persist across a reopen', async () => {
    const { s, db, seed, decisions } = await setup();
    const task = await seed.task('WEB-1', 'EXECUTING');
    await seed.run(task);
    const asked = await decisions.request(task, question);
    const other = await seedProject(db, 'other');
    const foreign = decisionRepository(db, other.ws, { clock });
    expect(await foreign.get(asked.id)).toBeUndefined();
    expect(await foreign.list()).toEqual([]);
    await failsWith(foreign.request(task, question), 'not_found');
    await failsWith(
      foreign.answer(asked.id, { answer: 'stripe', resolvedBy: 'x', expectedVersion: 1 }),
      'not_found'
    );
    await db.close();
    const reopened = s.open();
    expect(await decisionRepository(reopened, seed.ws).get(asked.id)).toEqual(asked);
  });
});
