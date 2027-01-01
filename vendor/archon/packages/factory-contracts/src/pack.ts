import { z } from 'zod';
import {
  definitionIdSchema,
  policyDefinitionSchema,
  roleDefinitionSchema,
  skillDefinitionSchema,
} from './role';
import { genericWorkflowSchema } from './workflow';

/**
 * A factory pack: versioned skills, policies, roles and generic workflows that travel
 * together, plus the MCP tools of outside servers that the pack's work may use, each granted
 * to named roles only.
 *
 * MCP tools are never role tools: a role's `allowedTools` lists only the built-in catalog.
 * A grant is how a pack lets one role version call one tool of one server, with a declared
 * effect. The tool's description comes from a third party and is untrusted: it is shown,
 * never used to decide what the tool may do. A `write` tool is never granted to a read-only
 * role; nothing grants `exec`.
 */

export const MCP_TOOL_EFFECTS = ['read', 'report', 'write'] as const;

export const mcpToolGrantSchema = z.strictObject({
  /** `mcp.<server>.<tool>`: the name the grant is checked under. */
  id: z
    .string()
    .regex(
      /^mcp\.[a-z][a-z0-9_-]{0,62}\.[A-Za-z][A-Za-z0-9_.-]{0,126}$/,
      'mcp.<server>.<tool>, lowercase server id'
    ),
  /** The MCP server, as configured in the workspace's integrations. */
  server: definitionIdSchema,
  tool: z.string().min(1).max(127),
  effect: z.enum(MCP_TOOL_EFFECTS),
  /** From the server: shown to people, never trusted for authority. */
  description: z.string().max(2000).default(''),
  grantedTo: z
    .array(z.strictObject({ id: definitionIdSchema, version: z.number().int().min(1) }))
    .min(1),
});
export type McpToolGrant = z.infer<typeof mcpToolGrantSchema>;

export const factoryPackSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    id: definitionIdSchema,
    version: z.number().int().min(1),
    description: z.string().min(1).max(4000),
    skills: z.array(skillDefinitionSchema).default([]),
    policies: z.array(policyDefinitionSchema).default([]),
    roles: z.array(roleDefinitionSchema).default([]),
    workflows: z.array(genericWorkflowSchema).default([]),
    mcpTools: z.array(mcpToolGrantSchema).default([]),
  })
  .superRefine((pack, ctx) => {
    for (const grant of pack.mcpTools)
      if (grant.id !== `mcp.${grant.server}.${grant.tool}`)
        ctx.addIssue({
          code: 'custom',
          message: `${grant.id} must be mcp.${grant.server}.${grant.tool}`,
          path: ['mcpTools'],
        });
  });
export type FactoryPack = z.infer<typeof factoryPackSchema>;
