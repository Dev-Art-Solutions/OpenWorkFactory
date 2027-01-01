import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError } from '@archon/factory-contracts';
import { OPENSCALE_CONTRACT, type OpenScaleOptions, openScaleProvider } from './openscale';
import { type InferenceProfileInput, parseProfile, resolveProfile } from './profile';
import { inferenceSlotKeys, inferenceSlotPool, streamWithPermit } from './slots';

// Dummy keys in the documented shapes; never real.
const PLAN_KEY = 'sk-openscale-plan-test0000000000000000';
const PAYG_KEY = 'sk-openscale-test0000000000000000000';
const INCLUDED = 'deepseek/deepseek-v4.1-flash';

const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

/**
 * A fake OpenScale built from the contract fixture: plan keys get only the
 * included model (else 400 model_not_in_plan) and wait for a slot unless they
 * send `X-Wait-For-Slot: false` (then 429 plan_slots_busy + Retry-After);
 * pay-as-you-go keys ignore the header and bill every request.
 */
function fakeOpenScale(slots = 2) {
  const state = {
    active: 0,
    peak: 0,
    billed: 0,
    busy429: 0,
    waited: 0,
    headers: [] as (string | null)[],
  };
  const waiters: (() => void)[] = [];
  const encoder = new TextEncoder();
  const frame = (v: unknown) =>
    encoder.encode(`data: ${typeof v === 'string' ? v : JSON.stringify(v)}\n\n`);
  const err = (
    status: number,
    code: string,
    message: string,
    headers: Record<string, string> = {}
  ) =>
    Response.json(
      {
        error: {
          message,
          type: status === 429 ? 'rate_limit_error' : 'invalid_request_error',
          param: null,
          code,
        },
      },
      { status, headers }
    );
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const auth = req.headers.get('authorization') ?? '';
      const key = auth.replace(/^Bearer /, '');
      if (!key.startsWith('sk-openscale-'))
        return err(401, 'invalid_api_key', 'missing or invalid key');
      const plan = key.startsWith(OPENSCALE_CONTRACT.keyKinds.plan.prefix);
      const body = (await req.json()) as { model: string };
      const waitHeader = req.headers.get(OPENSCALE_CONTRACT.slots.failFastHeader.name);
      state.headers.push(waitHeader);
      if (plan && body.model !== INCLUDED)
        return err(400, 'model_not_in_plan', `model ${body.model} is not in your plan`);
      if (plan) {
        if (state.active >= slots) {
          if (waitHeader === 'false') {
            state.busy429 += 1;
            return err(429, 'plan_slots_busy', 'every agent your plan runs at once is busy', {
              'retry-after': '3',
            });
          }
          state.waited += 1;
          await new Promise<void>(resolve => waiters.push(resolve));
        }
      } else state.billed += 1;
      state.active += 1;
      state.peak = Math.max(state.peak, state.active);
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          await Bun.sleep(30);
          controller.enqueue(
            frame({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })
          );
          controller.enqueue(frame('[DONE]'));
          state.active -= 1;
          waiters.shift()?.();
          controller.close();
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/v1`, state };
}

async function profileWith(
  url: string,
  key: string,
  overrides: Partial<InferenceProfileInput> = {}
) {
  return resolveProfile(
    parseProfile({
      id: 'openscale',
      type: 'openscale',
      endpoint: url,
      privacy: 'approved-external',
      limits: { maxConcurrentRequests: 2 },
      models: [{ id: INCLUDED, capabilities: ['streaming', 'tool_calling'] }],
      auth: { secret: 'env:OPENSCALE_API_KEY' },
      ...overrides,
    }),
    { resolve: async () => key }
  );
}

const testHosts = { allowedHosts: ['127.0.0.1'] };
const planOptions: OpenScaleOptions = {
  keyKind: 'plan',
  personalUseAcknowledged: true,
  ...testHosts,
};
const ask = (model = INCLUDED) => ({
  model,
  privacy: 'approved_providers' as const,
  messages: [{ role: 'user' as const, content: 'hi' }],
});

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

describe('published protocol (contract fixture)', () => {
  test('the fixture records the busy error and the fail-fast header from official pages', () => {
    expect(OPENSCALE_CONTRACT.baseUrl.value).toBe('https://api.openscale.so/v1');
    expect(OPENSCALE_CONTRACT.slots.failFastHeader).toMatchObject({
      name: 'X-Wait-For-Slot',
      value: 'false',
    });
    expect(OPENSCALE_CONTRACT.slots.busy).toMatchObject({ status: 429, code: 'plan_slots_busy' });
    expect(OPENSCALE_CONTRACT.keyKinds.plan.otherModels).toEqual({
      status: 400,
      code: 'model_not_in_plan',
    });
    for (const source of [OPENSCALE_CONTRACT.slots.source, OPENSCALE_CONTRACT.baseUrl.source])
      expect(source.startsWith('https://openscale.so/')).toBe(true);
  });

  test('only the documented API host is accepted by default', async () => {
    const profile = await profileWith('https://api.openscale.so/v1', PLAN_KEY);
    expect(
      openScaleProvider(profile, { keyKind: 'plan', personalUseAcknowledged: true }).keyKind
    ).toBe('plan');
    const elsewhere = await profileWith('https://llm.example.com/v1', PLAN_KEY);
    expect(() =>
      openScaleProvider(elsewhere, { keyKind: 'plan', personalUseAcknowledged: true })
    ).toThrow('not api.openscale.so');
  });
});

describe('busy plan: Retry-After and fail fast', () => {
  test('fail fast sends X-Wait-For-Slot: false and returns plan_slots_busy as retryable with the wait', async () => {
    const server = fakeOpenScale(1);
    const provider = openScaleProvider(await profileWith(server.url, PLAN_KEY), {
      ...planOptions,
      sleep: async () => undefined,
    });
    const results = await Promise.allSettled([provider.chat(ask()), provider.chat(ask())]);
    const rejected = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    const error = rejected[0]?.reason as FactoryError;
    expect(error.code).toBe('retryable');
    expect(error.retryable).toBe(true);
    expect(error.details).toMatchObject({
      providerCode: 'plan_slots_busy',
      retryAfterMs: 3_000,
      slotsBusy: true,
      attempts: 1,
    });
    expect(server.state.busy429).toBe(1);
    expect(server.state.headers.every(h => h === 'false')).toBe(true);
  });

  test('without fail fast the call waits in OpenScale’s queue and no header is sent', async () => {
    const server = fakeOpenScale(1);
    const provider = openScaleProvider(await profileWith(server.url, PLAN_KEY), {
      ...planOptions,
      failFast: false,
    });
    const results = await Promise.all([provider.chat(ask()), provider.chat(ask())]);
    expect(results.map(r => r.text)).toEqual(['ok', 'ok']);
    expect(server.state.waited).toBe(1);
    expect(server.state.headers).toEqual([null, null]);
  });

  test('with OWF slots in front, fail fast never queues twice', async () => {
    const server = fakeOpenScale(2);
    const profile = await profileWith(server.url, PLAN_KEY);
    const provider = openScaleProvider(profile, planOptions);
    const pool = inferenceSlotPool([profile.profile]);
    const run = async () => {
      let text = '';
      for await (const chunk of streamWithPermit(
        pool,
        { keys: inferenceSlotKeys(profile.profile, INCLUDED), project: 'p' },
        signal => provider.stream({ ...ask(), ...(signal ? { signal } : {}) })
      ))
        if (chunk.type === 'text') text += chunk.text;
      return text;
    };
    const texts = await Promise.all(Array.from({ length: 8 }, run));
    expect(texts).toEqual(Array(8).fill('ok'));
    expect(server.state.busy429).toBe(0);
    expect(server.state.waited).toBe(0);
    expect(server.state.peak).toBe(2);
    expect(pool.stats().peakActive).toBe(2);
  });
});

describe('no hidden paid fallback', () => {
  test('a model outside the plan is refused as final, never retried or switched', async () => {
    const server = fakeOpenScale();
    const profile = await profileWith(server.url, PLAN_KEY, {
      models: [{ id: INCLUDED }, { id: 'zai/glm-5.1' }],
    });
    const provider = openScaleProvider(profile, { ...planOptions, sleep: async () => undefined });
    const error = await failure(provider.chat(ask('zai/glm-5.1')));
    expect(error.code).toBe('policy_denied');
    expect(error.message).toContain('does not switch');
    expect(server.state.headers).toHaveLength(1);
    expect(server.state.billed).toBe(0);
  });

  test('a pay-as-you-go key bills every request, so it is refused unless allowPaid', async () => {
    const server = fakeOpenScale();
    const profile = await profileWith(server.url, PAYG_KEY);
    expect(() => openScaleProvider(profile, { keyKind: 'payg', ...testHosts })).toThrow(
      'set allowPaid'
    );
    const paid = openScaleProvider(profile, { keyKind: 'payg', allowPaid: true, ...testHosts });
    await paid.chat(ask());
    expect(server.state.billed).toBe(1);
    // pay-as-you-go keys ignore the slot header; OWF does not send it for them
    expect(server.state.headers).toEqual([null]);
  });

  test('fast mode models are refused unless allowPaid', async () => {
    const server = fakeOpenScale();
    const profile = await profileWith(server.url, PLAN_KEY, {
      models: [{ id: `${INCLUDED}:fast` }],
    });
    expect(() => openScaleProvider(profile, planOptions)).toThrow('paid fast mode');
    expect(openScaleProvider(profile, { ...planOptions, allowPaid: true }).keyKind).toBe('plan');
  });

  test('a key of the other kind than declared is refused without echoing it', async () => {
    const profile = await profileWith(fakeOpenScale().url, PAYG_KEY);
    let caught: unknown;
    try {
      openScaleProvider(profile, planOptions);
    } catch (error) {
      caught = error;
    }
    expect((caught as FactoryError).message).toContain(
      'declared a plan key but the key is a payg key'
    );
    expect(JSON.stringify((caught as FactoryError).toRecord())).not.toContain(PAYG_KEY);
  });
});

describe('terms', () => {
  test('a plan key needs the personal-use acknowledgement', async () => {
    const profile = await profileWith(fakeOpenScale().url, PLAN_KEY);
    expect(() => openScaleProvider(profile, { keyKind: 'plan', ...testHosts })).toThrow(
      'own agents only'
    );
  });

  test('a profile without a key is refused; no shared or embedded key exists', async () => {
    const profile = await resolveProfile(
      parseProfile({
        id: 'openscale',
        type: 'openscale',
        endpoint: 'https://api.openscale.so/v1',
        privacy: 'approved-external',
        models: [{ id: INCLUDED }],
      }),
      { resolve: async () => '' }
    );
    expect(() =>
      openScaleProvider(profile, { keyKind: 'plan', personalUseAcknowledged: true })
    ).toThrow('needs auth.secret');
  });
});
