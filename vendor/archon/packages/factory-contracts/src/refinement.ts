import { z } from 'zod';
import { modelClassSchema } from './agent';
import { idSchema, refSchema, schemaVersionSchema } from './ids';
import { prioritySchema, riskSchema } from './task';

/**
 * What a PO refinement returns (P06-03): `ready` with a spec, `questions` that
 * only a human can answer, or `blocked` with the reason. It is the agent's
 * output, so it is untrusted until it parses and the factory's own checks pass
 * (`readyGaps`, the risk floor, answered decisions, dependencies in scope).
 *
 * There is no required number of questions: a clear ticket is `ready` with
 * none, an unclear one asks what it must and no more.
 */

/** The ready criteria a spec must meet (06-roles: goal, expected behavior, acceptance, ...). */
export const READY_CRITERIA = [
  'goal',
  'expected_behavior',
  'acceptance',
  'scope',
  'dependencies',
  'risk',
  'test_impact',
] as const;
export type ReadyCriterion = (typeof READY_CRITERIA)[number];

const text = (max: number) => z.string().trim().max(max);

export const refinementSpecSchema = z
  .strictObject({
    goal: text(2_000),
    expectedBehavior: text(10_000),
    acceptanceCriteria: z.array(text(2_000).min(1)).max(50),
    scope: z.strictObject({
      repositories: z.array(text(500).min(1)).max(20),
      inScope: z.array(text(1_000).min(1)).max(50),
      outOfScope: z.array(text(1_000).min(1)).max(50),
    }),
    /** Tasks of the same project this one needs first. */
    dependencies: z.array(idSchema).max(50),
    risk: riskSchema,
    /** The model class the work needs; risk sets a floor. */
    modelTier: modelClassSchema,
    testImpact: text(5_000),
    /** Answered decisions the spec relies on, by id. */
    decisionRefs: z.array(idSchema).max(50),
  })
  .superRefine((spec, ctx) => {
    if (spec.risk === 'critical' && !['large', 'reasoning'].includes(spec.modelTier))
      ctx.addIssue({
        code: 'custom',
        path: ['modelTier'],
        message: 'a critical task needs a large or reasoning model',
      });
    if (spec.risk === 'high' && spec.modelTier === 'small')
      ctx.addIssue({
        code: 'custom',
        path: ['modelTier'],
        message: 'a high-risk task needs more than a small model',
      });
  });
export type RefinementSpec = z.infer<typeof refinementSpecSchema>;

/** The ready criteria a spec leaves unmet; empty when it is ready. */
export function readyGaps(spec: RefinementSpec): ReadyCriterion[] {
  const gaps: ReadyCriterion[] = [];
  if (!spec.goal) gaps.push('goal');
  if (!spec.expectedBehavior) gaps.push('expected_behavior');
  if (spec.acceptanceCriteria.length === 0) gaps.push('acceptance');
  if (spec.scope.inScope.length === 0) gaps.push('scope');
  if (!spec.testImpact) gaps.push('test_impact');
  return gaps;
}

export const refinementQuestionSchema = z
  .strictObject({
    type: z.enum(['clarification', 'choice', 'scope_change', 'risk_acceptance']),
    /** The ready criterion the answer settles. */
    criterion: z.enum(READY_CRITERIA),
    question: text(10_000).min(1),
    options: z
      .array(z.strictObject({ id: z.string().min(1).max(100), label: z.string().min(1).max(500) }))
      .max(10),
    /** What the PO would choose, and why: never an answer, a proposal. */
    recommendation: text(10_000).min(1),
    /** What changes depending on the answer. */
    impact: text(10_000).min(1),
  })
  .superRefine((q, ctx) => {
    const ids = q.options.map(o => o.id);
    if (new Set(ids).size !== ids.length)
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'option ids must be unique' });
    if (q.type === 'choice' && q.options.length < 2)
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'a choice needs two options' });
  });
export type RefinementQuestion = z.infer<typeof refinementQuestionSchema>;

export const BLOCK_REASONS = [
  'missing_source',
  'conflicting_decisions',
  'out_of_scope',
  'policy',
  'dependency',
] as const;

export const refinementResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    schemaVersion: schemaVersionSchema,
    outcome: z.literal('ready'),
    spec: refinementSpecSchema,
    /** What the spec rests on: knowledge refs, repo files, decisions. */
    evidence: z.array(refSchema).max(100),
  }),
  z.strictObject({
    schemaVersion: schemaVersionSchema,
    outcome: z.literal('questions'),
    /** At least one; no fixed number. */
    questions: z.array(refinementQuestionSchema).min(1).max(20),
    evidence: z.array(refSchema).max(100),
  }),
  z.strictObject({
    schemaVersion: schemaVersionSchema,
    outcome: z.literal('blocked'),
    reason: z.enum(BLOCK_REASONS),
    detail: text(5_000).min(1),
    evidence: z.array(refSchema).max(100),
  }),
]);
export type RefinementResult = z.infer<typeof refinementResultSchema>;

/**
 * An epic's decomposition (P06-04): atomic children with a logical key each,
 * explicit dependencies between them, and anything the PO adds beyond the epic
 * as written declared as a scope change, which a human must confirm before a
 * child is created. The key is the child's identity: `epic id + key` is the
 * idempotency key of its creation, so a retry never duplicates a child.
 */
export const childKeySchema = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/, 'a lower-case slug');

export const decompositionChildSchema = z.strictObject({
  key: childKeySchema,
  title: text(500).min(1),
  description: text(100_000),
  type: z.enum(['feature', 'bug', 'chore', 'research', 'content']),
  priority: prioritySchema,
  risk: riskSchema,
  acceptanceCriteria: z.array(text(2_000).min(1)).min(1).max(50),
  /** Keys of sibling children this one needs first. */
  dependsOn: z.array(childKeySchema).max(50),
  repository: text(500).min(1).optional(),
  /** What this child delivers; two children never deliver the same thing. */
  inScope: z.array(text(1_000).min(1)).min(1).max(50),
  testImpact: text(5_000).min(1),
});
export type DecompositionChild = z.infer<typeof decompositionChildSchema>;

export const decompositionProposalSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  children: z.array(decompositionChildSchema).min(1).max(50),
  /** Work beyond the epic as written; each needs a human's confirmation. */
  scopeChanges: z
    .array(z.strictObject({ item: text(1_000).min(1), reason: text(2_000).min(1) }))
    .max(20),
  evidence: z.array(refSchema).max(100),
});
export type DecompositionProposal = z.infer<typeof decompositionProposalSchema>;
