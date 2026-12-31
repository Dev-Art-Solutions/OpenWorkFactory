import { describe, expect, test } from 'bun:test';
import {
  FACTORY_ERROR_CODES,
  KNOWLEDGE_CAPABILITIES,
  KNOWLEDGE_METHOD_CAPABILITY,
  TASK_SOURCE_CAPABILITIES,
  TASK_SOURCE_METHOD_CAPABILITY,
  taskSourceCapabilitiesSchema,
} from '@archon/factory-contracts';
import {
  ATELIER_ALLOWED_RISKS,
  ATELIER_ALLOWED_SCOPES,
  ATELIER_CORE_METHODS,
  ATELIER_ERROR_CODES,
  ATELIER_FORBIDDEN_SCOPES,
  ATELIER_IDEMPOTENCY_KEY,
  ATELIER_ID_PATTERN,
  ATELIER_KNOWLEDGE_CAPABILITIES,
  ATELIER_KNOWLEDGE_MAP,
  ATELIER_LIVE_VERIFICATION,
  ATELIER_OTHER_OPERATIONS,
  ATELIER_PRIORITY,
  ATELIER_REFUSED_TOOLS,
  ATELIER_TASK_SOURCE_CAPABILITIES,
  ATELIER_TASK_SOURCE_MAP,
  ATELIER_WRITE_METHODS,
  type AtelierOperation,
  atelierMappedTools,
} from './atelier-capabilities';
import contract from './test/fixtures/atelier-mcp-contract.json';

interface FixtureTool {
  name: string;
  risk: string;
  permission: string | null;
  oauthScopes: string[];
  superAdminOnly: boolean;
  inputSchema: { properties?: Record<string, Record<string, unknown>>; required?: string[] };
}
const tools = new Map((contract.tools as unknown as FixtureTool[]).map(t => [t.name, t]));
function tool(name: string): FixtureTool {
  const found = tools.get(name);
  if (!found) throw new Error(`${name} is not in the Atelier fixture`);
  return found;
}

describe('Atelier contract fixture', () => {
  test('records where it came from and that no live check ran', () => {
    expect(contract.provenance.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(contract.provenance.toolsInFixture).toBe(contract.tools.length);
    expect(contract.provenance.toolsInRegistry).toBeGreaterThan(contract.tools.length);
    expect(contract.provenance.liveVerification).toBe('pending');
    expect(ATELIER_LIVE_VERIFICATION).toBe('pending');
  });

  test('tool names are unique and every tool declares risk and scopes', () => {
    expect(tools.size).toBe(contract.tools.length);
    for (const t of tools.values()) {
      expect(t.name).toMatch(/^atelier_[a-z_]+$/);
      expect(['read', 'write', 'destructive', 'secret', 'spend']).toContain(t.risk);
      expect(t.oauthScopes.length).toBeGreaterThan(0);
    }
  });

  test('every Atelier error code has an OWF code', () => {
    expect(Object.keys(ATELIER_ERROR_CODES).sort()).toEqual([...contract.errorCodes].sort());
    for (const code of Object.values(ATELIER_ERROR_CODES)) {
      expect(FACTORY_ERROR_CODES).toContain(code);
    }
  });
});

describe('Atelier capability map', () => {
  const operations: [string, AtelierOperation][] = [
    ...Object.entries(ATELIER_TASK_SOURCE_MAP),
    ...Object.entries(ATELIER_KNOWLEDGE_MAP),
    ...Object.entries(ATELIER_OTHER_OPERATIONS),
  ];

  test('every mapped tool exists in the fixture', () => {
    for (const name of atelierMappedTools()) tool(name);
  });

  test('no mapping needs a scope outside mcp:read and mcp:write', () => {
    for (const name of atelierMappedTools()) {
      for (const scope of tool(name).oauthScopes) {
        expect(ATELIER_ALLOWED_SCOPES as readonly string[]).toContain(scope);
        expect(ATELIER_FORBIDDEN_SCOPES as readonly string[]).not.toContain(scope);
      }
    }
  });

  test('no mapping calls a destructive, secret, spend or super-admin tool', () => {
    for (const name of atelierMappedTools()) {
      expect(ATELIER_ALLOWED_RISKS as readonly string[]).toContain(tool(name).risk);
      expect(tool(name).superAdminOnly).toBe(false);
    }
  });

  test('refused tools are in the fixture and never mapped', () => {
    const mapped = new Set(atelierMappedTools());
    for (const name of Object.keys(ATELIER_REFUSED_TOOLS)) {
      tool(name);
      expect(mapped.has(name)).toBe(false);
    }
    // every fixture tool OWF may not call is listed as refused, with its reason
    for (const t of tools.values()) {
      const risky =
        !(ATELIER_ALLOWED_RISKS as readonly string[]).includes(t.risk) ||
        t.oauthScopes.some(s => (ATELIER_FORBIDDEN_SCOPES as readonly string[]).includes(s));
      if (risky) expect(Object.keys(ATELIER_REFUSED_TOOLS)).toContain(t.name);
    }
  });

  test('unsupported operations call nothing; the rest call at least one tool', () => {
    for (const [name, op] of operations) {
      expect(op.notes.length, name).toBeGreaterThan(20);
      expect(op.card, name).toMatch(/^P05-0[1-6][ab]?$/);
      if (op.support === 'unsupported') expect(op.tools, name).toEqual([]);
      else expect(op.tools.length, name).toBeGreaterThan(0);
    }
  });

  test('the RBAC permissions the token owner needs are exactly these', () => {
    const permissions = new Set(
      atelierMappedTools()
        .map(name => tool(name).permission)
        .filter((p): p is string => p !== null)
    );
    expect([...permissions].sort()).toEqual([
      'dashboard:view',
      'documents:create',
      'documents:view',
      'projects:edit',
      'projects:view',
      'tasks:edit',
      'tasks:view',
    ]);
  });
});

describe('Atelier capability flags follow the map', () => {
  test('write methods are exactly those that call a write tool; core methods only read', () => {
    const maps = { ...ATELIER_TASK_SOURCE_MAP, ...ATELIER_KNOWLEDGE_MAP };
    for (const [method, op] of Object.entries(maps)) {
      if (op.support === 'unsupported') continue; // calls nothing
      const writes = op.tools.some(name => tool(name).risk === 'write');
      expect(writes, method).toBe((ATELIER_WRITE_METHODS as readonly string[]).includes(method));
    }
    for (const method of ATELIER_CORE_METHODS) {
      expect(ATELIER_TASK_SOURCE_MAP[method].support).not.toBe('unsupported');
    }
  });

  test('task source flags are a complete set and agree with each method', () => {
    expect(taskSourceCapabilitiesSchema.safeParse(ATELIER_TASK_SOURCE_CAPABILITIES).success).toBe(
      true
    );
    expect(Object.keys(ATELIER_TASK_SOURCE_CAPABILITIES).sort()).toEqual(
      [...TASK_SOURCE_CAPABILITIES].sort()
    );
    for (const [method, capability] of Object.entries(TASK_SOURCE_METHOD_CAPABILITY)) {
      const op = ATELIER_TASK_SOURCE_MAP[method as keyof typeof ATELIER_TASK_SOURCE_MAP];
      const on = ATELIER_TASK_SOURCE_CAPABILITIES[capability];
      if (op.support === 'unsupported') expect(on, method).toBe(false);
    }
    // a claim needs a native lease; an emulated one is not advertised as atomic
    expect(ATELIER_TASK_SOURCE_MAP.claimTask.support).not.toBe('supported');
    expect(ATELIER_TASK_SOURCE_CAPABILITIES.atomicClaim).toBe(false);
    expect(ATELIER_OTHER_OPERATIONS.events.support).toBe('unsupported');
    expect(ATELIER_TASK_SOURCE_CAPABILITIES.events).toBe(false);
  });

  test('knowledge flags agree with each method', () => {
    expect(Object.keys(ATELIER_KNOWLEDGE_CAPABILITIES).sort()).toEqual(
      [...KNOWLEDGE_CAPABILITIES].sort()
    );
    for (const [method, capability] of Object.entries(KNOWLEDGE_METHOD_CAPABILITY)) {
      const op: AtelierOperation =
        ATELIER_KNOWLEDGE_MAP[method as keyof typeof ATELIER_KNOWLEDGE_MAP];
      expect(ATELIER_KNOWLEDGE_CAPABILITIES[capability], method).toBe(op.support !== 'unsupported');
    }
    expect(ATELIER_KNOWLEDGE_CAPABILITIES.versions).toBe(
      (ATELIER_KNOWLEDGE_MAP.get.tools as readonly string[]).includes(
        'atelier_document_versions_list'
      )
    );
  });
});

describe('Atelier field contracts the adapter relies on', () => {
  test('task updates are compare-and-set on expectedUpdatedAt', () => {
    expect(tool('atelier_tasks_update').inputSchema.required).toEqual([
      'id',
      'expectedUpdatedAt',
      'patch',
    ]);
  });

  test('creates require an idempotency key of the recorded length', () => {
    for (const name of [
      'atelier_tasks_create',
      'atelier_comments_create',
      'atelier_attachments_link',
      'atelier_documents_create',
    ]) {
      const schema = tool(name).inputSchema;
      expect(schema.required, name).toContain('idempotencyKey');
      expect(schema.properties?.idempotencyKey).toMatchObject({
        minLength: ATELIER_IDEMPOTENCY_KEY.min,
        maxLength: ATELIER_IDEMPOTENCY_KEY.max,
      });
    }
  });

  test('ids are 24-hex and priorities map onto the Atelier enum', () => {
    const create = tool('atelier_tasks_create').inputSchema.properties ?? {};
    expect(create.projectId?.pattern).toBe(ATELIER_ID_PATTERN.source);
    expect([...Object.values(ATELIER_PRIORITY)].sort() as string[]).toEqual(
      [...(create.priority?.enum as string[])].sort()
    );
  });

  test('task listing has no project filter and documents have no search', () => {
    expect(Object.keys(tool('atelier_tasks_list').inputSchema.properties ?? {})).not.toContain(
      'projectId'
    );
    expect(Object.keys(tool('atelier_documents_list').inputSchema.properties ?? {})).toEqual([
      'limit',
      'cursor',
    ]);
    expect(tool('atelier_tasks_create').inputSchema.properties).not.toHaveProperty('parentId');
  });
});
