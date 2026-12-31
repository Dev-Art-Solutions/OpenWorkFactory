import { createHash } from 'node:crypto';
import {
  type ContentBrief,
  type ContentDraft,
  FactoryError,
  canonicalJson,
  contentBriefSchema,
  contentDraftSchema,
} from '@archon/factory-contracts';
import {
  type FactCheckVerdict,
  parseResearchNotes,
  researchNotesSha256,
} from './research-evidence';
import { sourceLine } from './research-report';

/**
 * The content pack, and the standalone documentation and design packs: their workflows,
 * and the checks between the content steps.
 *
 * None of them needs a repository, a forge or a deployment, and none can publish: each
 * ends in a local delivery after the user's approval. Publishing to an outside channel is
 * a separate, restricted adapter (factory-adapters `restrictedPublisher`) that no step and
 * no role tool can reach.
 */

export const CONTENT_WORKFLOW = {
  schemaVersion: 1,
  id: 'content',
  version: 1,
  domain: 'custom',
  description:
    'Write to a brief for its audience and tone, edit, check every stated fact independently, and deliver the final document after the user approves.',
  taskTypes: ['content'],
  outputs: [
    { kind: 'draft', description: 'The text as written to the brief.' },
    { kind: 'edited-draft', description: 'The final document, as the editor approved it.' },
    { kind: 'fact-check', description: 'An independent verdict on every claim the text cites.' },
  ],
  delivery: { kind: 'artifact', output: 'edited-draft' },
  requires: ['web'],
  gates: [
    {
      id: 'brief-fit',
      description: 'Length, required and avoided phrases, citations.',
      required: true,
    },
    { id: 'editorial', description: 'The editor approved this exact version.', required: true },
    {
      id: 'fact-check',
      description: 'Every cited claim supported, checked by another instance.',
      required: true,
    },
  ],
  start: 'brief',
  steps: [
    {
      id: 'brief',
      role: { id: 'writer', version: 1 },
      state: 'REFINING',
      tools: ['task.read', 'knowledge.search'],
      // An unclear audience or tone is asked, not guessed.
      wait: { kind: 'human', state: 'WAITING_CLARIFICATION', resumeOn: 'answered' },
      outcomes: { ready: 'write', answered: 'brief', stuck: '@blocked' },
      budget: 3,
    },
    {
      id: 'write',
      role: { id: 'writer', version: 1 },
      state: 'EXECUTING',
      tools: ['knowledge.search', 'artifact.write'],
      produces: ['draft'],
      gates: ['brief-fit'],
      outcomes: { written: 'edit' },
      budget: 4,
    },
    {
      id: 'edit',
      role: { id: 'editor', version: 1 },
      state: 'VERIFYING',
      tools: ['knowledge.search', 'artifact.write'],
      produces: ['edited-draft'],
      gates: ['editorial'],
      outcomes: { corrections: 'write', edited: 'check' },
    },
    {
      id: 'check',
      role: { id: 'fact_checker', version: 1 },
      state: 'VERIFYING',
      tools: ['web.fetch', 'knowledge.search', 'artifact.write'],
      produces: ['fact-check'],
      gates: ['fact-check'],
      outcomes: { passed: 'approve', failed: 'write' },
    },
    {
      id: 'approve',
      role: { id: 'editor', version: 1 },
      state: 'READY_FOR_USER',
      wait: { kind: 'human', state: 'WAITING_USER_REVIEW', resumeOn: 'approved' },
      outcomes: { approved: '@deliver', changes: 'write', rejected: '@blocked' },
    },
  ],
} as const;

/**
 * Standalone documentation: docs written from what the product actually does (its files and
 * the project's knowledge), with no Git tool even though the role has some, checked by an
 * independent verifier, and delivered as a document after the user approves.
 */
export const DOCUMENTATION_WORKFLOW = {
  schemaVersion: 1,
  id: 'documentation',
  version: 1,
  domain: 'custom',
  description:
    'Write user and technical documentation of implemented behaviour only, verified independently, delivered as a document.',
  taskTypes: ['chore', 'content'],
  outputs: [
    { kind: 'docs', description: 'The documentation.' },
    { kind: 'defect', description: 'A place where the docs and the behaviour disagree.' },
  ],
  delivery: { kind: 'document', output: 'docs' },
  requires: [],
  gates: [
    {
      id: 'documentation',
      description: 'Docs describe implemented behaviour only, checked by another instance.',
      required: true,
    },
  ],
  start: 'write',
  steps: [
    {
      id: 'write',
      role: { id: 'documentation', version: 1 },
      state: 'EXECUTING',
      tools: ['fs.read', 'knowledge.search', 'task.read', 'artifact.write'],
      produces: ['docs'],
      outcomes: { written: 'verify' },
      budget: 4,
    },
    {
      id: 'verify',
      role: { id: 'qa', version: 1 },
      state: 'VERIFYING',
      tools: ['fs.read', 'knowledge.search', 'artifact.write'],
      produces: ['defect'],
      gates: ['documentation'],
      outcomes: { defects: 'write', passed: 'approve' },
    },
    {
      id: 'approve',
      role: { id: 'documentation', version: 1 },
      state: 'READY_FOR_USER',
      wait: { kind: 'human', state: 'WAITING_USER_REVIEW', resumeOn: 'approved' },
      outcomes: { approved: '@deliver', changes: 'write', rejected: '@blocked' },
    },
  ],
} as const;

/** Standalone design: design guidance for a new or existing product, delivered after the user approves it. */
export const DESIGN_WORKFLOW = {
  schemaVersion: 1,
  id: 'design-guidance',
  version: 1,
  domain: 'custom',
  description:
    'Produce design-system and UX guidance (tokens, components, accessibility, navigation, responsive rules, flows) and deliver it once the user approves it.',
  taskTypes: ['feature', 'content'],
  outputs: [{ kind: 'design-guidance', description: 'The design guidance, versioned.' }],
  delivery: { kind: 'artifact', output: 'design-guidance' },
  requires: [],
  gates: [
    {
      id: 'design-approval',
      description: 'The user approved this exact guidance.',
      required: true,
    },
  ],
  start: 'design',
  steps: [
    {
      id: 'design',
      role: { id: 'designer', version: 1 },
      state: 'EXECUTING',
      tools: ['fs.read', 'knowledge.search', 'task.read', 'artifact.write'],
      produces: ['design-guidance'],
      outcomes: { drafted: 'approve' },
      budget: 4,
    },
    {
      id: 'approve',
      role: { id: 'designer', version: 1 },
      state: 'READY_FOR_USER',
      gates: ['design-approval'],
      wait: { kind: 'human', state: 'WAITING_USER_REVIEW', resumeOn: 'approved' },
      outcomes: { approved: '@deliver', changes: 'design', rejected: '@blocked' },
    },
  ],
} as const;

export type ContentProblem =
  | { code: 'brief_mismatch'; expected: string; found: string }
  | { code: 'too_short'; words: number; min: number }
  | { code: 'too_long'; words: number; max: number }
  | { code: 'missing_phrase'; phrase: string }
  | { code: 'avoided_phrase'; phrase: string }
  | { code: 'no_citations' }
  | { code: 'notes_missing' }
  | { code: 'notes_mismatch'; of: 'draft' | 'fact_check'; expected: string; found: string }
  | { code: 'unknown_claim'; claim: string }
  | { code: 'fact_check_not_passed'; status: FactCheckVerdict['status'] };

const CITATION = /\[(C[0-9]{1,4})\]/g;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function parse<T>(
  schema: {
    safeParse(
      v: unknown
    ):
      | { success: true; data: T }
      | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
  },
  input: unknown,
  what: string
): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success)
    throw new FactoryError(
      'validation_failed',
      `invalid ${what}: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    );
  return parsed.data;
}

export function parseContentBrief(input: unknown): ContentBrief {
  return parse(contentBriefSchema, input, 'content brief');
}

export function parseContentDraft(input: unknown): ContentDraft {
  return parse(contentDraftSchema, input, 'content draft');
}

/** The canonical sha256 of a brief: what a draft names as the brief it was written to. */
export function contentBriefSha256(input: unknown): string {
  return sha256(canonicalJson(parseContentBrief(input)));
}

/** The claim ids a text cites, in order of first use. */
export function citedClaims(body: string): string[] {
  return [...new Set([...body.matchAll(CITATION)].map(m => m[1] as string))];
}

/** Words a reader reads: citation markers and Markdown punctuation do not count. */
export function wordCount(body: string): number {
  return body.replace(CITATION, ' ').match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)?.length ?? 0;
}

/**
 * The brief-fit gate, and with notes and a fact check the facts behind the text: the draft
 * is written to this brief, within its length, says what it must and nothing it must avoid,
 * and every claim it cites is in the notes an independent fact check passed. A factual
 * brief needs at least one citation.
 */
export function checkContentDraft(input: {
  brief: unknown;
  draft: unknown;
  notes?: unknown;
  factCheck?: FactCheckVerdict;
}): ContentProblem[] {
  const brief = parseContentBrief(input.brief);
  const draft = parseContentDraft(input.draft);
  const problems: ContentProblem[] = [];
  const expected = contentBriefSha256(brief);
  if (draft.briefSha256 !== expected)
    problems.push({ code: 'brief_mismatch', expected, found: draft.briefSha256 });
  const words = wordCount(draft.body);
  if (words < brief.minWords) problems.push({ code: 'too_short', words, min: brief.minWords });
  if (words > brief.maxWords) problems.push({ code: 'too_long', words, max: brief.maxWords });
  const text = draft.body.toLowerCase();
  for (const phrase of brief.mustInclude)
    if (!text.includes(phrase.toLowerCase())) problems.push({ code: 'missing_phrase', phrase });
  for (const phrase of brief.mustAvoid)
    if (text.includes(phrase.toLowerCase())) problems.push({ code: 'avoided_phrase', phrase });

  const cited = citedClaims(draft.body);
  if (brief.factual && cited.length === 0) problems.push({ code: 'no_citations' });
  if (cited.length === 0) return problems;
  if (input.notes === undefined || draft.notesSha256 === undefined) {
    problems.push({ code: 'notes_missing' });
    return problems;
  }
  const notes = parseResearchNotes(input.notes);
  const notesSha = researchNotesSha256(notes);
  if (draft.notesSha256 !== notesSha)
    problems.push({
      code: 'notes_mismatch',
      of: 'draft',
      expected: notesSha,
      found: draft.notesSha256,
    });
  const known = new Set(notes.claims.map(c => c.id));
  for (const claim of cited) if (!known.has(claim)) problems.push({ code: 'unknown_claim', claim });
  if (!input.factCheck) problems.push({ code: 'fact_check_not_passed', status: 'BLOCKED' });
  else {
    if (input.factCheck.status !== 'PASS')
      problems.push({ code: 'fact_check_not_passed', status: input.factCheck.status });
    if (input.factCheck.notesSha256 !== notesSha)
      problems.push({
        code: 'notes_mismatch',
        of: 'fact_check',
        expected: notesSha,
        found: input.factCheck.notesSha256,
      });
  }
  return problems;
}

/**
 * The final document: the approved draft as Markdown, each `[C1]` replaced by the numbers of
 * the sources supporting that claim (by first use), and a Sources list with their dates and
 * snapshots. A text that cites nothing is delivered as written.
 */
export function renderContentDocument(draftInput: unknown, notesInput?: unknown): string {
  const draft = parseContentDraft(draftInput);
  const cited = citedClaims(draft.body);
  const head = `# ${draft.title}\n\n`;
  if (cited.length === 0) return `${head}${draft.body.trimEnd()}\n`;
  if (notesInput === undefined)
    throw new FactoryError('validation_failed', 'the draft cites claims but no notes were given');
  const notes = parseResearchNotes(notesInput);
  if (draft.notesSha256 !== researchNotesSha256(notes))
    throw new FactoryError('validation_failed', 'the draft is not written on these notes');
  const claims = new Map(notes.claims.map(c => [c.id, c]));
  const sources = new Map(notes.sources.map(s => [s.id, s]));
  const numbers = new Map<string, number>();
  const body = draft.body.replace(CITATION, (_, id: string) => {
    const claim = claims.get(id);
    if (!claim)
      throw new FactoryError('validation_failed', `the draft cites ${id}, which the notes lack`);
    const marks = new Set<number>();
    for (const e of claim.evidence) {
      if (e.stance !== 'supports') continue;
      if (!numbers.has(e.sourceId)) numbers.set(e.sourceId, numbers.size + 1);
      marks.add(numbers.get(e.sourceId) as number);
    }
    return [...marks]
      .sort((a, b) => a - b)
      .map(n => `[${n}]`)
      .join('');
  });
  const list = [...numbers]
    .sort((a, b) => a[1] - b[1])
    .flatMap(([id, n]) => {
      const s = sources.get(id);
      return s ? [sourceLine(n, s)] : [];
    });
  return `${head}${body.trimEnd()}\n\n## Sources\n\n${list.join('\n')}\n`;
}
