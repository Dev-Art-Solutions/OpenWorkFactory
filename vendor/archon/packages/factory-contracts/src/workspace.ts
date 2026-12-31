import { z } from 'zod';
import { idSchema, refSchema, schemaVersionSchema, timestampSchema } from './ids';

export const workspaceSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  name: z.string().min(1).max(200),
  /** References to integration configuration (never secret values). */
  integrationConfigRefs: z.array(refSchema),
  /** Named policies by reference, e.g. `{ approvals: "policy://approvals/v1" }`. */
  policies: z.record(z.string().min(1), refSchema),
  createdAt: timestampSchema,
});
export type Workspace = z.infer<typeof workspaceSchema>;
