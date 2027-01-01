import { describe, expect, test } from 'bun:test';
import { FactoryError, type RetrievalRanker } from '@archon/factory-contracts';
import { lexicalScores, rankTexts, retrievalTokens, roleQueries } from './retrieval';

const TEXTS = [
  'The logo is blue and the font is Inter.',
  'Failed payments retry three times with backoff.',
  'Payments are idempotent by order id.',
];

const ranker = (
  name: string,
  score: RetrievalRanker['score'],
  verify: RetrievalRanker['verify'] = async () => ({ available: true })
): RetrievalRanker => ({ name, verify, score });

describe('retrieval', () => {
  test('the lexical baseline scores the matching texts and leaves the others at zero', () => {
    const scores = lexicalScores('retry failed payments', TEXTS);
    expect(scores[0]).toBe(0);
    expect(scores[1] as number).toBeGreaterThan(scores[2] as number);
    expect(scores[2] as number).toBeGreaterThan(0);
    expect(lexicalScores('плащания', ['Неуспешните плащания се повтарят.', 'logo'])).toEqual([
      expect.any(Number),
      0,
    ]);
    expect(lexicalScores('anything', [])).toEqual([]);
  });

  test('retrieval tokens: lower-cased, split on punctuation, one-character tokens dropped, non-ASCII letters kept', () => {
    expect(retrievalTokens('Hello, World!')).toEqual(['hello', 'world']);
    expect(retrievalTokens('order-id_99 v2.0')).toEqual(['order', 'id', '99', 'v2']);
    expect(retrievalTokens('a b c dd ee')).toEqual(['dd', 'ee']);
    expect(retrievalTokens('ПЛАЩАНИЯ и Logo')).toEqual(['плащания', 'logo']);
    expect(retrievalTokens('')).toEqual([]);
  });

  test('role queries: the role sets the budget, a request can only lower it', () => {
    const qa = {
      retrieval: { maxQueries: 3, maxCandidates: 15, focus: ['tests', 'regression'] },
    };
    expect(roleQueries(qa, 'Retry failed payments')).toEqual({
      queries: [
        'Retry failed payments',
        'Retry failed payments tests regression',
        'tests regression',
      ],
      rankQuery: 'Retry failed payments tests regression',
      maxCandidates: 15,
    });
    expect(roleQueries(qa, 'Retry', { maxQueries: 1, maxCandidates: 4 })).toMatchObject({
      queries: ['Retry'],
      maxCandidates: 4,
    });
    expect(roleQueries(qa, 'Retry', { maxQueries: 50, maxCandidates: 500 })).toMatchObject({
      maxCandidates: 15,
    });
    expect(roleQueries(qa, 'Retry', { maxQueries: 50 }).queries).toHaveLength(3);
    expect(roleQueries(qa, 'Retry', { maxQueries: 0 }).queries).toHaveLength(1);
    // No budget on the role: one query, 20 candidates.
    expect(roleQueries({}, 'Retry')).toEqual({
      queries: ['Retry'],
      rankQuery: 'Retry',
      maxCandidates: 20,
    });
  });

  test('a ranker that serves decides the order; ties fall back to the lexical order', async () => {
    const seen: string[][] = [];
    const reverse = ranker('fake', async (_q, texts) => {
      seen.push([...texts]);
      return [0.9, 0.1, 0.5];
    });
    expect(await rankTexts('retry failed payments', TEXTS, reverse)).toEqual({
      order: [0, 2, 1],
      ranker: 'fake',
    });
    expect(seen).toEqual([TEXTS]);
    const flat = ranker('flat', async () => [0, 0, 0]);
    expect((await rankTexts('retry failed payments', TEXTS, flat)).order).toEqual([1, 2, 0]);
    expect(await rankTexts('retry failed payments', TEXTS)).toEqual({
      order: [1, 2, 0],
      ranker: 'lexical',
    });
  });

  test('any ranker failure falls back to the lexical order with the reason, never the message', async () => {
    const lexical = [1, 2, 0];
    const cases: [RetrievalRanker, string][] = [
      [
        ranker(
          'down',
          async () => [1, 2, 3],
          async () => ({ available: false, reason: 'capability_missing' })
        ),
        'down: capability_missing',
      ],
      [
        ranker('failing', async () => {
          throw new FactoryError('source_unavailable', 'hub said: secret-token-123', true);
        }),
        'failing: source_unavailable',
      ],
      [ranker('short', async () => [1, 2]), 'short: invalid_scores'],
      [ranker('nan', async () => [1, Number.NaN, 2]), 'nan: invalid_scores'],
      [
        ranker('crash', async () => {
          throw new Error('boom secret-token-123');
        }),
        'crash: error',
      ],
      [ranker('slow', () => new Promise<number[]>(() => {})), 'slow: timeout'],
      [
        ranker(
          'slow-verify',
          async () => [1, 2, 3],
          () => new Promise(() => {})
        ),
        'slow-verify: timeout',
      ],
    ];
    for (const [r, fallback] of cases) {
      const outcome = await rankTexts('retry failed payments', TEXTS, r, { timeoutMs: 50 });
      expect(outcome).toEqual({ order: lexical, ranker: 'lexical', fallback });
      expect(JSON.stringify(outcome)).not.toContain('secret-token');
    }
    // The timeout aborts the ranker's own request.
    let aborted = false;
    const listening = ranker(
      'listening',
      (_q, _t, signal) =>
        new Promise<number[]>(() => {
          signal?.addEventListener('abort', () => {
            aborted = true;
          });
        })
    );
    await rankTexts('q', TEXTS, listening, { timeoutMs: 20 });
    expect(aborted).toBe(true);
  });
});
