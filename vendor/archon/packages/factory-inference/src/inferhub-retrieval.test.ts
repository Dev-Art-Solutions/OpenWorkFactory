import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError } from '@archon/factory-contracts';
import { inferHubEmbeddingRanker, inferHubReranker } from './inferhub-retrieval';
import { type InferenceProfileInput, parseProfile, resolveProfile } from './profile';

const KEY = 'ihk-retrieval-key-0123456789abcdef';
const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

type Answer = { status?: number; body: unknown };

/**
 * A fake InferHub with the documented shapes: Bearer auth, `/v1/models` with
 * InferHub's `capabilities` and the community owner, `/v1/rerank` (Cohere/Jina
 * shape, best first) and `/v1/embeddings` (OpenAI shape).
 */
function fakeHub(answers: {
  rerank?: (body: { query: string; documents: string[] }) => Answer;
  embeddings?: (body: { input: string[] }) => Answer;
}) {
  const seen: { path: string; auth: string | null; body?: Record<string, unknown> }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body =
        req.method === 'POST' ? ((await req.json()) as Record<string, unknown>) : undefined;
      seen.push({ path, auth: req.headers.get('authorization'), ...(body ? { body } : {}) });
      if (req.headers.get('authorization') !== `Bearer ${KEY}`)
        return Response.json(
          { error: { message: 'missing bearer token', type: 'invalid_request_error' } },
          { status: 401 }
        );
      if (path === '/v1/models')
        return Response.json({
          object: 'list',
          data: [
            {
              id: 'bge-reranker-v2-m3',
              object: 'model',
              owned_by: 'inferhub',
              capabilities: ['rerank'],
            },
            {
              id: 'nomic-embed-text',
              object: 'model',
              owned_by: 'inferhub',
              capabilities: ['embed'],
            },
            { id: 'qwen3-coder', object: 'model', owned_by: 'inferhub', capabilities: ['chat'] },
            {
              id: 'community-reranker',
              object: 'model',
              owned_by: 'inferhub-community',
              capabilities: ['rerank'],
            },
          ],
        });
      const answer =
        path === '/v1/rerank'
          ? answers.rerank?.(body as { query: string; documents: string[] })
          : path === '/v1/embeddings'
            ? answers.embeddings?.(body as { input: string[] })
            : undefined;
      if (!answer)
        return Response.json(
          { error: { message: 'not found', type: 'invalid_request_error' } },
          { status: 404 }
        );
      return Response.json(answer.body, { status: answer.status ?? 200 });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/v1`, seen };
}

async function profile(url: string, overrides: Partial<InferenceProfileInput> = {}) {
  return resolveProfile(
    parseProfile({
      id: 'hub',
      type: 'inferhub-coordinator',
      endpoint: url,
      privacy: 'trusted-private',
      models: [
        { id: 'bge-reranker-v2-m3' },
        { id: 'nomic-embed-text' },
        { id: 'qwen3-coder', capabilities: ['streaming'] },
        { id: 'community-reranker' },
        { id: 'retired-reranker' },
      ],
      auth: { secret: 'env:OWF_INFERHUB_KEY' },
      limits: { maxConcurrentRequests: 2, connectTimeoutMs: 2_000 },
      ...overrides,
    }),
    { resolve: async () => KEY }
  );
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

const texts = ['Payments retry in a worker.', 'The logo is blue.', 'Refunds go through finance.'];

describe('InferHub rankers', () => {
  test('rerank: one score per text, mapped back by index from a best-first answer', async () => {
    const hub = fakeHub({
      rerank: ({ documents }) => ({
        body: {
          object: 'list',
          model: 'bge-reranker-v2-m3',
          results: [
            { index: 0, relevance_score: 0.91 },
            { index: 2, relevance_score: 0.4 },
            { index: 1, relevance_score: 0.02 },
          ].slice(0, documents.length),
          usage: { prompt_tokens: 12, total_tokens: 12 },
        },
      }),
    });
    const ranker = inferHubReranker(await profile(hub.url), {
      model: 'bge-reranker-v2-m3',
      privacy: 'approved_providers',
    });
    expect(ranker.name).toBe('inferhub-rerank:bge-reranker-v2-m3');
    expect(await ranker.verify()).toEqual({ available: true });
    expect(await ranker.score('payment retries', texts)).toEqual([0.91, 0.02, 0.4]);
    const call = hub.seen.find(s => s.path === '/v1/rerank');
    expect(call?.auth).toBe(`Bearer ${KEY}`);
    expect(call?.body).toEqual({
      model: 'bge-reranker-v2-m3',
      query: 'payment retries',
      documents: texts,
    });
  });

  test('embeddings: cosine to the query, whatever order the vectors come back in', async () => {
    const vectors: Record<string, number[]> = {
      'payment retries': [1, 0],
      [texts[0] as string]: [0.9, 0.1],
      [texts[1] as string]: [0, 1],
      [texts[2] as string]: [0.5, 0.5],
    };
    const hub = fakeHub({
      embeddings: ({ input }) => ({
        body: {
          object: 'list',
          model: 'nomic-embed-text',
          data: input
            .map((text, index) => ({ object: 'embedding', index, embedding: vectors[text] }))
            .reverse(),
        },
      }),
    });
    const ranker = inferHubEmbeddingRanker(await profile(hub.url), {
      model: 'nomic-embed-text',
      privacy: 'approved_providers',
    });
    expect(await ranker.verify()).toEqual({ available: true });
    const scores = await ranker.score('payment retries', texts);
    expect(scores.map(s => Math.round(s * 1000) / 1000)).toEqual([0.994, 0, 0.707]);
    expect(hub.seen.find(s => s.path === '/v1/embeddings')?.body).toEqual({
      model: 'nomic-embed-text',
      input: ['payment retries', ...texts],
    });
  });

  test('verify says why a ranker cannot serve, before any text is sent', async () => {
    const hub = fakeHub({});
    const p = await profile(hub.url);
    const reason = async (
      model: string,
      mode: 'rerank' | 'embed' = 'rerank',
      privacy: 'local_only' | 'approved_providers' = 'approved_providers'
    ) => {
      const make = mode === 'rerank' ? inferHubReranker : inferHubEmbeddingRanker;
      const verdict = await make(p, { model, privacy }).verify();
      return verdict.available ? 'available' : verdict.reason;
    };
    expect(await reason('bge-reranker-v2-m3', 'rerank', 'local_only')).toBe('privacy');
    expect(await reason('not-declared')).toBe('model_not_in_profile');
    expect(await reason('retired-reranker')).toBe('model_not_listed');
    expect(await reason('community-reranker')).toBe('community_only');
    expect(await reason('qwen3-coder')).toBe('capability_missing');
    expect(await reason('bge-reranker-v2-m3', 'embed')).toBe('capability_missing');
    expect(hub.seen.filter(s => s.path !== '/v1/models')).toEqual([]);
    // A local-only profile serves a local-only task.
    const local = await profile(hub.url, { privacy: 'local-only' });
    expect(
      await inferHubReranker(local, { model: 'bge-reranker-v2-m3', privacy: 'local_only' }).verify()
    ).toEqual({ available: true });
  });

  test('an answer that does not score exactly the texts sent is refused, not guessed', async () => {
    const results = (r: unknown[]) => () => ({ body: { object: 'list', results: r } });
    let refused = 0;
    for (const answer of [
      results([{ index: 0, relevance_score: 0.9 }]), // a text left unscored
      results([
        { index: 0, relevance_score: 0.9 },
        { index: 1, relevance_score: 0.1 },
        { index: 2, relevance_score: 0.3 },
        { index: 7, relevance_score: 0.5 }, // a document never sent
      ]),
      results([{ index: '0', relevance_score: 0.9 }]),
      () => ({ body: { scores: [0.1, 0.2, 0.3] } }), // the worker's shape, not the route's
    ]) {
      const hub = fakeHub({ rerank: answer });
      const ranker = inferHubReranker(await profile(hub.url), {
        model: 'bge-reranker-v2-m3',
        privacy: 'approved_providers',
      });
      const error = await failure(ranker.score('q', texts));
      expect(error.code).toBe('source_unavailable');
      refused++;
    }
    expect(refused).toBe(4);
    const short = fakeHub({
      embeddings: () => ({ body: { data: [{ index: 0, embedding: [1, 0] }] } }),
    });
    const embed = inferHubEmbeddingRanker(await profile(short.url), {
      model: 'nomic-embed-text',
      privacy: 'approved_providers',
    });
    expect((await failure(embed.score('q', texts))).code).toBe('source_unavailable');
  });

  test('hub errors are typed and never carry the key', async () => {
    const hub = fakeHub({
      rerank: () => ({
        status: 503,
        body: { error: { message: 'no node provides rerank', type: 'server_error' } },
      }),
    });
    const ranker = inferHubReranker(await profile(hub.url), {
      model: 'bge-reranker-v2-m3',
      privacy: 'approved_providers',
    });
    const error = await failure(ranker.score('q', texts));
    expect(error.code).toBe('source_unavailable');
    expect(error.retryable).toBe(true);
    expect(JSON.stringify({ m: error.message, d: error.details })).not.toContain(KEY);
    // Only an InferHub profile makes an InferHub ranker.
    const ollama = await profile(hub.url, { type: 'ollama' });
    expect(() =>
      inferHubReranker(ollama, { model: 'bge-reranker-v2-m3', privacy: 'approved_providers' })
    ).toThrow(FactoryError);
  });
});
