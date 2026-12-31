import { z } from 'zod';
import { idSchema, refSchema, schemaVersionSchema } from './ids';

export const privacyPolicySchema = z.enum(['local_only', 'approved_providers', 'any_provider']);
export type PrivacyPolicy = z.infer<typeof privacyPolicySchema>;

export const projectSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  workspaceId: idSchema,
  name: z.string().min(1).max(200),
  sourceRef: refSchema,
  repositoryRefs: z.array(refSchema),
  knowledgeRefs: z.array(refSchema),
  workflowProfile: z.string().min(1),
  priorityWeight: z.number().int().min(0).max(1000),
  maxActiveTasks: z.number().int().min(1).max(1000),
  enabled: z.boolean(),
  privacyPolicy: privacyPolicySchema,
});
export type Project = z.infer<typeof projectSchema>;
