import { z } from 'zod';
import { idSchema, refSchema, timestampSchema } from './ids';
import { definitionIdSchema } from './role';

/**
 * The Harness2 sidecar protocol (P11-02): one experiment manifest in, one result out.
 *
 * The manifest is scoped: one workspace, one project, one role version, one sanitised
 * snapshot. It carries references and digests, never secrets: the model credential is a
 * reference the sidecar resolves through its approved slot. The edit categories are the only
 * parts of a role's harness an experiment may change. Security, permissions, required
 * gates, approval rules, trusted commands and quotas are not categories, so no manifest can
 * ask for them and no result may claim to have changed them.
 *
 * Both documents carry `protocolVersion`; a sidecar that speaks another version is refused
 * (`version_unsupported`), never coerced.
 */

export const HARNESS_PROTOCOL_VERSION = 1 as const;

/** Parts of a role harness an experiment may edit. Guardrails are deliberately absent. */
export const HARNESS_EDIT_CATEGORIES = [
  'system_prompt',
  'memory',
  'tool_guidance',
  'subagents',
  'skills',
  'scripts',
  'plugins',
] as const;
export type HarnessEditCategory = (typeof HARNESS_EDIT_CATEGORIES)[number];

/** Stable sidecar error codes; the client maps each to a FactoryError code. */
export const HARNESS_ERROR_CODES = [
  'disabled',
  'unauthorized',
  'timeout',
  'cancelled',
  'malformed_result',
  'version_unsupported',
  'scope_violation',
  'budget_exceeded',
  'unavailable',
  'sidecar_failed',
] as const;
export type HarnessErrorCode = (typeof HARNESS_ERROR_CODES)[number];

const sha256 = z.string().regex(/^[0-9a-f]{64}$/, 'lowercase sha256 hex');

export const harnessManifestSchema = z.strictObject({
  protocolVersion: z.literal(HARNESS_PROTOCOL_VERSION),
  /** One experiment; the result must echo it. */
  experimentId: idSchema,
  workspaceId: idSchema,
  projectId: idSchema,
  role: z.strictObject({ id: definitionIdSchema, version: z.number().int().min(1) }),
  /** The sanitised task and context snapshot; the sidecar sees nothing outside it. */
  snapshot: z.strictObject({ ref: refSchema, sha256 }),
  /** Completed or offline runs the candidates are compared against. */
  baselineRunIds: z.array(idSchema).min(1).max(32),
  editCategories: z
    .array(z.enum(HARNESS_EDIT_CATEGORIES))
    .min(1)
    .refine(a => new Set(a).size === a.length, 'duplicate edit category'),
  caps: z.strictObject({
    k: z.number().int().min(1).max(8),
    maxCostUsd: z.number().min(0).max(1000),
    timeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(24 * 3600 * 1000),
  }),
  evaluationSuiteRefs: z.array(refSchema).min(1).max(32),
  /** The approved model slot and credential, by reference only. */
  modelSlotRef: refSchema,
  issuedAt: timestampSchema,
});
export type HarnessManifest = z.infer<typeof harnessManifestSchema>;

const harnessErrorSchema = z.strictObject({
  code: z.enum(HARNESS_ERROR_CODES),
  message: z.string().max(4000),
});

export const harnessCandidateSchema = z.strictObject({
  label: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  parent: z.strictObject({ id: definitionIdSchema, version: z.number().int().min(1) }),
  editCategories: z.array(z.enum(HARNESS_EDIT_CATEGORIES)).min(1),
  diffSha256: sha256,
  treeSha256: sha256,
  /** Where the candidate tree was left for review; untrusted until reviewed. */
  artifactRef: refSchema,
});

export const harnessProbeSchema = z.strictObject({
  candidate: z.string().min(1),
  runRef: refSchema,
  delivered: z.boolean(),
  metrics: z.record(z.string(), z.number()),
});

export const harnessResultSchema = z.strictObject({
  protocolVersion: z.literal(HARNESS_PROTOCOL_VERSION),
  experimentId: idSchema,
  status: z.enum(['completed', 'failed']),
  candidates: z.array(harnessCandidateSchema).max(32),
  probes: z.array(harnessProbeSchema).max(256),
  metrics: z.strictObject({ costUsd: z.number().min(0), rollouts: z.number().int().min(0) }),
  reflection: z.string().max(20000),
  recommendation: z.enum(['adopt', 'reject', 'none']),
  /** Candidate label recommended for adoption; only with `adopt`. */
  recommended: z.string().optional(),
  errors: z.array(harnessErrorSchema).max(32),
});
export type HarnessResult = z.infer<typeof harnessResultSchema>;

/** A result that is well-formed on its own but not an answer to this manifest. */
export interface HarnessResultProblem {
  code:
    | 'experiment_mismatch'
    | 'category_not_permitted'
    | 'wrong_parent'
    | 'over_budget'
    | 'unknown_candidate'
    | 'recommendation_invalid';
  detail: string;
}

/**
 * Check a parsed result against the manifest it answers: same experiment, same role as the
 * parent, only permitted edit categories, within the cost and rollout caps (the upstream
 * ledger spends R = 4k rollouts), probes and recommendation naming real candidates.
 */
export function checkHarnessResult(
  manifest: HarnessManifest,
  result: HarnessResult
): HarnessResultProblem[] {
  const problems: HarnessResultProblem[] = [];
  if (result.experimentId !== manifest.experimentId)
    problems.push({ code: 'experiment_mismatch', detail: result.experimentId });
  const permitted = new Set<string>(manifest.editCategories);
  const labels = new Set<string>();
  for (const c of result.candidates) {
    labels.add(c.label);
    for (const cat of c.editCategories)
      if (!permitted.has(cat))
        problems.push({ code: 'category_not_permitted', detail: `${c.label}:${cat}` });
    if (c.parent.id !== manifest.role.id || c.parent.version !== manifest.role.version)
      problems.push({
        code: 'wrong_parent',
        detail: `${c.label}:${c.parent.id}@${c.parent.version}`,
      });
  }
  if (result.metrics.costUsd > manifest.caps.maxCostUsd)
    problems.push({ code: 'over_budget', detail: `cost ${result.metrics.costUsd}` });
  if (result.metrics.rollouts > 4 * manifest.caps.k)
    problems.push({ code: 'over_budget', detail: `rollouts ${result.metrics.rollouts}` });
  for (const p of result.probes)
    if (!labels.has(p.candidate) && p.candidate !== 'baseline')
      problems.push({ code: 'unknown_candidate', detail: p.candidate });
  const adopt = result.recommendation === 'adopt';
  if (
    adopt !== (result.recommended !== undefined) ||
    (adopt && !labels.has(result.recommended ?? ''))
  )
    problems.push({ code: 'recommendation_invalid', detail: String(result.recommended) });
  if (result.status === 'failed' && adopt)
    problems.push({ code: 'recommendation_invalid', detail: 'failed experiment recommends adopt' });
  return problems;
}
