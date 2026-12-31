import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError } from '@archon/factory-contracts';
import {
  FAKE_ATELIER_STATUSES,
  type FakeAtelier,
  type FakeAtelierTask,
  fakeAtelierId,
  fakeAtelierWorld,
  startFakeAtelier,
} from './atelier-fake';
import { connectAtelier } from './atelier-identity';
import { AtelierMcpClient } from './atelier-mcp';
import { AtelierNotifications } from './atelier-notifications';

const TOKEN = 'atp_notifications_secret_0123456789';
const ORG = fakeAtelierId(0xa0);
const AGENT = fakeAtelierId(0xb0);
const ALICE = fakeAtelierId(0xc1);
const P1 = fakeAtelierId(0x100);

let fake: FakeAtelier | undefined;
afterEach(async () => {
  await fake?.stop();
  fake = undefined;
});

function task(n: number): FakeAtelierTask {
  const at = new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString();
  return {
    _id: fakeAtelierId(n),
    orgId: ORG,
    projectId: P1,
    title: `Task ${n}`,
    status: 'todo',
    createdAt: at,
    updatedAt: at,
  };
}

async function setup(options: { write?: boolean; tools?: string[]; maxPages?: number } = {}) {
  const world = fakeAtelierWorld(
    [{ _id: P1, name: 'Web', orgId: ORG, taskStatuses: FAKE_ATELIER_STATUSES }],
    [task(1), task(2), task(3)],
    [],
    AGENT
  );
  fake = startFakeAtelier({
    token: TOKEN,
    identity: {
      userId: AGENT,
      organizationId: ORG,
      roleSlug: 'member',
      clientId: 'owf',
      scopes: options.write === false ? ['mcp:read'] : ['mcp:read', 'mcp:write'],
    },
    ...(options.tools ? { tools: options.tools } : {}),
    handlers: world.handlers,
  });
  const client = new AtelierMcpClient({ endpoint: fake.url, token: TOKEN });
  const session = await connectAtelier(client, {
    organizationId: ORG,
    write: options.write ?? true,
  });
  fake.calls.length = 0;
  const notifications = new AtelierNotifications({
    client,
    session,
    ...(options.maxPages ? { maxPages: options.maxPages } : {}),
  });
  return { world, notifications };
}

async function failure(promise: Promise<unknown>): Promise<FactoryError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FactoryError);
    return error as FactoryError;
  }
  throw new Error('expected a FactoryError');
}

describe('AtelierNotifications — mentions as wake hints', () => {
  test('unread mentions of OWF name their tasks once, newest first; acknowledged ones do not return', async () => {
    const { world, notifications } = await setup();
    world.comment(fakeAtelierId(1), ALICE, '/owf stripe', [AGENT]);
    world.comment(fakeAtelierId(2), ALICE, 'no mention of OWF here');
    world.comment(fakeAtelierId(3), ALICE, '@owf have a look', [AGENT]);
    world.comment(fakeAtelierId(1), ALICE, '@owf and this', [AGENT]);
    expect(world.notifications).toHaveLength(3);

    const hints = await notifications.poll();
    expect(hints.tasks).toEqual([fakeAtelierId(1), fakeAtelierId(3)]);
    expect(hints.notificationIds).toHaveLength(3);
    expect(hints.truncated).toBe(false);

    expect(await notifications.acknowledge(hints.notificationIds)).toBe(3);
    expect(await notifications.poll()).toEqual({
      tasks: [],
      notificationIds: [],
      truncated: false,
    });
    // OWF's own mentions of itself never notify it.
    expect(world.notifications.every(n => n.read)).toBe(true);
  });

  test('polling stops at maxPages and says so', async () => {
    const { world, notifications } = await setup({ maxPages: 1 });
    for (let i = 0; i < 101; i++)
      world.comment(fakeAtelierId(1 + (i % 3)), ALICE, `m${i}`, [AGENT]);
    const hints = await notifications.poll();
    expect(hints.notificationIds).toHaveLength(100);
    expect(hints.truncated).toBe(true);
  });

  test('a read-only session can poll but not acknowledge; without the tool there is no polling', async () => {
    const readOnly = await setup({ write: false });
    readOnly.world.comment(fakeAtelierId(1), ALICE, 'hi', [AGENT]);
    const hints = await readOnly.notifications.poll();
    expect(hints.tasks).toEqual([fakeAtelierId(1)]);
    const error = await failure(readOnly.notifications.acknowledge(hints.notificationIds));
    expect(error.code).toBe('missing_capability');
    expect(fake?.calls.map(c => c.name)).toEqual(['atelier_notifications_list']);

    await fake?.stop();
    const without = await setup({
      tools: [
        'atelier_capabilities_get',
        'atelier_me_get',
        'atelier_projects_list',
        'atelier_tasks_list',
        'atelier_tasks_get',
      ],
    });
    expect((await failure(without.notifications.poll())).code).toBe('missing_capability');
    expect(fake?.calls).toEqual([]);
  });
});
