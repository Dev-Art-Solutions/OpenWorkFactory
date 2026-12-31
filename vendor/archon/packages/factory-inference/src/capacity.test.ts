import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { admitExecutor, TOOL_KEYS, toolCapacityPool, withToolPermit } from './capacity';
import { collectExecution, type ExecutorPort, fakeExecutor } from './executor';
import { type InferenceGateway, startInferenceGateway } from './gateway';
import { OPENCODE_KEY_ENV, prepareOpenCodeWorkspace } from './opencode';
import { parseProfile, resolveProfile } from './profile';
import { inferenceSlotKeys, inferenceSlotPool, profileSlotKey } from './slots';

const SECRET = 'sk-upstream-real-key-0123456789abcdef';
const stops: (() => unknown)[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const root of roots.splice(0)) await removeTempTree(root);
});

/** Fake OpenAI-compatible upstream that streams SSE chunks and tracks concurrency. */
function fakeUpstream(options: { chunks?: number; chunkMs?: number } = {}) {
  const state = {
    inFlight: 0,
    peak: 0,
    requests: 0,
    auth: new Set<string>(),
    paths: new Set<string>(),
    aborted: 0,
  };
  const encoder = new TextEncoder();
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      state.requests += 1;
      state.auth.add(req.headers.get('authorization') ?? '');
      state.paths.add(new URL(req.url).pathname);
      if (req.method === 'GET') return Response.json({ data: [{ id: 'coder' }] });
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
          try {
            for (let i = 0; i < (options.chunks ?? 3); i++) {
              await Bun.sleep(options.chunkMs ?? 5);
              if (done) return;
              controller.enqueue(
                encoder.encode(`data: {"choices":[{"delta":{"content":"t${i}"}}]}\n\n`)
              );
            }
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          } catch {
            // client went away
          } finally {
            finish();
          }
        },
        cancel() {
          state.aborted += 1;
          finish();
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  stops.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}/v1`, state };
}

async function profileFor(endpoint: string, limit = 2) {
  return resolveProfile(
    parseProfile({
      id: 'hub',
      type: 'openai-compatible',
      endpoint,
      privacy: 'trusted-private',
      limits: { maxConcurrentRequests: limit },
      models: [{ id: 'coder' }],
      auth: { secret: 'env:OWF_TEST_KEY' },
    }),
    { resolve: async () => SECRET }
  );
}

function gatewayFor(...args: Parameters<typeof startInferenceGateway>): InferenceGateway {
  const gateway = startInferenceGateway(...args);
  stops.push(() => gateway.stop());
  return gateway;
}

async function complete(
  gateway: InferenceGateway,
  token = gateway.token,
  model = 'coder'
): Promise<Response> {
  return fetch(`${gateway.url}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
}

/** Model requests opaque agents have in flight, counted on the client side. */
const client = { inFlight: 0 };

/** An opaque "agent": a few model requests through the gateway, tool work in between. */
function opaqueAgent(gateway: InferenceGateway, requests: number, toolMs: number): ExecutorPort {
  return {
    type: 'opaque',
    async *execute() {
      yield { type: 'started', sessionId: 's' };
      for (let i = 0; i < requests; i++) {
        client.inFlight += 1;
        const response = await complete(gateway);
        const text = await response.text();
        client.inFlight -= 1;
        yield { type: 'text', messageId: `m${i}`, text };
        await Bun.sleep(toolMs);
      }
      yield { type: 'succeeded' };
    },
  };
}

describe('inference gateway (proxy integration)', () => {
  test('each request takes one permit for its stream; nothing is held between requests', async () => {
    const upstream = fakeUpstream();
    const profile = await profileFor(upstream.url, 2);
    const pool = inferenceSlotPool([profile.profile]);
    const gateways = Array.from({ length: 6 }, (_, i) =>
      gatewayFor({ pool, profile, project: `p${i % 3}` })
    );
    let idleSamples = 0;
    let idleWithPermits = 0;
    const executors = gateways.map(g => admitExecutor(opaqueAgent(g, 2, 15), { mode: 'gateway' }));
    const sampler = setInterval(() => {
      idleSamples += 1;
      // a permit is only ever held for a request some agent is waiting on
      if (pool.stats().active > client.inFlight) idleWithPermits += 1;
    }, 2);
    const summaries = await Promise.all(
      executors.map(e =>
        collectExecution(e.execute({ runId: 'r', prompt: 'p', model: 'coder', directory: '/w' }))
      )
    );
    clearInterval(sampler);
    for (const summary of summaries) expect(summary.terminal.type).toBe('succeeded');
    const stats = pool.stats();
    expect(upstream.state.requests).toBe(12);
    expect(upstream.state.peak).toBe(2);
    expect(stats.granted).toBe(12); // one per request: no session permit, no double queue
    expect(stats.peakActive).toBe(2);
    expect(stats.active).toBe(0);
    expect(idleSamples).toBeGreaterThan(0);
    expect(idleWithPermits).toBe(0);
    expect(summaries[0]?.text).toContain('data: [DONE]');
  });

  test('the provider key is added by the gateway and never given to the client', async () => {
    const upstream = fakeUpstream();
    const profile = await profileFor(upstream.url);
    const pool = inferenceSlotPool([profile.profile]);
    const gateway = gatewayFor({ pool, profile, project: 'p' });
    expect(gateway.token).not.toContain(SECRET);
    await (await complete(gateway)).text();
    expect([...upstream.state.auth]).toEqual([`Bearer ${SECRET}`]);
    expect([...upstream.state.paths]).toEqual(['/v1/chat/completions']);

    const root = mkdtempSync(join(tmpdir(), 'owf-gw-'));
    roots.push(root);
    const ws = await prepareOpenCodeWorkspace({
      root,
      runId: 'r',
      profile,
      gateway: { url: gateway.url, token: gateway.token },
    });
    const config = JSON.parse(readFileSync(ws.configPath, 'utf8'));
    expect(config.providers.owf.settings.baseURL).toBe(gateway.url);
    expect(ws.childEnv({})[OPENCODE_KEY_ENV]).toBe(gateway.token);
    expect(JSON.stringify(ws.childEnv({}))).not.toContain(SECRET);
  });

  test('a wrong token or an unknown model is refused without a permit or an upstream call', async () => {
    const upstream = fakeUpstream();
    const profile = await profileFor(upstream.url);
    const pool = inferenceSlotPool([profile.profile]);
    const gateway = gatewayFor({ pool, profile, project: 'p' });
    expect((await complete(gateway, 'nope')).status).toBe(401);
    const unknown = await complete(gateway, gateway.token, 'gpt-x');
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).toContain('missing_capability');
    expect(upstream.state.requests).toBe(0);
    expect(pool.stats().granted).toBe(0);
    expect(gateway.requests.refused).toBe(2);
  });

  test('a client that disconnects mid-stream frees the slot', async () => {
    const upstream = fakeUpstream({ chunks: 1_000, chunkMs: 5 });
    const profile = await profileFor(upstream.url, 1);
    const pool = inferenceSlotPool([profile.profile]);
    const gateway = gatewayFor({ pool, profile, project: 'p' });
    const controller = new AbortController();
    const response = await fetch(`${gateway.url}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'coder', stream: true }),
      signal: controller.signal,
    });
    const reader = response.body?.getReader();
    await reader?.read();
    expect(pool.stats().active).toBe(1);
    controller.abort();
    for (let i = 0; i < 100 && pool.stats().active > 0; i++) await Bun.sleep(10);
    expect(pool.stats().active).toBe(0);
    // the next request gets the single slot
    const next = await complete(gateway);
    expect(next.status).toBe(200);
    await next.body?.cancel();
  });
});

describe('session admission (opaque executor without a gateway)', () => {
  const hub = parseProfile({
    id: 'hub',
    type: 'openai-compatible',
    endpoint: 'https://hub.example.com/v1',
    privacy: 'trusted-private',
    limits: { maxConcurrentRequests: 1 },
    models: [{ id: 'coder' }],
  });

  test('holds one permit for the whole run and releases it at the terminal event', async () => {
    const pool = inferenceSlotPool([hub]);
    const admission = {
      mode: 'session' as const,
      pool,
      keys: inferenceSlotKeys(hub, 'coder'),
      project: 'p',
    };
    const activeDuring: string[] = [];
    const inner = fakeExecutor(() => [
      { type: 'text', messageId: 'm', text: 'a' },
      { type: 'text', messageId: 'm', text: 'b' },
    ]);
    const executor = admitExecutor(inner, admission);
    for await (const event of executor.execute({
      runId: 'r',
      prompt: 'p',
      model: 'coder',
      directory: '/w',
    }))
      activeDuring.push(`${event.type}:${pool.stats().active}`);
    // held for every event before the end, already released when the terminal event is seen
    expect(activeDuring).toEqual(['text:1', 'text:1', 'succeeded:0']);
    expect(pool.stats().granted).toBe(1);
  });

  test('a second session waits, and a run that stops early is not retained', async () => {
    const pool = inferenceSlotPool([hub]);
    const admission = {
      mode: 'session' as const,
      pool,
      keys: inferenceSlotKeys(hub, 'coder'),
      project: 'p',
    };
    const slow = admitExecutor(
      fakeExecutor(
        () =>
          Array.from({ length: 50 }, () => ({
            type: 'text_delta' as const,
            messageId: 'm',
            delta: 'x',
          })),
        {
          delayMs: 2,
        }
      ),
      admission
    );
    const first = slow.execute({ runId: 'a', prompt: 'p', model: 'coder', directory: '/w' });
    let seen = 0;
    for await (const _ of first) {
      seen += 1;
      if (seen === 3) break; // consumer walks away mid-run
    }
    expect(pool.stats().active).toBe(0);
    const summary = await collectExecution(
      slow.execute({ runId: 'b', prompt: 'p', model: 'coder', directory: '/w' })
    );
    expect(summary.terminal.type).toBe('succeeded');
    expect(pool.stats().byKey[profileSlotKey('hub')]?.peak).toBe(1);
  });
});

describe('tool capacity', () => {
  test('tool and browser limits are separate from inference and from each other', async () => {
    const tools = toolCapacityPool({ cpu: 2, browser: 1, exclusive: ['staging-db'] });
    const hub = parseProfile({
      id: 'hub',
      type: 'openai-compatible',
      endpoint: 'https://hub.example.com/v1',
      privacy: 'trusted-private',
      models: [{ id: 'coder' }],
    });
    const inference = inferenceSlotPool([hub]);
    const cpu = [
      await tools.acquire({ keys: [TOOL_KEYS.cpu], project: 'a' }),
      await tools.acquire({ keys: [TOOL_KEYS.cpu], project: 'b' }),
    ];
    // CPU full: a model request is still granted at once, and so is a browser
    const model = inference.tryAcquire({ keys: inferenceSlotKeys(hub, 'coder'), project: 'a' });
    expect(model).not.toBeNull();
    const browser = tools.tryAcquire({ keys: [TOOL_KEYS.browser], project: 'c' });
    expect(browser).not.toBeNull();
    expect(tools.tryAcquire({ keys: [TOOL_KEYS.browser], project: 'd' })).toBeNull();
    expect(tools.tryAcquire({ keys: [TOOL_KEYS.cpu], project: 'd' })).toBeNull();
    for (const p of cpu) p.release();
    browser?.release();
    model?.release();
    expect(tools.stats().active).toBe(0);
  });

  test('an exclusive environment admits one run at a time; unknown locks are refused', async () => {
    const tools = toolCapacityPool({ cpu: 4, browser: 1, exclusive: ['staging-db'] });
    const order: string[] = [];
    await Promise.all(
      ['a', 'b', 'c'].map(project =>
        withToolPermit(
          tools,
          { keys: [TOOL_KEYS.cpu, TOOL_KEYS.exclusive('staging-db')], project },
          async () => {
            order.push(`start ${project}`);
            await Bun.sleep(5);
            order.push(`end ${project}`);
          }
        )
      )
    );
    for (let i = 0; i < order.length; i += 2)
      expect(order[i + 1]?.replace('end', 'start')).toBe(order[i]);
    expect(tools.stats().byKey[TOOL_KEYS.exclusive('staging-db')]?.peak).toBe(1);
    expect(() => tools.acquire({ keys: [TOOL_KEYS.exclusive('prod')], project: 'a' })).toThrow(
      'no capacity'
    );
    expect(() => toolCapacityPool({ cpu: 0, browser: 1 })).toThrow('positive integer');
  });

  test('a failing tool run releases its permit', async () => {
    const tools = toolCapacityPool({ cpu: 1, browser: 1 });
    await expect(
      withToolPermit(tools, { keys: [TOOL_KEYS.cpu], project: 'a' }, async () => {
        throw new Error('tests failed');
      })
    ).rejects.toThrow('tests failed');
    expect(tools.stats().active).toBe(0);
  });
});
