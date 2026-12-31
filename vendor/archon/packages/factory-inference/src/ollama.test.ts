import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError } from '@archon/factory-contracts';
import { ollamaProvider } from './ollama';
import { type InferenceProfileInput, parseProfile, resolveProfile } from './profile';

const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

const SHOW: Record<string, unknown> = {
  'qwen3:8b': {
    capabilities: ['completion', 'tools', 'thinking'],
    details: {
      format: 'gguf',
      family: 'qwen3',
      parameter_size: '8.2B',
      quantization_level: 'Q4_K_M',
    },
    model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 40960 },
  },
  'nomic-embed-text': {
    capabilities: ['embedding'],
    details: { parameter_size: '137M', quantization_level: 'F16' },
    model_info: { 'general.architecture': 'nomic-bert', 'nomic-bert.context_length': 2048 },
  },
};

/**
 * A fake Ollama: the native routes with the documented shapes and the error
 * bodies observed on a real Ollama 0.40.22 (native `{"error": "..."}`, `/v1`
 * OpenAI envelope), plus a streaming `/v1/chat/completions`.
 */
function fakeOllama() {
  const seen: { path: string; body?: Record<string, unknown> }[] = [];
  const encoder = new TextEncoder();
  const frame = (v: unknown) =>
    encoder.encode(`data: ${typeof v === 'string' ? v : JSON.stringify(v)}\n\n`);
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body =
        req.method === 'POST' ? ((await req.json()) as Record<string, unknown>) : undefined;
      seen.push({ path, ...(body ? { body } : {}) });
      if (path === '/api/version') return Response.json({ version: '0.40.22' });
      if (path === '/api/tags')
        return Response.json({
          models: Object.entries(SHOW).map(([name, show]) => ({
            name,
            model: name,
            modified_at: '2026-12-01T00:00:00Z',
            size: 1,
            digest: 'abc',
            details: (show as { details: unknown }).details,
          })),
        });
      if (path === '/api/show') {
        const show = SHOW[String(body?.model)];
        return show
          ? Response.json(show)
          : Response.json({ error: `model '${String(body?.model)}' not found` }, { status: 404 });
      }
      if (path === '/api/chat')
        return Response.json({
          model: body?.model,
          message: { role: 'assistant', content: '{"answer":42}' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 20,
          eval_count: 6,
        });
      if (path === '/v1/chat/completions') {
        if (!SHOW[String(body?.model)])
          return Response.json(
            {
              error: {
                message: `model '${String(body?.model)}' not found`,
                type: 'not_found_error',
                param: null,
                code: null,
              },
            },
            { status: 404 }
          );
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(frame({ choices: [{ index: 0, delta: { content: 'local ' } }] }));
            controller.enqueue(
              frame({
                choices: [{ index: 0, delta: { content: 'answer' }, finish_reason: 'stop' }],
              })
            );
            controller.enqueue(
              frame({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 2 } })
            );
            controller.enqueue(frame('[DONE]'));
            controller.close();
          },
        });
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response('404 page not found', { status: 404 });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, seen };
}

async function profile(endpoint: string, overrides: Partial<InferenceProfileInput> = {}) {
  return resolveProfile(
    parseProfile({
      id: 'ollama',
      type: 'ollama',
      endpoint,
      privacy: 'local-only',
      models: [
        { id: 'qwen3:8b', capabilities: ['streaming', 'tool_calling'], contextTokens: 32_768 },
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

describe('discovery and capabilities', () => {
  test('lists local models and reads capabilities and context from /api/show', async () => {
    const ollama = ollamaProvider(await profile(fakeOllama().url));
    expect(await ollama.version()).toBe('0.40.22');
    expect(await ollama.listLocal()).toEqual([
      { name: 'qwen3:8b', parameterSize: '8.2B', quantization: 'Q4_K_M' },
      { name: 'nomic-embed-text', parameterSize: '137M', quantization: 'F16' },
    ]);
    expect(await ollama.show('qwen3:8b')).toEqual({
      name: 'qwen3:8b',
      ollamaCapabilities: ['completion', 'tools', 'thinking'],
      capabilities: ['reasoning', 'streaming', 'structured_output', 'tool_calling'],
      chat: true,
      embedding: false,
      contextTokens: 40_960,
      parameterSize: '8.2B',
      quantization: 'Q4_K_M',
    });
    const embed = await ollama.show('nomic-embed-text');
    expect(embed.chat).toBe(false);
    expect(embed.embedding).toBe(true);
    expect(embed.capabilities).toEqual([]);
  });

  test('checks the profile: missing models, unsupported capabilities, too large a context', async () => {
    const ollama = ollamaProvider(
      await profile(fakeOllama().url, {
        models: [
          { id: 'qwen3:8b', capabilities: ['tool_calling', 'vision'], contextTokens: 65_536 },
          { id: 'nomic-embed-text', capabilities: ['streaming'] },
          { id: 'llama3:70b' },
        ],
      })
    );
    const check = await ollama.checkProfile();
    expect(check.missing).toEqual(['llama3:70b']);
    expect(check.contradicted).toEqual([
      { model: 'qwen3:8b', missing: ['vision'] },
      { model: 'nomic-embed-text', missing: ['streaming'] },
    ]);
    expect(check.contextTooLarge).toEqual([
      { model: 'qwen3:8b', profile: 65_536, modelContext: 40_960 },
    ]);
  });
});

describe('protocols', () => {
  test('streams through the OpenAI-compatible /v1 even when the profile names the native root', async () => {
    const server = fakeOllama();
    const ollama = ollamaProvider(await profile(server.url));
    const chunks = [];
    for await (const chunk of ollama.stream({ model: 'qwen3:8b', ...local })) chunks.push(chunk);
    expect(chunks).toEqual([
      { type: 'text', text: 'local ' },
      { type: 'text', text: 'answer' },
      { type: 'done', finishReason: 'stop', usage: { inputTokens: 9, outputTokens: 2 } },
    ]);
    expect(server.seen.at(-1)?.path).toBe('/v1/chat/completions');
  });

  test('a JSON schema goes through native /api/chat with format', async () => {
    const server = fakeOllama();
    const ollama = ollamaProvider(await profile(`${server.url}/v1`));
    const schema = { type: 'object', properties: { answer: { type: 'number' } } };
    const result = await ollama.chat({
      model: 'qwen3:8b',
      ...local,
      responseFormat: { type: 'json_schema', json_schema: { name: 'a', schema } },
    });
    expect(JSON.parse(result.text)).toEqual({ answer: 42 });
    expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 6 });
    const call = server.seen.at(-1);
    expect(call?.path).toBe('/api/chat');
    expect(call?.body).toMatchObject({ stream: false, format: schema });
  });
});

describe('local only', () => {
  test('an Ollama profile must be local-only, and a public host cannot be local-only', async () => {
    const lan = await resolveProfile(
      parseProfile({
        id: 'ollama',
        type: 'ollama',
        endpoint: 'https://ollama.example.com',
        privacy: 'approved-external',
        models: [{ id: 'm' }],
      }),
      { resolve: async () => '' }
    );
    expect(() => ollamaProvider(lan)).toThrow('must be local-only');
    expect(() =>
      parseProfile({
        id: 'ollama',
        type: 'ollama',
        endpoint: 'https://ollama.example.com',
        privacy: 'local-only',
        models: [{ id: 'm' }],
      })
    ).toThrow('loopback or private host');
  });

  test('every privacy level a local-only profile can serve is accepted', async () => {
    const ollama = ollamaProvider(await profile(fakeOllama().url));
    for (const privacy of ['local_only', 'approved_providers', 'any_provider'] as const)
      expect(
        (await ollama.chat({ model: 'qwen3:8b', privacy, messages: local.messages })).text
      ).toBe('local answer');
  });
});

describe('errors', () => {
  test('native 404 for an unknown model is missing_capability with the server message', async () => {
    const ollama = ollamaProvider(await profile(fakeOllama().url));
    const error = await failure(ollama.show('nope:1b'));
    expect(error.code).toBe('missing_capability');
    expect(error.message).toContain("model 'nope:1b' not found");
  });

  test('a model not in the profile is refused before any request', async () => {
    const server = fakeOllama();
    const ollama = ollamaProvider(await profile(server.url));
    const error = await failure(ollama.chat({ model: 'nomic-embed-text', ...local }));
    expect(error.code).toBe('missing_capability');
    expect(server.seen).toHaveLength(0);
  });

  test('Ollama not running is source_unavailable and retryable', async () => {
    const ollama = ollamaProvider(await profile('http://127.0.0.1:9'));
    const error = await failure(ollama.listLocal());
    expect(error.code).toBe('source_unavailable');
    expect(error.retryable).toBe(true);
  });

  test('another profile type is refused', async () => {
    const hub = await resolveProfile(
      parseProfile({
        id: 'hub',
        type: 'openai-compatible',
        endpoint: 'http://127.0.0.1:1234/v1',
        privacy: 'local-only',
        models: [{ id: 'm' }],
      }),
      { resolve: async () => '' }
    );
    expect(() => ollamaProvider(hub)).toThrow('not ollama');
  });
});

/**
 * Against the Ollama running on this machine. Opt-in (OWF_OLLAMA_LIVE=1), since
 * CI has none; checks the protocol facts the adapter relies on without needing
 * any model pulled, and answers one chat when OWF_OLLAMA_LIVE_MODEL is set.
 */
describe.skipIf(process.env.OWF_OLLAMA_LIVE !== '1')('live local Ollama', () => {
  const endpoint = process.env.OWF_OLLAMA_LIVE_URL ?? 'http://127.0.0.1:11434';
  test('version, tags, native and /v1 errors match what the adapter expects', async () => {
    const liveModel = process.env.OWF_OLLAMA_LIVE_MODEL;
    const ollama = ollamaProvider(
      await profile(endpoint, { models: [{ id: liveModel ?? 'owf-missing-model:1b' }] })
    );
    expect(await ollama.version()).toMatch(/^\d+\.\d+\.\d+/);
    expect(Array.isArray(await ollama.listLocal())).toBe(true);
    const native = await failure(ollama.show('owf-missing-model:1b'));
    expect(native.code).toBe('missing_capability');
    expect(native.message).toContain('not found');
    if (!liveModel) {
      const v1 = await failure(ollama.chat({ model: 'owf-missing-model:1b', ...local }));
      expect(v1.code).toBe('missing_capability');
      expect(v1.details).toMatchObject({ providerType: 'not_found_error' });
    } else {
      const result = await ollama.chat({ model: liveModel, ...local, maxTokens: 20 });
      expect(result.text.length).toBeGreaterThan(0);
    }
  }, 120_000);
});
