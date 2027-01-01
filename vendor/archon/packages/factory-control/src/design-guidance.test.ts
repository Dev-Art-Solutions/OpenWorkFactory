import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type DesignGuidance, designGuidanceSchema, newId } from '@archon/factory-contracts';
import { LocalKnowledgeProvider } from '@archon/factory-adapters';
import { knowledgeApprovalRepository } from '@archon/factory-store';
import {
  assertDesignPin,
  contrastRatio,
  designInvalidates,
  draftDesignGuidance,
  loadApprovedDesign,
  proposeDesignGuidance,
  specContentHash,
} from './index';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

afterEach(cleanupFixtures);

/** A proposal's version: local knowledge always gives one. */
function ver(ref: { version?: string }): string {
  if (ref.version === undefined) throw new Error('the proposal has no version');
  return ref.version;
}

async function setup() {
  const f = await factoryFixture('design');
  const project = await f.project('web');
  const knowledge = join(f.path, '..', 'knowledge');
  const provider = new LocalKnowledgeProvider(knowledge, {
    workspaceId: f.ws,
    projects: [{ id: project.id, name: 'web' }],
    clock: f.clock,
    approvals: knowledgeApprovalRepository(f.db, f.ws, { clock: f.clock }),
  });
  const scope = { workspaceId: f.ws, projectId: project.id };
  const body = {
    schemaVersion: 1 as const,
    kind: 'spec' as const,
    id: newId(),
    taskId: newId(),
    version: 1,
    goal: 'An invoices screen that is readable on phones',
    acceptance: ['text meets WCAG AA contrast', 'works from 360px wide'],
    inScope: ['invoices screen'],
    outOfScope: [],
    risk: 'low' as const,
    testImpact: 'visual review',
    decisionRefs: [],
    approvedBy: 'user:owner',
    approvedAt: '2026-12-31T10:00:00.000Z',
  };
  const spec = { ...body, contentHash: specContentHash(body) };
  const guidance = (version = 1, extra: Partial<DesignGuidance> = {}): DesignGuidance =>
    designGuidanceSchema.parse({
      schemaVersion: 1,
      kind: 'design-guidance',
      projectId: project.id,
      version,
      brief: { specId: spec.id, specHash: spec.contentHash },
      tokens: {
        color: { text: '#1a1a1a', surface: '#ffffff', accent: '#0b57d0', muted: '#6b6b6b' },
        space: { sm: 8, md: 16, lg: 24 },
        radius: { card: 8 },
        font: { body: { family: 'Inter, sans-serif', sizePx: 16, weight: 400, lineHeight: 1.5 } },
      },
      rules: [
        {
          id: 'text-contrast',
          area: 'accessibility',
          text: 'Body text meets 4.5:1 on the surface.',
          check: { kind: 'min-contrast', ratio: 4.5, foreground: 'text', background: 'surface' },
        },
        {
          id: 'targets',
          area: 'accessibility',
          text: 'Touch targets are at least 44px.',
          check: { kind: 'min-target', px: 44 },
        },
        {
          id: 'widths',
          area: 'responsive',
          text: 'Layouts hold at 360, 768 and 1280px.',
          check: { kind: 'breakpoints', widths: [360, 768, 1280] },
        },
      ],
      examples: ['Invoice rows use the md space between columns.'],
      ...extra,
    });
  return { f, provider, scope, spec, guidance, knowledge };
}

describe('design guidance from an approved brief', () => {
  test('the draft pins the brief and carries the tokens as a proposal', async () => {
    const { spec, guidance } = await setup();
    const draft = draftDesignGuidance({ spec, guidance: guidance(), author: 'designer' });
    expect(draft.candidate).toMatchObject({
      category: 'design-guidance',
      title: 'Design guidance v1',
      sourceRef: `spec:${spec.id}@${spec.contentHash}`,
      author: 'designer',
    });
    expect(draft.candidate.body).toContain(
      '- [accessibility] Body text meets 4.5:1 on the surface.'
    );
    expect(draft.candidate.body).toContain('"accent":"#0b57d0"');
    expect(draft.idem).toMatch(/^design:.+:v1:[0-9a-f]{16}$/);
    // The same guidance drafts the same proposal key.
    expect(draftDesignGuidance({ spec, guidance: guidance(), author: 'designer' }).idem).toBe(
      draft.idem
    );
  });

  test('a brief that changed after approval, or guidance for another brief, is refused', async () => {
    const { spec, guidance } = await setup();
    const edited = { ...spec, goal: 'An invoices screen for desktops only' };
    expect(() =>
      draftDesignGuidance({ spec: edited, guidance: guidance(), author: 'designer' })
    ).toThrow(expect.objectContaining({ code: 'stale_approval' }));
    const other = guidance(1, { brief: { specId: newId(), specHash: spec.contentHash } });
    expect(() => draftDesignGuidance({ spec, guidance: other, author: 'designer' })).toThrow(
      expect.objectContaining({ code: 'conflict' })
    );
  });

  test('tokens that break their own contrast rule are refused', async () => {
    const { spec, guidance } = await setup();
    const g = guidance();
    g.tokens.color.text = '#9a9a9a';
    expect(contrastRatio('#9a9a9a', '#ffffff')).toBeLessThan(4.5);
    expect(() => draftDesignGuidance({ spec, guidance: g, author: 'designer' })).toThrow(
      expect.objectContaining({ code: 'validation_failed' })
    );
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    // The WCAG reference grey: #767676 on white is the lightest grey that meets 4.5:1.
    expect(contrastRatio('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
    expect(contrastRatio('#1a1a1a', '#ffffff')).toBeGreaterThan(4.5);
  });

  test('a rule naming an unknown colour does not parse', async () => {
    const { guidance } = await setup();
    const g = guidance();
    g.rules[0].check = { kind: 'min-contrast', ratio: 3, foreground: 'ink', background: 'surface' };
    expect(designGuidanceSchema.safeParse(g).success).toBe(false);
  });
});

describe('approval requirement', () => {
  test('guidance is used only after a human other than the designer approves it', async () => {
    const { provider, scope, spec, guidance } = await setup();
    const draft = draftDesignGuidance({ spec, guidance: guidance(), author: 'designer' });
    const ref = await proposeDesignGuidance(provider, scope, draft);
    const proposed = await failsWith(
      loadApprovedDesign(provider, scope, { id: ref.externalId, version: ver(ref) }),
      'policy_denied'
    );
    expect(proposed.message).toContain('is proposed, not approved');
    await failsWith(
      provider.approve(scope, ref.externalId, ver(ref), { decidedBy: 'designer' }),
      'policy_denied'
    );
    await provider.approve(scope, ref.externalId, ver(ref), { decidedBy: 'user:owner' });
    const loaded = await loadApprovedDesign(provider, scope, {
      id: ref.externalId,
      version: ver(ref),
    });
    expect(loaded.guidance).toEqual(draft.guidance);
    expect(loaded.pin).toMatchObject({
      knowledgeId: ref.externalId,
      knowledgeVersion: '1',
      designVersion: 1,
      guidanceHash: draft.guidanceHash,
    });
  });

  test('rejected guidance is never used', async () => {
    const { provider, scope, spec, guidance } = await setup();
    const ref = await proposeDesignGuidance(
      provider,
      scope,
      draftDesignGuidance({ spec, guidance: guidance(), author: 'designer' })
    );
    await provider.reject(scope, ref.externalId, ver(ref), {
      decidedBy: 'user:owner',
      reason: 'too dark',
    });
    await failsWith(
      loadApprovedDesign(provider, scope, { id: ref.externalId, version: ver(ref) }),
      'policy_denied'
    );
  });

  test('an approved document of another kind is not design guidance', async () => {
    const { provider, scope, spec, guidance } = await setup();
    // Even with a guidance block pasted in, a lesson is not approved design guidance.
    const pasted = draftDesignGuidance({ spec, guidance: guidance(), author: 'designer' }).candidate
      .body;
    const ref = await provider.propose(
      scope,
      {
        category: 'lessons',
        title: 'Colours',
        body: pasted,
        sourceRef: 'run:x',
        author: 'designer',
      },
      'lesson-1'
    );
    await provider.approve(scope, ref.externalId, ver(ref), { decidedBy: 'user:owner' });
    await failsWith(
      loadApprovedDesign(provider, scope, { id: ref.externalId, version: ver(ref) }),
      'validation_failed'
    );
  });

  test('guidance for another project cannot be proposed in this one', async () => {
    const { provider, scope, spec, guidance } = await setup();
    const g = guidance(1, { projectId: newId() });
    const draft = draftDesignGuidance({ spec, guidance: g, author: 'designer' });
    expect(() => proposeDesignGuidance(provider, scope, draft)).toThrow(
      expect.objectContaining({ code: 'cross_scope_reference' })
    );
  });
});

describe('version pin', () => {
  async function approved(
    s: Awaited<ReturnType<typeof setup>>,
    version: number,
    extra: Partial<DesignGuidance> = {}
  ) {
    const draft = draftDesignGuidance({
      spec: s.spec,
      guidance: s.guidance(version, extra),
      author: 'designer',
    });
    const ref = await proposeDesignGuidance(s.provider, s.scope, draft);
    await s.provider.approve(s.scope, ref.externalId, ver(ref), { decidedBy: 'user:owner' });
    return loadApprovedDesign(s.provider, s.scope, { id: ref.externalId, version: ver(ref) });
  }

  test('the pin holds while the approved content is unchanged', async () => {
    const s = await setup();
    const { pin } = await approved(s, 1);
    await assertDesignPin(s.provider, s.scope, pin);
  });

  test('an edit after approval makes the pin stale', async () => {
    const s = await setup();
    const { pin } = await approved(s, 1);
    const dir = join(s.knowledge, 'proposals');
    const file = join(dir, readdirSync(dir).find(n => n.startsWith(pin.knowledgeId)) as string);
    writeFileSync(file, readFileSync(file, 'utf8').replace('#0b57d0', '#ff00ff'));
    const e = await failsWith(assertDesignPin(s.provider, s.scope, pin), 'stale_approval');
    expect(e.details).toMatchObject({ status: 'proposed', pinned: pin.contentHash });
  });

  test('an approved design that expires makes the pin stale, with its content unchanged', async () => {
    const s = await setup();
    const draft = draftDesignGuidance({ spec: s.spec, guidance: s.guidance(), author: 'designer' });
    const ref = await proposeDesignGuidance(s.provider, s.scope, draft);
    // The owner gives the proposal an expiry before approving it.
    const dir = join(s.knowledge, 'proposals');
    const file = join(dir, `${ref.externalId}.md`);
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace(
        'status: proposed',
        'status: proposed\nexpires: 2027-01-31T00:00:00.000Z'
      )
    );
    await s.provider.approve(s.scope, ref.externalId, ver(ref), { decidedBy: 'user:owner' });
    const { pin } = await loadApprovedDesign(s.provider, s.scope, {
      id: ref.externalId,
      version: ver(ref),
    });
    await assertDesignPin(s.provider, s.scope, pin);
    s.f.advance(40 * 24 * 3600 * 1000);
    const e = await failsWith(assertDesignPin(s.provider, s.scope, pin), 'stale_approval');
    expect(e.details).toMatchObject({ status: 'expired', current: pin.contentHash });
  });

  test('a newer approved design voids the design review, the same one does not', async () => {
    const s = await setup();
    const v1 = await approved(s, 1);
    const v2 = await approved(s, 2, {
      rules: [
        ...s.guidance().rules,
        { id: 'nav', area: 'navigation', text: 'Back returns to the list.' },
      ],
    });
    expect(v2.pin.knowledgeId).not.toBe(v1.pin.knowledgeId);
    expect(designInvalidates(v1.pin, v2.pin)).toEqual(['G5']);
    expect(designInvalidates(v1.pin, v1.pin)).toEqual([]);
    // The old pin is still a valid record of what v1 was.
    await assertDesignPin(s.provider, s.scope, v1.pin);
  });
});
