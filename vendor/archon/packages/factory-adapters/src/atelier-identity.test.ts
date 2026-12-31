import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError } from '@archon/factory-contracts';
import { ATELIER_TASK_SOURCE_CAPABILITIES } from './atelier-capabilities';
import { connectAtelier, registerAtelierAgent, renewAtelierSession } from './atelier-identity';
import { AtelierMcpClient } from './atelier-mcp';
import {
  type FakeAtelier,
  type FakeAtelierOptions,
  FakeAtelierToolError,
  startFakeAtelier,
} from './atelier-fake';

const TOKEN = 'atp_test_secret_value_0123456789';
const ORG = 'a'.repeat(24);
const USER = 'b'.repeat(24);
const READ_WRITE = ['mcp:read', 'mcp:write'];

let fake: FakeAtelier | undefined;
afterEach(async () => {
  await fake?.stop();
  fake = undefined;
});

function start(overrides: Partial<FakeAtelierOptions> = {}): AtelierMcpClient {
  fake = startFakeAtelier({
    token: TOKEN,
    identity: {
      userId: USER,
      organizationId: ORG,
      roleSlug: 'member',
      clientId: 'owf',
      scopes: READ_WRITE,
    },
    ...overrides,
  });
  return new AtelierMcpClient({ endpoint: fake.url, token: TOKEN });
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

function noSecret(error: FactoryError): void {
  const text = `${error.message} ${JSON.stringify(error.details ?? {})}`;
  expect(text).not.toContain(TOKEN);
}

describe('connectAtelier — exclusive-owner mode', () => {
  test('a read-write token gives the mapped capabilities and an identity without personal data', async () => {
    const client = start();
    const session = await connectAtelier(client, {
      organizationId: ORG,
      write: true,
      now: () => new Date('2026-12-31T10:00:00Z'),
    });
    expect(session).toMatchObject({
      source: 'atelier',
      mode: 'exclusive-owner',
      registration: 'unsupported',
      write: true,
      identity: {
        userId: USER,
        organizationId: ORG,
        roleSlug: 'member',
        clientId: 'owf',
        scopes: READ_WRITE,
      },
      taskSource: ATELIER_TASK_SOURCE_CAPABILITIES,
      knowledge: { search: true, versions: false, propose: true },
      unavailable: {},
      verifiedAt: '2026-12-31T10:00:00.000Z',
    });
    expect(JSON.stringify(session)).not.toContain('example.invalid');
    expect(fake?.calls.map(c => c.name)).toEqual(['atelier_capabilities_get']);
  });

  test('a read-only connection needs only mcp:read and turns every write capability off', async () => {
    const client = start({
      identity: {
        userId: USER,
        organizationId: ORG,
        roleSlug: 'viewer',
        clientId: 'owf',
        scopes: ['mcp:read'],
      },
    });
    const session = await connectAtelier(client, { organizationId: ORG, write: false });
    expect(session.taskSource).toEqual({
      atomicClaim: false,
      events: false,
      decisions: false,
      attachments: false,
      epics: false,
      writeBack: false,
    });
    expect(session.knowledge).toEqual({ search: true, versions: false, propose: false });
  });

  test('scope denial: writing without mcp:write is forbidden', async () => {
    const client = start({
      identity: {
        userId: USER,
        organizationId: ORG,
        roleSlug: 'member',
        clientId: 'owf',
        scopes: ['mcp:read'],
      },
    });
    const error = await failure(connectAtelier(client, { organizationId: ORG, write: true }));
    expect(error.code).toBe('forbidden');
    expect(error.details).toMatchObject({ missingScopes: ['mcp:write'] });
  });

  test('scope denial: a token without mcp:read is forbidden even read-only', async () => {
    const client = start({
      identity: {
        userId: USER,
        organizationId: ORG,
        roleSlug: 'member',
        clientId: 'owf',
        scopes: ['offline_access'],
      },
      tools: ['atelier_capabilities_get'],
    });
    const error = await failure(connectAtelier(client, { organizationId: ORG, write: false }));
    expect(error.code).toBe('forbidden');
    // Atelier itself refuses atelier_capabilities_get without mcp:read
    expect(error.details).toMatchObject({ atelierCode: 'INSUFFICIENT_SCOPE' });
  });

  test('a token with admin, secrets or spend reach is refused rather than used', async () => {
    const client = start({
      identity: {
        userId: USER,
        organizationId: ORG,
        roleSlug: 'owner',
        clientId: 'owf',
        scopes: ['mcp:read', 'mcp:write', 'mcp:admin', 'mcp:secrets'],
      },
    });
    const error = await failure(connectAtelier(client, { organizationId: ORG, write: true }));
    expect(error.code).toBe('policy_denied');
    expect(error.details).toMatchObject({ excessScopes: ['mcp:admin', 'mcp:secrets'] });
  });

  test('missing capability: a token that cannot read tasks cannot be a task source', async () => {
    const client = start({
      tools: ['atelier_capabilities_get', 'atelier_projects_list', 'atelier_tasks_list'],
    });
    const error = await failure(connectAtelier(client, { organizationId: ORG, write: true }));
    expect(error.code).toBe('missing_capability');
    expect(error.details).toMatchObject({ capability: 'listTasks', tools: ['atelier_tasks_get'] });
  });

  test('missing capability: a tool the role lacks turns only its capability off', async () => {
    const all = [
      'atelier_capabilities_get',
      'atelier_me_get',
      'atelier_projects_list',
      'atelier_tasks_list',
      'atelier_tasks_get',
      'atelier_tasks_update',
      'atelier_comments_list',
      'atelier_project_activity_list',
      'atelier_notifications_list',
      'atelier_notifications_mark_read',
    ];
    // no comments_create and no documents feature
    const client = start({ tools: all });
    const session = await connectAtelier(client, { organizationId: ORG, write: true });
    expect(session.taskSource).toEqual({
      ...ATELIER_TASK_SOURCE_CAPABILITIES,
      decisions: false,
      attachments: false,
    });
    expect(session.knowledge).toEqual({ search: false, versions: false, propose: false });
    expect(session.unavailable).toEqual({
      requestDecision: ['atelier_comments_create'],
      attachArtifact: ['atelier_comments_create'],
      search: ['atelier_documents_list', 'atelier_documents_get'],
      propose: ['atelier_documents_create'],
      get: ['atelier_documents_get'],
    });
  });

  test('a token for another organization is a cross-scope reference', async () => {
    const client = start();
    const error = await failure(
      connectAtelier(client, { organizationId: 'c'.repeat(24), write: false })
    );
    expect(error.code).toBe('cross_scope_reference');
    expect(error.details).toMatchObject({ expected: 'c'.repeat(24), actual: ORG });
  });

  test('an impersonating token is refused', async () => {
    const client = start({ impersonating: true });
    const error = await failure(connectAtelier(client, { organizationId: ORG, write: false }));
    expect(error.code).toBe('policy_denied');
  });

  test('the organization is required', async () => {
    const client = start();
    const error = await failure(connectAtelier(client, { organizationId: '', write: false }));
    expect(error.code).toBe('validation_failed');
    expect(fake?.calls).toEqual([]);
  });

  test('registration is reported as unsupported, not attempted', () => {
    let error: unknown;
    try {
      registerAtelierAgent();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).code).toBe('missing_capability');
    expect((error as FactoryError).details).toMatchObject({
      capability: 'registration',
      mode: 'exclusive-owner',
    });
  });
});

describe('renewAtelierSession', () => {
  test('a fresh session is kept without a call; a stale one is re-verified', async () => {
    const client = start();
    let now = new Date('2026-12-31T10:00:00Z');
    const session = await connectAtelier(client, {
      organizationId: ORG,
      write: true,
      now: () => now,
    });
    expect(await renewAtelierSession(client, session, { maxAgeMs: 60_000, now: () => now })).toBe(
      session
    );
    expect(fake?.calls).toHaveLength(1);
    now = new Date('2026-12-31T10:05:00Z');
    const renewed = await renewAtelierSession(client, session, {
      maxAgeMs: 60_000,
      now: () => now,
    });
    expect(renewed.verifiedAt).toBe('2026-12-31T10:05:00.000Z');
    expect(fake?.calls).toHaveLength(2);
  });

  test('a token now belonging to another user is refused', async () => {
    const client = start();
    const session = await connectAtelier(client, {
      organizationId: ORG,
      write: true,
      now: () => new Date('2026-12-31T10:00:00Z'),
    });
    fake?.setIdentity({ userId: 'd'.repeat(24) });
    const error = await failure(
      renewAtelierSession(client, session, {
        maxAgeMs: 1,
        now: () => new Date('2026-12-31T11:00:00Z'),
      })
    );
    expect(error.code).toBe('policy_denied');
  });

  test('a revoked token is forbidden with manual renewal, and the token is never echoed', async () => {
    const client = start();
    const session = await connectAtelier(client, {
      organizationId: ORG,
      write: true,
      now: () => new Date('2026-12-31T10:00:00Z'),
    });
    fake?.setToken('atp_rotated');
    const error = await failure(
      renewAtelierSession(client, session, {
        maxAgeMs: 1,
        now: () => new Date('2026-12-31T11:00:00Z'),
      })
    );
    expect(error.code).toBe('forbidden');
    expect(error.retryable).toBe(false);
    expect(error.details).toMatchObject({ reason: 'invalid_token', renewal: 'manual' });
    noSecret(error);
  });
});

describe('AtelierMcpClient', () => {
  test('refused and unmapped tools never leave the process', async () => {
    const client = start();
    const refused = await failure(client.callTool('atelier_tasks_delete', { id: ORG }));
    expect(refused.code).toBe('policy_denied');
    expect(refused.details).toMatchObject({ reason: 'destructive' });
    const unmapped = await failure(client.callTool('atelier_projects_get', { id: ORG }));
    expect(unmapped.code).toBe('policy_denied');
    expect(fake?.calls).toEqual([]);
  });

  test('every call carries the bearer token and a JSON-RPC tools/call body', async () => {
    const client = start();
    await client.callTool('atelier_capabilities_get');
    expect(fake?.calls[0]).toEqual({
      name: 'atelier_capabilities_get',
      args: {},
      authorization: `Bearer ${TOKEN}`,
    });
  });

  test('a rate limit is retryable with the server delay', async () => {
    const client = start();
    fake?.rateLimit(1, 7);
    const error = await failure(client.callTool('atelier_capabilities_get'));
    expect(error.code).toBe('retryable');
    expect(error.retryable).toBe(true);
    expect(error.details).toMatchObject({ retryAfterMs: 7000 });
    await client.callTool('atelier_capabilities_get');
  });

  test('Atelier tool errors map to OWF codes and keep the Atelier code', async () => {
    const client = start({
      handlers: {
        atelier_tasks_update: () => {
          throw new FakeAtelierToolError('CONFLICT', `stale for ${TOKEN}`);
        },
      },
    });
    const conflict = await failure(
      client.callTool('atelier_tasks_update', {
        id: ORG,
        expectedUpdatedAt: '2026-01-01T00:00:00Z',
        patch: {},
      })
    );
    expect(conflict.code).toBe('version_conflict');
    expect(conflict.details).toMatchObject({
      atelierCode: 'CONFLICT',
      tool: 'atelier_tasks_update',
    });
    noSecret(conflict);

    const invalid = await failure(client.callTool('atelier_tasks_update', { id: ORG }));
    expect(invalid.code).toBe('validation_failed');
    expect(invalid.details).toMatchObject({ atelierCode: 'VALIDATION_ERROR' });
  });

  test('a tool the role cannot reach is forbidden, and a missing scope too', async () => {
    const client = start({ tools: ['atelier_capabilities_get'] });
    const error = await failure(client.callTool('atelier_tasks_get', { id: ORG }));
    expect(error.code).toBe('forbidden');
    expect(error.details).toMatchObject({
      atelierCode: 'FORBIDDEN',
      requestId: expect.any(String),
    });
    await fake?.stop();
    const readOnly = start({
      identity: {
        userId: USER,
        organizationId: ORG,
        roleSlug: 'viewer',
        clientId: 'owf',
        scopes: ['mcp:read'],
      },
    });
    const scope = await failure(
      readOnly.callTool('atelier_tasks_update', {
        id: ORG,
        expectedUpdatedAt: '2026-01-01T00:00:00Z',
        patch: {},
      })
    );
    expect(scope.code).toBe('forbidden');
    expect(scope.details).toMatchObject({ atelierCode: 'INSUFFICIENT_SCOPE' });
  });

  test('an unreachable endpoint is source_unavailable and retryable', async () => {
    const client = start();
    const url = fake?.url as string;
    await fake?.stop();
    fake = undefined;
    const offline = new AtelierMcpClient({ endpoint: url, token: TOKEN, timeoutMs: 2000 });
    const error = await failure(offline.callTool('atelier_capabilities_get'));
    expect(error.code).toBe('source_unavailable');
    expect(error.retryable).toBe(true);
    noSecret(error);
    expect(client).toBeDefined();
  });

  test('a bad endpoint or empty token is rejected at construction', () => {
    expect(() => new AtelierMcpClient({ endpoint: 'not a url', token: TOKEN })).toThrow(
      'not a URL'
    );
    expect(() => new AtelierMcpClient({ endpoint: 'ftp://x/mcp', token: TOKEN })).toThrow(
      'http(s)'
    );
    expect(() => new AtelierMcpClient({ endpoint: 'http://x/mcp', token: '' })).toThrow('empty');
  });
});
