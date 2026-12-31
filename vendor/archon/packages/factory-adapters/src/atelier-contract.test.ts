import { afterEach, describe, expect, test } from 'bun:test';
import {
  FAKE_ATELIER_STATUSES,
  type FakeAtelier,
  type FakeAtelierTask,
  fakeAtelierId,
  fakeAtelierWorld,
  startFakeAtelier,
} from './atelier-fake';
import { connectAtelier } from './atelier-identity';
import { atelierLiveCheck, readOnlyAtelierFetch } from './atelier-live-check';
import { AtelierMcpClient } from './atelier-mcp';
import { AtelierTaskSource } from './atelier-task-source';
import {
  type ContractSubject,
  describeTaskSourceContract,
  fixture,
} from './test/task-source-contract';

/**
 * Atelier certification (P05-06): the shared task-source contract against the
 * Atelier adapter over a fake MCP server, and the read-only live check, which
 * runs against a real Atelier only when an owner supplies access.
 */

const TOKEN = 'atp_contract_secret_0123456789';
const ORG = fakeAtelierId(0xa0);
const P1 = fakeAtelierId(0x100);
const PRIORITY = { p0: 'urgent', p1: 'high', p2: 'medium', p3: 'low' } as const;

const fakes: FakeAtelier[] = [];
afterEach(async () => {
  for (const f of fakes.splice(0)) await f.stop();
});

function world() {
  const tasks: FakeAtelierTask[] = fixture.tasks.map((t, i) => {
    const at = new Date(Date.UTC(2026, 11, 1, 0, i + 1)).toISOString();
    return {
      _id: fakeAtelierId(i + 1),
      orgId: ORG,
      projectId: P1,
      title: t.title,
      priority: PRIORITY[t.priority as keyof typeof PRIORITY],
      status: 'todo',
      createdAt: at,
      updatedAt: at,
    };
  });
  return fakeAtelierWorld(
    [{ _id: P1, name: 'Web', orgId: ORG, taskStatuses: FAKE_ATELIER_STATUSES }],
    tasks
  );
}

function start(handlers: ReturnType<typeof world>['handlers'], write = true) {
  const fake = startFakeAtelier({
    token: TOKEN,
    identity: {
      userId: fakeAtelierId(0xb0),
      organizationId: ORG,
      roleSlug: 'member',
      clientId: 'owf',
      scopes: write ? ['mcp:read', 'mcp:write'] : ['mcp:read'],
    },
    handlers,
  });
  fakes.push(fake);
  return fake;
}

async function atelierSubject(write: boolean): Promise<ContractSubject> {
  const w = world();
  const fake = start(w.handlers, write);
  const client = new AtelierMcpClient({ endpoint: fake.url, token: TOKEN });
  const session = await connectAtelier(client, { organizationId: ORG, write });
  const adapter = new AtelierTaskSource({
    client,
    session,
    workspaceId: fixture.workspaceId,
    projects: [
      {
        projectId: fixture.projectId,
        atelierProjectId: P1,
        workflowProfile: 'engineering',
        privacyPolicy: 'local_only',
      },
    ],
  });
  const refs = Object.fromEntries(
    fixture.tasks.map((t, i) => [
      t.externalId,
      {
        source: 'atelier',
        externalId: fakeAtelierId(i + 1),
        version: w.tasks[i]?.updatedAt as string,
      },
    ])
  );
  return {
    adapter,
    scope: { workspaceId: fixture.workspaceId, projectId: fixture.projectId },
    refs,
    initialStatus: 'DISCOVERED',
  };
}

describeTaskSourceContract('atelier (fake MCP), read-write', () => atelierSubject(true));
describeTaskSourceContract('atelier (fake MCP), read-only', () => atelierSubject(false));

describe('Atelier read-only live check', () => {
  test('against the fake: identity, listings and shapes pass, and only read tools are called', async () => {
    const w = world();
    const fake = start(w.handlers);
    const report = await atelierLiveCheck({
      endpoint: fake.url,
      token: TOKEN,
      organizationId: ORG,
    });
    expect(report.status).toBe('pass');
    expect(report.liveMutation).toBe('pending');
    expect(report.identity).toEqual({
      userId: fakeAtelierId(0xb0),
      organizationId: ORG,
      roleSlug: 'member',
      scopes: ['mcp:read', 'mcp:write'],
    });
    expect(report.checks.map(c => [c.name, c.ok])).toEqual([
      ['identity', true],
      ['projects_list', true],
      ['tasks_list', true],
      ['atelier_documents_list', true],
      ['atelier_notifications_list', true],
    ]);
    expect(report.checks[2]?.detail).toBe('3 task(s) sampled');
    expect(report.unknownTools).toEqual([]);
    // The report carries no titles and no token.
    const text = JSON.stringify(report);
    for (const t of fixture.tasks) expect(text).not.toContain(t.title);
    expect(text).not.toContain(TOKEN);
    expect(new Set(fake.calls.map(c => c.name))).toEqual(
      new Set([
        'atelier_capabilities_get',
        'atelier_projects_list',
        'atelier_tasks_list',
        'atelier_documents_list',
        'atelier_notifications_list',
      ])
    );
  });

  test('the transport guard sends nothing but read-risk tool calls', async () => {
    const w = world();
    const fake = start(w.handlers);
    const guarded = readOnlyAtelierFetch();
    const call = (method: string, name?: string) =>
      guarded(fake.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { name, arguments: {} } }),
      });
    for (const [method, name] of [
      ['tools/call', 'atelier_tasks_update'],
      ['tools/call', 'atelier_comments_create'],
      ['tools/call', 'atelier_attachments_download'],
      ['tools/call', 'atelier_unknown_tool'],
      ['tools/list', undefined],
    ] as const) {
      const outcome = await call(method, name).then(
        () => 'sent',
        (error: unknown) => (error as { code?: string }).code
      );
      expect(outcome).toBe('policy_denied');
    }
    expect(fake.calls).toEqual([]);
    expect((await call('tools/call', 'atelier_projects_list')).status).toBe(200);
  });

  test('a rejected token fails the check without echoing it', async () => {
    const w = world();
    const fake = start(w.handlers);
    const report = await atelierLiveCheck({
      endpoint: fake.url,
      token: 'atp_wrong_token_0123456789',
      organizationId: ORG,
    });
    expect(report.status).toBe('fail');
    expect(report.checks).toHaveLength(1);
    expect(report.checks[0]).toMatchObject({ name: 'identity', ok: false });
    expect(JSON.stringify(report)).not.toContain('atp_wrong_token_0123456789');
  });

  const live = {
    endpoint: process.env.OWF_ATELIER_LIVE_ENDPOINT,
    token: process.env.OWF_ATELIER_LIVE_TOKEN,
    organizationId: process.env.OWF_ATELIER_LIVE_ORG,
  };
  test.skipIf(!live.endpoint || !live.token || !live.organizationId)(
    'against a real Atelier (only with owner-supplied access)',
    async () => {
      const report = await atelierLiveCheck({
        endpoint: live.endpoint as string,
        token: live.token as string,
        organizationId: live.organizationId as string,
        ...(process.env.OWF_ATELIER_LIVE_PROJECT
          ? { projectId: process.env.OWF_ATELIER_LIVE_PROJECT }
          : {}),
      });
      console.info(JSON.stringify({ ...report, identity: undefined }, null, 2));
      expect(report.status).toBe('pass');
    },
    60_000
  );
});
