import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { LocalDeliveryAdapter } from '@archon/factory-adapters';
import { newId } from '@archon/factory-contracts';
import {
  LocalArtifactStore,
  artifactRepository,
  claimService,
  deliveryRepository,
} from '@archon/factory-store';
import { factCheckVerdict, researchNotesSha256 } from './research-evidence';
import {
  RESEARCH_REPORT_WORKFLOW,
  checkCorrections,
  checkEditorialReview,
  checkResearchReport,
  renderCitedReport,
  researchReportSha256,
} from './research-report';
import { ENGINEERING_ROLES, GENERIC_ROLES } from './role-defaults';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';
import { validateGenericWorkflow } from './workflow-definition';

afterEach(cleanupFixtures);

const SNAPSHOTS = {
  report:
    'Annual report 2025.\nHeat pump sales in the region grew by 18% in 2025, led by retrofits.',
  survey:
    'Installer survey, March 2026: most installers expect growth to slow to about 5% in 2026.',
  blog: 'Some say heat pump sales doubled in 2025.',
};
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const stored = new Map(Object.values(SNAPSHOTS).map(t => [sha(t), t]));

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
        {
          sourceId: 'S1',
          quote: 'Heat pump sales in the region grew by 18% in 2025',
          stance: 'supports' as const,
        },
        {
          sourceId: 'S3',
          quote: 'heat pump sales doubled in 2025',
          stance: 'contradicts' as const,
        },
      ],
      confidence: 'medium' as const,
      uncertainty: 'An undated blog claims sales doubled.',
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
  disagreements: [{ claimIds: ['C1'], note: 'S1 and S3 differ on 2025.' }],
});

const passed = () =>
  factCheckVerdict(
    notes(),
    {
      schemaVersion: 1,
      notesSha256: researchNotesSha256(notes()),
      verdicts: [
        { claimId: 'C1', status: 'supported', checkedSources: ['S1', 'S3'] },
        { claimId: 'C2', status: 'supported', checkedSources: ['S2'] },
      ],
    },
    { researcher: 'researcher#1', factChecker: 'fact_checker#1', snapshot: d => stored.get(d) }
  );

const analysis = () => ({
  schemaVersion: 1 as const,
  notesSha256: researchNotesSha256(notes()),
  findings: [
    { id: 'A1', text: 'Growth was strong in 2025.', claimIds: ['C1'] },
    { id: 'A2', text: 'Growth is expected to slow.', claimIds: ['C2'] },
  ],
});

const draft = () => ({
  schemaVersion: 1 as const,
  title: 'Regional heat pump market',
  notesSha256: researchNotesSha256(notes()),
  version: 1,
  sections: [
    {
      heading: 'Summary',
      paragraphs: [
        {
          id: 'P1',
          kind: 'context' as const,
          text: 'This report looks at the regional market.',
          cites: [] as string[],
        },
        { id: 'P2', kind: 'finding' as const, text: 'Sales doubled in 2025.', cites: ['C1'] },
        {
          id: 'P3',
          kind: 'finding' as const,
          text: 'Growth should slow to about 5% in 2026.',
          cites: ['C2'],
        },
      ],
    },
  ],
  resolves: [] as string[],
});

const review = (report: unknown, corrections: { id: string; paragraphId: string }[] = []) => ({
  schemaVersion: 1 as const,
  reportSha256: researchReportSha256(report),
  verdict: corrections.length ? ('changes' as const) : ('approve' as const),
  corrections: corrections.map(c => ({
    ...c,
    kind: 'factual' as const,
    issue: 'Say what C1 says.',
  })),
});

describe('research report pack', () => {
  test('the workflow needs only web and a delivery: no git, forge or deploy', () => {
    const roles = [...ENGINEERING_ROLES, ...GENERIC_ROLES];
    expect(
      validateGenericWorkflow(RESEARCH_REPORT_WORKFLOW, {
        roles,
        capabilities: new Set(['web', 'delivery']),
      })
    ).toEqual([]);
    expect(
      validateGenericWorkflow(RESEARCH_REPORT_WORKFLOW, { roles, capabilities: new Set(['web']) })
    ).toEqual([{ code: 'missing_capability', capability: 'delivery' }]);
    const tools = RESEARCH_REPORT_WORKFLOW.steps.flatMap(s => [...s.tools]);
    expect(tools.some(t => /^(git|forge|deploy|shell)\./.test(t))).toBe(false);
    expect(RESEARCH_REPORT_WORKFLOW.steps.map(s => s.role.id)).toEqual([
      'researcher',
      'fact_checker',
      'analyst',
      'writer',
      'editor',
    ]);
  });

  test('the citations gate: passed fact check, same notes, findings cite known claims', () => {
    const ok = { notes: notes(), factCheck: passed(), analysis: analysis(), report: draft() };
    expect(passed().status).toBe('PASS');
    expect(checkResearchReport(ok)).toEqual([]);

    const other = 'f'.repeat(64);
    const bad = draft();
    bad.notesSha256 = other;
    bad.sections[0]?.paragraphs.push(
      { id: 'P3', kind: 'context', text: 'Again.', cites: [] },
      { id: 'P4', kind: 'finding', text: 'Uncited.', cites: [] },
      { id: 'P5', kind: 'context', text: 'Cites a ghost.', cites: ['C9'] }
    );
    const a = analysis();
    a.notesSha256 = other;
    a.findings.push({ id: 'A3', text: 'Ghost.', claimIds: ['C7'] });
    const expected = researchNotesSha256(notes());
    expect(
      checkResearchReport({
        notes: notes(),
        factCheck: { status: 'FAIL', reasons: [], notesSha256: other },
        analysis: a,
        report: bad,
      })
    ).toEqual([
      { code: 'fact_check_not_passed', status: 'FAIL' },
      { code: 'notes_mismatch', of: 'fact_check', expected, found: other },
      { code: 'notes_mismatch', of: 'analysis', expected, found: other },
      { code: 'notes_mismatch', of: 'report', expected, found: other },
      { code: 'unknown_claim', where: 'A3', claim: 'C7' },
      { code: 'duplicate_paragraph', paragraph: 'P3' },
      { code: 'uncited_finding', paragraph: 'P4' },
      { code: 'unknown_claim', where: 'P5', claim: 'C9' },
    ]);
    expect(checkResearchReport({ ...ok, factCheck: { ...passed(), status: 'BLOCKED' } })).toEqual([
      { code: 'fact_check_not_passed', status: 'BLOCKED' },
    ]);
  });

  test('editorial corrections: a review names one version; a revision resolves and changes each', async () => {
    const v1 = draft();
    const changes = review(v1, [{ id: 'E1', paragraphId: 'P2' }]);
    expect(checkEditorialReview(v1, changes).corrections.map(c => c.id)).toEqual(['E1']);
    // A review of another version, or of paragraphs the report lacks, is refused.
    const v1b = { ...draft(), title: 'Other' };
    await failsWith(
      Promise.resolve().then(() => checkEditorialReview(v1b, changes)),
      'stale_approval'
    );
    await failsWith(
      Promise.resolve().then(() =>
        checkEditorialReview(v1, review(v1, [{ id: 'E1', paragraphId: 'P9' }]))
      ),
      'validation_failed'
    );
    // approve ⇔ no corrections.
    await failsWith(
      Promise.resolve().then(() => checkEditorialReview(v1, { ...changes, verdict: 'approve' })),
      'validation_failed'
    );

    const v2 = draft();
    v2.version = 2;
    v2.resolves = ['E1'];
    const p2 = v2.sections[0]?.paragraphs[1];
    if (p2) p2.text = 'Sales grew by 18% in 2025.';
    expect(checkCorrections(v1, changes, v2)).toEqual([]);

    const lazy = { ...draft(), version: 3, resolves: ['E2'], notesSha256: 'a'.repeat(64) };
    expect(checkCorrections(v1, changes, lazy)).toEqual([
      { code: 'not_next_version', expected: 2, found: 3 },
      { code: 'notes_changed' },
      { code: 'unresolved_correction', correction: 'E1' },
      { code: 'unchanged_paragraph', correction: 'E1', paragraph: 'P2' },
      { code: 'unknown_correction', correction: 'E2' },
    ]);
    // Removing the corrected paragraph also changes it.
    const cut = draft();
    cut.version = 2;
    cut.resolves = ['E1'];
    cut.sections[0]?.paragraphs.splice(1, 1);
    expect(checkCorrections(v1, changes, cut)).toEqual([]);
    expect(checkEditorialReview(v2, review(v2)).verdict).toBe('approve');
  });

  test('the cited report renders numbered dated sources and every contested claim', async () => {
    const v2 = draft();
    v2.version = 2;
    const p2 = v2.sections[0]?.paragraphs[1];
    if (p2) p2.text = 'Sales grew by 18% in 2025.';
    const text = renderCitedReport(v2, notes());
    expect(text).toBe(
      [
        '# Regional heat pump market',
        '',
        '## Summary',
        '',
        'This report looks at the regional market.',
        '',
        'Sales grew by 18% in 2025. [1]',
        '',
        'Growth should slow to about 5% in 2026. [2]',
        '',
        '## Uncertainty and disagreements',
        '',
        '- Regional heat pump sales grew by 18% in 2025. An undated blog claims sales doubled. S1 and S3 differ on 2025. Contradicted by [3].',
        '',
        '## Sources',
        '',
        `1. Annual report 2025: knowledge:company/annual-report-2025 (published 2026-02-14; retrieved 2026-12-30; snapshot sha256 ${sha(SNAPSHOTS.report).slice(0, 12)})`,
        `2. Installer survey: https://example.org/installer-survey-2026 (published 2026-03-20; retrieved 2026-12-30; snapshot sha256 ${sha(SNAPSHOTS.survey).slice(0, 12)})`,
        `3. An industry blog: https://example.org/blog/heat-pumps (undated; retrieved 2026-12-30; snapshot sha256 ${sha(SNAPSHOTS.blog).slice(0, 12)})`,
        '',
        `Report version 2, written on notes ${researchNotesSha256(notes()).slice(0, 12)}.`,
        '',
      ].join('\n')
    );
    expect(renderCitedReport(v2, notes())).toBe(text);
    // A claim with no uncertainty and no disagreement is not listed as contested.
    const only = draft();
    only.sections[0]?.paragraphs.splice(0, 2);
    const plain = renderCitedReport(only, notes());
    expect(plain).not.toContain('Uncertainty and disagreements');
    expect(plain).toContain('Growth should slow to about 5% in 2026. [1]');
    // Contested by uncertainty alone or by a disagreement alone; a claim cited twice is listed once;
    // markers are in number order whatever the citing order.
    const split = notes();
    const [c1, c2] = split.claims;
    if (c1) delete (c1 as { uncertainty?: string }).uncertainty;
    if (c2) (c2 as { uncertainty?: string }).uncertainty = 'One survey only.';
    const mixed = draft();
    mixed.notesSha256 = researchNotesSha256(split);
    const ps = mixed.sections[0]?.paragraphs;
    if (ps?.[2]) ps[2].cites = ['C2', 'C1'];
    const both = renderCitedReport(mixed, split);
    expect(both).toContain('Growth should slow to about 5% in 2026. [1][2]');
    expect(both).toContain(
      [
        '## Uncertainty and disagreements',
        '',
        '- Regional heat pump sales grew by 18% in 2025. S1 and S3 differ on 2025. Contradicted by [3].',
        '- Installers expect growth to slow to about 5% in 2026. One survey only.',
        '',
        '## Sources',
      ].join('\n')
    );
    // Rendering on other notes is refused.
    const changed = notes();
    changed.question = 'Something else?';
    await failsWith(
      Promise.resolve().then(() => renderCitedReport(v2, changed)),
      'validation_failed'
    );
  });

  test('end to end: corrected, approved and delivered to a local folder with no repository', async () => {
    const f = await factoryFixture('research');
    const project = await f.project('market', { repositoryRefs: [], workflowProfile: 'custom' });
    const taskId = await f.task(project.id);
    const roles = [...ENGINEERING_ROLES, ...GENERIC_ROLES];
    expect(
      validateGenericWorkflow(RESEARCH_REPORT_WORKFLOW, {
        roles,
        capabilities: new Set(['web', 'delivery']),
      })
    ).toEqual([]);

    const factCheck = passed();
    const v1 = draft();
    expect(
      checkResearchReport({ notes: notes(), factCheck, analysis: analysis(), report: v1 })
    ).toEqual([]);
    const changes = checkEditorialReview(v1, review(v1, [{ id: 'E1', paragraphId: 'P2' }]));
    const v2 = { ...draft(), version: 2, resolves: ['E1'] };
    const p2 = v2.sections[0]?.paragraphs[1];
    if (p2) p2.text = 'Sales grew by 18% in 2025.';
    expect(checkCorrections(v1, changes, v2)).toEqual([]);
    expect(
      checkResearchReport({ notes: notes(), factCheck, analysis: analysis(), report: v2 })
    ).toEqual([]);
    expect(checkEditorialReview(v2, review(v2)).verdict).toBe('approve');

    const root = join(f.path, '..');
    const store = await LocalArtifactStore.open(join(root, 'artifacts'), { maxBytes: 1_000_000 });
    const claim = await claimService(f.db, f.ws, { clock: f.clock }).claim({
      taskId,
      owner: 'editor#1',
      expectedVersion: 1,
      leaseMs: 60_000,
      workflowVersion: 'research-report@1',
      contextSnapshotId: newId(),
    });
    const rendered = renderCitedReport(v2, notes());
    const artifact = await artifactRepository(f.db, store, f.ws, { clock: f.clock }).save({
      projectId: project.id,
      taskId,
      runId: claim.runId,
      type: 'output',
      name: 'report.md',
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
    // The user approves the digest before anything is delivered.
    await failsWith(delivery.deliver(input, 'research-deliver-1'), 'policy_denied');
    await deliveryRepository(f.db, f.ws, { clock: f.clock }).approve(taskId, digest, 'owner');
    const receipt = await delivery.deliver(input, 'research-deliver-1');
    const dest = receipt.location.slice('folder:'.length);
    expect(readdirSync(dest).sort()).toEqual(['manifest.json', 'report.md']);
    expect(readFileSync(join(dest, 'report.md'), 'utf8')).toBe(rendered);
    // Nothing needed a repository: none exists anywhere under the run's root.
    expect(existsSync(join(root, '.git'))).toBe(false);
    expect(existsSync(join(dest, '.git'))).toBe(false);
  });
});
