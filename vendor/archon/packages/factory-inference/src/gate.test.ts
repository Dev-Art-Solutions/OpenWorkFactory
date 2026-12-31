/**
 * P04-GATE acceptance, end to end over real HTTP: fake OpenAI-compatible
 * servers on loopback, the real slots, providers and routing policy. Each
 * case names the gate line it proves; the unit suites prove the parts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { FactoryError } from '@archon/factory-contracts';
import { toolCapacityPool, withToolPermit } from './capacity';
import { openAiCompatibleProvider } from './openai-provider';
import { openScaleProvider } from './openscale';
import {
  type InferenceProfileInput,
  parseProfile,
  type ResolvedProfile,
  resolveProfile,
} from './profile';
import { type RouteCandidate, type RoutingRequest, routeModel, runRouted } from './routing';
import { inferenceSlotKeys, inferenceSlotPool, streamWithPermit } from './slots';

const KEY = 'sk-gate-secret-0123456789abcdef';
const PLAN_KEY = 'sk-openscale-plan-gate000000000000000';

const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

type Mode =
  | { kind: 'slow'; chunks: number; everyMs: number }
  | { kind: 'status'; status: number; code?: string; retryAfter?: string };

/** One fake upstream; records every request, in-flight count and aborts. */
function upstream(mode: Mode) {
  const state = { requests: 0, inFlight: 0, peak: 0, aborted: 0, at: [] as number[] };
  const encoder = new TextEncoder();
  const frame = (v: unknown) =>
    encoder.encode(`data: ${typeof v === 'string' ? v : JSON.stringify(v)}\n\n`);
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      state.requests += 1;
      state.at.push(performance.now());
      await req.text();
      if (mode.kind === 'status')
        return Response.json(
          { error: { message: `status ${mode.status}`, code: mode.code ?? null } },
          {
            status: mode.status,
            headers: mode.retryAfter ? { 'retry-after': mode.retryAfter } : {},
          }
        );
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          state.inFlight -= 1;
        }
      };
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (let i = 0; i < mode.chunks && !done; i++) {
            controller.enqueue(frame({ choices: [{ index: 0, delta: { content: '.' } }] }));
            await Bun.sleep(mode.everyMs);
          }
          if (done) return;
          controller.enqueue(frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
          controller.enqueue(frame('[DONE]'));
          finish();
          controller.close();
        },
        cancel() {
          state.aborted += 1;
          finish();
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/v1`, state };
}

async function profileAt(
  id: string,
  url: string,
  overrides: Partial<InferenceProfileInput> = {},
  key = KEY
): Promise<ResolvedProfile> {
  return resolveProfile(
    parseProfile({
      id,
      type: 'openai-compatible',
      endpoint: url,
      privacy: 'approved-external',
      limits: { maxConcurrentRequests: 2 },
      models: [{ id: 'm', capabilities: ['streaming', 'code', 'tool_calling'] }],
      auth: { secret: 'env:OWF_GATE_KEY' },
      ...overrides,
    }),
    { resolve: async () => key }
  );
}

const ask = (privacy: 'local_only' | 'approved_providers' | 'any_provider' = 'any_provider') => ({
  model: 'm',
  privacy,
  messages: [{ role: 'user' as const, content: 'hello' }],
});

async function settle<T>(p: Promise<T>): Promise<T | FactoryError> {
  return p.catch(error => {
    if (error instanceof FactoryError) return error;
    throw error;
  });
}

async function until(check: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not reached');
    await Bun.sleep(5);
  }
}

describe('gate: queue and slots', () => {
  test('12 requests on a 2-slot profile: 2 in flight, 10 queued; a cancel frees a slot to the queue', async () => {
    const server = upstream({ kind: 'slow', chunks: 20, everyMs: 10 });
    const profile = await profileAt('p', server.url);
    const provider = openAiCompatibleProvider(profile);
    const pool = inferenceSlotPool([profile.profile]);
    const controllers = Array.from({ length: 12 }, () => new AbortController());
    const runs = controllers.map((controller, i) =>
      settle(
        (async () => {
          let chunks = 0;
          for await (const chunk of streamWithPermit(
            pool,
            {
              keys: inferenceSlotKeys(profile.profile, 'm'),
              project: `p${i % 3}`,
              signal: controller.signal,
            },
            signal => provider.stream({ ...ask(), ...(signal ? { signal } : {}) })
          ))
            if (chunk.type === 'text') chunks += 1;
          return chunks;
        })()
      )
    );

    await until(() => server.state.inFlight === 2);
    expect(pool.stats()).toMatchObject({ active: 2, queued: 10 });

    const requestsBefore = server.state.requests;
    // the first two runs hold the slots; cancel one of them mid-stream
    controllers[0]?.abort();
    await until(() => server.state.requests === requestsBefore + 1);
    expect(server.state.aborted).toBe(1);
    expect(pool.stats()).toMatchObject({ active: 2, queued: 9 });

    const results = await Promise.all(runs);
    const cancelled = results.filter(r => r instanceof FactoryError) as FactoryError[];
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]?.details?.cancelled).toBe(true);
    expect(results.filter(r => r === 20)).toHaveLength(11);
    expect(server.state.peak).toBe(2);
    expect(pool.stats()).toMatchObject({ active: 0, queued: 0, peakActive: 2 });
  });

  test('backoff prevents spin: retries of a 429 are spaced out and bounded', async () => {
    const server = upstream({ kind: 'status', status: 429 });
    const provider = openAiCompatibleProvider(await profileAt('p', server.url), {
      retry: { maxAttempts: 4, baseDelayMs: 40, jitter: 0 },
    });
    const error = await settle(provider.chat(ask()));
    expect((error as FactoryError).code).toBe('retryable');
    expect(server.state.requests).toBe(4);
    const gaps = server.state.at.slice(1).map((t, i) => t - (server.state.at[i] as number));
    expect(gaps[0]).toBeGreaterThanOrEqual(35);
    expect(gaps[1]).toBeGreaterThanOrEqual(75);
    expect(gaps[2]).toBeGreaterThanOrEqual(155);
  });

  test('tool work runs in its own pool while every inference slot is taken', async () => {
    const server = upstream({ kind: 'slow', chunks: 15, everyMs: 10 });
    const profile = await profileAt('p', server.url);
    const provider = openAiCompatibleProvider(profile);
    const inference = inferenceSlotPool([profile.profile]);
    const tools = toolCapacityPool({ cpu: 2, browser: 1 });
    const streams = [1, 2].map(() =>
      (async () => {
        for await (const _ of streamWithPermit(
          inference,
          { keys: inferenceSlotKeys(profile.profile, 'm'), project: 'p' },
          signal => provider.stream({ ...ask(), ...(signal ? { signal } : {}) })
        ));
      })()
    );
    await until(() => server.state.inFlight === 2);
    const started = performance.now();
    const ran = await withToolPermit(tools, { keys: ['tool:cpu'], project: 'p' }, async () => {
      expect(inference.stats().active).toBe(2);
      return 'tool ran';
    });
    expect(ran).toBe('tool ran');
    expect(performance.now() - started).toBeLessThan(50);
    expect(inference.stats().active).toBe(2);
    await Promise.all(streams);
  });
});

describe('gate: privacy, plans and capabilities', () => {
  test('local-only never reaches an external endpoint, even when the local model errors', async () => {
    const local = upstream({ kind: 'status', status: 500 });
    const external = upstream({ kind: 'slow', chunks: 1, everyMs: 1 });
    const localProfile = await profileAt('local', local.url, { privacy: 'local-only' });
    const externalProfile = await profileAt('external', external.url);
    const providers = new Map([
      [
        'local',
        openAiCompatibleProvider(localProfile, { retry: { maxAttempts: 2, baseDelayMs: 1 } }),
      ],
      ['external', openAiCompatibleProvider(externalProfile)],
    ]);
    const candidates: RouteCandidate[] = [
      { profile: localProfile.profile, model: 'm', modelClass: 'small' },
      { profile: externalProfile.profile, model: 'm', modelClass: 'large' },
    ];
    const request: RoutingRequest = {
      roleId: 'implementer',
      privacy: 'local_only',
      requires: ['code'],
      classification: { risk: 'low', proposedClass: 'small' },
      estimatedTokens: { input: 10, output: 10 },
    };
    const error = await settle(
      runRouted(
        request,
        candidates,
        async route => {
          const result = await providers.get(route.profileId)?.chat(ask('local_only'));
          return { value: result?.text ?? '' };
        },
        {
          riskFloor: { low: 'small', medium: 'small', high: 'large', critical: 'reasoning' },
          maxEscalations: 5,
          fallbackBudgetUsd: 100,
        }
      )
    );
    expect((error as FactoryError).code).toBe('source_unavailable');
    expect(local.state.requests).toBe(2);
    expect(external.state.requests).toBe(0);

    // and a provider asked directly refuses before any request
    const direct = await settle(
      providers.get('external')?.chat(ask('local_only')) as Promise<unknown>
    );
    expect((direct as FactoryError).code).toBe('policy_denied');
    expect(external.state.requests).toBe(0);
  });

  test('a busy plan (429 plan_slots_busy) goes back to the queue, never to a paid model', async () => {
    const plan = upstream({
      kind: 'status',
      status: 429,
      code: 'plan_slots_busy',
      retryAfter: '3',
    });
    const paid = upstream({ kind: 'slow', chunks: 1, everyMs: 1 });
    const planProfile = await profileAt('openscale', plan.url, { type: 'openscale' }, PLAN_KEY);
    const paidProfile = await profileAt('vendor', paid.url);
    const providers = new Map<
      string,
      { chat: ReturnType<typeof openAiCompatibleProvider>['chat'] }
    >([
      [
        'openscale',
        openScaleProvider(planProfile, {
          keyKind: 'plan',
          personalUseAcknowledged: true,
          allowedHosts: ['127.0.0.1'],
        }),
      ],
      ['vendor', openAiCompatibleProvider(paidProfile)],
    ]);
    const error = await settle(
      runRouted(
        {
          roleId: 'implementer',
          privacy: 'approved_providers',
          requires: ['code'],
          classification: { risk: 'low', proposedClass: 'large' },
          estimatedTokens: { input: 1_000, output: 1_000 },
        },
        [
          { profile: planProfile.profile, model: 'm', modelClass: 'large' },
          {
            profile: paidProfile.profile,
            model: 'm',
            modelClass: 'large',
            price: { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
          },
        ],
        async route => ({
          value: (await providers.get(route.profileId)?.chat(ask('approved_providers')))?.text,
        }),
        {
          riskFloor: { low: 'small', medium: 'small', high: 'large', critical: 'reasoning' },
          maxEscalations: 2,
          fallbackBudgetUsd: 100,
        }
      )
    );
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).details).toMatchObject({
      providerCode: 'plan_slots_busy',
      slotsBusy: true,
      retryAfterMs: 3_000,
    });
    expect(plan.state.requests).toBe(1);
    expect(paid.state.requests).toBe(0);
  });

  test('a missing model capability refuses dispatch before any request', async () => {
    const server = upstream({ kind: 'slow', chunks: 1, everyMs: 1 });
    const profile = await profileAt('p', server.url);
    let attempts = 0;
    const error = await settle(
      runRouted(
        {
          roleId: 'designer',
          privacy: 'any_provider',
          requires: ['vision'],
          classification: { risk: 'low', proposedClass: 'small' },
          estimatedTokens: { input: 1, output: 1 },
        },
        [{ profile: profile.profile, model: 'm', modelClass: 'large' }],
        async () => {
          attempts += 1;
          return { value: 'x' };
        }
      )
    );
    expect((error as FactoryError).code).toBe('missing_capability');
    expect(attempts).toBe(0);
    // a model the profile does not list is refused by the provider and by the slots
    const provider = openAiCompatibleProvider(profile);
    expect(((await settle(provider.chat({ ...ask(), model: 'other' }))) as FactoryError).code).toBe(
      'missing_capability'
    );
    expect(() =>
      inferenceSlotPool([profile.profile]).tryAcquire({
        keys: inferenceSlotKeys(profile.profile, 'other'),
        project: 'p',
      })
    ).toThrow();
    expect(server.state.requests).toBe(0);
    // routing gives the same answer without any network at all
    expect(() =>
      routeModel(
        {
          roleId: 'designer',
          privacy: 'any_provider',
          requires: ['vision'],
          classification: { risk: 'low', proposedClass: 'small' },
          estimatedTokens: { input: 1, output: 1 },
        },
        [{ profile: profile.profile, model: 'm', modelClass: 'large' }]
      )
    ).toThrow('no suitable model');
  });
});

describe('gate: no credential in logs or errors', () => {
  const captured: string[] = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const originals = methods.map(m => console[m]);
  beforeAll(() => {
    for (const m of methods)
      console[m] = (...args: unknown[]) => {
        captured.push(args.map(a => (typeof a === 'string' ? a : Bun.inspect(a))).join(' '));
      };
  });
  afterAll(() => {
    methods.forEach((m, i) => {
      console[m] = originals[i] as (typeof console)[typeof m];
    });
  });

  test('401, 429, 500, a refused connection and a cut stream never show the key', async () => {
    const errors: unknown[] = [];
    for (const mode of [
      { kind: 'status', status: 401 },
      { kind: 'status', status: 429, retryAfter: '0' },
      { kind: 'status', status: 500 },
    ] as Mode[]) {
      const server = upstream(mode);
      const provider = openAiCompatibleProvider(await profileAt('p', server.url), {
        retry: { maxAttempts: 2, baseDelayMs: 1 },
      });
      errors.push(await settle(provider.chat(ask())));
    }
    // nothing listens on a stopped server's port
    const gone = upstream({ kind: 'slow', chunks: 1, everyMs: 1 });
    servers.pop()?.stop(true);
    errors.push(
      await settle(
        openAiCompatibleProvider(await profileAt('p', gone.url), {
          retry: { maxAttempts: 1 },
        }).chat(ask())
      )
    );
    // a stream cancelled while it runs
    const slow = upstream({ kind: 'slow', chunks: 50, everyMs: 5 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    errors.push(
      await settle(
        openAiCompatibleProvider(await profileAt('p', slow.url)).chat({
          ...ask(),
          signal: controller.signal,
        })
      )
    );

    expect(errors.every(e => e instanceof FactoryError)).toBe(true);
    const profile = await profileAt('p', slow.url);
    const surfaces = [
      ...errors.flatMap(e => {
        const f = e as FactoryError;
        return [String(f), f.stack ?? '', JSON.stringify(f.toRecord()), Bun.inspect(f)];
      }),
      JSON.stringify(profile),
      String(profile),
      Bun.inspect(profile),
      ...captured,
    ];
    for (const text of surfaces) expect(text).not.toContain(KEY);
    expect(errors.map(e => (e as FactoryError).code)).toEqual([
      'forbidden',
      'retryable',
      'source_unavailable',
      'source_unavailable',
      'retryable', // a cancel: retryable code, retryable=false, details.cancelled
    ]);
    expect((errors[4] as FactoryError).details?.cancelled).toBe(true);
  });
});
