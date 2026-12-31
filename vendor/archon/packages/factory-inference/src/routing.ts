import {
  FactoryError,
  type InferenceRequest,
  modelClassSchema,
  type Risk,
} from '@archon/factory-contracts';
import type { z } from 'zod';
import { costOf, type ModelPrice } from './openai-provider';
import { type InferenceProfile, type ModelCapability, profileHonours } from './profile';

/**
 * Model routing policy (05-execution §5.2).
 *
 * The PO classifies a task (risk) and proposes a model class; this policy is
 * authoritative. Risk raises the proposal to a floor and never lowers it, so
 * a PO cannot talk a critical change down to a small model.
 *
 * Order of the ladder: privacy, then capabilities and context, then class
 * floor filter the candidates; what remains is ordered local first, then by
 * class, then by estimated cost. Easy work therefore lands on a local model
 * whenever one qualifies.
 *
 * Escalation is bounded: by `maxEscalations`, by never moving to a lower class
 * than the one that failed, and by `fallbackBudgetUsd`, which every priced
 * escalation draws from (0 means no paid fallback at all). Escalation never
 * leaves the privacy-filtered ladder, so it cannot relax a privacy constraint;
 * a busy plan (`slotsBusy`) and a refusal by policy are not escalated, they go
 * back to the caller.
 */

export type ModelClass = z.infer<typeof modelClassSchema>;
const CLASS_ORDER: readonly ModelClass[] = modelClassSchema.options;
const rank = (c: ModelClass): number => CLASS_ORDER.indexOf(c);

/** One model on one profile, as routing sees it. */
export interface RouteCandidate {
  profile: InferenceProfile;
  model: string;
  modelClass: ModelClass;
  /** Absent: the operator declares no per-request bill (a local model, a plan key). */
  price?: ModelPrice;
}

/** What the PO decided about the task. */
export interface PoClassification {
  risk: Risk;
  proposedClass: ModelClass;
}

export interface RoutingRequest {
  roleId: string;
  privacy: InferenceRequest['privacy'];
  requires: readonly ModelCapability[];
  minContextTokens?: number;
  classification: PoClassification;
  /** Used to estimate the cost of a priced route against the fallback budget. */
  estimatedTokens: { input: number; output: number };
}

export interface RoutingPolicy {
  /** The lowest class each risk may run on. */
  riskFloor: Record<Risk, ModelClass>;
  maxEscalations: number;
  /** USD that escalations of one request may cost in all. 0: no paid fallback. */
  fallbackBudgetUsd: number;
}

export const DEFAULT_ROUTING_POLICY: RoutingPolicy = {
  riskFloor: { low: 'small', medium: 'small', high: 'large', critical: 'reasoning' },
  maxEscalations: 2,
  fallbackBudgetUsd: 0,
};

export interface RouteChoice {
  profileId: string;
  model: string;
  modelClass: ModelClass;
  local: boolean;
  estimatedCostUsd: number;
}

export interface RouteDecision {
  route: RouteChoice;
  /** 0 for the first route, n after the n-th escalation. */
  escalation: number;
  fallbackSpentUsd: number;
  /** Why this route, in order; for the run's evidence. */
  reasons: readonly string[];
  readonly request: RoutingRequest;
  readonly policy: RoutingPolicy;
  /** Qualified candidates not yet tried, in ladder order. */
  readonly remaining: readonly RouteCandidate[];
}

export interface RouteFailure {
  error: FactoryError;
  /** What the failed attempt actually cost, when the provider reported it. */
  actualCostUsd?: number;
}

const isLocal = (c: RouteCandidate): boolean => c.profile.privacy === 'local-only';

function estimateCost(c: RouteCandidate, request: RoutingRequest): number {
  return (
    costOf(
      { inputTokens: request.estimatedTokens.input, outputTokens: request.estimatedTokens.output },
      c.price
    ) ?? 0
  );
}

function choice(c: RouteCandidate, request: RoutingRequest): RouteChoice {
  return {
    profileId: c.profile.id,
    model: c.model,
    modelClass: c.modelClass,
    local: isLocal(c),
    estimatedCostUsd: estimateCost(c, request),
  };
}

const label = (c: RouteCandidate): string => `${c.profile.id}/${c.model}`;

function unfit(c: RouteCandidate, request: RoutingRequest, floor: ModelClass): string | undefined {
  const model = c.profile.models.find(m => m.id === c.model);
  if (!model) return 'not on the profile';
  const missing = request.requires.filter(cap => !model.capabilities.includes(cap));
  if (missing.length > 0) return `lacks ${missing.join(', ')}`;
  if (request.minContextTokens !== undefined) {
    if (model.contextTokens === undefined) return 'context size unknown';
    if (model.contextTokens < request.minContextTokens)
      return `context ${model.contextTokens} < ${request.minContextTokens}`;
  }
  if (rank(c.modelClass) < rank(floor)) return `class ${c.modelClass} below ${floor}`;
  return undefined;
}

/** Chooses the first route for a request, or refuses with the reason. */
export function routeModel(
  request: RoutingRequest,
  candidates: readonly RouteCandidate[],
  policy: RoutingPolicy = DEFAULT_ROUTING_POLICY
): RouteDecision {
  const { risk, proposedClass } = request.classification;
  const riskFloor = policy.riskFloor[risk];
  const floor = rank(riskFloor) > rank(proposedClass) ? riskFloor : proposedClass;
  const reasons = [
    floor === proposedClass
      ? `PO proposed ${proposedClass} at risk ${risk}`
      : `risk ${risk} raised the PO proposal ${proposedClass} to ${floor}`,
  ];

  const allowed = candidates.filter(c => profileHonours(c.profile, request.privacy));
  if (allowed.length === 0)
    throw new FactoryError(
      'policy_denied',
      `no configured model honours privacy ${request.privacy} for role ${request.roleId}`,
      false,
      { privacy: request.privacy, excluded: candidates.map(label) }
    );

  const rejected: Record<string, string> = {};
  const fit = allowed.filter(c => {
    const why = unfit(c, request, floor);
    if (why) rejected[label(c)] = why;
    return !why;
  });
  if (fit.length === 0)
    throw new FactoryError(
      'missing_capability',
      `no suitable model for role ${request.roleId}: need ${floor} or above with ${request.requires.join(', ') || 'no extra capabilities'}`,
      false,
      { floor, requires: [...request.requires], rejected }
    );

  const ladder = [...fit].sort(
    (a, b) =>
      Number(isLocal(b)) - Number(isLocal(a)) ||
      rank(a.modelClass) - rank(b.modelClass) ||
      estimateCost(a, request) - estimateCost(b, request)
  );
  const [first, ...remaining] = ladder as [RouteCandidate, ...RouteCandidate[]];
  reasons.push(
    `${label(first)} (${first.modelClass}, ${isLocal(first) ? 'local' : 'external'}) leads ${ladder.length} qualified`
  );
  return {
    route: choice(first, request),
    escalation: 0,
    fallbackSpentUsd: 0,
    reasons,
    request,
    policy,
    remaining,
  };
}

/** Errors that a better or different model may fix. */
function escalatable(error: FactoryError): boolean {
  if (error.details?.cancelled || error.details?.slotsBusy) return false;
  return ['missing_capability', 'retryable', 'source_unavailable', 'gate_failed'].includes(
    error.code
  );
}

/**
 * The next route after a failed one, or a refusal: the failure itself when no
 * model can fix it, `budget_exceeded` when only priced routes beyond the
 * fallback budget remain, the failure marked final when escalation is spent.
 */
export function escalate(decision: RouteDecision, failure: RouteFailure): RouteDecision {
  const { error } = failure;
  if (!escalatable(error)) throw error;

  const { policy, request } = decision;
  const spent =
    decision.fallbackSpentUsd +
    (decision.escalation > 0 ? (failure.actualCostUsd ?? decision.route.estimatedCostUsd) : 0);
  const cause = {
    failed: `${decision.route.profileId}/${decision.route.model}`,
    cause: error.toRecord(),
  };

  if (decision.escalation >= policy.maxEscalations)
    throw new FactoryError(
      error.code,
      `escalation exhausted after ${decision.escalation} of ${policy.maxEscalations}: ${error.message}`,
      false,
      { ...cause, escalations: decision.escalation }
    );

  const failedRank = rank(decision.route.modelClass);
  const skipped: Record<string, string> = {};
  let overBudget = false;
  const index = decision.remaining.findIndex(c => {
    if (rank(c.modelClass) < failedRank) {
      skipped[label(c)] = `class ${c.modelClass} below the failed ${decision.route.modelClass}`;
      return false;
    }
    const cost = estimateCost(c, request);
    if (spent + cost > policy.fallbackBudgetUsd) {
      overBudget = true;
      skipped[label(c)] =
        `~$${cost.toFixed(4)} exceeds the fallback budget left $${(policy.fallbackBudgetUsd - spent).toFixed(4)}`;
      return false;
    }
    return true;
  });

  if (index < 0) {
    throw new FactoryError(
      overBudget ? 'budget_exceeded' : error.code,
      overBudget
        ? `no escalation within the fallback budget $${policy.fallbackBudgetUsd} after: ${error.message}`
        : `no model left to escalate to after: ${error.message}`,
      false,
      { ...cause, skipped, fallbackSpentUsd: spent }
    );
  }

  const next = decision.remaining[index] as RouteCandidate;
  const route = choice(next, request);
  return {
    route,
    escalation: decision.escalation + 1,
    fallbackSpentUsd: spent,
    reasons: [
      ...decision.reasons,
      `escalated to ${label(next)} (${next.modelClass}, ${route.local ? 'local' : 'external'}) after ${error.code} on ${cause.failed}`,
    ],
    request,
    policy,
    remaining: decision.remaining.slice(index + 1),
  };
}

/**
 * Runs `attempt` on the routed model, escalating on each failure the policy
 * allows. `attempt` is the seam to a provider: it calls the profile the route
 * names and returns the value, with what the call cost when known.
 */
export async function runRouted<T>(
  request: RoutingRequest,
  candidates: readonly RouteCandidate[],
  attempt: (route: RouteChoice) => Promise<{ value: T; costUsd?: number }>,
  policy: RoutingPolicy = DEFAULT_ROUTING_POLICY
): Promise<{ value: T; decision: RouteDecision; costUsd?: number }> {
  let decision = routeModel(request, candidates, policy);
  for (;;) {
    try {
      const { value, costUsd } = await attempt(decision.route);
      return { value, decision, ...(costUsd === undefined ? {} : { costUsd }) };
    } catch (error) {
      if (!(error instanceof FactoryError)) throw error;
      const cost = error.details?.costUsd;
      decision = escalate(decision, {
        error,
        ...(typeof cost === 'number' ? { actualCostUsd: cost } : {}),
      });
    }
  }
}
