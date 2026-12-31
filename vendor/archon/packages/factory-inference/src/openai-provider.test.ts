import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError } from '@archon/factory-contracts';
import type { ChatChunk } from './openai-client';
import { type BudgetHook, openAiCompatibleProvider, type RetryEvent } from './openai-provider';
import { type InferenceProfileInput, parseProfile, resolveProfile } from './profile';

const KEY = 'sk-generic-test-key-0123456789ab';
const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

type Reply =
  | { kind: 'ok'; text?: string; usage?: boolean }
  | { kind: 'status'; status: number; retryAfter?: string; code?: string }
  | { kind: 'interrupt'; afterChunks: number }
  | { kind: 'slow' };

/** A generic OpenAI-compatible server whose replies are scripted per request. */
function fakeServer(script: Reply[]) {
  let call = 0;
  const state = { requests: 0, aborted: 0, bodies: [] as Record<string, unknown>[] };
  const encoder = new TextEncoder();
  const frame = (v: unknown) =>
    encoder.encode(`data: ${typeof v === 'string' ? v : JSON.stringify(v)}\n\n`);
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      state.requests += 1;
      state.bodies.push((await req.json()) as Record<string, unknown>);
      const reply = script[Math.min(call++, script.length - 1)] as Reply;
      if (reply.kind === 'status')
        return Response.json(
          {
            error: {
              message: `status ${reply.status}`,
              type: 'rate_limit_error',
              code: reply.code ?? null,
            },
          },
          {
            status: reply.status,
            headers: reply.retryAfter ? { 'retry-after': reply.retryAfter } : {},
          }
        );
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          if (reply.kind === 'interrupt') {
            for (let i = 0; i < reply.afterChunks; i++)
              controller.enqueue(frame({ choices: [{ index: 0, delta: { content: `p${i} ` } }] }));
            await Bun.sleep(5);
            controller.error(new Error('connection reset by peer'));
            return;
          }
          if (reply.kind === 'slow') {
            for (let i = 0; i < 1_000; i++) {
              controller.enqueue(frame({ choices: [{ index: 0, delta: { content: '.' } }] }));
              await Bun.sleep(5);
            }
            return;
          }
          controller.enqueue(
            frame({
              choices: [
                { index: 0, delta: { content: reply.text ?? 'done' }, finish_reason: 'stop' },
              ],
            })
          );
          if (reply.usage !== false)
            controller.enqueue(
              frame({ choices: [], usage: { prompt_tokens: 1_000, completion_tokens: 500 } })
            );
          controller.enqueue(frame('[DONE]'));
          controller.close();
        },
        cancel() {
          state.aborted += 1;
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/v1`, state };
}

async function profile(url: string, overrides: Partial<InferenceProfileInput> = {}) {
  return resolveProfile(
    parseProfile({
      id: 'generic',
      type: 'openai-compatible',
      endpoint: url,
      privacy: 'approved-external',
      models: [{ id: 'gpt-x', capabilities: ['streaming'] }],
      auth: { secret: 'env:OWF_GENERIC_KEY' },
      ...overrides,
    }),
    { resolve: async () => KEY }
  );
}

const ask = {
  model: 'gpt-x',
  privacy: 'approved_providers' as const,
  messages: [{ role: 'user' as const, content: 'x'.repeat(400) }],
};
const instant = async () => undefined;

function budgetRecorder(limitUsd = 1): BudgetHook & { log: string[]; spentUsd: number } {
  const recorder = {
    log: [] as string[],
    spentUsd: 0,
    async reserve(estimate: { inputTokens: number; model: string }) {
      if (recorder.spentUsd >= limitUsd)
        throw new FactoryError('budget_exceeded', 'project budget spent', false, { limitUsd });
      recorder.log.push(`reserve ${estimate.model} ~${estimate.inputTokens}`);
      return {
        settle(actual: { inputTokens: number; outputTokens: number; costUsd?: number }) {
          recorder.spentUsd += actual.costUsd ?? 0;
          recorder.log.push(
            `settle ${actual.inputTokens}/${actual.outputTokens} $${actual.costUsd}`
          );
        },
        release() {
          recorder.log.push('release');
        },
      };
    },
  };
  return recorder;
}

async function failure(p: Promise<unknown>): Promise<FactoryError> {
  const error = await p.then(
    () => {
      throw new Error('expected failure');
    },
    e => e
  );
  expect(error).toBeInstanceOf(FactoryError);
  return error as FactoryError;
}

describe('configurable endpoint and model', () => {
  test('any profile endpoint and model; key sent, model and stream in the body', async () => {
    const server = fakeServer([{ kind: 'ok', text: 'hi there' }]);
    const provider = openAiCompatibleProvider(await profile(server.url));
    const result = await provider.chat(ask);
    expect(result).toMatchObject({ text: 'hi there', finishReason: 'stop', attempts: 1 });
    expect(server.state.bodies[0]).toMatchObject({ model: 'gpt-x', stream: true });
  });

  test('a model outside the profile or a more private request is refused without a call', async () => {
    const server = fakeServer([{ kind: 'ok' }]);
    const provider = openAiCompatibleProvider(await profile(server.url));
    expect((await failure(provider.chat({ ...ask, model: 'other' }))).code).toBe(
      'missing_capability'
    );
    expect((await failure(provider.chat({ ...ask, privacy: 'local_only' }))).code).toBe(
      'policy_denied'
    );
    expect(server.state.requests).toBe(0);
  });
});

describe('retry', () => {
  test('429 with Retry-After is waited out exactly, then succeeds', async () => {
    const server = fakeServer([
      { kind: 'status', status: 429, retryAfter: '2', code: 'rate_limit_exceeded' },
      { kind: 'ok' },
    ]);
    const waits: number[] = [];
    const retries: RetryEvent[] = [];
    const provider = openAiCompatibleProvider(await profile(server.url), {
      sleep: async ms => {
        waits.push(ms);
      },
      onRetry: e => retries.push(e),
    });
    const result = await provider.chat(ask);
    expect(result.attempts).toBe(2);
    expect(waits).toEqual([2_000]);
    expect(retries[0]?.error.details).toMatchObject({ status: 429, retryAfterMs: 2_000 });
    expect(server.state.requests).toBe(2);
  });

  test('429 without Retry-After backs off exponentially', async () => {
    const server = fakeServer([
      { kind: 'status', status: 429 },
      { kind: 'status', status: 503 },
      { kind: 'ok' },
    ]);
    const waits: number[] = [];
    const provider = openAiCompatibleProvider(await profile(server.url), {
      retry: { baseDelayMs: 100, jitter: 0 },
      sleep: async ms => {
        waits.push(ms);
      },
    });
    expect((await provider.chat(ask)).attempts).toBe(3);
    expect(waits).toEqual([100, 200]);
  });

  test('429 that never clears gives up after maxAttempts with a typed, retryable error', async () => {
    const server = fakeServer([{ kind: 'status', status: 429, code: 'rate_limit_exceeded' }]);
    const provider = openAiCompatibleProvider(await profile(server.url), {
      retry: { maxAttempts: 3 },
      sleep: instant,
    });
    const error = await failure(provider.chat(ask));
    expect(error.code).toBe('retryable');
    expect(error.retryable).toBe(true);
    expect(error.details).toMatchObject({ attempts: 3, providerCode: 'rate_limit_exceeded' });
    expect(server.state.requests).toBe(3);
  });

  test('a Retry-After beyond the limit fails at once instead of holding the run', async () => {
    const server = fakeServer([{ kind: 'status', status: 429, retryAfter: '3600' }]);
    const provider = openAiCompatibleProvider(await profile(server.url), {
      retry: { maxDelayMs: 60_000 },
      sleep: async () => {
        throw new Error('must not sleep');
      },
    });
    const error = await failure(provider.chat(ask));
    expect(error.message).toContain('not waiting');
    expect(error.details).toMatchObject({ retryAfterMs: 3_600_000, attempts: 1 });
    expect(server.state.requests).toBe(1);
  });

  test('a non-retryable error (401) is not retried', async () => {
    const server = fakeServer([{ kind: 'status', status: 401 }]);
    const provider = openAiCompatibleProvider(await profile(server.url), { sleep: instant });
    expect((await failure(provider.chat(ask))).code).toBe('forbidden');
    expect(server.state.requests).toBe(1);
  });
});

describe('interrupted stream', () => {
  test('a stream cut after output began is not retried and says partial output was seen', async () => {
    const server = fakeServer([{ kind: 'interrupt', afterChunks: 2 }, { kind: 'ok' }]);
    const provider = openAiCompatibleProvider(await profile(server.url), { sleep: instant });
    const seen: ChatChunk[] = [];
    const error = await failure(
      (async () => {
        for await (const chunk of provider.stream(ask)) seen.push(chunk);
      })()
    );
    expect(seen).toEqual([
      { type: 'text', text: 'p0 ' },
      { type: 'text', text: 'p1 ' },
    ]);
    expect(error.code).toBe('source_unavailable');
    expect(error.details).toMatchObject({ midStream: true, partialOutput: true, attempts: 1 });
    expect(server.state.requests).toBe(1);
  });

  test('a stream cut before any output is retried transparently', async () => {
    const server = fakeServer([
      { kind: 'interrupt', afterChunks: 0 },
      { kind: 'ok', text: 'second try' },
    ]);
    const provider = openAiCompatibleProvider(await profile(server.url), { sleep: instant });
    const result = await provider.chat(ask);
    expect(result.text).toBe('second try');
    expect(result.attempts).toBe(2);
  });
});

describe('streaming cancellation', () => {
  test('cancel mid-stream stops reading, aborts upstream and is not retried', async () => {
    const server = fakeServer([{ kind: 'slow' }]);
    const provider = openAiCompatibleProvider(
      await profile(server.url, { limits: { maxConcurrentRequests: 1, idleTimeoutMs: 10_000 } }),
      {
        sleep: instant,
      }
    );
    const controller = new AbortController();
    let chunks = 0;
    const error = await failure(
      (async () => {
        for await (const _ of provider.stream({ ...ask, signal: controller.signal })) {
          chunks += 1;
          if (chunks === 3) controller.abort();
        }
      })()
    );
    expect(error.details).toMatchObject({ cancelled: true });
    expect(chunks).toBeLessThan(10);
    expect(server.state.requests).toBe(1);
    for (let i = 0; i < 50 && server.state.aborted === 0; i++) await Bun.sleep(10);
    expect(server.state.aborted).toBe(1);
  });

  test('cancel during a retry wait ends at once', async () => {
    const server = fakeServer([{ kind: 'status', status: 429, retryAfter: '20' }]);
    const provider = openAiCompatibleProvider(await profile(server.url));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const started = Date.now();
    const error = await failure(provider.chat({ ...ask, signal: controller.signal }));
    expect(error.details).toMatchObject({ cancelled: true });
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('budget hooks', () => {
  test('reserve before sending, settle with usage and cost; retries do not reserve again', async () => {
    const server = fakeServer([{ kind: 'status', status: 429, retryAfter: '0' }, { kind: 'ok' }]);
    const budget = budgetRecorder();
    const provider = openAiCompatibleProvider(await profile(server.url), {
      budget,
      prices: { 'gpt-x': { inputPerMillionUsd: 2, outputPerMillionUsd: 8 } },
      sleep: instant,
    });
    const result = await provider.chat(ask);
    expect(result.costUsd).toBeCloseTo(0.006, 10);
    expect(budget.log).toEqual(['reserve gpt-x ~100', 'settle 1000/500 $0.006']);
  });

  test('a refused budget sends nothing', async () => {
    const server = fakeServer([{ kind: 'ok' }]);
    const budget = budgetRecorder(0);
    const provider = openAiCompatibleProvider(await profile(server.url), { budget });
    expect((await failure(provider.chat(ask))).code).toBe('budget_exceeded');
    expect(server.state.requests).toBe(0);
  });

  test('a failed call releases its reservation', async () => {
    const server = fakeServer([{ kind: 'interrupt', afterChunks: 1 }]);
    const budget = budgetRecorder();
    const provider = openAiCompatibleProvider(await profile(server.url), {
      budget,
      sleep: instant,
    });
    await failure(provider.chat(ask));
    expect(budget.log).toEqual(['reserve gpt-x ~100', 'release']);
  });

  test('a consumer that stops reading releases too', async () => {
    const server = fakeServer([{ kind: 'slow' }]);
    const budget = budgetRecorder();
    const provider = openAiCompatibleProvider(await profile(server.url), { budget });
    for await (const _ of provider.stream(ask)) break;
    expect(budget.log).toEqual(['reserve gpt-x ~100', 'release']);
  });
});
