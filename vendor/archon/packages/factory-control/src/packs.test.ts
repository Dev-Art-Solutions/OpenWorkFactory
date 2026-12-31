import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError } from '@archon/factory-contracts';
import { PACK_TEMPLATES, packRegistry } from './packs';
import { installRoleDefaults } from './role-defaults';
import { roleRegistry } from './roles';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

afterEach(cleanupFixtures);

const ALL = new Set(['web', 'delivery', 'notification']);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

async function setup(capabilities: ReadonlySet<string> = ALL) {
  const f = await factoryFixture('packs');
  await installRoleDefaults(roleRegistry(f.db, f.ws, { clock: f.clock }));
  const packs = packRegistry(f.db, f.ws, { capabilities, clock: f.clock });
  const count = async (table: string) =>
    Number(
      (
        await f.db.query<{ n: number }>(
          `SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = $1`,
          [f.ws]
        )
      ).rows[0]?.n
    );
  return { ...f, packs, count };
}

type Problem = Record<string, unknown> & { code: string };
async function problemsOf(
  promise: Promise<unknown>,
  code: Parameters<typeof failsWith>[1] = 'validation_failed'
): Promise<Problem[]> {
  const error: FactoryError = await failsWith(promise, code);
  return (error.details as { problems: Problem[] }).problems;
}

describe('custom packs', () => {
  test('starter templates import, re-import as a no-op, export as imported, and list', async () => {
    const s = await setup();
    for (const [name, template] of Object.entries(PACK_TEMPLATES)) {
      expect((await s.packs.check(template)).problems).toEqual([]);
      expect((await s.packs.import(template, 'local:owner')).created).toBe(true);
      expect((await s.packs.import(clone(template), 'local:owner')).created).toBe(false);
      expect(await s.packs.export(template.id)).toEqual(template);
      expect(name.length).toBeGreaterThan(0);
    }
    expect((await s.packs.list()).map(p => `${p.id}@${p.version}`)).toEqual([
      'content@1',
      'custom-summaries@1',
      'data@1',
      'research-report@1',
    ]);
    expect((await s.packs.workflow('summaries')).steps.map(st => st.id)).toEqual([
      'summarize',
      'approve',
    ]);
    expect((await roleRegistry(s.db, s.ws).resolve('summarizer')).role.domain).toBe('custom');
    // A second version of a pack is a new import; export takes the highest unless asked.
    const v2 = {
      ...clone(PACK_TEMPLATES.data),
      version: 2,
      description: 'Data, revised.',
    } as never;
    await s.packs.import(v2, 'local:owner');
    expect((await s.packs.export('data')).version).toBe(2);
    expect((await s.packs.export('data', 1)).description).toBe(PACK_TEMPLATES.data?.description);
    await failsWith(s.packs.export('nope'), 'not_found');
    // Stored content that no longer matches its hash is refused, never served.
    await s.db.query(
      `UPDATE owf_packs SET definition = replace(definition, 'Data, revised.', 'Data, edited.') WHERE workspace_id = $1 AND pack_id = 'data' AND version = 2`,
      [s.ws]
    );
    await failsWith(s.packs.export('data'), 'internal');
    await s.db.query(
      `UPDATE owf_workflow_definitions SET definition = replace(definition, 'Summarize, have', 'Summarise, have') WHERE workspace_id = $1`,
      [s.ws]
    );
    await failsWith(s.packs.workflow('summaries'), 'internal');
    await failsWith(s.packs.workflow('nope'), 'not_found');
  });

  test('scoped MCP tools: granted per role version, nothing else', async () => {
    const s = await setup();
    await s.packs.import(PACK_TEMPLATES.custom, 'local:owner');
    expect((await s.packs.mcpTools('summarizer', 1)).map(g => g.id)).toEqual(['mcp.docs.search']);
    expect((await s.packs.assertMcpToolAllowed('summarizer', 1, 'mcp.docs.search')).effect).toBe(
      'read'
    );
    await failsWith(
      s.packs.assertMcpToolAllowed('summarizer', 1, 'mcp.docs.delete'),
      'policy_denied'
    );
    await failsWith(s.packs.assertMcpToolAllowed('writer', 1, 'mcp.docs.search'), 'policy_denied');
    await failsWith(
      s.packs.assertMcpToolAllowed('summarizer', 2, 'mcp.docs.search'),
      'policy_denied'
    );
    // The latest pack version is what grants: a v2 without the grant withdraws it.
    const v2 = { ...clone(PACK_TEMPLATES.custom), version: 2, mcpTools: [] } as never;
    await s.packs.import(v2, 'local:owner');
    expect(await s.packs.mcpTools('summarizer', 1)).toEqual([]);
  });

  test('forbidden tools are refused before anything is published', async () => {
    const s = await setup();
    const before = await s.count('owf_role_definitions');

    // A workflow step using a tool its role may not use.
    const stepTool = clone(PACK_TEMPLATES.custom) as never as {
      workflows: { steps: { tools?: string[] }[] }[];
    };
    stepTool.workflows[0]?.steps[0]?.tools?.push('web.fetch');
    expect(await problemsOf(s.packs.import(stepTool, 'local:owner'))).toEqual([
      {
        code: 'workflow_invalid',
        workflow: 'summaries',
        version: 1,
        problems: [
          { code: 'tool_not_allowed', step: 'summarize', role: 'summarizer@1', tool: 'web.fetch' },
        ],
      },
    ]);
    // A write MCP tool for a read-only role; a grant to a role that does not exist; the same tool twice.
    const grants = clone(PACK_TEMPLATES.custom) as never as { mcpTools: unknown[] };
    grants.mcpTools.push(
      {
        id: 'mcp.docs.edit',
        server: 'docs',
        tool: 'edit',
        effect: 'write',
        grantedTo: [{ id: 'fact_checker', version: 1 }],
      },
      {
        id: 'mcp.docs.read',
        server: 'docs',
        tool: 'read',
        effect: 'read',
        grantedTo: [{ id: 'ghost', version: 1 }],
      },
      // A read tool for a read-only role is fine.
      {
        id: 'mcp.docs.lookup',
        server: 'docs',
        tool: 'lookup',
        effect: 'read',
        grantedTo: [{ id: 'fact_checker', version: 1 }],
      },
      {
        id: 'mcp.docs.search',
        server: 'docs',
        tool: 'search',
        effect: 'read',
        grantedTo: [{ id: 'writer', version: 1 }],
      }
    );
    expect(await problemsOf(s.packs.import(grants, 'local:owner'))).toEqual([
      {
        code: 'forbidden_tool',
        tool: 'mcp.docs.edit',
        role: 'fact_checker@1',
        reason: 'a read-only role cannot be granted a write tool',
      },
      { code: 'unknown_role', tool: 'mcp.docs.read', role: 'ghost@1' },
      { code: 'duplicate_tool', tool: 'mcp.docs.search' },
    ]);
    // Schema: an unknown built-in tool, a read-only role with a write tool, exec never grantable,
    // an id that does not match its server and tool.
    const role = () =>
      clone(PACK_TEMPLATES.custom) as never as {
        roles: Record<string, unknown>[];
        mcpTools: Record<string, unknown>[];
      };
    const unknownTool = role();
    (unknownTool.roles[0]?.allowedTools as string[]).push('web.publish');
    await failsWith(s.packs.import(unknownTool, 'local:owner'), 'validation_failed');
    const readOnlyWriter = role();
    Object.assign(readOnlyWriter.roles[0] as object, { readOnly: true });
    (readOnlyWriter.roles[0]?.allowedTools as string[]).push('fs.write');
    await failsWith(s.packs.import(readOnlyWriter, 'local:owner'), 'validation_failed');
    const exec = role();
    Object.assign(exec.mcpTools[0] as object, { effect: 'exec' });
    await failsWith(s.packs.import(exec, 'local:owner'), 'validation_failed');
    const misnamed = role();
    Object.assign(misnamed.mcpTools[0] as object, { id: 'mcp.docs.delete' });
    await expect(s.packs.import(misnamed, 'local:owner')).rejects.toThrow(
      /must be mcp.docs.search/
    );

    expect(await s.count('owf_role_definitions')).toBe(before);
    expect(await s.count('owf_packs')).toBe(0);
    expect(await s.count('owf_workflow_definitions')).toBe(0);
  });

  test('invalid graphs and missing capabilities are refused', async () => {
    const s = await setup(new Set(['delivery']));
    // The research pack needs web access this environment does not have.
    expect(
      await problemsOf(s.packs.import(PACK_TEMPLATES['research-report'], 'local:owner'))
    ).toEqual([
      {
        code: 'workflow_invalid',
        workflow: 'research-report',
        version: 1,
        problems: [{ code: 'missing_capability', capability: 'web' }],
      },
    ]);
    const graph = clone(PACK_TEMPLATES.custom) as never as {
      workflows: { steps: { id: string; outcomes: Record<string, string>; budget?: number }[] }[];
    };
    const steps = graph.workflows[0]?.steps ?? [];
    // An unknown target, a step nothing reaches, and a loop with no budget and no human.
    (steps[1] as { outcomes: Record<string, string> }).outcomes.changes = 'rewrite';
    steps.push({
      id: 'orphan',
      role: { id: 'summarizer', version: 1 },
      state: 'EXECUTING',
      outcomes: { again: 'orphan' },
    } as never);
    delete steps[0]?.budget;
    const problems = (await problemsOf(s.packs.import(graph, 'local:owner')))[0] as unknown as {
      problems: { code: string }[];
    };
    expect(problems.problems.map(p => p.code).sort()).toEqual([
      'unbounded_loop',
      'unknown_target',
      'unreachable_step',
    ]);
    expect(await s.count('owf_packs')).toBe(0);
  });

  test('versions are immutable; a pack is listed only once all of it is published', async () => {
    const s = await setup();
    await s.packs.import(PACK_TEMPLATES.custom, 'local:owner');
    // Same version, other content: the pack, its role and its workflow all conflict.
    const changed = clone(PACK_TEMPLATES.custom) as never as {
      description: string;
      roles: { description: string }[];
      workflows: { description: string }[];
    };
    changed.description = 'Changed.';
    (changed.roles[0] as { description: string }).description = 'Changed.';
    (changed.workflows[0] as { description: string }).description = 'Changed.';
    expect(await problemsOf(s.packs.import(changed, 'local:owner'), 'conflict')).toEqual([
      { code: 'version_conflict', kind: 'pack', id: 'custom-summaries', version: 1 },
      { code: 'version_conflict', kind: 'role', id: 'summarizer', version: 1 },
      { code: 'version_conflict', kind: 'workflow', id: 'summaries', version: 1 },
    ]);
    // A definition twice in one pack.
    const twice = clone(PACK_TEMPLATES.custom) as never as { id: string; roles: unknown[] };
    twice.id = 'twice';
    twice.roles.push(twice.roles[0]);
    expect((await problemsOf(s.packs.import(twice, 'local:owner'))).map(p => p.code)).toEqual([
      'duplicate_definition',
    ]);

    // A role naming a skill that is nowhere published: the registry refuses it after the
    // pack's policy went in, and the pack is not listed. Adding the skill completes it.
    const pack = {
      schemaVersion: 1,
      id: 'reviews',
      version: 1,
      description: 'A reviewer with its own skill.',
      policies: [
        {
          schemaVersion: 1,
          id: 'no-spend',
          version: 1,
          description: 'No spending.',
          deniedTools: [],
          deniedOperations: ['spend'],
        },
      ],
      roles: [
        {
          ...clone(PACK_TEMPLATES.custom?.roles[0]),
          id: 'reviewer2',
          skills: [{ id: 'careful-review', version: 1 }],
          policies: [{ id: 'no-spend', version: 1 }],
        },
      ],
    };
    await failsWith(s.packs.import(pack, 'local:owner'), 'validation_failed');
    expect((await s.packs.list()).map(p => p.id)).toEqual(['custom-summaries']);
    const skill = {
      schemaVersion: 1,
      id: 'careful-review',
      version: 1,
      description: 'Review carefully.',
      instructionsRef: 'pack:reviews/careful.md',
      requiredTools: ['knowledge.search'],
    };
    expect((await s.packs.import({ ...pack, skills: [skill] }, 'local:owner')).created).toBe(true);
    expect((await s.packs.list()).map(p => [p.id, p.importedBy])).toEqual([
      ['custom-summaries', 'local:owner'],
      ['reviews', 'local:owner'],
    ]);
  });
});
