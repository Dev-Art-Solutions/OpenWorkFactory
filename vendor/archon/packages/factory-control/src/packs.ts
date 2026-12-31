import { createHash } from 'node:crypto';
import {
  type FactoryPack,
  FactoryError,
  type GenericWorkflow,
  type McpToolGrant,
  type RoleDefinition,
  canonicalJson,
  factoryPackSchema,
  roleDefinitionSchema,
} from '@archon/factory-contracts';
import type { FactoryDb } from '@archon/factory-store';
import { CONTENT_WORKFLOW, DESIGN_WORKFLOW, DOCUMENTATION_WORKFLOW } from './content-workflow';
import { DATA_WORKFLOW } from './data-workflow';
import { RESEARCH_REPORT_WORKFLOW } from './research-report';
import { roleRegistry } from './roles';
import { type GenericWorkflowProblem, validateGenericWorkflow } from './workflow-definition';

/**
 * Custom packs: import, export and use of versioned roles, workflows and scoped MCP tools.
 *
 * `check` validates a whole pack against what the workspace already has before anything is
 * written. It refuses:
 *  - an invalid definition (schema): a role with an unknown tool, a read-only role with a
 *    write tool;
 *  - a definition that is already published under the same version with other content
 *    (versions are immutable: publish a new one);
 *  - a workflow its roles cannot run (a step using a tool its role may not, an invalid graph:
 *    unknown targets, unreachable steps, unbounded loops, missing capabilities, …);
 *  - an MCP grant to a role that does not exist, a `write` tool granted to a read-only role,
 *    or the same tool granted twice.
 * `import` then publishes policies, skills and roles through the role registry (which also
 * checks every role against the skills and policies it names), the workflows, and last the
 * pack itself: the pack is only listed once everything in it is published. Re-importing the
 * same pack is a no-op; a crash part-way is completed by importing again.
 */

export type PackProblem =
  | {
      code: 'version_conflict';
      kind: 'pack' | 'skill' | 'policy' | 'role' | 'workflow';
      id: string;
      version: number;
    }
  | {
      code: 'duplicate_definition';
      kind: 'skill' | 'policy' | 'role' | 'workflow';
      id: string;
      version: number;
    }
  | {
      code: 'workflow_invalid';
      workflow: string;
      version: number;
      problems: GenericWorkflowProblem[];
    }
  | { code: 'unknown_role'; tool: string; role: string }
  | { code: 'forbidden_tool'; tool: string; role: string; reason: string }
  | { code: 'duplicate_tool'; tool: string };

export interface PackSummary {
  id: string;
  version: number;
  contentHash: string;
  importedBy: string;
  importedAt: string;
}

const hashOf = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

export function parsePack(input: unknown): FactoryPack {
  const parsed = factoryPackSchema.safeParse(input);
  if (!parsed.success)
    throw new FactoryError(
      'validation_failed',
      `invalid pack: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    );
  return parsed.data;
}

export function packRegistry(
  db: FactoryDb,
  workspaceId: string,
  options: { capabilities: ReadonlySet<string>; clock?: () => Date }
) {
  const clock = options.clock ?? (() => new Date());
  const roles = roleRegistry(db, workspaceId, { clock: options.clock });

  const storedHash = async (
    kind: 'skill' | 'policy' | 'role' | 'workflow' | 'pack',
    id: string,
    version: number
  ) => {
    const [table, idColumn] =
      kind === 'workflow'
        ? ['owf_workflow_definitions', 'workflow_id']
        : kind === 'pack'
          ? ['owf_packs', 'pack_id']
          : ['owf_role_definitions', 'definition_id'];
    const kindClause = table === 'owf_role_definitions' ? ' AND kind = $4' : '';
    const params: unknown[] = [workspaceId, id, version];
    if (kindClause) params.push(kind);
    return (
      await db.query<{ content_hash: string }>(
        `SELECT content_hash FROM ${table} WHERE workspace_id = $1 AND ${idColumn} = $2 AND version = $3${kindClause}`,
        params
      )
    ).rows[0]?.content_hash;
  };

  const publishedRoles = async (): Promise<RoleDefinition[]> =>
    (
      await db.query<{ definition: string }>(
        "SELECT definition FROM owf_role_definitions WHERE workspace_id = $1 AND kind = 'role'",
        [workspaceId]
      )
    ).rows.map(r => roleDefinitionSchema.parse(JSON.parse(r.definition)));

  const latestPacks = async (): Promise<FactoryPack[]> => {
    const rows = (
      await db.query<{
        pack_id: string;
        version: number;
        definition: string;
        content_hash: string;
      }>(
        'SELECT pack_id, version, definition, content_hash FROM owf_packs WHERE workspace_id = $1 ORDER BY pack_id, version',
        [workspaceId]
      )
    ).rows;
    const latest = new Map<string, (typeof rows)[number]>();
    for (const row of rows) latest.set(row.pack_id, row);
    return [...latest.values()].map(row => verified(row));
  };

  const verified = (row: {
    pack_id: string;
    version: number;
    definition: string;
    content_hash: string;
  }) => {
    const pack = parsePack(JSON.parse(row.definition));
    if (hashOf(pack) !== row.content_hash)
      throw new FactoryError(
        'internal',
        `pack ${row.pack_id} v${row.version} was changed in storage`
      );
    return pack;
  };

  const check = async (input: unknown): Promise<{ pack: FactoryPack; problems: PackProblem[] }> => {
    const pack = parsePack(input);
    const problems: PackProblem[] = [];
    const packHash = await storedHash('pack', pack.id, pack.version);
    if (packHash !== undefined && packHash !== hashOf(pack))
      problems.push({ code: 'version_conflict', kind: 'pack', id: pack.id, version: pack.version });

    const definitions = [
      ...pack.skills.map(d => ['skill', d] as const),
      ...pack.policies.map(d => ['policy', d] as const),
      ...pack.roles.map(d => ['role', d] as const),
      ...pack.workflows.map(d => ['workflow', d] as const),
    ];
    const seen = new Set<string>();
    for (const [kind, d] of definitions) {
      const key = `${kind}:${d.id}@${d.version}`;
      if (seen.has(key))
        problems.push({ code: 'duplicate_definition', kind, id: d.id, version: d.version });
      seen.add(key);
      const stored = await storedHash(kind, d.id, d.version);
      if (stored !== undefined && stored !== hashOf(d))
        problems.push({ code: 'version_conflict', kind, id: d.id, version: d.version });
    }

    const known = new Map<string, RoleDefinition>();
    for (const r of [...(await publishedRoles()), ...pack.roles])
      known.set(`${r.id}@${r.version}`, r);
    for (const workflow of pack.workflows) {
      const found = validateGenericWorkflow(workflow, {
        roles: [...known.values()],
        capabilities: options.capabilities,
      });
      if (found.length > 0)
        problems.push({
          code: 'workflow_invalid',
          workflow: workflow.id,
          version: workflow.version,
          problems: found,
        });
    }

    const tools = new Set<string>();
    for (const grant of pack.mcpTools) {
      if (tools.has(grant.id)) problems.push({ code: 'duplicate_tool', tool: grant.id });
      tools.add(grant.id);
      for (const ref of grant.grantedTo) {
        const role = known.get(`${ref.id}@${ref.version}`);
        if (!role)
          problems.push({ code: 'unknown_role', tool: grant.id, role: `${ref.id}@${ref.version}` });
        else if (role.readOnly && grant.effect === 'write')
          problems.push({
            code: 'forbidden_tool',
            tool: grant.id,
            role: `${ref.id}@${ref.version}`,
            reason: 'a read-only role cannot be granted a write tool',
          });
      }
    }
    return { pack, problems };
  };

  return {
    check,

    async import(
      input: unknown,
      importedBy: string
    ): Promise<{ created: boolean; contentHash: string }> {
      const { pack, problems } = await check(input);
      if (problems.length > 0) {
        const conflict = problems.every(p => p.code === 'version_conflict');
        throw new FactoryError(
          conflict ? 'conflict' : 'validation_failed',
          `pack ${pack.id} v${pack.version} has ${problems.length} problem(s): ${problems.map(p => p.code).join(', ')}`,
          false,
          { problems }
        );
      }
      for (const p of pack.policies) await roles.publishPolicy(p);
      for (const s of pack.skills) await roles.publishSkill(s);
      for (const r of pack.roles) await roles.publishRole(r);
      const now = clock().toISOString();
      for (const w of pack.workflows) {
        if ((await storedHash('workflow', w.id, w.version)) !== undefined) continue;
        await db.query(
          `INSERT INTO owf_workflow_definitions (workspace_id, workflow_id, version, content_hash, definition, pack_id, pack_version, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [workspaceId, w.id, w.version, hashOf(w), canonicalJson(w), pack.id, pack.version, now]
        );
      }
      const contentHash = hashOf(pack);
      if ((await storedHash('pack', pack.id, pack.version)) !== undefined)
        return { created: false, contentHash };
      await db.query(
        `INSERT INTO owf_packs (workspace_id, pack_id, version, content_hash, definition, imported_by, imported_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [workspaceId, pack.id, pack.version, contentHash, canonicalJson(pack), importedBy, now]
      );
      return { created: true, contentHash };
    },

    /** The pack as imported (its highest version when none is named), checked against its hash. */
    async export(packId: string, version?: number): Promise<FactoryPack> {
      const row = (
        await db.query<{
          pack_id: string;
          version: number;
          definition: string;
          content_hash: string;
        }>(
          `SELECT pack_id, version, definition, content_hash FROM owf_packs WHERE workspace_id = $1 AND pack_id = $2
             ${version === undefined ? '' : 'AND version = $3'} ORDER BY version DESC LIMIT 1`,
          version === undefined ? [workspaceId, packId] : [workspaceId, packId, version]
        )
      ).rows[0];
      if (!row)
        throw new FactoryError(
          'not_found',
          `pack ${packId}${version ? ` v${version}` : ''} is not imported`
        );
      return verified(row);
    },

    async list(): Promise<PackSummary[]> {
      const rows = await db.query<{
        pack_id: string;
        version: number;
        content_hash: string;
        imported_by: string;
        imported_at: string;
      }>(
        'SELECT pack_id, version, content_hash, imported_by, imported_at FROM owf_packs WHERE workspace_id = $1 ORDER BY pack_id, version',
        [workspaceId]
      );
      return rows.rows.map(r => ({
        id: r.pack_id,
        version: Number(r.version),
        contentHash: r.content_hash,
        importedBy: r.imported_by,
        importedAt: r.imported_at,
      }));
    },

    /** A published workflow (its highest version when none is named). */
    async workflow(workflowId: string, version?: number): Promise<GenericWorkflow> {
      const row = (
        await db.query<{ definition: string; content_hash: string; version: number }>(
          `SELECT definition, content_hash, version FROM owf_workflow_definitions WHERE workspace_id = $1 AND workflow_id = $2
             ${version === undefined ? '' : 'AND version = $3'} ORDER BY version DESC LIMIT 1`,
          version === undefined ? [workspaceId, workflowId] : [workspaceId, workflowId, version]
        )
      ).rows[0];
      if (!row) throw new FactoryError('not_found', `workflow ${workflowId} is not published`);
      const definition = JSON.parse(row.definition) as GenericWorkflow;
      if (hashOf(definition) !== row.content_hash)
        throw new FactoryError(
          'internal',
          `workflow ${workflowId} v${row.version} was changed in storage`
        );
      return definition;
    },

    /** The MCP tools granted to a role version by the latest version of each imported pack. */
    async mcpTools(roleId: string, roleVersion: number): Promise<McpToolGrant[]> {
      return (await latestPacks())
        .flatMap(p => p.mcpTools)
        .filter(g => g.grantedTo.some(r => r.id === roleId && r.version === roleVersion))
        .sort((a, b) => a.id.localeCompare(b.id));
    },

    /** `policy_denied` unless an imported pack grants this MCP tool to this role version. */
    async assertMcpToolAllowed(
      roleId: string,
      roleVersion: number,
      toolId: string
    ): Promise<McpToolGrant> {
      const grant = (await this.mcpTools(roleId, roleVersion)).find(g => g.id === toolId);
      if (!grant)
        throw new FactoryError(
          'policy_denied',
          `role ${roleId} v${roleVersion} may not use ${toolId}`,
          false,
          {
            roleId,
            roleVersion,
            tool: toolId,
          }
        );
      return grant;
    },
  };
}

/** Starter templates: each a complete pack to export, edit and import. */
export const PACK_TEMPLATES: Readonly<Record<string, FactoryPack>> = {
  'research-report': parsePack({
    schemaVersion: 1,
    id: 'research-report',
    version: 1,
    description: 'Research a question with dated, checked citations and deliver a cited report.',
    workflows: [RESEARCH_REPORT_WORKFLOW],
  }),
  content: parsePack({
    schemaVersion: 1,
    id: 'content',
    version: 1,
    description: 'Content to a brief, standalone documentation and standalone design guidance.',
    workflows: [CONTENT_WORKFLOW, DOCUMENTATION_WORKFLOW, DESIGN_WORKFLOW],
  }),
  data: parsePack({
    schemaVersion: 1,
    id: 'data',
    version: 1,
    description: 'Authorized data, validated, analysed reproducibly and reproduced independently.',
    workflows: [DATA_WORKFLOW],
  }),
  custom: parsePack({
    schemaVersion: 1,
    id: 'custom-summaries',
    version: 1,
    description:
      'A custom role and workflow: summarize documents found through a docs MCP server, approved by the user, delivered as a document.',
    roles: [
      {
        schemaVersion: 1,
        id: 'summarizer',
        version: 1,
        name: 'Summarizer',
        domain: 'custom',
        description: 'Summarizes documents it is given or finds; states only what they say.',
        instructionsRef: 'pack:custom-summaries/summarizer.md',
        skills: [],
        policies: [{ id: 'owf-baseline', version: 1 }],
        knowledgeScopes: ['project'],
        allowedTools: ['knowledge.search', 'task.read', 'artifact.write'],
        deniedTools: [],
        deniedOperations: [],
        capabilities: [],
        modelPolicy: { modelClass: 'medium', providers: ['local'] },
        outputSchema: 'schema:custom-summaries/summary.json',
        artifactTypes: ['summary'],
        qualityCriteria: ['every statement is in a source'],
        maxAttempts: 3,
        maxInstances: 2,
        readOnly: false,
        independencePolicy: { distinctFrom: [] },
      },
    ],
    workflows: [
      {
        schemaVersion: 1,
        id: 'summaries',
        version: 1,
        domain: 'custom',
        description: 'Summarize, have the user approve, deliver.',
        taskTypes: ['content'],
        outputs: [{ kind: 'summary', description: 'The summary.' }],
        delivery: { kind: 'document', output: 'summary' },
        requires: [],
        gates: [
          { id: 'user-approval', description: 'The user approved this summary.', required: true },
        ],
        start: 'summarize',
        steps: [
          {
            id: 'summarize',
            role: { id: 'summarizer', version: 1 },
            state: 'EXECUTING',
            tools: ['knowledge.search', 'artifact.write'],
            produces: ['summary'],
            outcomes: { done: 'approve' },
            budget: 3,
          },
          {
            id: 'approve',
            role: { id: 'summarizer', version: 1 },
            state: 'READY_FOR_USER',
            gates: ['user-approval'],
            wait: { kind: 'human', state: 'WAITING_USER_REVIEW', resumeOn: 'approved' },
            outcomes: { approved: '@deliver', changes: 'summarize', rejected: '@blocked' },
          },
        ],
      },
    ],
    mcpTools: [
      {
        id: 'mcp.docs.search',
        server: 'docs',
        tool: 'search',
        effect: 'read',
        description: 'Search the documentation server.',
        grantedTo: [{ id: 'summarizer', version: 1 }],
      },
    ],
  }),
};
