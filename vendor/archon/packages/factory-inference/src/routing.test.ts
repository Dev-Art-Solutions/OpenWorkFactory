import { describe, expect, test } from 'bun:test';
import { FactoryError } from '@archon/factory-contracts';
import { type InferenceProfileInput, type ModelCapability, parseProfile } from './profile';
import {
  DEFAULT_ROUTING_POLICY,
  escalate,
  type ModelClass,
  type RouteCandidate,
  type RouteChoice,
  type RouteDecision,
  type RoutingPolicy,
  type RoutingRequest,
  routeModel,
  runRouted,
} from './routing';

function candidate(
  id: string,
  type: InferenceProfileInput['type'],
  endpoint: string,
  privacy: InferenceProfileInput['privacy'],
  model: string,
  modelClass: ModelClass,
  capabilities: ModelCapability[],
  contextTokens: number,
  price?: RouteCandidate['price']
): RouteCandidate {
  const profile = parseProfile({
    id,
    type,
    endpoint,
    privacy,
    models: [{ id: model, capabilities, contextTokens }],
  });
  return { profile, model, modelClass, ...(price ? { price } : {}) };
}

const CODE: ModelCapability[] = ['code', 'tool_calling', 'streaming'];
const localSmall = candidate(
  'ollama',
  'ollama',
  'http://127.0.0.1:11434',
  'local-only',
  'coder-small',
  'small',
  CODE,
  32_000
);
const localMedium = candidate(
  'ollama-big',
  'ollama',
  'http://127.0.0.1:11435',
  'local-only',
  'coder-medium',
  'medium',
  [...CODE, 'structured_output'],
  64_000
);
const privateLarge = candidate(
  'inferhub',
  'inferhub-coordinator',
  'https://inferhub.internal.example/v1',
  'trusted-private',
  'big-coder',
  'large',
  [...CODE, 'structured_output'],
  128_000
);
const externalLarge = candidate(
  'vendor',
  'openai-compatible',
  'https://api.vendor.example/v1',
  'approved-external',
  'vendor-large',
  'large',
  [...CODE, 'structured_output'],
  200_000,
  { inputPerMillionUsd: 3, outputPerMillionUsd: 15 }
);
const externalReasoning = candidate(
  'vendor-r',
  'openai-compatible',
  'https://api.vendor.example/v1',
  'approved-external',
  'vendor-reasoning',
  'reasoning',
  [...CODE, 'structured_output', 'reasoning'],
  200_000,
  { inputPerMillionUsd: 15, outputPerMillionUsd: 75 }
);
const publicMedium = candidate(
  'community',
  'openai-compatible',
  'https://free.example/v1',
  'public',
  'open-medium',
  'medium',
  CODE,
  32_000,
  { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.1 }
);
const ALL = [externalReasoning, publicMedium, externalLarge, privateLarge, localMedium, localSmall];

function request(overrides: Partial<RoutingRequest> = {}): RoutingRequest {
  return {
    roleId: 'implementer',
    privacy: 'any_provider',
    requires: ['code', 'tool_calling'],
    classification: { risk: 'low', proposedClass: 'small' },
    // 100k in + 20k out: vendor-large ≈ $0.60, vendor-reasoning ≈ $3.00
    estimatedTokens: { input: 100_000, output: 20_000 },
    ...overrides,
  };
}

const at = (d: RouteDecision): string => `${d.route.profileId}/${d.route.model}`;
const policy = (overrides: Partial<RoutingPolicy> = {}): RoutingPolicy => ({
  ...DEFAULT_ROUTING_POLICY,
  ...overrides,
});
const quality = () => new FactoryError('gate_failed', 'tests still red', false);

function refusal(fn: () => unknown): FactoryError {
  try {
    fn();
  } catch (error) {
    if (error instanceof FactoryError) return error;
    throw error;
  }
  throw new Error('expected a FactoryError');
}

describe('PO tier and risk classification', () => {
  test('an easy low-risk task goes to the smallest local model', () => {
    const d = routeModel(request(), ALL);
    expect(at(d)).toBe('ollama/coder-small');
    expect(d.route).toMatchObject({ local: true, modelClass: 'small', estimatedCostUsd: 0 });
    expect(d.reasons[0]).toBe('PO proposed small at risk low');
  });

  test('risk raises the PO proposal to its floor and never lowers it', () => {
    const critical = routeModel(
      request({ classification: { risk: 'critical', proposedClass: 'small' } }),
      ALL,
      policy({ fallbackBudgetUsd: 10 })
    );
    expect(at(critical)).toBe('vendor-r/vendor-reasoning');
    expect(critical.reasons[0]).toBe('risk critical raised the PO proposal small to reasoning');

    const ambitious = routeModel(
      request({ classification: { risk: 'low', proposedClass: 'large' } }),
      ALL
    );
    expect(ambitious.route.modelClass).toBe('large');
  });

  test('local first: a local model of the required class wins over a cheaper external one', () => {
    const d = routeModel(
      request({ classification: { risk: 'medium', proposedClass: 'medium' } }),
      ALL
    );
    expect(at(d)).toBe('ollama-big/coder-medium');
    // then the ladder climbs by class, unpriced before priced within a class
    expect(d.remaining.map(c => c.profile.id)).toEqual([
      'community',
      'inferhub',
      'vendor',
      'vendor-r',
    ]);
  });
});

describe('privacy', () => {
  test('a request no configured model can keep private is denied, not relaxed', () => {
    const error = refusal(() =>
      routeModel(request({ privacy: 'local_only' }), [privateLarge, externalLarge])
    );
    expect(error.code).toBe('policy_denied');
    expect(error.details).toMatchObject({ privacy: 'local_only' });
  });

  test('approved_providers never reaches a public endpoint, even by escalation', () => {
    let d = routeModel(
      request({ privacy: 'approved_providers' }),
      ALL,
      policy({ maxEscalations: 9, fallbackBudgetUsd: 100 })
    );
    const seen = [at(d)];
    for (;;) {
      try {
        d = escalate(d, { error: quality() });
        seen.push(at(d));
      } catch {
        break;
      }
    }
    expect(seen).not.toContain('community/open-medium');
    expect(seen).toEqual([
      'ollama/coder-small',
      'ollama-big/coder-medium',
      'inferhub/big-coder',
      'vendor/vendor-large',
      'vendor-r/vendor-reasoning',
    ]);
  });

  test('local_only escalates only among local models', () => {
    const d = routeModel(
      request({ privacy: 'local_only' }),
      ALL,
      policy({ fallbackBudgetUsd: 100 })
    );
    const next = escalate(d, { error: quality() });
    expect(at(next)).toBe('ollama-big/coder-medium');
    const error = refusal(() => escalate(next, { error: quality() }));
    expect(error.code).toBe('gate_failed');
    expect(error.message).toContain('no model left');
  });
});

describe('no suitable model', () => {
  test('missing capability lists why each candidate was rejected', () => {
    const error = refusal(() => routeModel(request({ requires: ['vision'] }), ALL));
    expect(error.code).toBe('missing_capability');
    expect(error.message).toContain('no suitable model');
    expect((error.details?.rejected as Record<string, string>)['ollama/coder-small']).toBe(
      'lacks vision'
    );
  });

  test('context and class floor are part of suitability', () => {
    const error = refusal(() =>
      routeModel(
        request({
          minContextTokens: 100_000,
          classification: { risk: 'high', proposedClass: 'medium' },
        }),
        [localSmall, localMedium, publicMedium]
      )
    );
    expect(error.code).toBe('missing_capability');
    expect(error.details?.rejected).toEqual({
      'ollama/coder-small': 'context 32000 < 100000',
      'ollama-big/coder-medium': 'context 64000 < 100000',
      'community/open-medium': 'context 32000 < 100000',
    });
    expect(error.details?.floor).toBe('large');
  });
});

describe('bounded escalation and fallback budget', () => {
  const large = request({
    privacy: 'approved_providers',
    classification: { risk: 'high', proposedClass: 'large' },
  });

  test('the default budget is 0: no paid fallback after the free route fails', () => {
    const d = routeModel(large, ALL);
    expect(at(d)).toBe('inferhub/big-coder');
    const error = refusal(() => escalate(d, { error: quality() }));
    expect(error.code).toBe('budget_exceeded');
    expect(Object.keys(error.details?.skipped as object)).toEqual([
      'vendor/vendor-large',
      'vendor-r/vendor-reasoning',
    ]);
  });

  test('a budget that covers one paid step allows that step and no more', () => {
    const d = routeModel(large, ALL, policy({ fallbackBudgetUsd: 1 }));
    const paid = escalate(d, { error: quality() });
    expect(at(paid)).toBe('vendor/vendor-large');
    expect(paid.route.estimatedCostUsd).toBeCloseTo(0.6, 6);
    // the failed paid attempt cost $0.55; reasoning (~$3) no longer fits in $0.45
    const error = refusal(() => escalate(paid, { error: quality(), actualCostUsd: 0.55 }));
    expect(error.code).toBe('budget_exceeded');
    expect(error.details?.fallbackSpentUsd).toBeCloseTo(0.55, 6);
  });

  test('maxEscalations bounds the ladder even with budget to spare', () => {
    const d = routeModel(request(), ALL, policy({ maxEscalations: 1, fallbackBudgetUsd: 100 }));
    const once = escalate(d, { error: quality() });
    const error = refusal(() => escalate(once, { error: quality() }));
    expect(error.code).toBe('gate_failed');
    expect(error.retryable).toBe(false);
    expect(error.message).toContain('escalation exhausted after 1 of 1');
  });

  test('a busy plan, a cancel and a policy refusal are handed back, not escalated', () => {
    const d = routeModel(request(), ALL, policy({ fallbackBudgetUsd: 100 }));
    for (const error of [
      new FactoryError('retryable', 'plan busy', true, { slotsBusy: true, retryAfterMs: 3000 }),
      new FactoryError('source_unavailable', 'cancelled', false, { cancelled: true }),
      new FactoryError('policy_denied', 'nope', false),
      new FactoryError('forbidden', 'bad key', false),
    ])
      expect(refusal(() => escalate(d, { error }))).toBe(error);
  });

  test('escalation never moves below the class that failed', () => {
    const d = routeModel(
      request({ classification: { risk: 'low', proposedClass: 'medium' } }),
      [localMedium, privateLarge, publicMedium],
      policy({ fallbackBudgetUsd: 100 })
    );
    // ladder: local medium, community medium, inferhub large
    const next = escalate(d, { error: quality() });
    expect(at(next)).toBe('community/open-medium');
    const after = escalate(next, { error: quality() });
    expect(at(after)).toBe('inferhub/big-coder');
  });
});

describe('runRouted', () => {
  test('runs on the routed model, escalates on failure and records why', async () => {
    const calls: string[] = [];
    const result = await runRouted(
      request({ privacy: 'approved_providers' }),
      ALL,
      async (route: RouteChoice) => {
        calls.push(route.model);
        if (route.local) throw new FactoryError('missing_capability', 'cannot call tools', false);
        return { value: `done by ${route.model}`, costUsd: 0 };
      },
      policy({ maxEscalations: 3 })
    );
    expect(calls).toEqual(['coder-small', 'coder-medium', 'big-coder']);
    expect(result.value).toBe('done by big-coder');
    expect(result.decision.escalation).toBe(2);
    expect(result.decision.reasons.at(-1)).toContain('escalated to inferhub/big-coder');
  });

  test('a non-factory error is not escalated', async () => {
    let calls = 0;
    const attempt = async (): Promise<{ value: string }> => {
      calls += 1;
      throw new TypeError('bug');
    };
    await expect(runRouted(request(), ALL, attempt)).rejects.toThrow('bug');
    expect(calls).toBe(1);
  });
});
