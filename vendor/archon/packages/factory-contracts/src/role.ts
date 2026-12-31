import { z } from 'zod';
import { modelClassSchema } from './agent';
import { refSchema, schemaVersionSchema } from './ids';

/**
 * Versioned role, skill and policy definitions (P06-01; architecture §6).
 *
 * A role is a declaration, not a process: instances run it, each bound to one
 * exact version. Tools come from a fixed catalog, so a definition cannot enable
 * a tool OWF does not know; operations name side effects no agent role may
 * perform on its own (merging, deploying, …): those go through gated adapters
 * after a human approval.
 */

/** What a tool can do: read, report (findings, comments, proposals), change a workspace, or run code. */
export const TOOL_EFFECTS = ['read', 'report', 'write', 'exec'] as const;
export type ToolEffect = (typeof TOOL_EFFECTS)[number];

/** The tools a role may name. Adding a tool is a code change, reviewed like one. */
export const TOOL_CATALOG = {
  'fs.read': 'read',
  'fs.write': 'write',
  'git.read': 'read',
  'git.commit': 'write',
  'git.push_branch': 'write',
  'shell.exec': 'exec',
  'test.run': 'exec',
  'browser.drive': 'exec',
  'web.search': 'read',
  'web.fetch': 'read',
  'knowledge.search': 'read',
  'knowledge.propose': 'report',
  'task.read': 'read',
  'task.comment': 'report',
  'task.create_child': 'report',
  'decision.ask': 'report',
  'forge.pr.read': 'read',
  'forge.pr.review': 'report',
  'artifact.write': 'report',
  'design.capture': 'exec',
  'deploy.status': 'read',
} as const satisfies Record<string, ToolEffect>;
export type ToolName = keyof typeof TOOL_CATALOG;
export const TOOL_NAMES = Object.keys(TOOL_CATALOG) as ToolName[];

/** Side effects no agent role performs itself, whatever its tools. */
export const ROLE_OPERATIONS = [
  'merge',
  'deploy',
  'push_default_branch',
  'approve',
  'change_gate_policy',
  'manage_secrets',
  'production_write',
  'spend',
] as const;
export type RoleOperation = (typeof ROLE_OPERATIONS)[number];

export const ROLE_DOMAINS = ['engineering', 'research', 'content', 'data', 'custom'] as const;

/** A stable, human-readable definition id: `po`, `pr_reviewer`, `owf-baseline`. */
export const definitionIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,62}$/, 'lowercase letters, digits, _ and -, starting with a letter');

const toolNameSchema = z.enum(TOOL_NAMES as [ToolName, ...ToolName[]]);
const versionSchema = z.number().int().min(1);
const versionRefSchema = z.strictObject({ id: definitionIdSchema, version: versionSchema });
export type DefinitionRef = z.infer<typeof versionRefSchema>;

const unique = <T>(values: readonly T[]) => new Set(values).size === values.length;

export const skillDefinitionSchema = z
  .strictObject({
    schemaVersion: schemaVersionSchema,
    id: definitionIdSchema,
    version: versionSchema,
    description: z.string().min(1).max(2000),
    instructionsRef: refSchema,
    /** Tools the skill needs; a role that cannot use all of them cannot include it. */
    requiredTools: z.array(toolNameSchema),
  })
  .refine(s => unique(s.requiredTools), { message: 'requiredTools repeat a tool' });
export type SkillDefinition = z.infer<typeof skillDefinitionSchema>;

export const policyDefinitionSchema = z
  .strictObject({
    schemaVersion: schemaVersionSchema,
    id: definitionIdSchema,
    version: versionSchema,
    description: z.string().min(1).max(2000),
    deniedTools: z.array(toolNameSchema),
    deniedOperations: z.array(z.enum(ROLE_OPERATIONS)),
  })
  .refine(p => unique(p.deniedTools) && unique(p.deniedOperations), {
    message: 'a policy repeats a denial',
  });
export type PolicyDefinition = z.infer<typeof policyDefinitionSchema>;

export const roleDefinitionSchema = z
  .strictObject({
    schemaVersion: schemaVersionSchema,
    id: definitionIdSchema,
    version: versionSchema,
    name: z.string().min(1).max(200),
    domain: z.enum(ROLE_DOMAINS),
    description: z.string().min(1).max(4000),
    /** The prompt template. */
    instructionsRef: refSchema,
    skills: z.array(versionRefSchema),
    policies: z.array(versionRefSchema),
    knowledgeScopes: z.array(z.string().min(1).max(200)),
    allowedTools: z.array(toolNameSchema),
    deniedTools: z.array(toolNameSchema),
    deniedOperations: z.array(z.enum(ROLE_OPERATIONS)),
    capabilities: z.array(z.string().min(1).max(100)),
    modelPolicy: z.strictObject({
      modelClass: modelClassSchema,
      providers: z.array(z.string().min(1)).min(1),
    }),
    outputSchema: refSchema,
    artifactTypes: z.array(z.string().min(1).max(100)),
    qualityCriteria: z.array(z.string().min(1).max(1000)),
    /** Attempts per stage before the work escalates. */
    maxAttempts: z.number().int().min(1).max(20),
    /** Instances of this role (all versions) that may be active at once. */
    maxInstances: z.number().int().min(1).max(1000),
    /** Read-only for code: only `read` and `report` tools (a reviewer, a fact checker). */
    readOnly: z.boolean(),
    /** Roles that must be different instances on the same task (a reviewer is not the developer). */
    independencePolicy: z.strictObject({ distinctFrom: z.array(definitionIdSchema) }),
    harnessRef: refSchema.optional(),
    /**
     * The role's retrieval budget (P06-02b): how many knowledge queries it may
     * run per context, how many candidates each may return, and the words it
     * adds to the task's own query (a QA role looks for tests and regressions).
     * A request may lower these, never raise them. Absent: one query, 20 candidates.
     */
    retrieval: z
      .strictObject({
        maxQueries: z.number().int().min(1).max(5),
        maxCandidates: z.number().int().min(1).max(100),
        focus: z.array(z.string().trim().min(1).max(40)).max(8),
      })
      .optional(),
  })
  .superRefine((role, ctx) => {
    const issue = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: 'custom', message, path });
    if (!unique(role.allowedTools)) issue('allowedTools repeat a tool', ['allowedTools']);
    if (!unique(role.deniedTools)) issue('deniedTools repeat a tool', ['deniedTools']);
    for (const tool of role.allowedTools) {
      if (role.deniedTools.includes(tool))
        issue(`${tool} is both allowed and denied`, ['deniedTools']);
      const effect = TOOL_CATALOG[tool];
      if (role.readOnly && (effect === 'write' || effect === 'exec')) {
        issue(`a read-only role cannot use ${tool} (${effect})`, ['allowedTools']);
      }
    }
    if (role.independencePolicy.distinctFrom.includes(role.id)) {
      issue('a role cannot be independent of itself', ['independencePolicy']);
    }
    for (const key of ['skills', 'policies'] as const) {
      if (!unique(role[key].map(r => r.id))) issue(`${key} name an id twice`, [key]);
    }
  });
export type RoleDefinition = z.infer<typeof roleDefinitionSchema>;

/** The exact role version a run executes, with the hash of what it resolved to. */
export const roleBindingSchema = z.strictObject({
  roleId: definitionIdSchema,
  version: versionSchema,
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type RoleBinding = z.infer<typeof roleBindingSchema>;
