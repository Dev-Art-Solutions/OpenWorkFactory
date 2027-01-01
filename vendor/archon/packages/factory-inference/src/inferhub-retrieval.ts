import {
  FactoryError,
  type InferenceRequest,
  type RetrievalRanker,
} from '@archon/factory-contracts';
import { INFERHUB_VERIFIED } from './inferhub';
import { openAiCompatibleClient } from './openai-client';
import { profileHonours, type ResolvedProfile } from './profile';

/**
 * InferHub as an optional ranker for context retrieval (P06-02b), through two
 * documented routes (verified against the InferHub source at v3.150.0, commit
 * 046f47a: `RerankContract.cs`, `OpenAiEndpoints.cs`, `NodeCapability.cs`):
 *
 * - `POST /v1/rerank` `{model, query, documents: string[], top_n?}` answers
 *   `{object: "list", model, results: [{index, relevance_score}], usage}`, best
 *   first; the hub refuses (502) a worker that does not return one score per
 *   document. A model that reranks reports `rerank` in `/v1/models`.
 * - `POST /v1/embeddings` in OpenAI's shape `{model, input: string[]}` answers
 *   `{data: [{embedding, index}]}`. A model that embeds reports `embed`.
 *
 * Both are served by a coordinator and by a solo node. OWF sends only texts it
 * already admitted; the ranker returns one score per text and cannot add one.
 *
 * `verify` uses a ranker only when the model is declared in the profile, the
 * server lists it with the capability, it is not held only by community
 * machines (other owners: never for context), and the profile's privacy class
 * honours the request's. Anything else is unavailable, with the reason, and the
 * caller falls back to the lexical baseline.
 *
 * Live verification against a running hub with a reranker or embedding model
 * is pending; the contract tests use a fake server with the documented shapes.
 */

export interface InferHubRankerOptions {
  /** A model declared in the profile and reported by the server with the capability. */
  model: string;
  /** The privacy of the task whose knowledge is sent. */
  privacy: InferenceRequest['privacy'];
  fetch?: typeof fetch;
}

type Mode = 'rerank' | 'embed';

function ranker(
  mode: Mode,
  profile: ResolvedProfile,
  options: InferHubRankerOptions
): RetrievalRanker {
  if (profile.profile.type !== 'inferhub-coordinator' && profile.profile.type !== 'inferhub-node')
    throw new FactoryError(
      'validation_failed',
      `profile ${profile.id} is ${profile.profile.type}, not an InferHub profile`
    );
  const client = openAiCompatibleClient(profile, options.fetch ? { fetch: options.fetch } : {});
  const name = `inferhub-${mode}:${options.model}`;
  const bad = (what: string) =>
    new FactoryError('source_unavailable', `${profile.id}: ${what}`, true, {
      profile: profile.id,
      model: options.model,
    });

  return {
    name,
    async verify(signal) {
      if (!profileHonours(profile.profile, options.privacy))
        return { available: false, reason: 'privacy' };
      if (!profile.profile.models.some(m => m.id === options.model))
        return { available: false, reason: 'model_not_in_profile' };
      const listed = (await client.listModels(signal)).find(m => m.id === options.model);
      if (!listed) return { available: false, reason: 'model_not_listed' };
      if (listed.ownedBy === INFERHUB_VERIFIED.communityOwner)
        return { available: false, reason: 'community_only' };
      if (!listed.capabilities?.includes(mode))
        return { available: false, reason: 'capability_missing' };
      return { available: true };
    },
    async score(query, texts, signal) {
      if (texts.length === 0) return [];
      if (mode === 'rerank') {
        const body = (await client.postJson(
          '/rerank',
          { model: options.model, query, documents: texts },
          signal
        )) as { results?: unknown };
        if (!Array.isArray(body.results)) throw bad('/rerank returned no results list');
        const scores: number[] = texts.map(() => Number.NaN);
        for (const r of body.results as { index?: unknown; relevance_score?: unknown }[]) {
          if (
            typeof r?.index !== 'number' ||
            typeof r.relevance_score !== 'number' ||
            !Number.isInteger(r.index) ||
            r.index < 0 ||
            r.index >= texts.length
          )
            throw bad('/rerank returned a result for no document sent');
          scores[r.index] = r.relevance_score;
        }
        if (scores.some(s => Number.isNaN(s))) throw bad('/rerank did not score every document');
        return scores;
      }
      const body = (await client.postJson(
        '/embeddings',
        { model: options.model, input: [query, ...texts] },
        signal
      )) as { data?: unknown };
      if (!Array.isArray(body.data) || body.data.length !== texts.length + 1)
        throw bad('/embeddings did not return one vector per input');
      const vectors: number[][] = [];
      for (const entry of body.data as { index?: unknown; embedding?: unknown }[]) {
        const index = entry?.index;
        if (
          typeof index !== 'number' ||
          !Number.isInteger(index) ||
          index < 0 ||
          index > texts.length ||
          vectors[index] !== undefined ||
          !Array.isArray(entry.embedding) ||
          entry.embedding.some(v => typeof v !== 'number')
        )
          throw bad('/embeddings returned a malformed vector');
        vectors[index] = entry.embedding as number[];
      }
      const [q, ...rest] = vectors as [number[], ...number[][]];
      if (rest.some(v => v.length !== q.length)) throw bad('/embeddings vectors differ in length');
      return rest.map(v => cosine(q, v));
    },
  };
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/** InferHub's cross-encoder (or llama.cpp) reranker as a context ranker. */
export function inferHubReranker(
  profile: ResolvedProfile,
  options: InferHubRankerOptions
): RetrievalRanker {
  return ranker('rerank', profile, options);
}

/** InferHub embeddings, by cosine similarity to the query, as a context ranker. */
export function inferHubEmbeddingRanker(
  profile: ResolvedProfile,
  options: InferHubRankerOptions
): RetrievalRanker {
  return ranker('embed', profile, options);
}
