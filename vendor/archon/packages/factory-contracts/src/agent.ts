import { z } from 'zod';
import { idSchema, refSchema, schemaVersionSchema, timestampSchema } from './ids';
import { usageSchema } from './run';

export const harnessVersionSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  roleId: idSchema,
  scope: z.string().min(1),
  parentVersion: idSchema.optional(),
  configHash: z.string().regex(/^[0-9a-f]{64}$/),
  evaluationRefs: z.array(refSchema),
  status: z.enum(['candidate', 'approved', 'rejected', 'retired']),
  createdAt: timestampSchema,
  approvedBy: z.string().min(1).optional(),
});
export type HarnessVersion = z.infer<typeof harnessVersionSchema>;

export const modelClassSchema = z.enum(['small', 'medium', 'large', 'reasoning']);

export const inferenceRequestSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  workspaceId: idSchema,
  projectId: idSchema,
  runId: idSchema,
  roleId: idSchema,
  requestedModelClass: modelClassSchema,
  provider: z.string().min(1),
  model: z.string().min(1),
  privacy: z.enum(['local_only', 'approved_providers', 'any_provider']),
  priority: z.number().int().min(0).max(100),
  state: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
  deadline: timestampSchema,
  attempt: z.number().int().min(1),
  usage: usageSchema.optional(),
});
export type InferenceRequest = z.infer<typeof inferenceRequestSchema>;

export const agentRoleSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  version: z.number().int().min(1),
  domain: z.string().min(1),
  instructionsRef: refSchema,
  skillRefs: z.array(refSchema),
  knowledgeScopes: z.array(z.string().min(1)),
  allowedTools: z.array(z.string().min(1)),
  capabilities: z.array(z.string().min(1)),
  modelPolicy: z.strictObject({
    modelClass: modelClassSchema,
    providers: z.array(z.string().min(1)).min(1),
  }),
  outputSchema: refSchema,
  /** Roles this role must differ from on the same task, e.g. a reviewer is never the implementer. */
  independencePolicy: z.strictObject({ distinctFrom: z.array(z.string().min(1)) }),
  harnessVersion: idSchema.optional(),
});
export type AgentRole = z.infer<typeof agentRoleSchema>;

export const agentInstanceSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  roleId: idSchema,
  roleVersion: z.number().int().min(1),
  label: z.string().min(1),
  state: z.enum(['idle', 'busy', 'draining', 'offline']),
  heartbeatAt: timestampSchema,
  currentRun: idSchema.optional(),
  maxActiveRuns: z.number().int().min(1),
});
export type AgentInstance = z.infer<typeof agentInstanceSchema>;

export const workflowDefinitionSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  version: z.number().int().min(1),
  /** An Archon workflow or pack reference, e.g. `pack:owf-engineering/build`. */
  graphRef: refSchema,
  inputSchemaRef: refSchema,
  outputSchemaRef: refSchema,
  gateRules: z.array(z.strictObject({ gateId: z.string().min(1), required: z.boolean() })),
  approvalRules: z.array(
    z.strictObject({ stage: z.string().min(1), approvers: z.array(z.string().min(1)).min(1) })
  ),
  /** The reviewed git revision the definition may run from. */
  trustedRevision: z.string().regex(/^[0-9a-f]{40}$/),
});
export type WorkflowDefinition = z.infer<typeof workflowDefinitionSchema>;
