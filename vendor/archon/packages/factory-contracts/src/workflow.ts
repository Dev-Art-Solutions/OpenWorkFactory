import { z } from 'zod';
import { schemaVersionSchema } from './ids';
import { ROLE_DOMAINS, TOOL_NAMES, type ToolName, definitionIdSchema } from './role';
import { TASK_STATUSES, taskTypeSchema } from './task';

/**
 * A generic, versioned workflow definition: any kind of work (engineering, research,
 * content, data) as typed steps acted by roles, with the outputs they produce, the gates
 * that judge them, the waits they may park in, and how the result is delivered.
 *
 * The engineering pack keeps its own Archon pack graph (`PackFlow`); this is the shape a
 * work pack that is not built on Git declares. It is plain data: `validateGenericWorkflow`
 * (factory-control) checks it against the role registry and the environment before use.
 *
 * Outcomes route a step to another step or to an end: `@deliver` (the delivery below),
 * `@done` (nothing to deliver) or `@blocked` (a human must look).
 */

export const WORKFLOW_ENDS = ['@deliver', '@done', '@blocked'] as const;
export type WorkflowEnd = (typeof WORKFLOW_ENDS)[number];

/** How a finished workflow hands its result over. */
export const DELIVERY_KINDS = [
  'pull_request',
  'document',
  'artifact',
  'dataset',
  'notification',
  'none',
] as const;
export type DeliveryKind = (typeof DELIVERY_KINDS)[number];

/** Environment capabilities a delivery needs, beyond the workflow's own `requires`. */
export const DELIVERY_REQUIRES: Readonly<Record<DeliveryKind, readonly string[]>> = {
  pull_request: ['git', 'forge'],
  document: ['delivery'],
  artifact: ['delivery'],
  dataset: ['delivery'],
  notification: ['notification'],
  none: [],
};

const outputKindSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,62}$/, 'lowercase letters, digits and -, starting with a letter');
const gateIdSchema = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,62}$/, 'letters, digits and _ . : -, starting with a letter');
const stepIdSchema = definitionIdSchema;
const toolSchema = z.enum(TOOL_NAMES as [ToolName, ...ToolName[]]);
const waitStates = [
  'WAITING_CLARIFICATION',
  'WAITING_USER_REVIEW',
  'RETRY_WAIT',
  'BLOCKED',
] as const;

export const genericWorkflowStepSchema = z.strictObject({
  id: stepIdSchema,
  role: z.strictObject({ id: definitionIdSchema, version: z.number().int().min(1) }),
  /** The task's state while the step runs. */
  state: z.enum(TASK_STATUSES),
  /** Tools the step needs; its role must be allowed all of them. */
  tools: z.array(toolSchema).default([]),
  produces: z.array(outputKindSchema).default([]),
  /** Gates that judge the step's outputs. */
  gates: z.array(gateIdSchema).default([]),
  /** A wait the step may park in: for a human's answer, or for an outside event. */
  wait: z
    .strictObject({
      kind: z.enum(['human', 'event']),
      state: z.enum(waitStates),
      /** The outcome that resumes the step when the wait ends. */
      resumeOn: z.string().min(1).max(64),
    })
    .optional(),
  /** Outcome → next step, or an end. */
  outcomes: z.record(z.string().min(1).max(64), z.string().min(1).max(64)),
  /** Most starts of this step per task: what bounds a loop through it. */
  budget: z.number().int().min(1).max(50).optional(),
});
export type GenericWorkflowStep = z.infer<typeof genericWorkflowStepSchema>;

export const genericWorkflowSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: definitionIdSchema,
  version: z.number().int().min(1),
  domain: z.enum(ROLE_DOMAINS),
  description: z.string().min(1).max(4000),
  /** Task types this workflow takes. */
  taskTypes: z.array(taskTypeSchema).min(1),
  /** The typed outputs its steps produce. */
  outputs: z
    .array(z.strictObject({ kind: outputKindSchema, description: z.string().min(1).max(1000) }))
    .min(1),
  delivery: z.strictObject({
    kind: z.enum(DELIVERY_KINDS),
    /** The output delivered; required unless the kind is `none`. */
    output: outputKindSchema.optional(),
  }),
  /** Environment capabilities the workflow needs (`git`, `forge`, `browser`, `web`, …). */
  requires: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/)).default([]),
  gates: z.array(
    z.strictObject({
      id: gateIdSchema,
      description: z.string().min(1).max(1000),
      /** A required gate must judge some step; its PASS is needed to finish. */
      required: z.boolean(),
    })
  ),
  start: stepIdSchema,
  steps: z.array(genericWorkflowStepSchema).min(1).max(64),
});
export type GenericWorkflow = z.infer<typeof genericWorkflowSchema>;
