import { FactoryError, type InferenceRequest } from '@archon/factory-contracts';
import {
  type ChatChunk,
  type ChatRequest,
  type ChatResult,
  type ChatToolCall,
  type ChatUsage,
  type OpenAiClientOptions,
  openAiCompatibleClient,
} from './openai-client';
import { profileHonours, type ResolvedProfile } from './profile';

/**
 * A generic OpenAI-compatible provider: any endpoint and model a profile
 * names, with the policy a bare client lacks.
 *
 * Retry: only a retryable failure that happened before the first chunk reached
 * the caller is retried, so a caller never sees output twice. The wait is the
 * server's `Retry-After` when it gave one, else exponential backoff with
 * jitter; a `Retry-After` longer than `maxDelayMs` fails at once instead of
 * holding the run (and its slot) for it. A stream interrupted after output
 * began is never retried here: the caller holds partial output and decides.
 *
 * Budget: a hook is asked before any request is sent and may refuse with
 * `budget_exceeded`; the reservation is settled with the provider's reported
 * usage (and cost, when the profile's model has a price) or released when the
 * call failed before usage was known. Retries do not reserve again.
 */

export interface BudgetEstimate {
  profile: string;
  model: string;
  /** Rough input size: characters / 4. */
  inputTokens: number;
  maxOutputTokens?: number;
}

export interface BudgetReservation {
  settle(actual: ChatUsage & { costUsd?: number }): void | Promise<void>;
  release(): void | Promise<void>;
}

export interface BudgetHook {
  /** Throws `budget_exceeded` (or any FactoryError) to refuse before the request is sent. */
  reserve(estimate: BudgetEstimate): Promise<BudgetReservation>;
}

export interface ModelPrice {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

export interface ProviderRetryPolicy {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** 0..1; 0 makes backoff deterministic. */
  jitter?: number;
}

export interface RetryEvent {
  attempt: number;
  delayMs: number;
  error: FactoryError;
}

export interface OpenAiProviderOptions
  extends Pick<OpenAiClientOptions, 'fetch' | 'includeUsage' | 'headers'> {
  retry?: ProviderRetryPolicy;
  budget?: BudgetHook;
  prices?: Record<string, ModelPrice>;
  /** Vetoes a retry the policy would make, e.g. a busy error the caller's own queue should wait out. */
  shouldRetry?: (error: FactoryError) => boolean;
  /** Observes each retry decision (for metrics and run events). */
  onRetry?: (event: RetryEvent) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export type ProviderChatRequest = ChatRequest & { privacy: InferenceRequest['privacy'] };

export interface OpenAiProvider {
  readonly profile: ResolvedProfile;
  stream(request: ProviderChatRequest): AsyncGenerator<ChatChunk>;
  chat(request: ProviderChatRequest): Promise<ChatResult & { attempts: number; costUsd?: number }>;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function costOf(usage: ChatUsage, price?: ModelPrice): number | undefined {
  if (!price) return undefined;
  return (
    (usage.inputTokens * price.inputPerMillionUsd +
      usage.outputTokens * price.outputPerMillionUsd) /
    1_000_000
  );
}

export function openAiCompatibleProvider(
  profile: ResolvedProfile,
  options: OpenAiProviderOptions = {}
): OpenAiProvider {
  const client = openAiCompatibleClient(profile, {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.includeUsage !== undefined ? { includeUsage: options.includeUsage } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
  });
  const maxAttempts = options.retry?.maxAttempts ?? 3;
  const baseDelayMs = options.retry?.baseDelayMs ?? 500;
  const maxDelayMs = options.retry?.maxDelayMs ?? 30_000;
  const jitter = options.retry?.jitter ?? 0.2;
  const sleep = options.sleep ?? abortableSleep;

  type CallState = { attempts: number; usage?: ChatUsage; started: boolean };

  function guard(request: ProviderChatRequest): void {
    if (!profileHonours(profile.profile, request.privacy))
      throw new FactoryError(
        'policy_denied',
        `profile ${profile.id} (${profile.profile.privacy}) cannot take a ${request.privacy} request`,
        false,
        { profile: profile.id, privacy: request.privacy }
      );
    if (!profile.profile.models.some(m => m.id === request.model))
      throw new FactoryError(
        'missing_capability',
        `profile ${profile.id} has no model ${request.model}`,
        false,
        {
          profile: profile.id,
          model: request.model,
        }
      );
  }

  function delayFor(error: FactoryError, attempt: number): number | 'give_up' {
    const hinted = error.details?.retryAfterMs;
    if (typeof hinted === 'number') return hinted > maxDelayMs ? 'give_up' : hinted;
    const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
    return Math.round(exp * (1 - jitter + Math.random() * jitter * 2));
  }

  /** Streams with retry; reports attempts and usage through `state`. */
  async function* attempts(
    request: ProviderChatRequest,
    state: CallState
  ): AsyncGenerator<ChatChunk> {
    for (let attempt = 1; ; attempt++) {
      state.attempts = attempt;
      try {
        for await (const chunk of client.streamChat(request)) {
          state.started = true;
          if (chunk.type === 'done' && chunk.usage) state.usage = chunk.usage;
          yield chunk;
        }
        return;
      } catch (error) {
        if (!(error instanceof FactoryError)) throw error;
        const cancelled = error.details?.cancelled === true;
        const vetoed = options.shouldRetry ? !options.shouldRetry(error) : false;
        if (state.started || cancelled || !error.retryable || vetoed || attempt >= maxAttempts) {
          throw new FactoryError(error.code, error.message, error.retryable, {
            ...error.details,
            attempts: attempt,
            ...(state.started ? { partialOutput: true } : {}),
          });
        }
        const delay = delayFor(error, attempt);
        if (delay === 'give_up')
          throw new FactoryError(
            error.code,
            `${error.message} (Retry-After beyond ${maxDelayMs} ms; not waiting)`,
            true,
            {
              ...error.details,
              attempts: attempt,
            }
          );
        options.onRetry?.({ attempt, delayMs: delay, error });
        try {
          await sleep(delay, request.signal);
        } catch {
          throw new FactoryError('retryable', `${profile.id}: request cancelled`, false, {
            profile: profile.id,
            cancelled: true,
            attempts: attempt,
          });
        }
      }
    }
  }

  async function* stream(
    request: ProviderChatRequest,
    state: CallState = { attempts: 0, started: false }
  ): AsyncGenerator<ChatChunk> {
    guard(request);
    const inputChars = request.messages.reduce((n, m) => n + m.content.length, 0);
    const reservation = await options.budget?.reserve({
      profile: profile.id,
      model: request.model,
      inputTokens: Math.ceil(inputChars / 4),
      ...(request.maxTokens !== undefined ? { maxOutputTokens: request.maxTokens } : {}),
    });
    let settled = false;
    try {
      yield* attempts(request, state);
      if (reservation && state.usage) {
        const costUsd = costOf(state.usage, options.prices?.[request.model]);
        await reservation.settle({ ...state.usage, ...(costUsd !== undefined ? { costUsd } : {}) });
        settled = true;
      }
    } finally {
      if (reservation && !settled) await reservation.release();
    }
  }

  return {
    profile,
    stream,
    async chat(request) {
      const started = Date.now();
      const text: string[] = [];
      const calls = new Map<number, ChatToolCall>();
      let done: Extract<ChatChunk, { type: 'done' }> | undefined;
      const state: CallState = { attempts: 0, started: false };
      for await (const chunk of stream(request, state)) {
        if (chunk.type === 'text') text.push(chunk.text);
        else if (chunk.type === 'tool_call') {
          const call = calls.get(chunk.index) ?? { id: '', name: '', arguments: '' };
          if (chunk.id) call.id = chunk.id;
          if (chunk.name) call.name += chunk.name;
          if (chunk.arguments) call.arguments += chunk.arguments;
          calls.set(chunk.index, call);
        } else done = chunk;
      }
      const costUsd = done?.usage ? costOf(done.usage, options.prices?.[request.model]) : undefined;
      return {
        text: text.join(''),
        toolCalls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c),
        finishReason: done?.finishReason ?? 'unknown',
        ...(done?.usage ? { usage: done.usage } : {}),
        durationMs: Date.now() - started,
        attempts: state.attempts,
        ...(costUsd !== undefined ? { costUsd } : {}),
      };
    },
  };
}
