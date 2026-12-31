import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError, type Task, newId, taskSchema } from '@archon/factory-contracts';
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
import {
  type AtelierProjectBinding,
  AtelierTaskSource,
  atelierStableId,
  atelierTaskSourceDefinition,
} from './atelier-task-source';
import { guardTaskSource } from './guard';
import { AdapterRegistry, envSecretResolver } from './registry';

const TOKEN = 'atp_task_source_secret_0123456789';
const ORG = fakeAtelierId(0xa0);
const CHILD_ORG = fakeAtelierId(0xa1);
const USER = fakeAtelierId(0xb0);
const WORKSPACE = newId();
const WEB = newId(); // OWF project bound to Atelier project P1
const P1 = fakeAtelierId(0x100);
const P2 = fakeAtelierId(0x101); // same org, not bound
const P3 = fakeAtelierId(0x102); // child org, bound below to prove the org filter
const ts = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString();

function task(n: number, extra: Partial<FakeAtelierTask> = {}): FakeAtelierTask {
  return {
    _id: fakeAtelierId(n),
    orgId: ORG,
    projectId: P1,
    title: `Task ${n}`,
    status: 'todo',
    createdAt: ts(n),
    updatedAt: ts(n),
    ...extra,
  };
}

let fake: FakeAtelier | undefined;
afterEach(async () => {
  await fake?.stop();
  fake = undefined;
});

const BINDING: AtelierProjectBinding = {
  projectId: WEB,
  atelierProjectId: P1,
  workflowProfile: 'standard',
  privacyPolicy: 'local_only',
};

async function setup(
  tasks: FakeAtelierTask[],
  options: { bindings?: AtelierProjectBinding[]; pageSize?: number; write?: boolean } = {}
) {
  const world = fakeAtelierWorld(
    [
      { _id: P1, name: 'Web', orgId: ORG, taskStatuses: FAKE_ATELIER_STATUSES },
      { _id: P2, name: 'Ops', orgId: ORG, taskStatuses: FAKE_ATELIER_STATUSES },
      { _id: P3, name: 'Child', orgId: CHILD_ORG, taskStatuses: FAKE_ATELIER_STATUSES },
    ],
    tasks
  );
  fake = startFakeAtelier({
    token: TOKEN,
    identity: {
      userId: USER,
      organizationId: ORG,
      roleSlug: 'member',
      clientId: 'owf',
      scopes: ['mcp:read', 'mcp:write'],
    },
    handlers: world.handlers,
  });
  const client = new AtelierMcpClient({ endpoint: fake.url, token: TOKEN });
  const session = await connectAtelier(client, {
    organizationId: ORG,
    write: options.write ?? true,
  });
  fake.calls.length = 0;
  const source = new AtelierTaskSource({
    client,
    session,
    workspaceId: WORKSPACE,
    projects: options.bindings ?? [BINDING],
    pageSize: options.pageSize ?? 50,
  });
  return { source, world, client, session };
}

async function drain(source: AtelierTaskSource, projectId = WEB): Promise<Task[][]> {
  const pages: Task[][] = [];
  let cursor: string | undefined;
  do {
    const page = await source.listTasks({ workspaceId: WORKSPACE, projectId }, cursor);
    pages.push(page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return pages;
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

const calls = (name: string) => fake?.calls.filter(c => c.name === name).length ?? 0;

describe('AtelierTaskSource — paging and scope filtering', () => {
  test('pages the whole organization, keeps only the bound project of this organization', async () => {
    const tasks: FakeAtelierTask[] = [];
    for (let n = 1; n <= 230; n++) {
      const projectId = n % 3 === 0 ? P2 : P1;
      tasks.push(task(n, { projectId, ...(n % 10 === 0 ? { orgId: CHILD_ORG } : {}) }));
    }
    const { source } = await setup(tasks, { pageSize: 40 });
    const pages = await drain(source);
    const ids = pages.flat().map(t => t.externalId);
    const expected = tasks
      .filter(t => t.projectId === P1 && t.orgId === ORG)
      .map(t => t._id)
      .sort();
    expect([...ids].sort()).toEqual(expected);
    expect(new Set(ids).size).toBe(ids.length);
    expect(pages.slice(0, -1).every(p => p.length === 40)).toBe(true);
    expect(calls('atelier_tasks_list')).toBe(3); // 230 tasks at 100 a page
    for (const t of pages.flat()) expect(taskSchema.safeParse(t).success).toBe(true);
  });

  test('a project not bound here, or another workspace, is a cross-scope reference with no call', async () => {
    const { source } = await setup([task(1)]);
    for (const scope of [
      { workspaceId: WORKSPACE, projectId: newId() },
      { workspaceId: newId(), projectId: WEB },
    ]) {
      const error = await failure(source.listTasks(scope));
      expect(error.code).toBe('cross_scope_reference');
    }
    expect(fake?.calls).toEqual([]);
  });

  test('listProjects returns bound projects of this organization only', async () => {
    const { source } = await setup([], {
      bindings: [BINDING, { ...BINDING, projectId: newId(), atelierProjectId: P3 }],
    });
    const page = await source.listProjects();
    expect(page.items).toEqual([
      {
        schemaVersion: 1,
        id: WEB,
        workspaceId: WORKSPACE,
        name: 'Web',
        sourceRef: `atelier:project:${P1}`,
        repositoryRefs: [],
        knowledgeRefs: [],
        workflowProfile: 'standard',
        priorityWeight: 100,
        maxActiveTasks: 1,
        enabled: true,
        privacyPolicy: 'local_only',
      },
    ]);
  });

  test('getTask refuses a task of an unbound project or of a child organization', async () => {
    const { source } = await setup([
      task(1),
      task(2, { projectId: P2 }),
      task(3, { orgId: CHILD_ORG }),
    ]);
    expect((await source.getTask({ source: 'atelier', externalId: fakeAtelierId(1) })).title).toBe(
      'Task 1'
    );
    for (const n of [2, 3]) {
      const error = await failure(
        source.getTask({ source: 'atelier', externalId: fakeAtelierId(n) })
      );
      expect(error.code).toBe('cross_scope_reference');
    }
    const foreign = await failure(source.getTask({ source: 'local', externalId: 'WEB-1' }));
    expect(foreign.code).toBe('not_found');
    const missing = await failure(
      source.getTask({ source: 'atelier', externalId: fakeAtelierId(99) })
    );
    expect(missing.code).toBe('not_found');
  });
});

describe('AtelierTaskSource — stable mapping, priority and dependencies', () => {
  test('ids are derived from workspace, organization and Atelier id; fields map as documented', async () => {
    const { source } = await setup([
      task(1, {
        priority: 'urgent',
        description: 'Ship it',
        checklist: [
          { id: 'c1', title: 'Tests pass', completed: false },
          { id: 'c2', title: '  ', completed: false },
        ],
      }),
      task(2, { priority: 'low' }),
      task(3),
    ]);
    const [first] = await drain(source);
    const byExternal = new Map((first ?? []).map(t => [t.externalId, t]));
    const one = byExternal.get(fakeAtelierId(1));
    expect(one).toMatchObject({
      id: atelierStableId('atelier', WORKSPACE, ORG, fakeAtelierId(1)),
      workspaceId: WORKSPACE,
      projectId: WEB,
      sourceType: 'atelier',
      externalVersion: ts(1),
      description: 'Ship it',
      priority: 'p0',
      type: 'feature',
      risk: 'medium',
      acceptanceCriteria: ['Tests pass'],
      status: 'DISCOVERED',
      generation: 0,
    });
    expect(byExternal.get(fakeAtelierId(2))?.priority).toBe('p3');
    expect(byExternal.get(fakeAtelierId(3))?.priority).toBe('p2');
    // the same inputs give the same id in another instance
    const again = await setup([task(1)]);
    const [[same]] = (await drain(again.source)) as [[Task]];
    expect(same.id).toBe(one?.id as string);
  });

  test('a blocker comes first, whatever order Atelier lists them in', async () => {
    // Atelier lists newest first: 3, 2, 1. 1 is blocked by 3, 3 by 2.
    const { source } = await setup(
      [
        task(1, { blockedByTaskIds: [fakeAtelierId(3)] }),
        task(2),
        task(3, { blockedByTaskIds: [fakeAtelierId(2)] }),
      ],
      { pageSize: 1 }
    );
    const order = (await drain(source)).flat();
    expect(order.map(t => t.externalId)).toEqual([2, 3, 1].map(fakeAtelierId));
    const id = (n: number) => atelierStableId('atelier', WORKSPACE, ORG, fakeAtelierId(n));
    expect(order[2]?.dependencies).toEqual([id(3)]);
    expect(order[1]?.dependencies).toEqual([id(2)]);
  });

  test('completed and missing blockers do not block; an open blocker in another project holds the task back', async () => {
    const { source } = await setup([
      task(1, { blockedByTaskIds: [fakeAtelierId(2)] }), // 2 is completed
      task(2, { status: 'shipped' }),
      task(3, { blockedByTaskIds: [fakeAtelierId(999)] }), // missing
      task(4, { blockedByTaskIds: [fakeAtelierId(5)] }), // open, other project
      task(5, { projectId: P2 }),
      task(6, { blockedByTaskIds: [fakeAtelierId(4)] }), // blocked by a held task
      task(7, { blockedByTaskIds: [fakeAtelierId(8)] }), // completed in another project
      task(8, { projectId: P2, status: 'done' }),
    ]);
    const offered = (await drain(source)).flat();
    expect(offered.map(t => t.externalId).sort()).toEqual([1, 3, 7].map(fakeAtelierId));
    expect(offered.every(t => t.dependencies.length === 0)).toBe(true);
    expect(source.held.get(WEB)).toEqual([
      {
        externalId: fakeAtelierId(4),
        reason: `blocked by open task ${fakeAtelierId(5)} outside this project`,
      },
      { externalId: fakeAtelierId(6), reason: `blocked by held task ${fakeAtelierId(4)}` },
    ]);
  });

  test('completed tasks are offered only when the binding asks for them', async () => {
    const tasks = [task(1), task(2, { status: 'shipped' }), task(3, { status: 'done' })];
    const closed = await setup(tasks);
    expect((await drain(closed.source)).flat().map(t => t.externalId)).toEqual([fakeAtelierId(1)]);
    await fake?.stop();
    const all = await setup(tasks, { bindings: [{ ...BINDING, includeCompleted: true }] });
    expect((await drain(all.source)).flat()).toHaveLength(3);
  });
});

describe('AtelierTaskSource — deduplication and outage', () => {
  test('an unchanged task is not read again; a changed one is read once', async () => {
    const { source, world } = await setup([task(1), task(2), task(3)]);
    await drain(source);
    expect(calls('atelier_tasks_get')).toBe(3);
    const first = (await drain(source)).flat();
    expect(calls('atelier_tasks_get')).toBe(3);
    (world.tasks[1] as FakeAtelierTask).title = 'Renamed';
    (world.tasks[1] as FakeAtelierTask).updatedAt = ts(50);
    const second = (await drain(source)).flat();
    expect(calls('atelier_tasks_get')).toBe(4);
    const changed = second.find(t => t.externalId === fakeAtelierId(2));
    expect(changed).toMatchObject({ title: 'Renamed', externalVersion: ts(50) });
    // the others keep their version, so intake's inbox sees the same event keys
    const keys = (tasks: Task[]) =>
      tasks
        .filter(t => t.externalId !== fakeAtelierId(2))
        .map(t => `${t.externalId}@${t.externalVersion}`);
    expect(keys(second)).toEqual(keys(first));
  });

  test('a task listed twice in one pass is offered once', async () => {
    const { source, world } = await setup([task(1), task(2)]);
    const list = world.handlers.atelier_tasks_list as (a: Record<string, unknown>) => unknown;
    let served = 0;
    world.handlers.atelier_tasks_list = args => {
      served++;
      if (served === 1) {
        return { items: [{ ...task(2) }, { ...task(1) }], nextCursor: fakeAtelierId(1) };
      }
      if (served === 2) return { items: [{ ...task(1) }] }; // the same task again
      return list(args);
    };
    expect((await drain(source)).flat().map(t => t.externalId)).toEqual([1, 2].map(fakeAtelierId));
  });

  test('an outage mid-pass fails the whole read retryably; the next poll starts over', async () => {
    const tasks: FakeAtelierTask[] = [];
    for (let n = 1; n <= 150; n++) tasks.push(task(n));
    const { source, world } = await setup(tasks, { pageSize: 100 });
    const list = world.handlers.atelier_tasks_list as (a: Record<string, unknown>) => unknown;
    world.handlers.atelier_tasks_list = args => {
      if (args.cursor) fake?.setOffline(true); // the second Atelier page never arrives
      return list(args);
    };
    let error = await failure(source.listTasks({ workspaceId: WORKSPACE, projectId: WEB }));
    // the first list page arrived, then the connection failed while the pass was assembled
    if (error.code !== 'source_unavailable') throw error;
    expect(error.retryable).toBe(true);
    fake?.setOffline(false);
    world.handlers.atelier_tasks_list = list;
    const pages = await drain(source);
    expect(pages.flat()).toHaveLength(150);

    // a cursor from a pass this process no longer holds restarts the pass
    const restarted = await source.listTasks(
      { workspaceId: WORKSPACE, projectId: WEB },
      'p999:100'
    );
    expect(restarted.items[0]?.externalId).toBe(pages[0]?.[0]?.externalId as string);
    error = await failure(
      (async () => {
        fake?.setOffline(true);
        return source.getTask({ source: 'atelier', externalId: fakeAtelierId(1) });
      })()
    );
    expect(error.code).toBe('source_unavailable');
    fake?.setOffline(false);
  });
});

describe('AtelierTaskSource — capabilities and registry', () => {
  test('writes stay off until P05-03b, even for a read-write session', async () => {
    const { source } = await setup([task(1)]);
    expect(await source.capabilities()).toEqual({
      atomicClaim: false,
      events: false,
      decisions: false,
      attachments: false,
      epics: false,
      writeBack: false,
    });
    const guarded = guardTaskSource(source);
    const error = await failure(
      guarded.updateTask(
        { source: 'atelier', externalId: fakeAtelierId(1) },
        { title: 'x' },
        ts(1),
        'k-1'
      )
    );
    expect(error.code).toBe('missing_capability');
    expect(error.details).toMatchObject({ capability: 'writeBack', source: 'atelier' });
  });

  test('bindings are validated: 24-hex ids, no project bound twice', async () => {
    const { client, session } = await setup([]);
    expect(
      () =>
        new AtelierTaskSource({
          client,
          session,
          workspaceId: WORKSPACE,
          projects: [{ ...BINDING, atelierProjectId: 'nope' }],
        })
    ).toThrow('24-hex');
    expect(
      () =>
        new AtelierTaskSource({
          client,
          session,
          workspaceId: WORKSPACE,
          projects: [BINDING, { ...BINDING, projectId: newId() }],
        })
    ).toThrow('bound twice');
  });

  test('the registry builds the adapter from config and an env secret, verifying identity first', async () => {
    await setup([task(1)]);
    const registry = new AdapterRegistry();
    registry.register(atelierTaskSourceDefinition());
    const config = {
      id: 'atelier-tasks',
      kind: 'task_source' as const,
      type: 'atelier',
      config: {
        endpoint: fake?.url,
        workspaceId: WORKSPACE,
        organizationId: ORG,
        projects: [BINDING],
      },
      secrets: { token: 'env:OWF_ATELIER_TOKEN' },
    };
    const built = await registry.create(config, envSecretResolver({ OWF_ATELIER_TOKEN: TOKEN }));
    const adapter = built.instance as AtelierTaskSource;
    expect(adapter.source).toBe('atelier');
    expect((await drain(adapter)).flat().map(t => t.externalId)).toEqual([fakeAtelierId(1)]);

    const wrongOrg = await failure(
      registry.create(
        { ...config, config: { ...config.config, organizationId: CHILD_ORG } },
        envSecretResolver({ OWF_ATELIER_TOKEN: TOKEN })
      )
    );
    expect(wrongOrg.code).toBe('cross_scope_reference');
    const noSecret = await failure(registry.create(config, envSecretResolver({})));
    expect(noSecret.code).toBe('validation_failed');
    const noProjects = await failure(
      registry.create(
        { ...config, config: { ...config.config, projects: [] } },
        envSecretResolver({ OWF_ATELIER_TOKEN: TOKEN })
      )
    );
    expect(noProjects.code).toBe('validation_failed');
  });
});
