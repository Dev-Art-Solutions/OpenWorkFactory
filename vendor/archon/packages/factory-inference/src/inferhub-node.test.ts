import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError } from '@archon/factory-contracts';
import { inferHubCoordinator, inferHubNode, SOLO_NODE_LIMITATIONS } from './inferhub';
import { type InferenceProfileInput, parseProfile, resolveProfile } from './profile';

const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

interface NodeOptions {
  mode?: string;
  kinds?: string[];
  limit?: number;
  backendHealth?: string | null;
  models?: string[];
}

/**
 * A fake solo node: `/health` (open, `mode: "solo"`), `/api/status` (the solo
 * document), `/v1/models`, and `/v1/chat/completions` that streams text, tool
 * calls, or JSON for `response_format`, and enforces its concurrency cap with
 * 503 + Retry-After. Loopback needs no key, as documented.
 */
function fakeNode(options: NodeOptions = {}) {
  const limit = options.limit ?? 2;
  const models = options.models ?? ['qwen3:8b'];
  let inFlight = 0;
  const seen: Record<string, unknown>[] = [];
  const encoder = new TextEncoder();
  const frame = (value: unknown) =>
    encoder.encode(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`);
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === '/health')
        return Response.json({
          status: 'ok',
          mode: options.mode ?? 'solo',
          backend: 'ollama',
          version: '3.150.0',
        });
      if (path === '/api/status')
        return Response.json({
          mode: 'solo',
          nodeVersion: '3.150.0',
          name: 'box',
          backend: {
            name: 'ollama',
            endpoint: 'http://localhost:11434/',
            health: options.backendHealth ?? null,
          },
          concurrency: { limit, inFlight },
          capabilities: options.kinds ?? ['chat', 'embed'],
          models: models.map(name => ({ name, digest: 'sha256:x', size: 1 })),
        });
      if (path === '/v1/models')
        return Response.json({
          object: 'list',
          data: models.map(id => ({
            id,
            object: 'model',
            created: 1,
            owned_by: 'inferhub',
            capabilities: ['chat'],
          })),
        });
      if (path !== '/v1/chat/completions') return new Response('not found', { status: 404 });
      const body = (await req.json()) as Record<string, unknown>;
      seen.push(body);
      if (inFlight >= limit)
        return Response.json(
          { error: { message: 'node is at its concurrency cap', type: 'api_error', code: null } },
          { status: 503, headers: { 'retry-after': '2' } }
        );
      inFlight += 1;
      const format = body.response_format as { type?: string } | undefined;
      const tools = body.tools as unknown[] | undefined;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          await Bun.sleep(20);
          if (format?.type === 'json_schema' || format?.type === 'json_object') {
            controller.enqueue(
              frame({ choices: [{ index: 0, delta: { content: '{"answer":' } }] })
            );
            controller.enqueue(
              frame({ choices: [{ index: 0, delta: { content: '42}' }, finish_reason: 'stop' }] })
            );
          } else if (tools?.length) {
            controller.enqueue(
              frame({
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_a',
                          type: 'function',
                          function: { name: 'run_tests', arguments: '{"suite":"unit"}' },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
              })
            );
          } else {
            controller.enqueue(
              frame({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })
            );
          }
          controller.enqueue(frame('[DONE]'));
          inFlight -= 1;
          controller.close();
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/v1`, seen };
}

async function nodeProfile(url: string, overrides: Partial<InferenceProfileInput> = {}) {
  return resolveProfile(
    parseProfile({
      id: 'box',
      type: 'inferhub-node',
      endpoint: url,
      privacy: 'local-only',
      limits: { maxConcurrentRequests: 2 },
      models: [
        { id: 'qwen3:8b', capabilities: ['streaming', 'tool_calling', 'structured_output'] },
      ],
      ...overrides,
    }),
    { resolve: async () => '' }
  );
}

const local = {
  privacy: 'local_only' as const,
  messages: [{ role: 'user' as const, content: 'hi' }],
};

describe('InferHub standalone node', () => {
  test('a separate node profile type, refused by the coordinator adapter and vice versa', async () => {
    const node = fakeNode();
    const profile = await nodeProfile(node.url);
    expect(() => inferHubCoordinator(profile)).toThrow('not inferhub-coordinator');
    expect(inferHubNode(profile).kind).toBe('node');
  });

  test('capability check reads the solo status and reports no problems for a matching profile', async () => {
    const node = fakeNode();
    const report = await inferHubNode(await nodeProfile(node.url)).checkCapabilities();
    expect(report.status).toEqual({
      mode: 'solo',
      nodeVersion: '3.150.0',
      backend: { name: 'ollama', health: null },
      kinds: ['chat', 'embed'],
      concurrency: { limit: 2, inFlight: 0 },
      models: ['qwen3:8b'],
    });
    expect(report.problems).toEqual([]);
    expect(report.profile.available).toEqual(['qwen3:8b']);
    expect(report.limitations).toEqual([...SOLO_NODE_LIMITATIONS]);
  });

  test('a profile that promises more than the node gives is reported, problem by problem', async () => {
    const node = fakeNode({ kinds: ['embed'], limit: 1, backendHealth: 'unreachable' });
    const profile = await nodeProfile(node.url, {
      limits: { maxConcurrentRequests: 4 },
      models: [{ id: 'qwen3:8b' }, { id: 'llama3:70b' }],
    });
    const report = await inferHubNode(profile).checkCapabilities();
    expect(report.problems).toEqual([
      'the node does not serve chat',
      'model llama3:70b is not on the node',
      'profile allows 4 concurrent requests but the node enforces 1',
      'backend health is unreachable',
    ]);
  });

  test('a coordinator behind a node profile is refused: health has no solo mode', async () => {
    const node = fakeNode({ mode: 'coordinator' });
    const error = await inferHubNode(await nodeProfile(node.url))
      .status()
      .catch(e => e);
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).code).toBe('missing_capability');
  });

  test('streams independently of any coordinator, with no key on loopback', async () => {
    const node = fakeNode();
    const adapter = inferHubNode(await nodeProfile(node.url));
    const chunks = [];
    for await (const chunk of adapter.stream({ model: 'qwen3:8b', ...local })) chunks.push(chunk);
    expect(chunks).toEqual([
      { type: 'text', text: 'ok' },
      { type: 'done', finishReason: 'stop' },
    ]);
  });

  test('tool calls come back as tool calls', async () => {
    const node = fakeNode();
    const result = await inferHubNode(await nodeProfile(node.url)).chat({
      model: 'qwen3:8b',
      ...local,
      tools: [
        { type: 'function', function: { name: 'run_tests', parameters: { type: 'object' } } },
      ],
    });
    expect(result.toolCalls).toEqual([
      { id: 'call_a', name: 'run_tests', arguments: '{"suite":"unit"}' },
    ]);
    expect(result.finishReason).toBe('tool_calls');
    expect(node.seen[0]?.tools).toHaveLength(1);
  });

  test('structured output sends response_format and returns parseable JSON', async () => {
    const node = fakeNode();
    const result = await inferHubNode(await nodeProfile(node.url)).chat({
      model: 'qwen3:8b',
      ...local,
      responseFormat: {
        type: 'json_schema',
        json_schema: {
          name: 'answer',
          schema: { type: 'object', properties: { answer: { type: 'number' } } },
        },
      },
    });
    expect(JSON.parse(result.text)).toEqual({ answer: 42 });
    expect(node.seen[0]?.response_format).toMatchObject({ type: 'json_schema' });
  });

  test('over the node cap: 503 + Retry-After as a typed, retryable error', async () => {
    const node = fakeNode({ limit: 1 });
    const adapter = inferHubNode(
      await nodeProfile(node.url, { limits: { maxConcurrentRequests: 1 } })
    );
    const results = await Promise.allSettled([
      adapter.chat({ model: 'qwen3:8b', ...local }),
      adapter.chat({ model: 'qwen3:8b', ...local }),
    ]);
    const rejected = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    const error = rejected[0]?.reason as FactoryError;
    expect(error.code).toBe('source_unavailable');
    expect(error.retryable).toBe(true);
    expect(error.details).toMatchObject({ status: 503, retryAfterMs: 2_000 });
  });
});

/** Live check against a real solo node; pending unless the operator provides one. */
const liveNodeUrl = process.env.OWF_INFERHUB_NODE_LIVE_URL;
const liveNodeModel = process.env.OWF_INFERHUB_NODE_LIVE_MODEL;
describe.skipIf(!liveNodeUrl || !liveNodeModel)('live InferHub solo node (pending)', () => {
  test('reports solo status, finds the model and answers one streamed request', async () => {
    const adapter = inferHubNode(
      await nodeProfile(liveNodeUrl as string, {
        limits: { maxConcurrentRequests: 1 },
        models: [{ id: liveNodeModel as string, capabilities: ['streaming'] }],
      })
    );
    const report = await adapter.checkCapabilities();
    expect(report.status.mode).toBe('solo');
    expect(report.profile.available).toContain(liveNodeModel as string);
    const result = await adapter.chat({
      model: liveNodeModel as string,
      ...local,
      maxTokens: 20,
    });
    expect(result.text.length).toBeGreaterThan(0);
  }, 120_000);
});
