import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError } from '@archon/factory-contracts';
import { INFERHUB_VERIFIED, inferHubCoordinator } from './inferhub';
import { retryAfterMs } from './openai-client';
import { type InferenceProfileInput, parseProfile, resolveProfile } from './profile';

const KEY = 'ihk-test-key-0123456789abcdef';
const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

type Behaviour =
  | { kind: 'stream'; chunks: unknown[]; stallAfter?: number }
  | { kind: 'error'; status: number; body: unknown; headers?: Record<string, string> }
  | { kind: 'midstream-error'; message: string };

/**
 * A fake InferHub coordinator: the documented `/v1/models` and
 * `/v1/chat/completions` shapes, Bearer auth, OpenAI error envelopes, the
 * community header rule and the error frame after the first byte.
 */
function fakeCoordinator(behaviour: (body: Record<string, unknown>) => Behaviour) {
  const seen: {
    path: string;
    auth: string | null;
    community: string | null;
    body?: Record<string, unknown>;
  }[] = [];
  const encoder = new TextEncoder();
  const frame = (value: unknown) =>
    encoder.encode(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`);
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body =
        req.method === 'POST' ? ((await req.json()) as Record<string, unknown>) : undefined;
      seen.push({
        path,
        auth: req.headers.get('authorization'),
        community: req.headers.get(INFERHUB_VERIFIED.communityHeader),
        ...(body ? { body } : {}),
      });
      if (req.headers.get('authorization') !== `Bearer ${KEY}`)
        return Response.json(
          {
            error: {
              message: 'missing bearer token',
              type: 'invalid_request_error',
              code: null,
              param: null,
            },
          },
          { status: 401, headers: { 'www-authenticate': 'Bearer' } }
        );
      if (path === '/v1/models')
        return Response.json({
          object: 'list',
          data: [
            {
              id: 'qwen3-coder',
              object: 'model',
              created: 1,
              owned_by: 'inferhub',
              capabilities: ['chat'],
            },
            {
              id: 'nomic-embed-text',
              object: 'model',
              created: 1,
              owned_by: 'inferhub',
              capabilities: ['embed'],
            },
            {
              id: 'llama-community',
              object: 'model',
              created: 1,
              owned_by: 'inferhub-community',
              capabilities: ['chat'],
            },
          ],
        });
      if (path !== '/v1/chat/completions') return new Response('nope', { status: 404 });
      if (
        body?.model === 'llama-community' &&
        req.headers.get(INFERHUB_VERIFIED.communityHeader) !== 'accept'
      )
        return Response.json(
          {
            error: {
              message: 'community model; send X-InferHub-Community: accept',
              type: 'invalid_request_error',
            },
          },
          { status: 403 }
        );
      const b = behaviour(body ?? {});
      if (b.kind === 'error')
        return Response.json(b.body, { status: b.status, headers: b.headers ?? {} });
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          if (b.kind === 'midstream-error') {
            controller.enqueue(frame({ choices: [{ index: 0, delta: { content: 'par' } }] }));
            controller.enqueue(
              frame({ error: { message: b.message, type: 'api_error', code: null, param: null } })
            );
            controller.enqueue(frame('[DONE]'));
            controller.close();
            return;
          }
          for (const [i, chunk] of b.chunks.entries()) {
            if (b.stallAfter !== undefined && i >= b.stallAfter) {
              await Bun.sleep(5_000);
              return;
            }
            controller.enqueue(frame(chunk));
            await Bun.sleep(1);
          }
          controller.enqueue(frame('[DONE]'));
          controller.close();
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/v1`, seen };
}

const TEXT_CHUNKS = [
  { choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' } }] },
  { choices: [{ index: 0, delta: { content: 'lo' } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  { choices: [], usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 } },
];

async function coordinator(
  url: string,
  overrides: Partial<InferenceProfileInput> = {},
  allowCommunity = false
) {
  const profile = await resolveProfile(
    parseProfile({
      id: 'hub',
      type: 'inferhub-coordinator',
      endpoint: url,
      privacy: 'trusted-private',
      models: [
        { id: 'qwen3-coder', capabilities: ['streaming', 'tool_calling'] },
        { id: 'llama-community', capabilities: ['streaming'] },
        { id: 'gone-model' },
      ],
      auth: { secret: 'env:OWF_INFERHUB_KEY' },
      limits: { maxConcurrentRequests: 2, idleTimeoutMs: 300, connectTimeoutMs: 2_000 },
      ...overrides,
    }),
    { resolve: async () => KEY }
  );
  return inferHubCoordinator(profile, { allowCommunity });
}

async function failure(promise: Promise<unknown>): Promise<FactoryError> {
  const error = await promise.then(
    () => {
      throw new Error('expected a failure');
    },
    e => e
  );
  expect(error).toBeInstanceOf(FactoryError);
  return error as FactoryError;
}

const ask = {
  messages: [{ role: 'user' as const, content: 'hi' }],
  privacy: 'approved_providers' as const,
};

describe('discovery', () => {
  test('lists models with InferHub capabilities and marks community ones', async () => {
    const server = fakeCoordinator(() => ({ kind: 'stream', chunks: TEXT_CHUNKS }));
    const hub = await coordinator(server.url);
    const models = await hub.discover();
    expect(models).toEqual([
      { id: 'qwen3-coder', ownedBy: 'inferhub', capabilities: ['chat'], community: false },
      { id: 'nomic-embed-text', ownedBy: 'inferhub', capabilities: ['embed'], community: false },
      {
        id: 'llama-community',
        ownedBy: 'inferhub-community',
        capabilities: ['chat'],
        community: true,
      },
    ]);
    expect(server.seen[0]).toMatchObject({ path: '/v1/models', auth: `Bearer ${KEY}` });
  });

  test('checks the profile against what the coordinator really serves', async () => {
    const server = fakeCoordinator(() => ({ kind: 'stream', chunks: TEXT_CHUNKS }));
    const hub = await coordinator(server.url);
    expect(await hub.checkProfile()).toEqual({
      available: ['qwen3-coder', 'llama-community'],
      missing: ['gone-model'],
      community: ['llama-community'],
      contradicted: [],
    });
  });

  test('a profile of another type is refused', async () => {
    const profile = await resolveProfile(
      parseProfile({
        id: 'node',
        type: 'inferhub-node',
        endpoint: 'http://127.0.0.1:5081/v1',
        privacy: 'local-only',
        models: [{ id: 'm' }],
      }),
      { resolve: async () => '' }
    );
    expect(() => inferHubCoordinator(profile)).toThrow('not inferhub-coordinator');
  });
});

describe('streaming', () => {
  test('streams text, finish reason and usage; the port returns a contract result', async () => {
    const server = fakeCoordinator(() => ({ kind: 'stream', chunks: TEXT_CHUNKS }));
    const hub = await coordinator(server.url);
    const chunks = [];
    for await (const chunk of hub.stream({ model: 'qwen3-coder', ...ask })) chunks.push(chunk);
    expect(chunks).toEqual([
      { type: 'text', text: 'Hel' },
      { type: 'text', text: 'lo' },
      { type: 'done', finishReason: 'stop', usage: { inputTokens: 12, outputTokens: 2 } },
    ]);
    const chatBody = server.seen.find(s => s.path === '/v1/chat/completions')?.body;
    expect(chatBody).toMatchObject({
      model: 'qwen3-coder',
      stream: true,
      stream_options: { include_usage: true },
    });

    const result = await hub.port.complete(
      {
        schemaVersion: 1,
        id: 'r1',
        workspaceId: 'w',
        projectId: 'p',
        runId: 'run',
        roleId: 'dev',
        requestedModelClass: 'medium',
        provider: 'hub',
        model: 'qwen3-coder',
        privacy: 'approved_providers',
        priority: 50,
        state: 'running',
        deadline: '2026-12-31T12:00:00.000Z',
        attempt: 1,
      },
      [{ role: 'user', content: 'hi' }]
    );
    expect(result).toMatchObject({ text: 'Hello', provider: 'hub', model: 'qwen3-coder' });
    expect(result.usage).toMatchObject({ inputTokens: 12, outputTokens: 2 });
  });

  test('assembles streamed tool calls', async () => {
    const server = fakeCoordinator(() => ({
      kind: 'stream',
      chunks: [
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{"pa' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] },
            },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ],
    }));
    const hub = await coordinator(server.url);
    const result = await hub.chat({
      model: 'qwen3-coder',
      ...ask,
      tools: [
        { type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } },
      ],
    });
    expect(result.toolCalls).toEqual([
      { id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' },
    ]);
    expect(result.finishReason).toBe('tool_calls');
  });
});

describe('typed errors', () => {
  test('401 is forbidden and does not leak the key', async () => {
    const server = fakeCoordinator(() => ({ kind: 'stream', chunks: TEXT_CHUNKS }));
    const profile = await resolveProfile(
      parseProfile({
        id: 'hub',
        type: 'inferhub-coordinator',
        endpoint: server.url,
        privacy: 'trusted-private',
        models: [{ id: 'qwen3-coder' }],
        auth: { secret: 'env:OWF_INFERHUB_KEY' },
      }),
      { resolve: async () => 'wrong-key-value-xyz' }
    );
    const error = await failure(inferHubCoordinator(profile).discover());
    expect(error.code).toBe('forbidden');
    expect(JSON.stringify(error.toRecord())).not.toContain('wrong-key-value-xyz');
  });

  const cases: [string, Behaviour, string, boolean, Record<string, unknown>][] = [
    [
      '404 model_not_found → missing_capability',
      {
        kind: 'error',
        status: 404,
        body: {
          error: {
            message: "model 'x' not found",
            type: 'not_found_error',
            code: 'model_not_found',
            param: 'model',
          },
        },
      },
      'missing_capability',
      false,
      { providerCode: 'model_not_found' },
    ],
    [
      '429 rate_limit_exceeded → retryable with the wait',
      {
        kind: 'error',
        status: 429,
        body: {
          error: { message: 'slow down', type: 'rate_limit_error', code: 'rate_limit_exceeded' },
        },
        headers: { 'retry-after': '7' },
      },
      'retryable',
      true,
      { retryAfterMs: 7_000, providerCode: 'rate_limit_exceeded' },
    ],
    [
      '503 + Retry-After (fleet full) → source_unavailable',
      {
        kind: 'error',
        status: 503,
        body: { error: { message: 'every holder is full', type: 'api_error', code: null } },
        headers: { 'retry-after': '15' },
      },
      'source_unavailable',
      true,
      { retryAfterMs: 15_000, status: 503 },
    ],
    [
      '402 insufficient_quota → budget_exceeded',
      {
        kind: 'error',
        status: 402,
        body: {
          error: { message: 'no quota', type: 'rate_limit_error', code: 'insufficient_quota' },
        },
      },
      'budget_exceeded',
      false,
      { providerCode: 'insufficient_quota' },
    ],
  ];
  for (const [name, behaviour, code, retryable, details] of cases)
    test(name, async () => {
      const server = fakeCoordinator(() => behaviour);
      const hub = await coordinator(server.url);
      const error = await failure(hub.chat({ model: 'qwen3-coder', ...ask }));
      expect(error.code).toBe(code as FactoryError['code']);
      expect(error.retryable).toBe(retryable);
      expect(error.details).toMatchObject(details);
    });

  test('an error frame after the first byte fails the stream as retryable', async () => {
    const server = fakeCoordinator(() => ({ kind: 'midstream-error', message: 'node went away' }));
    const hub = await coordinator(server.url);
    const error = await failure(hub.chat({ model: 'qwen3-coder', ...ask }));
    expect(error.code).toBe('source_unavailable');
    expect(error.details).toMatchObject({ midStream: true });
    expect(error.message).toContain('node went away');
  });

  test('a stalled stream ends on the idle timeout', async () => {
    const server = fakeCoordinator(() => ({ kind: 'stream', chunks: TEXT_CHUNKS, stallAfter: 1 }));
    const hub = await coordinator(server.url);
    const started = Date.now();
    const error = await failure(hub.chat({ model: 'qwen3-coder', ...ask }));
    expect(error.details).toMatchObject({ timeout: 'idle' });
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  test('cancelling ends the stream as cancelled', async () => {
    const server = fakeCoordinator(() => ({ kind: 'stream', chunks: TEXT_CHUNKS, stallAfter: 1 }));
    const hub = await coordinator(server.url, {
      limits: { maxConcurrentRequests: 1, idleTimeoutMs: 10_000 },
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const error = await failure(
      hub.chat({ model: 'qwen3-coder', ...ask, signal: controller.signal })
    );
    expect(error.details).toMatchObject({ cancelled: true });
  });

  test('an unreachable coordinator is source_unavailable and retryable', async () => {
    const hub = await coordinator('http://127.0.0.1:9/v1');
    const error = await failure(hub.discover());
    expect(error.code).toBe('source_unavailable');
    expect(error.retryable).toBe(true);
  });

  test('Retry-After accepts seconds and an HTTP date', () => {
    expect(retryAfterMs('3')).toBe(3_000);
    expect(retryAfterMs(new Date(10_000).toUTCString(), 4_000)).toBe(6_000);
    expect(retryAfterMs('soon')).toBeUndefined();
    expect(retryAfterMs(null)).toBeUndefined();
  });
});

describe('privacy and community routing', () => {
  test('a community model is refused before anything is sent', async () => {
    const server = fakeCoordinator(() => ({ kind: 'stream', chunks: TEXT_CHUNKS }));
    const hub = await coordinator(server.url);
    const error = await failure(hub.chat({ model: 'llama-community', ...ask }));
    expect(error.code).toBe('policy_denied');
    expect(server.seen.filter(s => s.path === '/v1/chat/completions')).toHaveLength(0);
  });

  test('community needs both the adapter opt-in and an any_provider request', async () => {
    const server = fakeCoordinator(() => ({ kind: 'stream', chunks: TEXT_CHUNKS }));
    const publicProfile = { privacy: 'public' as const };
    const optedIn = await coordinator(server.url, publicProfile, true);
    await failure(
      optedIn.chat({
        model: 'llama-community',
        messages: ask.messages,
        privacy: 'approved_providers',
      })
    );
    const result = await optedIn.chat({
      model: 'llama-community',
      messages: ask.messages,
      privacy: 'any_provider',
    });
    expect(result.text).toBe('Hello');
    const sent = server.seen.filter(s => s.path === '/v1/chat/completions');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.community).toBe('accept');
    // a normal model never carries the header
    await optedIn.chat({ model: 'qwen3-coder', messages: ask.messages, privacy: 'any_provider' });
    expect(server.seen.filter(s => s.path === '/v1/chat/completions')[1]?.community).toBeNull();
  });

  test('a request more private than the profile is refused without a call', async () => {
    const server = fakeCoordinator(() => ({ kind: 'stream', chunks: TEXT_CHUNKS }));
    const hub = await coordinator(server.url);
    const error = await failure(
      hub.chat({ model: 'qwen3-coder', messages: ask.messages, privacy: 'local_only' })
    );
    expect(error.code).toBe('policy_denied');
    expect(server.seen).toHaveLength(0);
  });
});

/** Live check against a real coordinator; pending unless the operator provides one. */
const liveUrl = process.env.OWF_INFERHUB_LIVE_URL;
const liveModel = process.env.OWF_INFERHUB_LIVE_MODEL;
describe.skipIf(!liveUrl || !liveModel)(
  'live InferHub coordinator (pending without credentials)',
  () => {
    test('discovers models and answers one streamed request', async () => {
      const profile = await resolveProfile(
        parseProfile({
          id: 'live',
          type: 'inferhub-coordinator',
          endpoint: liveUrl,
          privacy: 'trusted-private',
          models: [{ id: liveModel as string, capabilities: ['streaming'] }],
          ...(process.env.OWF_INFERHUB_LIVE_KEY
            ? { auth: { secret: 'env:OWF_INFERHUB_LIVE_KEY' } }
            : {}),
        }),
        { resolve: async () => process.env.OWF_INFERHUB_LIVE_KEY ?? '' }
      );
      const hub = inferHubCoordinator(profile);
      expect((await hub.checkProfile()).missing).toEqual([]);
      const result = await hub.chat({
        model: liveModel as string,
        messages: [{ role: 'user', content: 'Reply with the word ok.' }],
        privacy: 'approved_providers',
        maxTokens: 20,
      });
      expect(result.text.length).toBeGreaterThan(0);
    }, 120_000);
  }
);
