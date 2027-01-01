import { FactoryError } from '@archon/factory-contracts';
import { ATELIER_LIVE_VERIFICATION } from './atelier-capabilities';
import { connectAtelier } from './atelier-identity';
import { AtelierMcpClient } from './atelier-mcp';
import contract from './test/fixtures/atelier-mcp-contract.json';

/**
 * A read-only check against a real Atelier (P05-06). It needs an endpoint, a
 * token and the organization the token is bound to, which an Atelier
 * administrator issues; nothing here mints or stores credentials.
 *
 * Read-only by construction:
 * - the session is opened with `write: false`;
 * - every request passes a transport guard that refuses, before anything is
 *   sent, any JSON-RPC method but `tools/call` and any tool whose risk in the
 *   contract fixture is not `read`.
 *
 * The report carries ids, counts and field names, never titles, descriptions,
 * names, emails or the token. Live mutation stays `pending`: this check never
 * writes, and no write is verified against a real Atelier until an owner
 * authorizes it.
 */

const READ_TOOLS = new Set(contract.tools.filter(t => t.risk === 'read').map(t => t.name));

/** Fields OWF reads from a task listing; a missing one is a contract break. */
const REQUIRED_TASK_FIELDS = ['_id', 'projectId', 'title', 'status', 'updatedAt'] as const;
/** The listing projection the fixture was taken from; anything else is noted as drift. */
const KNOWN_TASK_FIELDS = new Set([
  '_id',
  'projectId',
  'title',
  'description',
  'assigneeId',
  'dueDate',
  'priority',
  'status',
  'order',
  'orgId',
  'createdAt',
  'updatedAt',
]);

export interface AtelierLiveCheckOptions {
  endpoint: string;
  token: string;
  organizationId: string;
  /** The Atelier project whose tasks are sampled; defaults to the first listed. */
  projectId?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface AtelierLiveCheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface AtelierLiveCheckReport {
  status: 'pass' | 'fail';
  identity?: { userId: string; organizationId: string; roleSlug: string; scopes: string[] };
  checks: AtelierLiveCheckResult[];
  /** Tool names the token can call that the fixture does not know. */
  unknownTools: string[];
  liveMutation: typeof ATELIER_LIVE_VERIFICATION;
}

/** A fetch that only lets read-risk `tools/call` requests through. */
export function readOnlyAtelierFetch(inner: typeof fetch = fetch): typeof fetch {
  const guarded = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    let body: { method?: unknown; params?: { name?: unknown } } = {};
    try {
      body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
    } catch {
      body = {};
    }
    const name = typeof body.params?.name === 'string' ? body.params.name : '';
    if (body.method !== 'tools/call' || !READ_TOOLS.has(name)) {
      throw new FactoryError(
        'policy_denied',
        `the read-only check never sends ${String(body.method)} ${name}`.trim(),
        false,
        { tool: name }
      );
    }
    return inner(input, init);
  };
  return guarded as typeof fetch;
}

export async function atelierLiveCheck(
  options: AtelierLiveCheckOptions
): Promise<AtelierLiveCheckReport> {
  const checks: AtelierLiveCheckResult[] = [];
  const report = (extra: Partial<AtelierLiveCheckReport> = {}): AtelierLiveCheckReport => ({
    status: checks.every(c => c.ok) ? 'pass' : 'fail',
    checks,
    unknownTools: [],
    liveMutation: ATELIER_LIVE_VERIFICATION,
    ...extra,
  });
  const client = new AtelierMcpClient({
    endpoint: options.endpoint,
    token: options.token,
    fetch: readOnlyAtelierFetch(options.fetch),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  });
  const step = async <T>(name: string, run: () => Promise<[T, string]>): Promise<T | undefined> => {
    try {
      const [value, detail] = await run();
      checks.push({ name, ok: true, detail });
      return value;
    } catch (error) {
      const message =
        error instanceof FactoryError ? `${error.code}: ${error.message}` : String(error);
      checks.push({ name, ok: false, detail: message.split(options.token).join('[redacted]') });
      return undefined;
    }
  };

  const session = await step('identity', async () => {
    const s = await connectAtelier(client, {
      organizationId: options.organizationId,
      write: false,
    });
    return [s, `role ${s.identity.roleSlug}, scopes ${s.identity.scopes.join(' ')}`];
  });
  if (!session) return report();
  const identity = {
    userId: session.identity.userId,
    organizationId: session.identity.organizationId,
    roleSlug: session.identity.roleSlug,
    scopes: session.identity.scopes,
  };
  const known = new Set(contract.tools.map(t => t.name));
  const unknownTools = session.tools.filter(t => !known.has(t)).sort();

  const projectId = await step('projects_list', async () => {
    const page = (await client.callTool('atelier_projects_list', { limit: 5 })) as {
      items?: { _id?: unknown; taskStatuses?: unknown }[];
    };
    const items = page.items ?? [];
    if (!Array.isArray(page.items)) throw new Error('no items array');
    const withStatuses = items.filter(i => Array.isArray(i.taskStatuses)).length;
    const chosen = options.projectId ?? (typeof items[0]?._id === 'string' ? items[0]._id : '');
    return [
      chosen,
      `${items.length} project(s) on the first page, ${withStatuses} with taskStatuses`,
    ];
  });

  if (projectId) {
    await step('tasks_list', async () => {
      const page = (await client.callTool('atelier_tasks_list', { projectId, limit: 5 })) as {
        items?: Record<string, unknown>[];
      };
      if (!Array.isArray(page.items)) throw new Error('no items array');
      const fields = new Set(page.items.flatMap(i => Object.keys(i)));
      const missing = page.items.length
        ? REQUIRED_TASK_FIELDS.filter(f => page.items?.some(i => !(f in i)))
        : [];
      if (missing.length) throw new Error(`task fields missing: ${missing.join(', ')}`);
      const drift = [...fields].filter(f => !KNOWN_TASK_FIELDS.has(f)).sort();
      return [
        undefined,
        `${page.items.length} task(s) sampled${drift.length ? `; fields not in the fixture: ${drift.join(', ')}` : ''}`,
      ];
    });
  } else {
    checks.push({ name: 'tasks_list', ok: true, detail: 'skipped: no project is visible' });
  }

  for (const [tool, args] of [
    ['atelier_documents_list', { limit: 1 }],
    ['atelier_notifications_list', { limit: 1 }],
  ] as const) {
    if (!session.tools.includes(tool)) {
      checks.push({ name: tool, ok: true, detail: 'skipped: not callable with this token' });
      continue;
    }
    await step(tool, async () => {
      const result = (await client.callTool(tool, args)) as Record<string, unknown>;
      return [undefined, `answers with ${Object.keys(result).sort().join(', ')}`];
    });
  }
  return report({ identity, unknownTools });
}
