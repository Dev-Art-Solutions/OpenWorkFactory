import { createHash } from 'node:crypto';
import {
  type DesignGuidance,
  type EngineeringGate,
  type EngineeringSpec,
  FactoryError,
  type KnowledgeCandidate,
  type KnowledgeProvider,
  type Scope,
  type SourceRef,
  canonicalJson,
  designGuidanceSchema,
  engineeringSpecSchema,
} from '@archon/factory-contracts';
import { specContentHash } from './review-run';

/**
 * Design guidance (roles §6.1 Designer, §6.2 step 3): tokens and rules derived from an approved
 * brief, kept as project knowledge.
 *
 * - **From an approved brief.** The guidance names the spec it serves by id and content hash;
 *   a spec that is not approved, or whose content no longer matches its hash, is refused.
 * - **Self-consistent.** A contrast rule the guidance's own colour tokens break is refused.
 * - **A proposal, never approved by itself.** It enters knowledge through `propose`; the
 *   designer, its author, cannot approve it (the provider refuses), and only an approved
 *   document is ever loaded for use.
 * - **Pinned.** What a developer or a design review used is pinned by knowledge id, version
 *   and content hash. An edit after approval, a rejection, or a newer approved design makes
 *   the pin stale, and a newer design voids the design review gate (G5).
 */

export interface DesignDraft {
  guidance: DesignGuidance;
  candidate: KnowledgeCandidate;
  /** Idempotency key: one proposal per project, design version and content. */
  idem: string;
  /** sha256 of the canonical guidance. */
  guidanceHash: string;
}

export interface DesignPin {
  knowledgeId: string;
  knowledgeVersion: string;
  /** The knowledge document's content hash when it was approved and loaded. */
  contentHash: string;
  designVersion: number;
  guidanceHash: string;
}

export const DESIGN_CATEGORY = 'design-guidance';
const FENCE = /```json owf-design-guidance\n([\s\S]*?)\n```/;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** WCAG relative luminance of a `#rrggbb` colour. */
function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** WCAG contrast ratio between two `#rrggbb` colours, 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Draft guidance for an approved brief, ready to propose as project knowledge. */
export function draftDesignGuidance(input: {
  spec: EngineeringSpec | unknown;
  guidance: unknown;
  author: string;
}): DesignDraft {
  const spec = engineeringSpecSchema.parse(input.spec);
  if (specContentHash(spec) !== spec.contentHash)
    throw new FactoryError(
      'stale_approval',
      'the brief no longer matches what was approved',
      false,
      {
        specId: spec.id,
      }
    );
  const guidance = designGuidanceSchema.parse(input.guidance);
  if (guidance.brief.specId !== spec.id || guidance.brief.specHash !== spec.contentHash)
    throw new FactoryError('conflict', 'the guidance is not for this approved brief', false, {
      brief: guidance.brief,
    });
  for (const rule of guidance.rules) {
    if (rule.check?.kind !== 'min-contrast') continue;
    const ratio = contrastRatio(
      guidance.tokens.color[rule.check.foreground],
      guidance.tokens.color[rule.check.background]
    );
    if (ratio < rule.check.ratio)
      throw new FactoryError(
        'validation_failed',
        `rule ${rule.id}: ${rule.check.foreground} on ${rule.check.background} is ${ratio.toFixed(2)}:1, below ${rule.check.ratio}:1`,
        false,
        { rule: rule.id, ratio }
      );
  }
  const json = canonicalJson(guidance);
  const guidanceHash = sha256(json);
  const lines = [
    `Design guidance v${guidance.version} for project ${guidance.projectId}, from spec ${spec.id} (${spec.contentHash.slice(0, 12)}).`,
    '',
    ...guidance.rules.map(r => `- [${r.area}] ${r.text}`),
    '',
    '```json owf-design-guidance',
    json,
    '```',
  ];
  return {
    guidance,
    guidanceHash,
    idem: `design:${guidance.projectId}:v${guidance.version}:${guidanceHash.slice(0, 16)}`,
    candidate: {
      category: DESIGN_CATEGORY,
      title: `Design guidance v${guidance.version}`,
      body: lines.join('\n'),
      sourceRef: `spec:${spec.id}@${spec.contentHash}`,
      author: input.author,
    },
  };
}

export function proposeDesignGuidance(
  provider: KnowledgeProvider,
  scope: Scope,
  draft: DesignDraft
): Promise<SourceRef> {
  if (scope.projectId !== draft.guidance.projectId)
    throw new FactoryError('cross_scope_reference', 'the guidance belongs to another project');
  return provider.propose(scope, draft.candidate, draft.idem);
}

/** The guidance in an approved document, with the pin of exactly what was loaded. */
export async function loadApprovedDesign(
  provider: KnowledgeProvider,
  scope: Scope,
  ref: { id: string; version: string }
): Promise<{ guidance: DesignGuidance; pin: DesignPin }> {
  const doc = await provider.get(scope, ref.id, ref.version);
  if (doc.category !== DESIGN_CATEGORY)
    throw new FactoryError('validation_failed', `${ref.id} is not design guidance`);
  if (doc.status !== 'approved')
    throw new FactoryError(
      'policy_denied',
      `design guidance ${ref.id}@${ref.version} is ${doc.status}, not approved`,
      false,
      {
        status: doc.status,
      }
    );
  const block = doc.body.match(FENCE);
  if (!block) throw new FactoryError('validation_failed', `${ref.id} holds no guidance block`);
  const guidance = designGuidanceSchema.parse(JSON.parse(block[1]));
  if (guidance.projectId !== scope.projectId)
    throw new FactoryError('cross_scope_reference', 'the guidance belongs to another project');
  return {
    guidance,
    pin: {
      knowledgeId: doc.id,
      knowledgeVersion: doc.version,
      contentHash: doc.contentHash,
      designVersion: guidance.version,
      guidanceHash: sha256(canonicalJson(guidance)),
    },
  };
}

/** Throws `stale_approval` unless the pinned document is still approved with the same content. */
export async function assertDesignPin(provider: KnowledgeProvider, scope: Scope, pin: DesignPin) {
  const doc = await provider.get(scope, pin.knowledgeId, pin.knowledgeVersion);
  if (doc.status !== 'approved' || doc.contentHash !== pin.contentHash)
    throw new FactoryError(
      'stale_approval',
      `the pinned design ${pin.knowledgeId} changed since it was used`,
      false,
      {
        status: doc.status,
        pinned: pin.contentHash,
        current: doc.contentHash,
      }
    );
}

/** The gates a newly approved design voids for a change built and reviewed against `used`. */
export function designInvalidates(used: DesignPin, current: DesignPin): EngineeringGate[] {
  return used.guidanceHash === current.guidanceHash ? [] : ['G5'];
}
