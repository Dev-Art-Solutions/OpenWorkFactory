import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { LocalDeliveryAdapter } from '@archon/factory-adapters';
import { newId } from '@archon/factory-contracts';
import {
  LocalArtifactStore,
  artifactRepository,
  claimService,
  deliveryRepository,
} from '@archon/factory-store';
import {
  CONTENT_WORKFLOW,
  DESIGN_WORKFLOW,
  DOCUMENTATION_WORKFLOW,
  checkContentDraft,
  citedClaims,
  contentBriefSha256,
  renderContentDocument,
  wordCount,
} from './content-workflow';
import { factCheckVerdict, researchNotesSha256 } from './research-evidence';
import { ENGINEERING_ROLES, GENERIC_ROLES } from './role-defaults';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';
import { validateGenericWorkflow } from './workflow-definition';

afterEach(cleanupFixtures);

const roles = [...ENGINEERING_ROLES, ...GENERIC_ROLES];
const SNAP = {
  report: 'Heat pump sales in the region grew by 18% in 2025, led by retrofits.',
  survey: 'Most installers expect growth to slow to about 5% in 2026.',
};
const sha = (t: string) => createHash('sha256').update(t).digest('hex');
const snapshots = new Map(Object.values(SNAP).map(t => [sha(t), t]));

const notes = () => ({
  schemaVersion: 1 as const,
  question: 'Market facts for the newsletter',
  sources: [
    {
      id: 'S1',
      kind: 'document' as const,
      title: 'Annual report 2025',
      locator: 'knowledge:company/annual-report-2025',
      retrievedAt: '2026-12-30T09:00:00.000Z',
      publishedAt: '2026-02-14',
      snapshotSha256: sha(SNAP.report),
    },
    {
      id: 'S2',
      kind: 'web' as const,
      title: 'Installer survey',
      locator: 'https://example.org/installer-survey-2026',
      retrievedAt: '2026-12-30T09:05:00.000Z',
      undated: true,
      snapshotSha256: sha(SNAP.survey),
    },
  ],
  claims: [
    {
      id: 'C1',
      text: 'Regional heat pump sales grew by 18% in 2025.',
      evidence: [{ sourceId: 'S1', quote: 'grew by 18% in 2025', stance: 'supports' as const }],
      confidence: 'high' as const,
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
      confidence: 'medium' as const,
    },
  ],
  disagreements: [],
});
const passed = () =>
  factCheckVerdict(
    notes(),
    {
      schemaVersion: 1,
      notesSha256: researchNotesSha256(notes()),
      verdicts: [
        { claimId: 'C1', status: 'supported', checkedSources: ['S1'] },
        { claimId: 'C2', status: 'supported', checkedSources: ['S2'] },
      ],
    },
    { researcher: 'researcher#1', factChecker: 'fact_checker#1', snapshot: d => snapshots.get(d) }
  );

const brief = () => ({
  schemaVersion: 1 as const,
  title: 'Newsletter: the heat pump market',
  purpose: 'Tell installers how the market moved.',
  audience: 'Installers',
  tone: 'Plain and factual',
  minWords: 10,
  maxWords: 40,
  mustInclude: ['heat pump'],
  mustAvoid: ['guaranteed'],
  factual: true,
});
const BODY =
  'Heat pump sales grew by 18% last year [C1]. Installers expect growth to slow to about 5% next year [C2], and [C1] still sets the pace.';
const draft = (body = BODY) => ({
  schemaVersion: 1 as const,
  briefSha256: contentBriefSha256(brief()),
  notesSha256: researchNotesSha256(notes()),
  version: 1,
  title: 'The heat pump market',
  body,
});

describe('content and standalone packs', () => {
  test('content, documentation and design need no git, forge or deploy, and cannot publish', () => {
    const tools = (w: { steps: readonly unknown[] }) =>
      w.steps.flatMap(s => [...((s as { tools?: readonly string[] }).tools ?? [])]);
    expect(
      validateGenericWorkflow(CONTENT_WORKFLOW, {
        roles,
        capabilities: new Set(['web', 'delivery']),
      })
    ).toEqual([]);
    expect(
      validateGenericWorkflow(DOCUMENTATION_WORKFLOW, {
        roles,
        capabilities: new Set(['delivery']),
      })
    ).toEqual([]);
    expect(
      validateGenericWorkflow(DESIGN_WORKFLOW, { roles, capabilities: new Set(['delivery']) })
    ).toEqual([]);
    for (const w of [CONTENT_WORKFLOW, DOCUMENTATION_WORKFLOW, DESIGN_WORKFLOW]) {
      expect(tools(w).some(t => /^(git|forge|deploy|shell)\./.test(t))).toBe(false);
      expect(['artifact', 'document']).toContain(w.delivery.kind);
    }
    // The documentation role may commit; this pack does not let it.
    const docs = roles.find(r => r.id === 'documentation');
    expect(docs?.allowedTools).toContain('git.commit');
    expect(CONTENT_WORKFLOW.steps.map(s => s.role.id)).toEqual([
      'writer',
      'writer',
      'editor',
      'fact_checker',
      'editor',
    ]);
    // Adding a publish step is not possible: no role tool publishes, and a step cannot name one.
    const publishing = {
      ...CONTENT_WORKFLOW,
      steps: [
        ...CONTENT_WORKFLOW.steps,
        {
          id: 'publish',
          role: { id: 'writer', version: 1 },
          state: 'DELIVERED',
          tools: ['web.publish'],
          outcomes: {},
        },
      ],
    };
    expect(() =>
      validateGenericWorkflow(publishing, { roles, capabilities: new Set(['web', 'delivery']) })
    ).toThrow(/invalid generic workflow/);
  });

  test('brief fit: brief hash, length, required and avoided phrases, citations to checked claims', () => {
    expect(wordCount(BODY)).toBe(23);
    expect(citedClaims(BODY)).toEqual(['C1', 'C2']);
    const ok = { brief: brief(), draft: draft(), notes: notes(), factCheck: passed() };
    expect(checkContentDraft(ok)).toEqual([]);

    const other = 'e'.repeat(64);
    const bad = { ...draft('Sales are guaranteed to rise [C7].'), briefSha256: other };
    expect(
      checkContentDraft({ brief: brief(), draft: bad, notes: notes(), factCheck: passed() })
    ).toEqual([
      { code: 'brief_mismatch', expected: contentBriefSha256(brief()), found: other },
      { code: 'too_short', words: 5, min: 10 },
      { code: 'missing_phrase', phrase: 'heat pump' },
      { code: 'avoided_phrase', phrase: 'guaranteed' },
      { code: 'unknown_claim', claim: 'C7' },
    ]);
    // The bounds are inclusive: 9 words is short, 10 is enough.
    expect(
      checkContentDraft({
        ...ok,
        draft: draft('Heat pump sales grew one two three four five [C1].'),
      })
    ).toEqual([{ code: 'too_short', words: 9, min: 10 }]);
    expect(
      checkContentDraft({
        ...ok,
        draft: draft('Heat pump sales grew one two three four five six [C1].'),
      })
    ).toEqual([]);
    const long = draft(`${'heat pump '.repeat(25)}[C1]`);
    expect(checkContentDraft({ ...ok, draft: long })).toEqual([
      { code: 'too_long', words: 50, max: 40 },
    ]);
    // Case is ignored for required and avoided phrases.
    expect(
      checkContentDraft({ ...ok, draft: draft(BODY.replace('Heat pump', 'HEAT PUMP')) })
    ).toEqual([]);
    expect(
      checkContentDraft({ ...ok, draft: draft(`${BODY} Results are GUARANTEED.`) }).map(p => p.code)
    ).toEqual(['avoided_phrase']);

    // A factual brief needs citations; a non-factual one does not.
    const plain = draft(
      'Heat pump installers keep homes warm and quiet in every season of the year.'
    );
    expect(checkContentDraft({ brief: brief(), draft: plain })).toEqual([{ code: 'no_citations' }]);
    const opinion = { ...brief(), factual: false };
    expect(
      checkContentDraft({
        brief: opinion,
        draft: { ...plain, briefSha256: contentBriefSha256(opinion) },
      })
    ).toEqual([]);
    // Citations without notes, or without a passed fact check on these notes.
    expect(checkContentDraft({ brief: brief(), draft: draft() })).toEqual([
      { code: 'notes_missing' },
    ]);
    const { notesSha256: _drop, ...noNotes } = draft();
    expect(checkContentDraft({ ...ok, draft: noNotes })).toEqual([{ code: 'notes_missing' }]);
    expect(checkContentDraft({ ...ok, factCheck: undefined })).toEqual([
      { code: 'fact_check_not_passed', status: 'BLOCKED' },
    ]);
    const notesSha = researchNotesSha256(notes());
    expect(
      checkContentDraft({ ...ok, factCheck: { status: 'FAIL', reasons: [], notesSha256: other } })
    ).toEqual([
      { code: 'fact_check_not_passed', status: 'FAIL' },
      { code: 'notes_mismatch', of: 'fact_check', expected: notesSha, found: other },
    ]);
    expect(checkContentDraft({ ...ok, draft: { ...draft(), notesSha256: other } })).toEqual([
      { code: 'notes_mismatch', of: 'draft', expected: notesSha, found: other },
    ]);
    // minWords > maxWords is not a brief.
    expect(() => contentBriefSha256({ ...brief(), minWords: 50 })).toThrow(/minWords/);
  });

  test('the final document numbers sources by first use, with dates; uncited text is delivered as written', async () => {
    const text = renderContentDocument(draft(), notes());
    expect(text).toBe(
      [
        '# The heat pump market',
        '',
        'Heat pump sales grew by 18% last year [1]. Installers expect growth to slow to about 5% next year [2], and [1] still sets the pace.',
        '',
        '## Sources',
        '',
        `1. Annual report 2025: knowledge:company/annual-report-2025 (published 2026-02-14; retrieved 2026-12-30; snapshot sha256 ${sha(SNAP.report).slice(0, 12)})`,
        `2. Installer survey: https://example.org/installer-survey-2026 (undated; retrieved 2026-12-30; snapshot sha256 ${sha(SNAP.survey).slice(0, 12)})`,
        '',
      ].join('\n')
    );
    // A claim with two supporting sources gets both marks in number order; contradicting evidence none.
    const two = notes();
    two.claims[1]?.evidence.push(
      { sourceId: 'S1', quote: 'led by retrofits', stance: 'supports' },
      { sourceId: 'S2', quote: 'Most installers', stance: 'contradicts' as never }
    );
    const d2 = {
      ...draft('Growth slows [C2]. Sales grew [C1].'),
      notesSha256: researchNotesSha256(two),
    };
    expect(renderContentDocument(d2, two)).toContain('Growth slows [1][2]. Sales grew [2].');
    // A source that only contradicts a cited claim is neither marked nor listed.
    const against = notes();
    against.claims[1]?.evidence.push({
      sourceId: 'S1',
      quote: 'grew by 18%',
      stance: 'contradicts' as never,
    });
    const d3 = { ...draft('Growth slows [C2].'), notesSha256: researchNotesSha256(against) };
    const only = renderContentDocument(d3, against);
    expect(only).toContain('Growth slows [1].');
    expect(only).not.toContain('Annual report');

    expect(renderContentDocument(draft('No citations here.  \n'))).toBe(
      '# The heat pump market\n\nNo citations here.\n'
    );
    await failsWith(
      Promise.resolve().then(() => renderContentDocument(draft())),
      'validation_failed'
    );
    const changed = { ...notes(), question: 'Another?' };
    await failsWith(
      Promise.resolve().then(() => renderContentDocument(draft(), changed)),
      'validation_failed'
    );
    await failsWith(
      Promise.resolve().then(() => renderContentDocument(draft('Ghost [C9].'), notes())),
      'validation_failed'
    );
  });

  test('end to end: approved content delivered as a local artifact, no repository', async () => {
    const f = await factoryFixture('content');
    const project = await f.project('newsletter', { workflowProfile: 'custom' });
    const taskId = await f.task(project.id);
    expect(
      checkContentDraft({ brief: brief(), draft: draft(), notes: notes(), factCheck: passed() })
    ).toEqual([]);
    const root = join(f.path, '..');
    const store = await LocalArtifactStore.open(join(root, 'artifacts'), { maxBytes: 1_000_000 });
    const claim = await claimService(f.db, f.ws, { clock: f.clock }).claim({
      taskId,
      owner: 'editor#1',
      expectedVersion: 1,
      leaseMs: 60_000,
      workflowVersion: 'content@1',
      contextSnapshotId: newId(),
    });
    const rendered = renderContentDocument(draft(), notes());
    const artifact = await artifactRepository(f.db, store, f.ws, { clock: f.clock }).save({
      projectId: project.id,
      taskId,
      runId: claim.runId,
      type: 'output',
      name: 'newsletter.md',
      mime: 'text/markdown',
      sensitivity: 'internal',
      createdBy: 'editor#1',
      retentionPolicy: 'forever',
      bytes: new TextEncoder().encode(rendered),
    });
    const delivery = new LocalDeliveryAdapter(f.db, f.ws, { store, clock: f.clock });
    const { digest } = await delivery.manifest(taskId);
    const input = {
      taskId,
      target: `folder:${join(root, 'out')}`,
      artifacts: [
        {
          artifactId: artifact.id,
          name: artifact.name,
          mime: artifact.mime,
          sha256: artifact.sha256,
          size: artifact.size,
        },
      ],
      digest,
    };
    await failsWith(delivery.deliver(input, 'content-deliver-1'), 'policy_denied');
    await deliveryRepository(f.db, f.ws, { clock: f.clock }).approve(taskId, digest, 'owner');
    const receipt = await delivery.deliver(input, 'content-deliver-1');
    const dest = receipt.location.slice('folder:'.length);
    expect(readdirSync(dest).sort()).toEqual(['manifest.json', 'newsletter.md']);
    expect(readFileSync(join(dest, 'newsletter.md'), 'utf8')).toBe(rendered);
  });
});
