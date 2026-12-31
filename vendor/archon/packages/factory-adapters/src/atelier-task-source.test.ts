import { afterEach, describe, expect, test } from 'bun:test';
import {
  FactoryError,
  type FactoryErrorCode,
  type Task,
  newId,
  taskSchema,
} from '@archon/factory-contracts';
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
  atelierDecisionId,
  atelierQuestionId,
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
    tasks,
    [],
    USER // comments created through MCP are the token user's, as in Atelier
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
  test('a read-write session writes back, asks and links artifacts; claims and children stay off', async () => {
    const { source } = await setup([task(1)]);
    expect(await source.capabilities()).toEqual({
      atomicClaim: false,
      events: false,
      decisions: true,
      attachments: true,
      epics: false,
      writeBack: true,
    });
    const guarded = guardTaskSource(source);
    const ref = { source: 'atelier', externalId: fakeAtelierId(1) };
    const claim = { runId: newId(), fence: 1, expiresAt: ts(90) };
    for (const [capability, call] of [
      ['atomicClaim', () => guarded.claimTask(ref, claim, 'k-claim')],
      ['atomicClaim', () => guarded.releaseClaim(ref, claim, 'k-release')],
      [
        'epics',
        () =>
          guarded.createChildTask(
            ref,
            { title: 'c', type: 'feature', priority: 'p2', risk: 'low' },
            'k-c'
          ),
      ],
    ] as const) {
      const error = await failure(call());
      expect(error.code).toBe('missing_capability');
      expect(error.details).toMatchObject({ capability, source: 'atelier' });
    }
    expect(fake?.calls).toEqual([]);
  });

  test('a read-only session cannot write back', async () => {
    const { source } = await setup([task(1)], { write: false });
    expect((await source.capabilities()).writeBack).toBe(false);
    const error = await failure(
      guardTaskSource(source).updateTask(
        { source: 'atelier', externalId: fakeAtelierId(1) },
        { title: 'x' },
        ts(1),
        'k-1'
      )
    );
    expect(error.code).toBe('missing_capability');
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

describe('AtelierTaskSource — compare-and-set writes', () => {
  const STATUS_MAP = { READY: 'todo', EXECUTING: 'in_progress', READY_FOR_USER: 'review' } as const;
  const ref = (n: number) => ({ source: 'atelier', externalId: fakeAtelierId(n) });

  async function writable(tasks: FakeAtelierTask[]) {
    return setup(tasks, { bindings: [{ ...BINDING, statusMap: STATUS_MAP }] });
  }

  test('a write at the current version lands and returns the new version', async () => {
    const { source, world } = await writable([task(1)]);
    const updated = await source.updateTask(
      ref(1),
      { title: 'Ship checkout', priority: 'p0', status: 'READY_FOR_USER' },
      ts(1),
      'upd-1'
    );
    expect(fake?.calls.find(c => c.name === 'atelier_tasks_update')?.args).toEqual({
      id: fakeAtelierId(1),
      expectedUpdatedAt: ts(1),
      patch: { title: 'Ship checkout', priority: 'urgent', status: 'review' },
    });
    expect(updated).toMatchObject({ title: 'Ship checkout', priority: 'p0' });
    expect(updated.externalVersion).not.toBe(ts(1));
    expect(updated.externalVersion).toBe(world.tasks[0]?.updatedAt as string);
    expect(world.writes()).toBe(1);
  });

  test('409: a task a person changed in between is a version conflict, and nothing is written', async () => {
    const { source, world } = await writable([task(1)]);
    const stored = world.tasks[0] as FakeAtelierTask;
    stored.title = 'Edited by a person';
    stored.updatedAt = ts(30);
    const error = await failure(source.updateTask(ref(1), { title: 'Mine' }, ts(1), 'upd-1'));
    expect(error.code).toBe('version_conflict');
    expect(error.details).toMatchObject({ expected: ts(1), actual: ts(30) });
    expect(calls('atelier_tasks_update')).toBe(0);
    expect(stored.title).toBe('Edited by a person');
  });

  test('409 from Atelier itself, in a race after the read, is a version conflict too', async () => {
    const { source, world } = await writable([task(1)]);
    const update = world.handlers.atelier_tasks_update as (a: Record<string, unknown>) => unknown;
    world.handlers.atelier_tasks_update = args => {
      const stored = world.tasks[0] as FakeAtelierTask;
      stored.title = 'Raced';
      stored.updatedAt = ts(31); // a person saved between OWF's read and its write
      return update(args);
    };
    const error = await failure(source.updateTask(ref(1), { title: 'Mine' }, ts(1), 'upd-1'));
    expect(error.code).toBe('version_conflict');
    expect(calls('atelier_tasks_update')).toBe(1);
    expect(world.tasks[0]?.title).toBe('Raced');
  });

  test('a retry whose first attempt landed is recognised, not written twice', async () => {
    const { source, world } = await writable([task(1)]);
    // the first attempt reached Atelier, but its answer was lost
    const stored = world.tasks[0] as FakeAtelierTask;
    stored.title = 'Ship checkout';
    stored.updatedAt = ts(40);
    const result = await source.updateTask(ref(1), { title: 'Ship checkout' }, ts(1), 'upd-retry');
    expect(result.externalVersion).toBe(ts(40));
    expect(calls('atelier_tasks_update')).toBe(0);
  });

  test('a duplicate request with the same key is replayed; the key reused for another patch is a conflict', async () => {
    const { source, world } = await writable([task(1)]);
    const first = await source.updateTask(ref(1), { title: 'Once' }, ts(1), 'upd-dup');
    const again = await source.updateTask(ref(1), { title: 'Once' }, ts(1), 'upd-dup');
    expect(again).toEqual(first);
    expect(world.writes()).toBe(1);
    const reused = await failure(source.updateTask(ref(1), { title: 'Other' }, ts(1), 'upd-dup'));
    expect(reused.code).toBe('conflict');
  });

  test('fields Atelier cannot hold, or would truncate, are refused before any write', async () => {
    const { source } = await writable([task(1)]);
    const cases: [Parameters<AtelierTaskSource['updateTask']>[1], FactoryErrorCode][] = [
      [{ risk: 'high' }, 'missing_capability'],
      [{ acceptanceCriteria: ['a'] }, 'missing_capability'],
      [{ title: 'x'.repeat(301) }, 'validation_failed'],
      [{ description: 'x'.repeat(20_001) }, 'validation_failed'],
      [{ status: 'DONE' }, 'validation_failed'], // not in the status map
    ];
    for (const [patch, code] of cases) {
      const error = await failure(
        source.updateTask(ref(1), patch, ts(1), `bad-${code}-${Object.keys(patch)[0]}`)
      );
      expect(error.code).toBe(code);
    }
    expect(calls('atelier_tasks_update')).toBe(0);
  });

  test('a task outside the bound projects is not written', async () => {
    const { source } = await writable([task(1), task(2, { projectId: P2 })]);
    const error = await failure(source.updateTask(ref(2), { title: 'x' }, ts(2), 'upd-scope'));
    expect(error.code).toBe('cross_scope_reference');
    expect(calls('atelier_tasks_update')).toBe(0);
  });

  test('a deleted task is not_found; an outage is retryable', async () => {
    const { source, world } = await writable([task(1)]);
    const missing = await failure(source.updateTask(ref(7), { title: 'x' }, ts(1), 'upd-gone'));
    expect(missing.code).toBe('not_found');
    fake?.setOffline(true);
    const down = await failure(source.updateTask(ref(1), { title: 'x' }, ts(1), 'upd-down'));
    expect(down.code).toBe('source_unavailable');
    expect(down.retryable).toBe(true);
    fake?.setOffline(false);
    // the failed attempt recorded nothing, so the same key works once Atelier is back
    await source.updateTask(ref(1), { title: 'x' }, ts(1), 'upd-down');
    expect(world.writes()).toBe(1);
  });
});

describe('AtelierTaskSource — questions and answers', () => {
  const QUESTION = {
    type: 'clarification' as const,
    question: 'Which payment provider should checkout use?\nIt must support SEPA.',
    options: [
      { id: 'stripe', label: 'Stripe' },
      { id: 'adyen', label: 'Adyen' },
    ],
    recommendation: 'stripe',
    consequence: 'Checkout stays blocked until answered.',
  };
  const ALICE = fakeAtelierId(0xc1); // an answerer
  const MALLORY = fakeAtelierId(0xc2); // a member, not an answerer
  const AGENT = fakeAtelierId(0xb0); // the token's own user

  async function asking(tasks: FakeAtelierTask[] = [task(1)]) {
    const world = fakeAtelierWorld(
      [{ _id: P1, name: 'Web', orgId: ORG, taskStatuses: FAKE_ATELIER_STATUSES }],
      tasks,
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
        scopes: ['mcp:read', 'mcp:write'],
      },
      handlers: world.handlers,
    });
    const client = new AtelierMcpClient({ endpoint: fake.url, token: TOKEN });
    const session = await connectAtelier(client, { organizationId: ORG, write: true });
    const make = () =>
      new AtelierTaskSource({
        client,
        session,
        workspaceId: WORKSPACE,
        projects: [{ ...BINDING, decisionMentions: [ALICE] }],
        answerers: { [ALICE]: 'alice@example.test' },
      });
    return { source: make(), make, world };
  }
  const ref = (n: number) => ({ source: 'atelier', externalId: fakeAtelierId(n) });

  test('a question is a readable task comment with a marker, mentioning the binding’s people', async () => {
    const { source, world } = await asking();
    const asked = await source.requestDecision(ref(1), QUESTION, 'q-1');
    const [comment] = world.comments;
    expect(asked).toEqual({
      source: 'atelier',
      externalId: comment?.id as string,
      version: atelierQuestionId(WORKSPACE, 'q-1', fakeAtelierId(1)),
    });
    expect(comment).toMatchObject({
      targetId: fakeAtelierId(1),
      authorId: AGENT,
      mentions: [ALICE],
    });
    expect(comment?.body).toContain(
      'Question: Which payment provider should checkout use?\nIt must support SEPA.'
    );
    expect(comment?.body).toContain('- stripe: Stripe');
    expect(
      comment?.body.endsWith(
        `[owf-decision:${atelierQuestionId(WORKSPACE, 'q-1', fakeAtelierId(1))}]`
      )
    ).toBe(true);
    const [decision] = (await source.listDecisions(ref(1))).items;
    expect(decision).toMatchObject({
      id: atelierDecisionId(WORKSPACE, 'q-1', fakeAtelierId(1)),
      taskId: atelierStableId('atelier', WORKSPACE, ORG, fakeAtelierId(1)),
      type: 'clarification',
      question: QUESTION.question,
      options: QUESTION.options,
      recommendation: 'stripe',
      consequence: QUESTION.consequence,
      status: 'open',
    });
  });

  test('asking again with the same key posts nothing new, even from a fresh source', async () => {
    const { source, make, world } = await asking();
    const first = await source.requestDecision(ref(1), QUESTION, 'q-dup');
    expect(await source.requestDecision(ref(1), QUESTION, 'q-dup')).toEqual(first);
    expect(await make().requestDecision(ref(1), QUESTION, 'q-dup')).toEqual(first);
    expect(world.comments).toHaveLength(1);
  });

  test('an answerer’s /owf comment answers it, by option id or label', async () => {
    const { source, world } = await asking([task(1), task(2)]);
    await source.requestDecision(ref(1), QUESTION, 'q-1');
    await source.requestDecision(ref(2), QUESTION, 'q-2');
    world.comment(fakeAtelierId(1), ALICE, '/owf stripe');
    world.comment(fakeAtelierId(2), ALICE, '/OWF Adyen');
    const [one] = (await source.listDecisions(ref(1))).items;
    const [two] = (await source.listDecisions(ref(2))).items;
    expect(one).toMatchObject({
      status: 'answered',
      answer: 'stripe',
      resolvedBy: 'alice@example.test',
    });
    expect(two).toMatchObject({ status: 'answered', answer: 'adyen' });
    expect(one?.evidenceRefs).toHaveLength(2);
  });

  test('comments that are not valid answers are ignored, with the reason', async () => {
    const { source, world } = await asking();
    await source.requestDecision(ref(1), QUESTION, 'q-1');
    world.comment(fakeAtelierId(1), MALLORY, '/owf stripe'); // not an answerer
    world.comment(fakeAtelierId(1), AGENT, '/owf stripe'); // OWF answering itself
    world.comment(fakeAtelierId(1), ALICE, '/owf paypal'); // not an option
    world.comment(fakeAtelierId(1), ALICE, 'I think stripe'); // not addressed to OWF
    const [decision] = (await source.listDecisions(ref(1))).items;
    expect(decision?.status).toBe('open');
    expect(source.ignoredAnswers.get(fakeAtelierId(1))?.map(i => i.reason)).toEqual([
      'not an answerer',
      'not one of the options',
    ]);
  });

  test('with two open questions an answer goes to the latest, or to the one it names', async () => {
    const { source, world } = await asking();
    await source.requestDecision(ref(1), QUESTION, 'q-a');
    await source.requestDecision(
      ref(1),
      { ...QUESTION, question: 'Should refunds be partial?', options: [] },
      'q-b'
    );
    world.comment(fakeAtelierId(1), ALICE, '/owf yes, up to 50%');
    const qa = atelierQuestionId(WORKSPACE, 'q-a', fakeAtelierId(1));
    world.comment(fakeAtelierId(1), ALICE, `/owf #${qa.slice(0, 8)} adyen`);
    const items = (await source.listDecisions(ref(1))).items;
    expect(items.map(d => [d.question.split('\n')[0], d.status, d.answer])).toEqual([
      ['Which payment provider should checkout use?', 'answered', 'adyen'],
      ['Should refunds be partial?', 'answered', 'yes, up to 50%'],
    ]);
  });

  test('a task outside the bound projects cannot be asked; a read-only session has no decisions', async () => {
    const { source } = await asking([task(1), task(2, { projectId: P2 })]);
    expect((await failure(source.requestDecision(ref(2), QUESTION, 'q-x'))).code).toBe(
      'cross_scope_reference'
    );
    expect((await failure(source.listDecisions(ref(2)))).code).toBe('cross_scope_reference');
    expect((await source.capabilities()).decisions).toBe(true);
    await fake?.stop();
    const readOnly = await setup([task(1)], { write: false });
    expect((await readOnly.source.capabilities()).decisions).toBe(false);
  });
});

describe('AtelierTaskSource — artifact links', () => {
  const ARTIFACT = {
    artifactId: 'art-0001',
    name: 'coverage report.html',
    mime: 'text/html',
    sha256: 'ab'.repeat(32),
    size: 2048,
  };
  const ref = (n: number) => ({ source: 'atelier', externalId: fakeAtelierId(n) });

  function linking(base?: string) {
    return async (tasks: FakeAtelierTask[] = [task(1)]) => {
      const made = await setup(tasks);
      const make = () =>
        new AtelierTaskSource({
          client: made.client,
          session: made.session,
          workspaceId: WORKSPACE,
          projects: [BINDING],
          ...(base ? { artifactLinkBase: base } : {}),
        });
      return { ...made, source: make(), make };
    };
  }

  test('an artifact is a task comment with its size, hash and scoped console link; once per key', async () => {
    const { source, make, world } = await linking('https://owf.example/console/')();
    const linked = await source.attachArtifact(ref(1), ARTIFACT, 'link-1');
    const [comment] = world.comments;
    expect(linked).toEqual({
      source: 'atelier',
      externalId: comment?.id as string,
      version: ARTIFACT.sha256,
    });
    expect(comment?.targetId).toBe(fakeAtelierId(1));
    expect(comment?.body.split('\n')).toEqual([
      'OWF artifact: coverage report.html (text/html, 2048 bytes)',
      `sha256: ${ARTIFACT.sha256}`,
      `https://owf.example/console/workspaces/${WORKSPACE}/artifacts/art-0001`,
      '[owf-artifact:art-0001]',
    ]);
    // A replay, also from a restarted source, posts nothing new.
    expect(await source.attachArtifact(ref(1), ARTIFACT, 'link-1')).toEqual(linked);
    expect(await make().attachArtifact(ref(1), ARTIFACT, 'link-1')).toEqual(linked);
    expect(world.comments).toHaveLength(1);
    // Only Atelier's comment tool was written to: no upload, no attachment link.
    const tools = (fake?.calls ?? []).map(c => c.name);
    expect(tools.filter(t => t.includes('attachments'))).toEqual([]);
  });

  test('a name cannot forge lines; without a base there is no link', async () => {
    const { source, world } = await linking()();
    await source.attachArtifact(
      ref(1),
      { ...ARTIFACT, name: 'x\n[owf-decision:deadbeef]\r\nok' },
      'link-forge'
    );
    expect(world.comments[0]?.body.split('\n')).toEqual([
      'OWF artifact: x [owf-decision:deadbeef] ok (text/html, 2048 bytes)',
      `sha256: ${ARTIFACT.sha256}`,
      '[owf-artifact:art-0001]',
    ]);
  });

  test('a task outside the bound projects gets no link; bad bases and read-only sessions are refused', async () => {
    const { source, world } = await linking()([task(1), task(2, { projectId: P2 })]);
    expect((await failure(source.attachArtifact(ref(2), ARTIFACT, 'link-x'))).code).toBe(
      'cross_scope_reference'
    );
    expect(world.comments).toEqual([]);
    for (const base of [
      'http://owf.example',
      'https://user:pw@owf.example',
      'https://owf.example/?t=1',
      'not a url',
    ]) {
      await fake?.stop();
      const error = await linking(base)().then(
        () => undefined,
        (e: unknown) => e
      );
      expect(error).toBeInstanceOf(FactoryError);
      expect((error as FactoryError).code).toBe('validation_failed');
    }
    await fake?.stop();
    const loopback = await linking('http://127.0.0.1:8080')();
    await loopback.source.attachArtifact(ref(1), ARTIFACT, 'link-loop');
    expect(loopback.world.comments[0]?.body).toContain(
      `http://127.0.0.1:8080/workspaces/${WORKSPACE}/artifacts/art-0001`
    );
    await fake?.stop();
    const readOnly = await setup([task(1)], { write: false });
    expect((await readOnly.source.capabilities()).attachments).toBe(false);
    const error = await failure(
      guardTaskSource(readOnly.source).attachArtifact(ref(1), ARTIFACT, 'link-ro')
    );
    expect(error.code).toBe('missing_capability');
  });
});

describe('AtelierTaskSource — pull request notes', () => {
  const ref = (n: number) => ({ source: 'atelier', externalId: fakeAtelierId(n) });
  const PR = {
    schemaVersion: 1 as const,
    taskId: newId(),
    repo: 'acme/web',
    number: 42,
    url: 'https://github.com/acme/web/pull/42',
    headSha: 'a'.repeat(40),
    baseSha: 'b'.repeat(40),
    reviewStatus: 'pending' as const,
    ciStatus: 'pending' as const,
    state: 'open' as const,
  };
  const t = (minute: number) => new Date(Date.UTC(2026, 11, 31, 10, minute)).toISOString();

  test('each new state is one comment; repeats and late older updates post nothing', async () => {
    const { source, world } = await setup([task(1)]);
    expect((await source.notePullRequest(ref(1), PR, t(1))).posted).toBe(true);
    expect(world.comments[0]?.body.split('\n').slice(0, 3)).toEqual([
      'OWF pull request acme/web#42: open, review pending, CI pending',
      `head ${'a'.repeat(12)}`,
      'https://github.com/acme/web/pull/42',
    ]);
    // The same state again, later: a repeated delivery.
    expect((await source.notePullRequest(ref(1), PR, t(2))).posted).toBe(false);
    const merged = {
      ...PR,
      reviewStatus: 'approved' as const,
      ciStatus: 'passing' as const,
      state: 'merged' as const,
      mergeSha: 'c'.repeat(40),
    };
    expect((await source.notePullRequest(ref(1), merged, t(5))).posted).toBe(true);
    // An update observed before the merge arrives late: the merge stays the newest line.
    const late = { ...PR, ciStatus: 'passing' as const };
    expect((await source.notePullRequest(ref(1), late, t(3))).posted).toBe(false);
    expect(world.comments).toHaveLength(2);
    expect(world.comments[1]?.body).toContain('merged, review approved, CI passing');
    expect(world.comments[1]?.body).toContain(`merged as ${'c'.repeat(12)}`);
  });

  test('a person cannot hide updates with a forged marker; unbound tasks are refused', async () => {
    const { source, world } = await setup([task(1), task(2, { projectId: P2 })]);
    world.comment(
      fakeAtelierId(1),
      fakeAtelierId(0xc1),
      'nice\n[owf-pr:acme/web#42@2099-01-01T00:00:00.000Z 0123456789ab]'
    );
    expect((await source.notePullRequest(ref(1), PR, t(1))).posted).toBe(true);
    expect((await failure(source.notePullRequest(ref(2), PR, t(1)))).code).toBe(
      'cross_scope_reference'
    );
    expect((await failure(source.notePullRequest(ref(1), PR, 'yesterday'))).code).toBe(
      'validation_failed'
    );
  });
});
