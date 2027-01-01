import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError, type FactoryErrorCode } from '@archon/factory-contracts';
import { deliveryRepository, migrateFactoryStore, notificationRepository } from './index';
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
const D1 = 'a'.repeat(64);
const D2 = 'b'.repeat(64);

async function setup() {
  const s = scratchDb();
  cleanups.push(s.cleanup);
  const db = s.open();
  await migrateFactoryStore(db);
  const seed = await seedProject(db);
  return { s, db, seed };
}

describe('delivery approvals and records', () => {
  test('approval per digest; a delivery must cite the approval of its digest; idempotent per key', async () => {
    const { s, db, seed } = await setup();
    const task = await seed.task('WEB-1');
    const repo = deliveryRepository(db, seed.ws, { clock });
    await failsWith(repo.approve(task, 'nope', 'owner'), 'validation_failed');
    await failsWith(repo.approve(task, D1, ' '), 'validation_failed');
    await failsWith(repo.approve('missing', D1, 'owner'), 'not_found');
    const a1 = await repo.approve(task, D1, 'owner');
    expect(await repo.findApproval(task, D2)).toBeUndefined();
    const input = {
      taskId: task,
      target: 'folder:/x',
      digest: D1,
      approvalId: a1.id,
      location: 'folder:/x/WEB-1',
      detail: {},
    };
    await failsWith(repo.record({ ...input, digest: D2 }, 'k1'), 'policy_denied');
    const rec = await repo.record(input, 'k1');
    expect(await repo.record(input, 'k1')).toEqual(rec);
    await failsWith(repo.record({ ...input, target: 'folder:/y' }, 'k1'), 'conflict');
    expect((await repo.listByTask(task)).map(r => r.id)).toEqual([rec.id]);

    const other = await seedProject(db, 'other');
    const foreign = deliveryRepository(db, other.ws, { clock });
    await failsWith(foreign.approve(task, D1, 'owner'), 'not_found');
    expect(await foreign.get(rec.id)).toBeUndefined();
    await failsWith(foreign.record(input, 'k9'), 'policy_denied');

    await db.close();
    const reopened = s.open();
    expect(await deliveryRepository(reopened, seed.ws).get(rec.id)).toEqual(rec);
  });

  test('notifications are persisted and idempotent per key', async () => {
    const { db, seed } = await setup();
    const repo = notificationRepository(db, seed.ws, { clock });
    const note = {
      channel: 'local',
      recipient: 'owner',
      subject: 'Delivered',
      body: 'b',
      links: [],
    };
    const first = await repo.create(note, 'n1');
    expect(await repo.create(note, 'n1')).toEqual(first);
    await failsWith(repo.create({ ...note, body: 'other' }, 'n1'), 'conflict');
    await failsWith(repo.create({ ...note, recipient: '' }, 'n2'), 'validation_failed');
    expect((await repo.list()).map(n => n.id)).toEqual([first.id]);
    expect(await notificationRepository(db, (await seedProject(db, 'x')).ws).list()).toEqual([]);
  });
});
