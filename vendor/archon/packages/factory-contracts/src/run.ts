import { z } from 'zod';
import { idSchema, refSchema, schemaVersionSchema, timestampSchema } from './ids';

export const taskRunStatusSchema = z.enum([
  'pending',
  'running',
  'paused',
  'succeeded',
  'failed',
  'cancelled',
]);
export type TaskRunStatus = z.infer<typeof taskRunStatusSchema>;

const gitShaSchema = z.string().regex(/^[0-9a-f]{40}$/, 'must be a 40-character git SHA');

export const taskRunSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  taskId: idSchema,
  /** The task generation this run works on; a newer generation makes the run stale. */
  generation: z.number().int().min(0),
  workflowVersion: z.string().min(1),
  /** Role id/version per step or seat, e.g. `{ implementer: "engineer@3" }`. */
  roleAssignment: z.record(z.string().min(1), z.string().min(1)),
  status: taskRunStatusSchema,
  attempt: z.number().int().min(1),
  checkpointRef: refSchema.optional(),
  startedAt: timestampSchema,
  finishedAt: timestampSchema.optional(),
  contextSnapshotId: idSchema,
  baseSha: gitShaSchema.optional(),
  headSha: gitShaSchema.optional(),
});
export type TaskRun = z.infer<typeof taskRunSchema>;

export const stepRunStateSchema = z.enum([
  'pending',
  'running',
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
]);

export const usageSchema = z.strictObject({
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  costUsd: z.number().min(0).optional(),
  durationMs: z.number().int().min(0).optional(),
});
export type StepUsage = z.infer<typeof usageSchema>;

export const stepRunSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  taskRunId: idSchema,
  stepId: z.string().min(1),
  iteration: z.number().int().min(0),
  roleVersion: z.string().min(1),
  state: stepRunStateSchema,
  attempts: z.number().int().min(0),
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  usage: usageSchema.optional(),
  outputRefs: z.array(refSchema),
  errorCode: z.string().min(1).optional(),
  timestamp: timestampSchema,
});
export type StepRun = z.infer<typeof stepRunSchema>;

/** An exclusive, expiring claim on a key (for example a task). */
export const leaseSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  key: z.string().min(1),
  owner: z.string().min(1),
  /** Monotonic per key: a write carrying an older token is refused. */
  fencingToken: z.number().int().min(1),
  expiresAt: timestampSchema,
  generation: z.number().int().min(0),
  renewedAt: timestampSchema,
});
export type Lease = z.infer<typeof leaseSchema>;
