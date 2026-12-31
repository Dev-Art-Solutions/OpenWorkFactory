import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  checkResearchNotes,
  claimsToEvidence,
  factCheckVerdict,
  researchNotesSha256,
} from './research-evidence';
import { failsWith } from './test-utils';

/** Snapshots captured when the sources were read; the checks read only these, never the network. */
const SNAPSHOTS = {
  report:
    'Annual report 2025.\nHeat pump sales in the region grew by 18% in 2025,\nled by retrofits.',
  survey:
    'Installer survey, March 2026: most installers expect growth to slow to about 5% in 2026.',
  blog: 'Some say heat pump sales doubled in 2025.',
};
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const stored = new Map(Object.values(SNAPSHOTS).map(t => [sha(t), t]));
const offline = (digest: string) => stored.get(digest);

const notes = () => ({
  schemaVersion: 1 as const,
  question: 'How fast is the regional heat pump market growing?',
  sources: [
    {
      id: 'S1',
      kind: 'document' as const,
      title: 'Annual report 2025',
      locator: 'knowledge:company/annual-report-2025',
      retrievedAt: '2026-12-30T09:00:00.000Z',
      publishedAt: '2026-02-14',
      snapshotSha256: sha(SNAPSHOTS.report),
    },
    {
      id: 'S2',
      kind: 'web' as const,
      title: 'Installer survey',
      locator: 'https://example.org/installer-survey-2026',
      retrievedAt: '2026-12-30T09:05:00.000Z',
      publishedAt: '2026-03-20',
      snapshotSha256: sha(SNAPSHOTS.survey),
    },
    {
      id: 'S3',
      kind: 'web' as const,
      title: 'An industry blog',
      locator: 'https://example.org/blog/heat-pumps',
      retrievedAt: '2026-12-30T09:10:00.000Z',
      undated: true,
      snapshotSha256: sha(SNAPSHOTS.blog),
    },
  ],
  claims: [
    {
      id: 'C1',
      text: 'Regional heat pump sales grew by 18% in 2025.',
      evidence: [
        // Quoted across a line break in the snapshot: whitespace does not matter, words do.
        {
          sourceId: 'S1',
          quote: 'Heat pump sales in the region grew by 18% in 2025, led by retrofits.',
          stance: 'supports' as const,
        },
        {
          sourceId: 'S3',
          quote: 'heat pump sales doubled in 2025',
          stance: 'contradicts' as const,
        },
      ],
      confidence: 'medium' as const,
      uncertainty: 'An undated blog claims sales doubled; the dated annual report is preferred.',
    },
    {
      id: 'C2',
      text: 'Installers expect growth to slow to about 5% in 2026.',
      evidence: [
        {
          sourceId: 'S2',
          quote: 'expect growth to slow to about 5% in 2026',
          stance: 'supports' as const,
        },
      ],
      confidence: 'high' as const,
    },
  ],
  disagreements: [{ claimIds: ['C1'], note: 'The 2025 growth figure differs between S1 and S3.' }],
});

const factCheck = (n = notes(), over: Partial<{ verdicts: unknown[] }> = {}) => ({
  schemaVersion: 1 as const,
  notesSha256: researchNotesSha256(n),
  verdicts: [
    {
      claimId: 'C1',
      status: 'supported',
      checkedSources: ['S1', 'S3'],
      note: 'S1 is dated and primary.',
    },
    { claimId: 'C2', status: 'supported', checkedSources: ['S2'] },
  ],
  ...over,
});
const ctx = { researcher: 'researcher#1', factChecker: 'fact_checker#1', snapshot: offline };

describe('research evidence', () => {
  test('notes verify offline against their snapshots, with a claims-to-evidence map', () => {
    expect(checkResearchNotes(notes(), { snapshot: offline })).toEqual([]);
    const map = claimsToEvidence(notes());
    expect(map.map(c => [c.claim, c.evidence.map(e => `${e.sourceId}:${e.stance}`)])).toEqual([
      ['C1', ['S1:supports', 'S3:contradicts']],
      ['C2', ['S2:supports']],
    ]);
    expect(map[0]).toMatchObject({
      confidence: 'medium',
      uncertainty: expect.stringContaining('undated blog'),
      evidence: [
        {
          title: 'Annual report 2025',
          locator: 'knowledge:company/annual-report-2025',
          publishedAt: '2026-02-14',
          retrievedAt: '2026-12-30T09:00:00.000Z',
          snapshotSha256: sha(SNAPSHOTS.report),
        },
        { publishedAt: null },
      ],
    });
    expect(map[1]?.uncertainty).toBeUndefined();
  });

  test('missing evidence: no citation, no support, an unknown source, a quote not in the source', () => {
    const n = notes();
    n.claims.push(
      {
        id: 'C3',
        text: 'The market will double by 2030.',
        evidence: [],
        confidence: 'low',
      } as never,
      {
        id: 'C4',
        text: 'Sales doubled in 2025.',
        evidence: [
          { sourceId: 'S3', quote: 'heat pump sales doubled in 2025', stance: 'contradicts' },
        ],
        confidence: 'low',
        uncertainty: 'Only a blog says it.',
      } as never,
      {
        id: 'C5',
        text: 'Growth was 20%.',
        evidence: [
          { sourceId: 'S9', quote: 'growth was 20%', stance: 'supports' },
          { sourceId: 'S1', quote: 'grew by 20% in 2025', stance: 'supports' },
        ],
        confidence: 'low',
      } as never
    );
    n.disagreements.push({ claimIds: ['C4', 'C7'], note: 'x' });
    expect(checkResearchNotes(n, { snapshot: offline })).toEqual([
      { code: 'uncited_claim', claim: 'C3' },
      { code: 'no_support', claim: 'C4' },
      { code: 'unknown_source', claim: 'C5', source: 'S9' },
      { code: 'quote_not_found', claim: 'C5', source: 'S1' },
      { code: 'unknown_disagreement_claim', claim: 'C7' },
    ]);
  });

  test('conflicting evidence must be disclosed: uncertainty and a listed disagreement', () => {
    const silent = notes();
    silent.disagreements = [];
    expect(checkResearchNotes(silent, { snapshot: offline })).toEqual([
      { code: 'undisclosed_conflict', claim: 'C1' },
    ]);
    const vague = notes();
    vague.claims[0] = { ...vague.claims[0], uncertainty: undefined } as never;
    expect(checkResearchNotes(vague, { snapshot: offline })).toEqual([
      { code: 'undisclosed_conflict', claim: 'C1' },
    ]);
  });

  test('offline snapshots: a missing one cannot verify, a changed one is caught', () => {
    const without = (digest: string) =>
      digest === sha(SNAPSHOTS.survey) ? undefined : offline(digest);
    expect(checkResearchNotes(notes(), { snapshot: without })).toEqual([
      { code: 'snapshot_missing', source: 'S2' },
    ]);
    const tampered = (digest: string) =>
      digest === sha(SNAPSHOTS.report) ? SNAPSHOTS.report.replace('18%', '28%') : offline(digest);
    expect(checkResearchNotes(notes(), { snapshot: tampered })).toEqual([
      {
        code: 'snapshot_mismatch',
        source: 'S1',
        actual: sha(SNAPSHOTS.report.replace('18%', '28%')),
      },
    ]);
  });

  test('sources are dated or say they are not; ids are unique; the shape is strict', async () => {
    const undated = notes();
    undated.sources[1] = { ...undated.sources[1], publishedAt: undefined } as never;
    await failsWith(
      Promise.resolve().then(() => checkResearchNotes(undated, { snapshot: offline })),
      'validation_failed'
    );
    const both = notes();
    both.sources[2] = { ...both.sources[2], publishedAt: '2025-01-01' } as never;
    await failsWith(
      Promise.resolve().then(() => checkResearchNotes(both, { snapshot: offline })),
      'validation_failed'
    );
    const dup = notes();
    dup.sources.push({ ...dup.sources[0] } as never);
    dup.claims.push({ ...dup.claims[1] } as never);
    expect(checkResearchNotes(dup, { snapshot: offline })).toEqual([
      { code: 'duplicate_id', kind: 'source', id: 'S1' },
      { code: 'duplicate_id', kind: 'claim', id: 'C2' },
    ]);
    await failsWith(
      Promise.resolve().then(() =>
        checkResearchNotes({ ...notes(), extra: 1 }, { snapshot: offline })
      ),
      'validation_failed'
    );
  });

  test('the independent fact check passes only when every claim is supported after reading its sources', () => {
    expect(factCheckVerdict(notes(), factCheck(), ctx)).toEqual({
      status: 'PASS',
      reasons: [],
      notesSha256: researchNotesSha256(notes()),
    });
    // The researcher cannot check their own work.
    expect(
      factCheckVerdict(notes(), factCheck(), { ...ctx, factChecker: 'researcher#1' })
    ).toMatchObject({
      status: 'BLOCKED',
      reasons: [{ code: 'not_independent' }],
    });
    // A check of another version of the notes does not count.
    const edited = notes();
    edited.claims[1] = { ...edited.claims[1], confidence: 'low' } as never;
    expect(factCheckVerdict(edited, factCheck(), ctx)).toMatchObject({
      status: 'BLOCKED',
      reasons: [{ code: 'stale_fact_check' }],
    });
    // Disputed, missing, unknown and half-read verdicts fail.
    const failing = factCheckVerdict(
      notes(),
      factCheck(notes(), {
        verdicts: [
          {
            claimId: 'C1',
            status: 'contradicted',
            checkedSources: ['S1'],
            note: 'S3 is right after all.',
          },
          { claimId: 'C9', status: 'supported', checkedSources: [] },
        ],
      }),
      ctx
    );
    expect(failing).toMatchObject({ status: 'FAIL' });
    expect(failing.reasons).toEqual([
      { code: 'unchecked_source', claim: 'C1', source: 'S3' },
      { code: 'claim_not_supported', claim: 'C1', status: 'contradicted' },
      { code: 'missing_verdict', claim: 'C2' },
      { code: 'unknown_claim', claim: 'C9' },
    ]);
    // Problems in the notes fail the gate too, even with every verdict supported.
    const without = (digest: string) =>
      digest === sha(SNAPSHOTS.survey) ? undefined : offline(digest);
    expect(factCheckVerdict(notes(), factCheck(), { ...ctx, snapshot: without })).toEqual({
      status: 'FAIL',
      reasons: [{ code: 'notes_problem', problem: { code: 'snapshot_missing', source: 'S2' } }],
      notesSha256: researchNotesSha256(notes()),
    });
    for (const status of ['unsupported', 'unverifiable'] as const)
      expect(
        factCheckVerdict(
          notes(),
          factCheck(notes(), {
            verdicts: [
              { claimId: 'C1', status, checkedSources: ['S1', 'S3'] },
              { claimId: 'C2', status: 'supported', checkedSources: ['S2'] },
            ],
          }),
          ctx
        ).reasons
      ).toEqual([{ code: 'claim_not_supported', claim: 'C1', status }]);
  });

  test('the notes hash is canonical: key order does not change it, content does', async () => {
    const n = notes();
    const reordered = {
      disagreements: n.disagreements,
      claims: n.claims,
      sources: n.sources,
      question: n.question,
      schemaVersion: 1,
    };
    expect(researchNotesSha256(reordered)).toBe(researchNotesSha256(n));
    expect(researchNotesSha256({ ...n, question: `${n.question}?` })).not.toBe(
      researchNotesSha256(n)
    );
    await failsWith(
      Promise.resolve().then(() =>
        factCheckVerdict(notes(), { schemaVersion: 1, notesSha256: 'x', verdicts: [] }, ctx)
      ),
      'validation_failed'
    );
  });
});
