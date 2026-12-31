import { createHash } from 'node:crypto';
import {
  type EditorialReview,
  FactoryError,
  type ResearchReport,
  type ResearchSource,
  canonicalJson,
  editorialReviewSchema,
  researchAnalysisSchema,
  researchReportSchema,
} from '@archon/factory-contracts';
import {
  type FactCheckVerdict,
  parseResearchNotes,
  researchNotesSha256,
} from './research-evidence';

/**
 * The research report pack (roles §6: research → fact-check → analysis → report writer →
 * editor → user approval → deliver report): its workflow, and the checks between steps.
 *
 * Nothing in it needs a repository, a forge or a deployment: it requires web access and a
 * delivery, and delivers a document. The checks:
 *  - the analysis and the report are about the exact notes the fact check passed;
 *  - every finding paragraph cites claims, every cited claim is in the notes;
 *  - an editorial review is about one exact version of the report and names real paragraphs;
 *  - a revision resolves every correction asked for and changes each corrected paragraph;
 *  - the delivered document is rendered from the approved report and the notes: numbered
 *    citations to dated sources, and the notes' uncertainty and disagreements for every
 *    claim it cites, so nothing contested is presented as settled.
 */

export const RESEARCH_REPORT_WORKFLOW = {
  schemaVersion: 1,
  id: 'research-report',
  version: 1,
  domain: 'custom',
  description:
    'Research a question, check every claim independently, analyse, write and edit a cited report, and deliver it after the user approves.',
  taskTypes: ['research', 'content'],
  outputs: [
    {
      kind: 'research-notes',
      description: 'Sources with provenance and claims with quoted evidence.',
    },
    { kind: 'fact-check', description: 'An independent verdict on every claim.' },
    { kind: 'analysis', description: 'Findings drawn from the checked claims.' },
    { kind: 'draft', description: 'The report as written, citing claims.' },
    { kind: 'edited-draft', description: 'The report as the editor approved it.' },
  ],
  delivery: { kind: 'document', output: 'edited-draft' },
  requires: ['web'],
  gates: [
    {
      id: 'fact-check',
      description: 'Every claim supported, checked by another instance.',
      required: true,
    },
    { id: 'citations', description: 'Every finding cites checked claims.', required: true },
    { id: 'editorial', description: 'The editor approved this exact version.', required: true },
  ],
  start: 'collect',
  steps: [
    {
      id: 'collect',
      role: { id: 'researcher', version: 1 },
      state: 'EXECUTING',
      tools: ['web.search', 'web.fetch', 'artifact.write'],
      produces: ['research-notes'],
      wait: { kind: 'human', state: 'WAITING_CLARIFICATION', resumeOn: 'answered' },
      outcomes: { collected: 'verify', answered: 'collect', stuck: '@blocked' },
      budget: 3,
    },
    {
      id: 'verify',
      role: { id: 'fact_checker', version: 1 },
      state: 'VERIFYING',
      tools: ['web.fetch', 'artifact.write'],
      produces: ['fact-check'],
      gates: ['fact-check'],
      outcomes: { passed: 'analyse', failed: 'collect' },
    },
    {
      id: 'analyse',
      role: { id: 'analyst', version: 1 },
      state: 'VERIFYING',
      tools: ['artifact.write'],
      produces: ['analysis'],
      outcomes: { done: 'write' },
    },
    {
      id: 'write',
      role: { id: 'writer', version: 1 },
      state: 'VERIFYING',
      tools: ['artifact.write'],
      produces: ['draft'],
      gates: ['citations'],
      outcomes: { written: 'edit' },
      budget: 4,
    },
    {
      id: 'edit',
      role: { id: 'editor', version: 1 },
      state: 'READY_FOR_USER',
      tools: ['artifact.write'],
      produces: ['edited-draft'],
      gates: ['editorial'],
      wait: { kind: 'human', state: 'WAITING_USER_REVIEW', resumeOn: 'approved' },
      outcomes: { corrections: 'write', approved: '@deliver', rejected: '@blocked' },
    },
  ],
} as const;

export type ReportProblem =
  | { code: 'fact_check_not_passed'; status: FactCheckVerdict['status'] }
  | {
      code: 'notes_mismatch';
      of: 'analysis' | 'report' | 'fact_check';
      expected: string;
      found: string;
    }
  | { code: 'duplicate_paragraph'; paragraph: string }
  | { code: 'uncited_finding'; paragraph: string }
  | { code: 'unknown_claim'; where: string; claim: string };

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const parse = <T>(
  schema: {
    safeParse(
      v: unknown
    ):
      | { success: true; data: T }
      | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
  },
  input: unknown,
  what: string
): T => {
  const parsed = schema.safeParse(input);
  if (!parsed.success)
    throw new FactoryError(
      'validation_failed',
      `invalid ${what}: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    );
  return parsed.data;
};

export function parseResearchReport(input: unknown): ResearchReport {
  return parse(researchReportSchema, input, 'research report');
}

/** The canonical sha256 of a report version: what an editorial review and an approval name. */
export function researchReportSha256(input: unknown): string {
  return sha256(canonicalJson(parseResearchReport(input)));
}

/** The citations gate: the analysis and report rest on the notes the fact check passed. */
export function checkResearchReport(input: {
  notes: unknown;
  factCheck: FactCheckVerdict;
  analysis: unknown;
  report: unknown;
}): ReportProblem[] {
  const notes = parseResearchNotes(input.notes);
  const analysis = parse(researchAnalysisSchema, input.analysis, 'research analysis');
  const report = parseResearchReport(input.report);
  const expected = researchNotesSha256(notes);
  const problems: ReportProblem[] = [];
  if (input.factCheck.status !== 'PASS')
    problems.push({ code: 'fact_check_not_passed', status: input.factCheck.status });
  if (input.factCheck.notesSha256 !== expected)
    problems.push({
      code: 'notes_mismatch',
      of: 'fact_check',
      expected,
      found: input.factCheck.notesSha256,
    });
  if (analysis.notesSha256 !== expected)
    problems.push({
      code: 'notes_mismatch',
      of: 'analysis',
      expected,
      found: analysis.notesSha256,
    });
  if (report.notesSha256 !== expected)
    problems.push({ code: 'notes_mismatch', of: 'report', expected, found: report.notesSha256 });
  const claims = new Set(notes.claims.map(c => c.id));
  for (const finding of analysis.findings)
    for (const claim of finding.claimIds)
      if (!claims.has(claim)) problems.push({ code: 'unknown_claim', where: finding.id, claim });
  const seen = new Set<string>();
  for (const paragraph of report.sections.flatMap(s => s.paragraphs)) {
    if (seen.has(paragraph.id))
      problems.push({ code: 'duplicate_paragraph', paragraph: paragraph.id });
    seen.add(paragraph.id);
    if (paragraph.kind === 'finding' && paragraph.cites.length === 0)
      problems.push({ code: 'uncited_finding', paragraph: paragraph.id });
    for (const claim of paragraph.cites)
      if (!claims.has(claim)) problems.push({ code: 'unknown_claim', where: paragraph.id, claim });
  }
  return problems;
}

/** An editorial review, checked against the report version it names. */
export function checkEditorialReview(reportInput: unknown, reviewInput: unknown): EditorialReview {
  const report = parseResearchReport(reportInput);
  const review = parse(editorialReviewSchema, reviewInput, 'editorial review');
  const current = researchReportSha256(report);
  if (review.reportSha256 !== current)
    throw new FactoryError(
      'stale_approval',
      `the review is of report ${review.reportSha256}, not of version ${report.version} (${current})`
    );
  const paragraphs = new Set(report.sections.flatMap(s => s.paragraphs.map(p => p.id)));
  const unknown = review.corrections.filter(c => !paragraphs.has(c.paragraphId));
  if (unknown.length > 0)
    throw new FactoryError(
      'validation_failed',
      `corrections name paragraphs the report does not have: ${unknown.map(c => `${c.id}→${c.paragraphId}`).join(', ')}`
    );
  return review;
}

export type CorrectionProblem =
  | { code: 'not_next_version'; expected: number; found: number }
  | { code: 'unresolved_correction'; correction: string }
  | { code: 'unchanged_paragraph'; correction: string; paragraph: string }
  | { code: 'unknown_correction'; correction: string }
  | { code: 'notes_changed' };

/** A revision answers its review: the next version, every correction resolved, each corrected paragraph changed. */
export function checkCorrections(
  previousInput: unknown,
  reviewInput: unknown,
  revisedInput: unknown
): CorrectionProblem[] {
  const previous = parseResearchReport(previousInput);
  const review = checkEditorialReview(previous, reviewInput);
  const revised = parseResearchReport(revisedInput);
  const problems: CorrectionProblem[] = [];
  if (revised.version !== previous.version + 1)
    problems.push({
      code: 'not_next_version',
      expected: previous.version + 1,
      found: revised.version,
    });
  if (revised.notesSha256 !== previous.notesSha256) problems.push({ code: 'notes_changed' });
  const textOf = (report: ResearchReport) =>
    new Map(report.sections.flatMap(s => s.paragraphs.map(p => [p.id, p.text] as const)));
  const before = textOf(previous);
  const after = textOf(revised);
  const asked = new Set(review.corrections.map(c => c.id));
  for (const correction of review.corrections) {
    if (!revised.resolves.includes(correction.id))
      problems.push({ code: 'unresolved_correction', correction: correction.id });
    // A corrected paragraph is rewritten or removed.
    if (after.get(correction.paragraphId) === before.get(correction.paragraphId))
      problems.push({
        code: 'unchanged_paragraph',
        correction: correction.id,
        paragraph: correction.paragraphId,
      });
  }
  for (const id of revised.resolves)
    if (!asked.has(id)) problems.push({ code: 'unknown_correction', correction: id });
  return problems;
}

/** One numbered entry of a Sources list: locator, dates and the snapshot read. */
export function sourceLine(n: number, s: ResearchSource): string {
  const date = s.publishedAt ? `published ${s.publishedAt}` : 'undated';
  return `${n}. ${s.title}: ${s.locator} (${date}; retrieved ${s.retrievedAt.slice(0, 10)}; snapshot sha256 ${s.snapshotSha256.slice(0, 12)})`;
}

/**
 * The delivered document: the approved report as Markdown, with numbered citations to its
 * sources (by first use), each source's dates and snapshot, and the uncertainty and
 * disagreements of every claim it cites.
 */
export function renderCitedReport(reportInput: unknown, notesInput: unknown): string {
  const report = parseResearchReport(reportInput);
  const notes = parseResearchNotes(notesInput);
  if (report.notesSha256 !== researchNotesSha256(notes))
    throw new FactoryError('validation_failed', 'the report is not written on these notes');
  const claims = new Map(notes.claims.map(c => [c.id, c]));
  const sources = new Map(notes.sources.map(s => [s.id, s]));
  const numbers = new Map<string, number>();
  const cite = (sourceId: string) => {
    if (!numbers.has(sourceId)) numbers.set(sourceId, numbers.size + 1);
    return numbers.get(sourceId) as number;
  };
  const lines = [`# ${report.title}`, ''];
  const cited: string[] = [];
  for (const section of report.sections) {
    lines.push(`## ${section.heading}`, '');
    for (const paragraph of section.paragraphs) {
      const marks = new Set<number>();
      for (const claimId of paragraph.cites) {
        if (!cited.includes(claimId)) cited.push(claimId);
        for (const e of claims.get(claimId)?.evidence ?? [])
          if (e.stance === 'supports') marks.add(cite(e.sourceId));
      }
      const refs = [...marks]
        .sort((a, b) => a - b)
        .map(n => `[${n}]`)
        .join('');
      lines.push(refs ? `${paragraph.text} ${refs}` : paragraph.text, '');
    }
  }
  const contested = cited
    .map(id => claims.get(id))
    .filter(
      c =>
        c !== undefined &&
        (c.uncertainty || notes.disagreements.some(d => d.claimIds.includes(c.id)))
    );
  if (contested.length > 0) {
    lines.push('## Uncertainty and disagreements', '');
    for (const claim of contested) {
      if (!claim) continue;
      const against = claim.evidence
        .filter(e => e.stance === 'contradicts')
        .map(e => `[${cite(e.sourceId)}]`);
      const notesOn = notes.disagreements
        .filter(d => d.claimIds.includes(claim.id))
        .map(d => d.note);
      lines.push(
        `- ${claim.text}${claim.uncertainty ? ` ${claim.uncertainty}` : ''}${notesOn.length ? ` ${notesOn.join(' ')}` : ''}${against.length ? ` Contradicted by ${against.join('')}.` : ''}`
      );
    }
    lines.push('');
  }
  lines.push('## Sources', '');
  for (const [sourceId, n] of [...numbers].sort((a, b) => a[1] - b[1])) {
    const s = sources.get(sourceId);
    if (s) lines.push(sourceLine(n, s));
  }
  lines.push(
    '',
    `Report version ${report.version}, written on notes ${report.notesSha256.slice(0, 12)}.`,
    ''
  );
  return lines.join('\n');
}
