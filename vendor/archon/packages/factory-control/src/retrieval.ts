import { FactoryError, type RetrievalRanker, type RoleDefinition } from '@archon/factory-contracts';

/**
 * Retrieval for context snapshots (P06-02b): budgeted role queries, a local
 * lexical baseline that needs nothing installed, and an optional ranker.
 *
 * The ranker only ever sees texts the builder already admitted (approved,
 * unexpired, in the task's scope, readable by the role), and it answers with
 * one score per text. A ranker that is unavailable, slow, failing or answering
 * with the wrong number of scores is dropped for the lexical order, and the
 * reason is recorded.
 */

/** A role with no `retrieval` budget: one query, 20 candidates, no extra words. */
export const DEFAULT_ROLE_RETRIEVAL = { maxQueries: 1, maxCandidates: 20, focus: [] } as const;

/** What a request may ask for; only ever lowers the role's own budget. */
export interface RetrievalBudget {
  maxQueries?: number;
  maxCandidates?: number;
}

export interface RetrievalPlan {
  /** The queries to run, best first: the task's own, then with the role's focus, then the focus alone. */
  queries: string[];
  /** The query a ranker orders candidates by: the task's words and the role's focus. */
  rankQuery: string;
  maxCandidates: number;
}

export function roleQueries(
  role: Pick<RoleDefinition, 'retrieval'>,
  base: string,
  budget: RetrievalBudget = {}
): RetrievalPlan {
  const own = role.retrieval ?? DEFAULT_ROLE_RETRIEVAL;
  const lower = (mine: number, asked: number | undefined) =>
    Math.max(1, Math.min(mine, asked === undefined ? mine : Math.floor(asked)));
  const maxQueries = lower(own.maxQueries, budget.maxQueries);
  const focus = own.focus.join(' ').trim();
  const task = base.trim();
  const all = [task, focus && task ? `${task} ${focus}` : '', focus].filter(q => q.length > 0);
  return {
    queries: [...new Set(all)].slice(0, maxQueries),
    rankQuery: [task, focus].filter(Boolean).join(' '),
    maxCandidates: lower(own.maxCandidates, budget.maxCandidates),
  };
}

/** Lower-cased words and numbers of two characters or more, in any script. */
export function retrievalTokens(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(t => t.length > 1);
}

/** BM25 (k1 1.2, b 0.75) of each text against the query, the texts being the corpus. */
export function lexicalScores(query: string, texts: readonly string[]): number[] {
  const docs = texts.map(retrievalTokens);
  const n = docs.length;
  const avg = docs.reduce((sum, d) => sum + d.length, 0) / Math.max(1, n) || 1;
  const terms = [...new Set(retrievalTokens(query))];
  const df = new Map(terms.map(t => [t, docs.filter(d => d.includes(t)).length]));
  return docs.map(d => {
    let score = 0;
    for (const term of terms) {
      const freq = d.filter(t => t === term).length;
      const containing = df.get(term) ?? 0;
      if (freq === 0 || containing === 0) continue;
      const idf = Math.log(1 + (n - containing + 0.5) / (containing + 0.5));
      score += (idf * freq * 2.2) / (freq + 1.2 * (0.25 + (0.75 * d.length) / avg));
    }
    return Math.round(score * 10_000) / 10_000;
  });
}

export interface RankOutcome {
  /** Indexes into the texts, best first. */
  order: number[];
  /** `lexical`, or the ranker's name when its order was used. */
  ranker: string;
  /** Why a ranker that was offered was not used: `<name>: <reason>`. */
  fallback?: string;
}

/** Orders texts by the ranker when it can serve, otherwise by the lexical baseline. */
export async function rankTexts(
  query: string,
  texts: readonly string[],
  ranker?: RetrievalRanker,
  options: { timeoutMs?: number } = {}
): Promise<RankOutcome> {
  const lexical = lexicalScores(query, texts);
  const by = (scores: readonly number[]) =>
    texts
      .map((_, i) => i)
      .sort(
        (a, b) =>
          (scores[b] as number) - (scores[a] as number) ||
          (lexical[b] as number) - (lexical[a] as number) ||
          a - b
      );
  if (!ranker || texts.length === 0) return { order: by(lexical), ranker: 'lexical' };
  const fallback = (reason: string): RankOutcome => ({
    order: by(lexical),
    ranker: 'lexical',
    fallback: `${ranker.name}: ${reason}`,
  });
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 10_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new FactoryError('retryable', `ranker exceeded ${timeoutMs} ms`, true, { timeout: true })
      );
    }, timeoutMs);
  });
  try {
    const verdict = await Promise.race([ranker.verify(controller.signal), timeout]);
    if (!verdict.available) return fallback(verdict.reason);
    const scores = await Promise.race([ranker.score(query, texts, controller.signal), timeout]);
    if (
      !Array.isArray(scores) ||
      scores.length !== texts.length ||
      scores.some(s => typeof s !== 'number' || !Number.isFinite(s))
    )
      return fallback('invalid_scores');
    return { order: by(scores), ranker: ranker.name };
  } catch (error) {
    // The code, never the message: a provider's message is not ours to copy into a context.
    if (error instanceof FactoryError)
      return fallback(error.details?.timeout === true ? 'timeout' : error.code);
    return fallback('error');
  } finally {
    clearTimeout(timer);
  }
}
