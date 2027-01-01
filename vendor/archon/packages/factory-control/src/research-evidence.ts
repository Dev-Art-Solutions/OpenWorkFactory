import { createHash } from 'node:crypto';
import {
  FactoryError,
  type FactCheck,
  type ResearchNotes,
  canonicalJson,
  factCheckSchema,
  researchNotesSchema,
} from '@archon/factory-contracts';

/**
 * Research evidence: the checks a researcher's notes and an independent fact check must
 * pass before a report is written on them.
 *
 * `checkResearchNotes` verifies the notes against the source snapshots captured when the
 * sources were read: offline, with no network. A snapshot is read by its sha256
 * (`SnapshotReader`); its text must hash to that digest, and every quoted passage must be
 * in it. Every claim cites at least one passage that supports it; every cited source is
 * listed; a claim with contradicting evidence says what is uncertain and appears among the
 * disagreements. `claimsToEvidence` gives the map a report cites from: each claim with each
 * passage, its source, the source's dates and its snapshot.
 *
 * `factCheckVerdict` judges the fact check: it must come from another role instance than
 * the research, be about this exact version of the notes, give a verdict on every claim
 * after reading every source the claim cites, and find every claim supported.
 */

/** The captured text of a source snapshot, by its sha256; undefined when it is not stored. */
export type SnapshotReader = (sha256: string) => string | undefined;

export type ResearchProblem =
  | { code: 'duplicate_id'; kind: 'source' | 'claim'; id: string }
  | { code: 'unknown_source'; claim: string; source: string }
  | { code: 'uncited_claim'; claim: string }
  | { code: 'no_support'; claim: string }
  | { code: 'snapshot_missing'; source: string }
  | { code: 'snapshot_mismatch'; source: string; actual: string }
  | { code: 'quote_not_found'; claim: string; source: string }
  | { code: 'undisclosed_conflict'; claim: string }
  | { code: 'unknown_disagreement_claim'; claim: string };

export interface ClaimEvidence {
  claim: string;
  text: string;
  confidence: ResearchNotes['claims'][number]['confidence'];
  uncertainty?: string;
  evidence: {
    sourceId: string;
    title: string;
    locator: string;
    publishedAt: string | null;
    retrievedAt: string;
    snapshotSha256: string;
    quote: string;
    stance: 'supports' | 'contradicts';
  }[];
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();

export function parseResearchNotes(input: unknown): ResearchNotes {
  const parsed = researchNotesSchema.safeParse(input);
  if (!parsed.success)
    throw new FactoryError(
      'validation_failed',
      `invalid research notes: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    );
  return parsed.data;
}

/** The canonical sha256 of the notes: what a fact check names to say which version it checked. */
export function researchNotesSha256(input: unknown): string {
  return sha256(canonicalJson(parseResearchNotes(input)));
}

export function claimsToEvidence(input: unknown): ClaimEvidence[] {
  const notes = parseResearchNotes(input);
  const sources = new Map(notes.sources.map(s => [s.id, s]));
  return notes.claims.map(claim => ({
    claim: claim.id,
    text: claim.text,
    confidence: claim.confidence,
    ...(claim.uncertainty ? { uncertainty: claim.uncertainty } : {}),
    evidence: claim.evidence.flatMap(e => {
      const source = sources.get(e.sourceId);
      return source
        ? [
            {
              sourceId: source.id,
              title: source.title,
              locator: source.locator,
              publishedAt: source.publishedAt ?? null,
              retrievedAt: source.retrievedAt,
              snapshotSha256: source.snapshotSha256,
              quote: e.quote,
              stance: e.stance,
            },
          ]
        : [];
    }),
  }));
}

export function checkResearchNotes(
  input: unknown,
  context: { snapshot: SnapshotReader }
): ResearchProblem[] {
  const notes = parseResearchNotes(input);
  const problems: ResearchProblem[] = [];
  for (const [kind, ids] of [
    ['source', notes.sources.map(s => s.id)],
    ['claim', notes.claims.map(c => c.id)],
  ] as const) {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) problems.push({ code: 'duplicate_id', kind, id });
      seen.add(id);
    }
  }

  // Each snapshot once: present, and the very text that was captured.
  const texts = new Map<string, string>();
  for (const source of notes.sources) {
    const text = context.snapshot(source.snapshotSha256);
    if (text === undefined) {
      problems.push({ code: 'snapshot_missing', source: source.id });
      continue;
    }
    const actual = sha256(text);
    if (actual !== source.snapshotSha256) {
      problems.push({ code: 'snapshot_mismatch', source: source.id, actual });
      continue;
    }
    texts.set(source.id, normalize(text));
  }

  const sourceIds = new Set(notes.sources.map(s => s.id));
  const disagreeing = new Set(notes.disagreements.flatMap(d => d.claimIds));
  for (const claim of notes.claims) {
    if (claim.evidence.length === 0) problems.push({ code: 'uncited_claim', claim: claim.id });
    else if (!claim.evidence.some(e => e.stance === 'supports'))
      problems.push({ code: 'no_support', claim: claim.id });
    for (const e of claim.evidence) {
      if (!sourceIds.has(e.sourceId)) {
        problems.push({ code: 'unknown_source', claim: claim.id, source: e.sourceId });
        continue;
      }
      const text = texts.get(e.sourceId);
      if (text !== undefined && !text.includes(normalize(e.quote)))
        problems.push({ code: 'quote_not_found', claim: claim.id, source: e.sourceId });
    }
    if (
      claim.evidence.some(e => e.stance === 'contradicts') &&
      (!claim.uncertainty || !disagreeing.has(claim.id))
    )
      problems.push({ code: 'undisclosed_conflict', claim: claim.id });
  }
  const claimIds = new Set(notes.claims.map(c => c.id));
  for (const id of disagreeing)
    if (!claimIds.has(id)) problems.push({ code: 'unknown_disagreement_claim', claim: id });
  return problems;
}

export type FactCheckReason =
  | { code: 'not_independent' }
  | { code: 'stale_fact_check'; checked: string; current: string }
  | { code: 'notes_problem'; problem: ResearchProblem }
  | { code: 'missing_verdict'; claim: string }
  | { code: 'unknown_claim'; claim: string }
  | { code: 'unchecked_source'; claim: string; source: string }
  | {
      code: 'claim_not_supported';
      claim: string;
      status: 'unsupported' | 'contradicted' | 'unverifiable';
    };

export interface FactCheckVerdict {
  status: 'PASS' | 'FAIL' | 'BLOCKED';
  reasons: FactCheckReason[];
  notesSha256: string;
}

/**
 * The research gate. BLOCKED when the check cannot count (the same instance did both, or it
 * checked another version of the notes); FAIL when the notes or any claim fail; else PASS.
 */
export function factCheckVerdict(
  notesInput: unknown,
  factCheckInput: unknown,
  context: { researcher: string; factChecker: string; snapshot: SnapshotReader }
): FactCheckVerdict {
  const notes = parseResearchNotes(notesInput);
  const parsed = factCheckSchema.safeParse(factCheckInput);
  if (!parsed.success)
    throw new FactoryError(
      'validation_failed',
      `invalid fact check: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    );
  const check: FactCheck = parsed.data;
  const current = researchNotesSha256(notes);
  if (context.researcher === context.factChecker)
    return { status: 'BLOCKED', reasons: [{ code: 'not_independent' }], notesSha256: current };
  if (check.notesSha256 !== current)
    return {
      status: 'BLOCKED',
      reasons: [{ code: 'stale_fact_check', checked: check.notesSha256, current }],
      notesSha256: current,
    };

  const reasons: FactCheckReason[] = checkResearchNotes(notes, context).map(problem => ({
    code: 'notes_problem' as const,
    problem,
  }));
  const verdicts = new Map(check.verdicts.map(v => [v.claimId, v]));
  for (const claim of notes.claims) {
    const verdict = verdicts.get(claim.id);
    if (!verdict) {
      reasons.push({ code: 'missing_verdict', claim: claim.id });
      continue;
    }
    for (const source of new Set(claim.evidence.map(e => e.sourceId)))
      if (!verdict.checkedSources.includes(source))
        reasons.push({ code: 'unchecked_source', claim: claim.id, source });
    if (verdict.status !== 'supported')
      reasons.push({ code: 'claim_not_supported', claim: claim.id, status: verdict.status });
  }
  const claimIds = new Set(notes.claims.map(c => c.id));
  for (const v of check.verdicts)
    if (!claimIds.has(v.claimId)) reasons.push({ code: 'unknown_claim', claim: v.claimId });
  return { status: reasons.length === 0 ? 'PASS' : 'FAIL', reasons, notesSha256: current };
}
