import {
  FactoryError,
  KNOWLEDGE_METHOD_CAPABILITY,
  type KnowledgeCapabilities,
  TASK_SOURCE_METHOD_CAPABILITY,
  type TaskSourceCapabilities,
} from '@archon/factory-contracts';
import { z } from 'zod';
import {
  ATELIER_ALLOWED_SCOPES,
  ATELIER_CORE_METHODS,
  ATELIER_FORBIDDEN_SCOPES,
  ATELIER_KNOWLEDGE_CAPABILITIES,
  ATELIER_KNOWLEDGE_MAP,
  ATELIER_OTHER_OPERATIONS,
  ATELIER_SOURCE,
  ATELIER_TASK_SOURCE_CAPABILITIES,
  ATELIER_TASK_SOURCE_MAP,
  ATELIER_WRITE_METHODS,
} from './atelier-capabilities';
import type { AtelierMcpClient } from './atelier-mcp';

/**
 * Atelier identity and the exclusive-owner mode (P05-02).
 *
 * Atelier has no agent or integration registration API, so OWF does not
 * register. An administrator gives OWF a token for a dedicated Atelier user,
 * bound to one organization; OWF verifies who that token is, what it may do and
 * that it is the organization configured for this workspace, and reports only
 * the capabilities the token really has. OWF never mints, refreshes or revokes
 * Atelier tokens: renewal is an administrator issuing a new one.
 */

export interface AtelierConnectOptions {
  /** The Atelier organization this OWF workspace is bound to. Required: tenant isolation. */
  organizationId: string;
  /** Whether OWF writes back. `false` connects read-only and needs only `mcp:read`. */
  write: boolean;
  now?: () => Date;
}

export interface AtelierIdentity {
  userId: string;
  organizationId: string;
  roleSlug: string;
  clientId: string;
  scopes: string[];
}

export interface AtelierSession {
  source: typeof ATELIER_SOURCE;
  mode: 'exclusive-owner';
  registration: 'unsupported';
  write: boolean;
  identity: AtelierIdentity;
  /** Tools the token may call, as Atelier reported them. */
  tools: string[];
  taskSource: TaskSourceCapabilities;
  knowledge: KnowledgeCapabilities;
  /** Method → the tools it needs that the token lacks, for every method turned off that way. */
  unavailable: Record<string, string[]>;
  verifiedAt: string;
}

// Only the fields OWF keeps; the user's name and email are deliberately not read.
const capabilitiesSchema = z.object({
  user: z.object({ id: z.string().min(1) }),
  organization: z.object({ id: z.string().min(1) }),
  role: z.object({ slug: z.string() }),
  oauth: z.object({ clientId: z.string(), scopes: z.array(z.string()) }),
  tools: z.array(z.string()),
  _atelierExecutionContext: z.object({ impersonating: z.boolean() }).partial().optional(),
});

export async function connectAtelier(
  client: AtelierMcpClient,
  options: AtelierConnectOptions
): Promise<AtelierSession> {
  if (!options.organizationId) {
    throw new FactoryError(
      'validation_failed',
      'an Atelier connection needs the organization it is bound to',
      false
    );
  }
  const raw = await client.callTool('atelier_capabilities_get');
  const parsed = capabilitiesSchema.safeParse(raw);
  if (!parsed.success) {
    throw new FactoryError(
      'source_unavailable',
      'Atelier capabilities response has an unexpected shape',
      false,
      { issues: parsed.error.issues.map(i => i.path.join('.')) }
    );
  }
  const caps = parsed.data;

  if (caps._atelierExecutionContext?.impersonating) {
    throw new FactoryError(
      'policy_denied',
      'the Atelier token is impersonating another organization; OWF acts only as itself',
      false,
      { source: ATELIER_SOURCE }
    );
  }
  if (caps.organization.id !== options.organizationId) {
    throw new FactoryError(
      'cross_scope_reference',
      'the Atelier token belongs to a different organization than this workspace',
      false,
      { source: ATELIER_SOURCE, expected: options.organizationId, actual: caps.organization.id }
    );
  }

  const scopes = caps.oauth.scopes;
  const excessScopes = scopes.filter(s =>
    (ATELIER_FORBIDDEN_SCOPES as readonly string[]).includes(s)
  );
  if (excessScopes.length > 0) {
    throw new FactoryError(
      'policy_denied',
      'the Atelier token has more access than OWF may hold; issue one with mcp:read and mcp:write only',
      false,
      { source: ATELIER_SOURCE, excessScopes }
    );
  }
  const neededScopes: string[] = options.write ? [...ATELIER_ALLOWED_SCOPES] : ['mcp:read'];
  const missingScopes = neededScopes.filter(s => !scopes.includes(s));
  if (missingScopes.length > 0) {
    throw new FactoryError('forbidden', 'the Atelier token lacks a scope OWF needs', false, {
      source: ATELIER_SOURCE,
      missingScopes,
    });
  }

  const granted = new Set(caps.tools);
  const missing = (tools: readonly string[]) => tools.filter(t => !granted.has(t));
  const unavailable: Record<string, string[]> = {};

  for (const method of ATELIER_CORE_METHODS) {
    const lacking = missing(ATELIER_TASK_SOURCE_MAP[method].tools);
    if (lacking.length > 0) {
      throw new FactoryError(
        'missing_capability',
        `the Atelier token cannot ${method}: it lacks ${lacking.join(', ')}`,
        false,
        { source: ATELIER_SOURCE, capability: method, tools: lacking }
      );
    }
  }
  const identityTools = missing(ATELIER_OTHER_OPERATIONS.identity.tools);
  if (identityTools.length > 0) unavailable.identity = identityTools;

  const writes = ATELIER_WRITE_METHODS as readonly string[];
  const taskSource: TaskSourceCapabilities = { ...ATELIER_TASK_SOURCE_CAPABILITIES };
  for (const [method, capability] of Object.entries(TASK_SOURCE_METHOD_CAPABILITY)) {
    if (!taskSource[capability]) continue;
    if (!options.write && writes.includes(method)) {
      taskSource[capability] = false;
      continue;
    }
    const lacking = missing(
      ATELIER_TASK_SOURCE_MAP[method as keyof typeof ATELIER_TASK_SOURCE_MAP].tools
    );
    if (lacking.length > 0) {
      taskSource[capability] = false;
      unavailable[method] = lacking;
    }
  }

  const knowledge: KnowledgeCapabilities = { ...ATELIER_KNOWLEDGE_CAPABILITIES };
  for (const [method, capability] of Object.entries(KNOWLEDGE_METHOD_CAPABILITY)) {
    if (!knowledge[capability]) continue;
    if (!options.write && writes.includes(method)) {
      knowledge[capability] = false;
      continue;
    }
    const lacking = missing(
      ATELIER_KNOWLEDGE_MAP[method as keyof typeof ATELIER_KNOWLEDGE_MAP].tools
    );
    if (lacking.length > 0) {
      knowledge[capability] = false;
      unavailable[method] = lacking;
    }
  }
  const versionTools = missing(ATELIER_KNOWLEDGE_MAP.get.tools);
  if (versionTools.length > 0) {
    knowledge.versions = false;
    unavailable.get = versionTools;
  }

  return {
    source: ATELIER_SOURCE,
    mode: 'exclusive-owner',
    registration: 'unsupported',
    write: options.write,
    identity: {
      userId: caps.user.id,
      organizationId: caps.organization.id,
      roleSlug: caps.role.slug,
      clientId: caps.oauth.clientId,
      scopes: [...scopes].sort(),
    },
    tools: [...caps.tools].sort(),
    taskSource,
    knowledge,
    unavailable,
    verifiedAt: (options.now ?? (() => new Date()))().toISOString(),
  };
}

/** Atelier cannot register an agent: the explicit refusal OWF reports instead. */
export function registerAtelierAgent(): never {
  throw new FactoryError(
    'missing_capability',
    'Atelier has no agent registration API; OWF runs in exclusive-owner mode with an administrator-issued token',
    false,
    { source: ATELIER_SOURCE, capability: 'registration', mode: 'exclusive-owner' }
  );
}

/**
 * Re-verifies a session older than `maxAgeMs`. The token must still be the same
 * user in the same organization: a token swapped for another identity is refused,
 * not adopted. A rejected token surfaces as the client's `forbidden` with
 * `renewal: 'manual'`.
 */
export async function renewAtelierSession(
  client: AtelierMcpClient,
  session: AtelierSession,
  options: { maxAgeMs: number; now?: () => Date }
): Promise<AtelierSession> {
  const now = options.now ?? (() => new Date());
  if (now().getTime() - Date.parse(session.verifiedAt) < options.maxAgeMs) return session;
  const fresh = await connectAtelier(client, {
    organizationId: session.identity.organizationId,
    write: session.write,
    now,
  });
  if (fresh.identity.userId !== session.identity.userId) {
    throw new FactoryError(
      'policy_denied',
      'the Atelier token now belongs to a different user; reconnect deliberately',
      false,
      { source: ATELIER_SOURCE, expected: session.identity.userId, actual: fresh.identity.userId }
    );
  }
  return fresh;
}
