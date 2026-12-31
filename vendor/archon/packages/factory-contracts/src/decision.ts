import { z } from 'zod';
import { idSchema, refSchema, schemaVersionSchema, timestampSchema } from './ids';

export const decisionTypeSchema = z.enum([
  'clarification',
  'approval',
  'choice',
  'risk_acceptance',
  'scope_change',
]);
export const decisionStatusSchema = z.enum(['open', 'answered', 'withdrawn', 'expired', 'stale']);
export const blockingScopeSchema = z.enum(['task', 'run', 'step', 'none']);

export const decisionOptionSchema = z.strictObject({
  id: z.string().min(1).max(100),
  label: z.string().min(1).max(500),
});

export const decisionRequestSchema = z
  .strictObject({
    schemaVersion: schemaVersionSchema,
    id: idSchema,
    taskId: idSchema,
    runId: idSchema,
    type: decisionTypeSchema,
    question: z.string().min(1).max(10_000),
    options: z.array(decisionOptionSchema),
    recommendation: z.string().max(10_000),
    consequence: z.string().max(10_000),
    blockingScope: blockingScopeSchema,
    status: decisionStatusSchema,
    /** Bumped on each change; an answer must name the version it answers. */
    decisionVersion: z.number().int().min(1),
    resolvedBy: z.string().min(1).optional(),
    resolvedAt: timestampSchema.optional(),
    answer: z.string().max(10_000).optional(),
    evidenceRefs: z.array(refSchema),
  })
  .superRefine((value, ctx) => {
    const resolved = value.status === 'answered';
    if (resolved && (!value.resolvedBy || !value.resolvedAt || value.answer === undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'an answered decision needs resolvedBy, resolvedAt and answer',
        path: ['status'],
      });
    }
    if (value.status === 'open' && (value.resolvedAt || value.answer !== undefined)) {
      ctx.addIssue({ code: 'custom', message: 'an open decision has no answer', path: ['answer'] });
    }
    const ids = value.options.map(option => option.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: 'custom', message: 'option ids must be unique', path: ['options'] });
    }
  });
export type DecisionRequest = z.infer<typeof decisionRequestSchema>;

export const contextSnapshotSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  taskId: idSchema,
  sourceVersion: z.string().min(1),
  repoSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
  policyVersion: z.string().min(1),
  knowledgeVersions: z.array(z.strictObject({ ref: refSchema, version: z.string().min(1) })),
  artifactRefs: z.array(refSchema),
  hashes: z.array(z.strictObject({ ref: refSchema, sha256: z.string().regex(/^[0-9a-f]{64}$/) })),
  /** Where each input came from, for audit. */
  provenance: z.array(
    z.strictObject({ ref: refSchema, source: z.string().min(1), fetchedAt: timestampSchema })
  ),
});
export type ContextSnapshot = z.infer<typeof contextSnapshotSchema>;
