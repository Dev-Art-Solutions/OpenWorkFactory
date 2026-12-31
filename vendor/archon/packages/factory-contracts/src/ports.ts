import { z } from 'zod';
import type { DecisionRequest } from './decision';
import { FactoryError } from './error';
import type { Project } from './project';
import type { Scope } from './scope';
import { type Task, prioritySchema, riskSchema, taskStatusSchema, taskTypeSchema } from './task';

/**
 * Adapter ports (architecture §4.3) with the domain types in place of `unknown`.
 * A task source or knowledge provider says what it can do through capability
 * flags; calling a method whose capability is off is `missing_capability`, never
 * a silent no-op. Every write takes an idempotency key: the same key with the
 * same input returns the first result again, the same key with different input
 * is a `conflict`.
 */

export type Cursor = string | undefined;
export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

/** A task's identity in its source system. */
export const sourceRefSchema = z.strictObject({
  source: z.string().min(1).max(100),
  externalId: z.string().min(1).max(512),
  version: z.string().min(1).max(256).optional(),
});
export type SourceRef = z.infer<typeof sourceRefSchema>;

/** The claim a source is asked to honour (`fence` is the OWF fencing token). */
export interface SourceClaim {
  runId: string;
  fence: number;
  expiresAt: string;
}

/** JSON with object keys sorted, so equal inputs give equal strings. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** Caller-chosen key that makes a write safe to retry. */
export const idempotencyKeySchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9._:\-/]+$/, 'letters, digits and . _ : - / only');

export const TASK_SOURCE_CAPABILITIES = [
  'atomicClaim',
  'events',
  'decisions',
  'attachments',
  'epics',
  'writeBack',
] as const;
export type TaskSourceCapability = (typeof TASK_SOURCE_CAPABILITIES)[number];
export const taskSourceCapabilitiesSchema = z.strictObject(
  Object.fromEntries(TASK_SOURCE_CAPABILITIES.map(c => [c, z.boolean()])) as Record<
    TaskSourceCapability,
    z.ZodBoolean
  >
);
export type TaskSourceCapabilities = Record<TaskSourceCapability, boolean>;

/** Fields a source may change on a task; identity and generation are OWF's. */
export const taskPatchSchema = z
  .strictObject({
    title: z.string().min(1).max(500).optional(),
    description: z.string().max(100_000).optional(),
    status: taskStatusSchema.optional(),
    priority: prioritySchema.optional(),
    risk: riskSchema.optional(),
    acceptanceCriteria: z.array(z.string().min(1)).optional(),
  })
  .refine(patch => Object.keys(patch).length > 0, 'a patch changes at least one field');
export type TaskPatch = z.infer<typeof taskPatchSchema>;

export const newTaskInputSchema = z.strictObject({
  title: z.string().min(1).max(500),
  description: z.string().max(100_000).default(''),
  type: taskTypeSchema,
  priority: prioritySchema,
  risk: riskSchema,
  acceptanceCriteria: z.array(z.string().min(1)).default([]),
});
export type NewTaskInput = z.input<typeof newTaskInputSchema>;

export const decisionInputSchema = z.strictObject({
  type: z.enum(['clarification', 'approval', 'choice', 'risk_acceptance', 'scope_change']),
  question: z.string().min(1).max(10_000),
  options: z.array(
    z.strictObject({ id: z.string().min(1).max(100), label: z.string().min(1).max(500) })
  ),
  recommendation: z.string().max(10_000).default(''),
  consequence: z.string().max(10_000).default(''),
});
export type DecisionInput = z.input<typeof decisionInputSchema>;

export const artifactAttachmentSchema = z.strictObject({
  artifactId: z.string().min(1),
  name: z.string().min(1).max(500),
  mime: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number().int().min(0),
});
export type ArtifactAttachment = z.infer<typeof artifactAttachmentSchema>;

export interface TaskSourceAdapter {
  /** Stable id of this source, e.g. `local`, `github`. Refs it returns carry it. */
  readonly source: string;
  capabilities(): Promise<TaskSourceCapabilities>;
  listProjects(cursor?: Cursor): Promise<Page<Project>>;
  listTasks(scope: Scope, cursor?: Cursor): Promise<Page<Task>>;
  getTask(ref: SourceRef): Promise<Task>;
  claimTask(ref: SourceRef, claim: SourceClaim, idem: string): Promise<{ version: string }>;
  updateTask(
    ref: SourceRef,
    patch: TaskPatch,
    expectedVersion: string,
    idem: string
  ): Promise<Task>;
  createChildTask(epic: SourceRef, input: NewTaskInput, idem: string): Promise<SourceRef>;
  requestDecision(ref: SourceRef, input: DecisionInput, idem: string): Promise<SourceRef>;
  listDecisions(ref: SourceRef, cursor?: Cursor): Promise<Page<DecisionRequest>>;
  attachArtifact(ref: SourceRef, artifact: ArtifactAttachment, idem: string): Promise<SourceRef>;
  releaseClaim(ref: SourceRef, claim: SourceClaim, idem: string): Promise<void>;
}

/** Which capability each optional method needs; methods not listed are always available. */
export const TASK_SOURCE_METHOD_CAPABILITY = {
  claimTask: 'atomicClaim',
  releaseClaim: 'atomicClaim',
  updateTask: 'writeBack',
  createChildTask: 'epics',
  requestDecision: 'decisions',
  listDecisions: 'decisions',
  attachArtifact: 'attachments',
} as const satisfies Partial<Record<keyof TaskSourceAdapter, TaskSourceCapability>>;

export const KNOWLEDGE_CAPABILITIES = ['search', 'versions', 'propose'] as const;
export type KnowledgeCapability = (typeof KNOWLEDGE_CAPABILITIES)[number];
export type KnowledgeCapabilities = Record<KnowledgeCapability, boolean>;

export const knowledgeFiltersSchema = z.strictObject({
  categories: z.array(z.string().min(1)).optional(),
  /** Only knowledge whose approval status is approved (the default for agents). */
  approvedOnly: z.boolean().default(true),
  limit: z.number().int().min(1).max(100).default(10),
});
export type KnowledgeFilters = z.input<typeof knowledgeFiltersSchema>;

/** Where a knowledge document came from and who stands behind it. */
export interface KnowledgeProvenance {
  author?: string;
  /**
   * How the status was established: `recorded` (a human decision recorded
   * against this exact content), `source` (the authoritative source itself says
   * so, e.g. an owner-curated file) or `none` (no approval at all).
   */
  approval: 'recorded' | 'source' | 'none';
  decidedBy?: string;
  decidedAt?: string;
  reason?: string;
  expires?: string;
  /** Mandatory policy: read in full, verbatim, into every context. */
  mandatory: boolean;
}

export interface KnowledgeDocument {
  id: string;
  version: string;
  scope: string;
  category: string;
  title: string;
  body: string;
  sourceRef: string;
  status: 'proposed' | 'approved' | 'rejected' | 'expired';
  contentHash: string;
  provenance?: KnowledgeProvenance;
}

export interface KnowledgeHit {
  document: KnowledgeDocument;
  score: number;
}

export const knowledgeCandidateSchema = z.strictObject({
  category: z.string().min(1),
  title: z.string().min(1).max(500),
  body: z.string().min(1).max(200_000),
  sourceRef: z.string().min(1),
  author: z.string().min(1),
});
export type KnowledgeCandidate = z.infer<typeof knowledgeCandidateSchema>;

export interface KnowledgeProvider {
  readonly source: string;
  capabilities(): Promise<KnowledgeCapabilities>;
  search(scope: Scope, query: string, filters?: KnowledgeFilters): Promise<KnowledgeHit[]>;
  get(scope: Scope, id: string, version?: string): Promise<KnowledgeDocument>;
  propose(scope: Scope, candidate: KnowledgeCandidate, idem: string): Promise<SourceRef>;
}

export const KNOWLEDGE_METHOD_CAPABILITY = {
  search: 'search',
  propose: 'propose',
} as const satisfies Partial<Record<keyof KnowledgeProvider, KnowledgeCapability>>;

/** The error a guarded adapter raises for a method its capabilities rule out. */
export function missingCapability(
  source: string,
  method: string,
  capability: string
): FactoryError {
  return new FactoryError(
    'missing_capability',
    `${source} does not support ${method} (needs capability ${capability})`,
    false,
    { source, method, capability }
  );
}
