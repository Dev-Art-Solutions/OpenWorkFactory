/**
 * A ranker reorders knowledge the factory already admitted (P06-02b). It is
 * given texts, never a corpus: the documents were read in the task's own scope,
 * approved and unexpired, before any of them reach a ranker, so a ranker can
 * change an order but cannot add a document or widen the scope.
 *
 * The local lexical baseline needs no ranker at all; a ranker (InferHub's
 * reranker or embeddings) is optional and used only after `verify` says it can
 * serve. Any failure falls back to the baseline and is recorded.
 */
export interface RetrievalRanker {
  /** For the record, e.g. `inferhub-rerank:bge-reranker-v2-m3`. */
  readonly name: string;
  /** Whether it can serve now: the model is listed, holds the capability, and privacy allows it. */
  verify(signal?: AbortSignal): Promise<{ available: true } | { available: false; reason: string }>;
  /** One score per text, in the order given; higher is more relevant. */
  score(query: string, texts: readonly string[], signal?: AbortSignal): Promise<number[]>;
}
