import { FactoryError } from '@archon/factory-contracts';
import contract from './fixtures/openscale-contract.json';
import type { ChatChunk, ChatResult } from './openai-client';
import {
  type OpenAiProviderOptions,
  openAiCompatibleProvider,
  type ProviderChatRequest,
} from './openai-provider';
import { hostAllowed, type ResolvedProfile } from './profile';

/**
 * OpenScale, optional, with the user's own key. Every rule here comes from the
 * official pages recorded in `fixtures/openscale-contract.json`:
 *
 * - OpenAI-compatible at `https://api.openscale.so/v1`, Bearer key.
 * - A plan key (`sk-openscale-plan-…`) never bills the balance; a model the
 *   plan does not include, fast mode included, is `400 model_not_in_plan`.
 *   A pay-as-you-go key (`sk-openscale-…`) bills every request.
 * - When every slot of a plan is busy a call waits, unless it sends
 *   `X-Wait-For-Slot: false`; then it gets `429 plan_slots_busy` with
 *   `Retry-After` at once. Pay-as-you-go keys ignore the header.
 * - Unlimited plans are for the subscriber's own agents only: no apps, no
 *   shared keys, no resale.
 *
 * What OWF does with that:
 * - Fail fast is on by default: OWF has its own queue (P04-03 slots), and
 *   waiting in OpenScale's queue as well would queue twice and hold an OWF
 *   slot while idle. A busy 429 is returned to the caller as retryable with
 *   `retryAfterMs`, not retried inside the provider.
 * - No hidden paid usage: a pay-as-you-go key, or a fast/priority model, is
 *   refused unless the operator set `allowPaid`; a plan-key refusal
 *   (`model_not_in_plan`) is final and never retried with another key or model.
 * - A plan key needs `personalUseAcknowledged`: the operator confirms this is
 *   their own agents, per the terms. OWF does not share it.
 */

export const OPENSCALE_CONTRACT = contract;

export type OpenScaleKeyKind = 'plan' | 'payg';

export interface OpenScaleOptions extends Omit<OpenAiProviderOptions, 'headers' | 'shouldRetry'> {
  /** Which kind of key the profile's secret is; checked against the documented prefixes. */
  keyKind: OpenScaleKeyKind;
  /** Send `X-Wait-For-Slot: false` (plan keys). Default true. */
  failFast?: boolean;
  /** Allow requests that bill the balance (pay-as-you-go key, fast mode). Default false. */
  allowPaid?: boolean;
  /** Required for a plan key: the operator confirms personal, own-agent use. */
  personalUseAcknowledged?: boolean;
  /** Hosts accepted for the endpoint; defaults to the documented API host. */
  allowedHosts?: readonly string[];
}

export interface OpenScaleProvider {
  readonly keyKind: OpenScaleKeyKind;
  readonly failFast: boolean;
  stream(request: ProviderChatRequest): AsyncGenerator<ChatChunk>;
  chat(request: ProviderChatRequest): Promise<ChatResult & { attempts: number; costUsd?: number }>;
}

const API_HOST = new URL(contract.baseUrl.value).hostname;

function isPaidModel(model: string): boolean {
  return model.endsWith(contract.paidVariants.fastModelSuffix);
}

function translate(error: unknown): unknown {
  if (!(error instanceof FactoryError)) return error;
  const code = error.details?.providerCode;
  if (code === contract.keyKinds.plan.otherModels.code)
    return new FactoryError(
      'policy_denied',
      `${error.message} — the plan does not include this model; OWF does not switch to a paid key or another model`,
      false,
      { ...error.details }
    );
  if (code === contract.slots.busy.code)
    return new FactoryError('retryable', error.message, true, {
      ...error.details,
      slotsBusy: true,
    });
  return error;
}

export function openScaleProvider(
  profile: ResolvedProfile,
  options: OpenScaleOptions
): OpenScaleProvider {
  const p = profile.profile;
  if (p.type !== 'openscale')
    throw new FactoryError('validation_failed', `profile ${p.id} is ${p.type}, not openscale`);
  const host = new URL(p.endpoint).hostname;
  if (!hostAllowed(host, options.allowedHosts ?? [API_HOST]))
    throw new FactoryError(
      'validation_failed',
      `openscale profile ${p.id} points at ${host}, not ${API_HOST}`
    );
  if (!p.auth)
    throw new FactoryError(
      'validation_failed',
      `openscale profile ${p.id} needs auth.secret (the user's own key)`
    );

  // The key kind decides billing; check the declared kind against the documented prefixes.
  const presented = profile.authHeaders()[p.auth.header]?.replace(/^Bearer /, '') ?? '';
  const planPrefix = contract.keyKinds.plan.prefix;
  const paygPrefix = contract.keyKinds.payg.prefix;
  const actual: OpenScaleKeyKind | undefined = presented.startsWith(planPrefix)
    ? 'plan'
    : presented.startsWith(paygPrefix)
      ? 'payg'
      : undefined;
  if (actual && actual !== options.keyKind)
    throw new FactoryError(
      'validation_failed',
      `openscale profile ${p.id}: declared a ${options.keyKind} key but the key is a ${actual} key`,
      false,
      { profile: p.id }
    );
  if (options.keyKind === 'payg' && !options.allowPaid)
    throw new FactoryError(
      'policy_denied',
      `openscale profile ${p.id}: a pay-as-you-go key bills every request; set allowPaid to use it`,
      false,
      { profile: p.id }
    );
  if (options.keyKind === 'plan' && !options.personalUseAcknowledged)
    throw new FactoryError(
      'policy_denied',
      `openscale profile ${p.id}: plan keys are for the subscriber's own agents only (OpenScale terms §5); set personalUseAcknowledged`,
      false,
      { profile: p.id }
    );
  for (const model of p.models)
    if (isPaidModel(model.id) && !options.allowPaid)
      throw new FactoryError(
        'policy_denied',
        `openscale profile ${p.id}: ${model.id} is paid fast mode; set allowPaid`,
        false,
        {
          profile: p.id,
          model: model.id,
        }
      );

  const failFast = options.failFast ?? true;
  const {
    keyKind: _k,
    failFast: _f,
    allowPaid: _a,
    personalUseAcknowledged: _pu,
    allowedHosts: _h,
    ...rest
  } = options;
  const provider = openAiCompatibleProvider(profile, {
    ...rest,
    ...(failFast && options.keyKind === 'plan'
      ? { headers: { [contract.slots.failFastHeader.name]: contract.slots.failFastHeader.value } }
      : {}),
    // A busy plan is waited out by OWF's own queue, not by sleeping here on a held slot.
    shouldRetry: error => !(failFast && error.details?.providerCode === contract.slots.busy.code),
  });

  return {
    keyKind: options.keyKind,
    failFast,
    async *stream(request) {
      try {
        yield* provider.stream(request);
      } catch (error) {
        throw translate(error);
      }
    },
    async chat(request) {
      try {
        return await provider.chat(request);
      } catch (error) {
        throw translate(error);
      }
    },
  };
}
