import { z } from 'zod';
import { externalIdSchema, idSchema, refSchema, schemaVersionSchema, timestampSchema } from './ids';

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'must be a sha256 hex digest');
const gitShaSchema = z.string().regex(/^[0-9a-f]{40}$/, 'must be a 40-character git SHA');

export const sensitivitySchema = z.enum(['public', 'internal', 'confidential', 'restricted']);

export const artifactSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  workspaceId: idSchema,
  projectId: idSchema,
  taskId: idSchema,
  runId: idSchema,
  type: z.string().min(1).max(100),
  name: z.string().min(1).max(500),
  mime: z.string().regex(/^[\w.+-]+\/[\w.+-]+$/, 'must be a MIME type'),
  /** A relative reference inside the artifact store, never an absolute path. */
  storageRef: z
    .string()
    .min(1)
    .refine(
      v => !v.startsWith('/') && !/^[A-Za-z]:/.test(v) && !v.split(/[\\/]/).includes('..'),
      'must be a safe relative reference'
    ),
  sha256: sha256Schema,
  size: z.number().int().min(0),
  sensitivity: sensitivitySchema,
  createdBy: z.string().min(1),
  createdAt: timestampSchema,
  retentionPolicy: z.string().min(1),
});
export type Artifact = z.infer<typeof artifactSchema>;

export const gateStatusSchema = z.enum(['passed', 'failed', 'error', 'skipped', 'pending']);

export const gateResultSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  runId: idSchema,
  gateId: z.string().min(1),
  status: gateStatusSchema,
  /** Who ran the check: a trusted executor, never the agent being checked. */
  trustedExecutor: z.string().min(1),
  commandRef: refSchema,
  evidenceRefs: z.array(refSchema),
  targetCommit: gitShaSchema.optional(),
  environmentRef: refSchema.optional(),
  policyVersion: z.string().min(1),
  timestamp: timestampSchema,
});
export type GateResult = z.infer<typeof gateResultSchema>;

export const pullRequestRefSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  taskId: idSchema,
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, 'must be owner/name'),
  number: z.number().int().min(1),
  url: z.url(),
  headSha: gitShaSchema,
  baseSha: gitShaSchema,
  reviewStatus: z.enum(['pending', 'approved', 'changes_requested', 'commented']),
  ciStatus: z.enum(['pending', 'passing', 'failing', 'none']),
  mergeSha: gitShaSchema.optional(),
  state: z.enum(['open', 'closed', 'merged']),
});
export type PullRequestRef = z.infer<typeof pullRequestRefSchema>;

export const deploymentSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  taskId: idSchema,
  environment: z.string().min(1),
  provider: z.string().min(1),
  targetCommit: gitShaSchema,
  artifactDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/, 'must be sha256:<hex>'),
  status: z.enum(['pending', 'running', 'succeeded', 'failed', 'rolled_back']),
  providerOperationId: externalIdSchema,
  startedAt: timestampSchema,
  finishedAt: timestampSchema.optional(),
  rollbackRef: refSchema.optional(),
});
export type Deployment = z.infer<typeof deploymentSchema>;

export const knowledgeEntrySchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  /** `workspace:<id>` or `project:<id>`. */
  scope: z.string().regex(/^(workspace|project):[0-9A-Za-z-]+$/),
  category: z.string().min(1),
  sourceRef: refSchema,
  sourceVersion: z.string().min(1),
  author: z.string().min(1),
  status: z.enum(['proposed', 'approved', 'rejected', 'expired']),
  trustLevel: z.enum(['untrusted', 'reviewed', 'authoritative']),
  contentHash: sha256Schema,
  validFrom: timestampSchema,
  expiry: timestampSchema.optional(),
  approvals: z.array(z.strictObject({ by: z.string().min(1), at: timestampSchema })),
});
export type KnowledgeEntry = z.infer<typeof knowledgeEntrySchema>;
