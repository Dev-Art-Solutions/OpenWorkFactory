import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  LocalDeliveryAdapter,
  deploymentControl,
  localStagingDeployment,
  restrictedPublisher,
} from '@archon/factory-adapters';
import { type PublishPort, newId } from '@archon/factory-contracts';
import {
  type Claim,
  LocalArtifactStore,
  artifactRepository,
  deliveryRepository,
  transitionTask,
} from '@archon/factory-store';
import {
  CONTENT_WORKFLOW,
  PACK_TEMPLATES,
  RESEARCH_REPORT_WORKFLOW,
  assertOperationAllowed,
  assertToolAllowed,
  checkContentDraft,
  checkCorrections,
  checkEditorialReview,
  checkResearchReport,
  contentBriefSha256,
  dispatch,
  factCheckVerdict,
  installRoleDefaults,
  packRegistry,
  renderCitedReport,
  renderContentDocument,
  researchNotesSha256,
  researchReportSha256,
  roleRegistry,
  runAdmission,
  validateGenericWorkflow,
} from './index';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

afterEach(cleanupFixtures);

/**
 * P10-GATE: generic work packs on the one scheduler. Engineering, research and writing tasks
 * start in the same dispatch round and share two model slots; every model answer comes from
 * a scripted fake (no provider is called).
 */

/** Two model slots, held only during a call; it records which kinds of work overlapped. */
class FakeModelSlots {
  active = new Map<number, string>();
  peak = 0;
  overlaps = new Set<string>();
  calls: string[] = [];
  private seq = 0;
  private waiters: (() => void)[] = [];
  constructor(private readonly slots: number) {}
  async call<T>(kind: string, role: string, answer: () => T): Promise<T> {
    while (this.active.size >= this.slots) await new Promise<void>(r => this.waiters.push(r));
    const id = this.seq++;
    this.active.set(id, kind);
    this.peak = Math.max(this.peak, this.active.size);
    this.overlaps.add([...new Set(this.active.values())].sort().join('+'));
    this.calls.push(`${kind}:${role}`);
    try {
      await Bun.sleep(2); // the call takes time, so other work can overlap it
      return answer();
    } finally {
      this.active.delete(id);
      this.waiters.shift()?.();
    }
  }
}

const sha = (t: string) => createHash('sha256').update(t).digest('hex');
const SNAP = {
  report: 'Heat pump sales in the region grew by 18% in 2025, led by retrofits.',
  survey: 'Most installers expect growth to slow to about 5% in 2026.',
};
const snapshots = new Map(Object.values(SNAP).map(t => [sha(t), t]));
const snapshot = (d: string) => snapshots.get(d);

const source = (id: string, title: string, text: string, extra: object) => ({
  id,
  kind: 'web' as const,
  title,
  locator: `https://example.org/${id}`,
  retrievedAt: '2026-12-30T09:00:00.000Z',
  snapshotSha256: sha(text),
  ...extra,
});
const notesV = (withSurveySnapshot: boolean) => ({
  schemaVersion: 1 as const,
  question: 'How fast is the regional heat pump market growing?',
  sources: [
    source('S1', 'Annual report 2025', SNAP.report, { publishedAt: '2026-02-14' }),
    // The first collection cites a source whose snapshot was never stored.
    withSurveySnapshot
      ? source('S2', 'Installer survey', SNAP.survey, { undated: true })
      : {
          ...source('S2', 'Installer survey', SNAP.survey, { undated: true }),
          snapshotSha256: sha('never stored'),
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
const factCheckOf = (notes: unknown) => ({
  schemaVersion: 1,
  notesSha256: researchNotesSha256(notes),
  verdicts: [
    { claimId: 'C1', status: 'supported', checkedSources: ['S1'] },
    { claimId: 'C2', status: 'supported', checkedSources: ['S2'] },
  ],
});
const reportV = (notes: unknown, version: number, p2: string, resolves: string[] = []) => ({
  schemaVersion: 1 as const,
  title: 'Regional heat pump market',
  notesSha256: researchNotesSha256(notes),
  version,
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
        { id: 'P2', kind: 'finding' as const, text: p2, cites: ['C1'] },
        {
          id: 'P3',
          kind: 'finding' as const,
          text: 'Growth should slow to about 5% in 2026.',
          cites: ['C2'],
        },
      ],
    },
  ],
  resolves,
});
const BRIEF = {
  schemaVersion: 1 as const,
  title: 'Newsletter',
  purpose: 'Tell installers how the market moved.',
  audience: 'Installers',
  tone: 'Plain',
  minWords: 8,
  maxWords: 60,
  mustInclude: ['heat pump'],
  mustAvoid: ['guaranteed'],
  factual: true,
};

describe('P10-GATE: generic work packs', () => {
  test('one scheduler runs engineering, research and writing on two model slots; research and content deliver locally without Git', async () => {
    const f = await factoryFixture('p10');
    const registry = roleRegistry(f.db, f.ws, { clock: f.clock });
    await installRoleDefaults(registry);
    const web = await f.project('web');
    const market = await f.project('market', { workflowProfile: 'research' });
    const newsletter = await f.project('newsletter', { workflowProfile: 'content' });
    const eng1 = await f.task(web.id);
    const eng2 = await f.task(web.id);
    const research = await f.task(market.id);
    const content = await f.task(newsletter.id);
    const map = async (taskId: string, profile: string, workflow: string) =>
      f.db.query(
        `UPDATE owf_task_workflows SET profile = $1, workflow = $2, workflow_version = '1' WHERE workspace_id = $3 AND task_id = $4`,
        [profile, workflow, f.ws, taskId]
      );
    await map(research, 'research', 'research-report');
    await map(content, 'content', 'content');
    const kindOf = new Map([
      [eng1, 'engineering'],
      [eng2, 'engineering'],
      [research, 'research'],
      [content, 'writing'],
    ]);

    // One dispatch round starts all three kinds of work.
    const round = await dispatch(f.db, f.ws, {
      clock: f.clock,
      owner: 'scheduler',
      leaseMs: 30 * 60_000,
      contextSnapshot: () => newId(),
      maxActiveRuns: 4,
    });
    expect(round.waiting).toEqual([]);
    expect(round.started.map(a => kindOf.get(a.claim.taskId)).sort()).toEqual([
      'engineering',
      'engineering',
      'research',
      'writing',
    ]);
    const workflows = Object.fromEntries(
      round.started.map(a => [kindOf.get(a.claim.taskId), a.workflowVersion])
    );
    expect(workflows).toMatchObject({ research: 'research-report@1', writing: 'content@1' });
    const claimOf = (taskId: string) =>
      round.started.find(a => a.claim.taskId === taskId)?.claim as Claim;
    for (const a of round.started)
      await transitionTask(
        f.db,
        f.ws,
        {
          taskId: a.claim.taskId,
          expectedVersion: a.claim.taskVersion,
          to: 'EXECUTING',
          claim: a.claim,
        },
        { clock: f.clock }
      );

    const root = join(f.path, '..');
    const store = await LocalArtifactStore.open(join(root, 'artifacts'), { maxBytes: 1_000_000 });
    const artifacts = artifactRepository(f.db, store, f.ws, { clock: f.clock });
    const delivery = new LocalDeliveryAdapter(f.db, f.ws, { store, clock: f.clock });
    const slots = new FakeModelSlots(2);
    const evidence: Record<string, unknown> = {};

    const deliver = async (
      taskId: string,
      projectId: string,
      name: string,
      text: string,
      by: string
    ) => {
      const artifact = await artifacts.save({
        projectId,
        taskId,
        runId: claimOf(taskId).runId,
        type: 'output',
        name,
        mime: 'text/markdown',
        sensitivity: 'public',
        createdBy: by,
        retentionPolicy: 'forever',
        bytes: new TextEncoder().encode(text),
      });
      const { digest, manifest } = await delivery.manifest(taskId);
      const input = {
        taskId,
        target: `folder:${join(root, 'out')}`,
        artifacts: manifest.artifacts,
        digest,
      };
      // Nothing is delivered before the user approves this exact digest.
      await failsWith(delivery.deliver(input, `deliver-${taskId}`), 'policy_denied');
      await deliveryRepository(f.db, f.ws, { clock: f.clock }).approve(taskId, digest, 'owner');
      const dest = (await delivery.deliver(input, `deliver-${taskId}`)).location.slice(
        'folder:'.length
      );
      return { artifact, dest };
    };

    const engineeringWorker = async (taskId: string) => {
      for (const role of ['developer', 'pr_reviewer'])
        await slots.call('engineering', role, () => `${role} done for ${taskId}`);
    };

    const researchWorker = async () => {
      // Collect → fact check. The first notes cite a source with no stored snapshot: the
      // evidence gate fails and the workflow returns to collection.
      let notes = await slots.call('research', 'researcher', () => notesV(false));
      let verdict = await slots.call('research', 'fact_checker', () =>
        factCheckVerdict(notes, factCheckOf(notes), {
          researcher: 'researcher#1',
          factChecker: 'fact_checker#1',
          snapshot,
        })
      );
      evidence.firstFactCheck = verdict;
      expect(RESEARCH_REPORT_WORKFLOW.steps.find(s => s.id === 'verify')?.outcomes.failed).toBe(
        'collect'
      );
      notes = await slots.call('research', 'researcher', () => notesV(true));
      verdict = await slots.call('research', 'fact_checker', () =>
        factCheckVerdict(notes, factCheckOf(notes), {
          researcher: 'researcher#1',
          factChecker: 'fact_checker#1',
          snapshot,
        })
      );
      expect(verdict.status).toBe('PASS');
      const analysis = await slots.call('research', 'analyst', () => ({
        schemaVersion: 1,
        notesSha256: researchNotesSha256(notes),
        findings: [{ id: 'A1', text: 'Growth was strong and is slowing.', claimIds: ['C1', 'C2'] }],
      }));
      // Write → edit: the editor asks for a correction, which sends the work back to the writer.
      const v1 = await slots.call('research', 'writer', () =>
        reportV(notes, 1, 'Sales doubled in 2025.')
      );
      expect(checkResearchReport({ notes, factCheck: verdict, analysis, report: v1 })).toEqual([]);
      const review = await slots.call('research', 'editor', () => ({
        schemaVersion: 1,
        reportSha256: researchReportSha256(v1),
        verdict: 'changes',
        corrections: [
          { id: 'E1', paragraphId: 'P2', kind: 'factual', issue: 'C1 says 18%, not doubled.' },
        ],
      }));
      const changes = checkEditorialReview(v1, review);
      expect(RESEARCH_REPORT_WORKFLOW.steps.find(s => s.id === 'edit')?.outcomes.corrections).toBe(
        'write'
      );
      const v2 = await slots.call('research', 'writer', () =>
        reportV(notes, 2, 'Sales grew by 18% in 2025.', ['E1'])
      );
      expect(checkCorrections(v1, changes, v2)).toEqual([]);
      // A revision that ignores the editor is not accepted.
      expect(checkCorrections(v1, changes, { ...v2, resolves: [] }).map(p => p.code)).toEqual([
        'unresolved_correction',
      ]);
      expect(checkResearchReport({ notes, factCheck: verdict, analysis, report: v2 })).toEqual([]);
      const approval = await slots.call('research', 'editor', () => ({
        schemaVersion: 1,
        reportSha256: researchReportSha256(v2),
        verdict: 'approve',
        corrections: [],
      }));
      expect(checkEditorialReview(v2, approval).verdict).toBe('approve');
      const text = renderCitedReport(v2, notes);
      evidence.research = await deliver(research, market.id, 'report.md', text, 'editor#1');
      evidence.researchText = text;
    };

    const contentWorker = async () => {
      const notes = notesV(true);
      const verdict = factCheckVerdict(notes, factCheckOf(notes), {
        researcher: 'researcher#1',
        factChecker: 'fact_checker#2',
        snapshot,
      });
      const draft = await slots.call('writing', 'writer', () => ({
        schemaVersion: 1,
        briefSha256: contentBriefSha256(BRIEF),
        notesSha256: researchNotesSha256(notes),
        version: 1,
        title: 'The heat pump market',
        body: 'Heat pump sales grew by 18% last year [C1], and installers expect about 5% next year [C2].',
      }));
      await slots.call('writing', 'editor', () => 'edited');
      await slots.call('writing', 'fact_checker', () => verdict);
      expect(checkContentDraft({ brief: BRIEF, draft, notes, factCheck: verdict })).toEqual([]);
      const text = renderContentDocument(draft, notes);
      evidence.content = await deliver(content, newsletter.id, 'newsletter.md', text, 'editor#2');
      evidence.contentText = text;
    };

    await Promise.all([
      engineeringWorker(eng1),
      engineeringWorker(eng2),
      researchWorker(),
      contentWorker(),
    ]);

    // Two model slots, never more, shared by every kind of work; different kinds overlapped.
    expect(slots.peak).toBe(2);
    const mixed = [...slots.overlaps].filter(o => o.includes('+'));
    expect(mixed.length).toBeGreaterThan(0);
    expect(new Set(slots.calls.map(c => c.split(':')[0]))).toEqual(
      new Set(['engineering', 'research', 'writing'])
    );
    // The repair loop ran: the writer was called twice, the researcher twice.
    expect(slots.calls.filter(c => c === 'research:writer')).toHaveLength(2);
    expect(slots.calls.filter(c => c === 'research:researcher')).toHaveLength(2);

    // The missing source failed the evidence gate.
    expect(evidence.firstFactCheck).toMatchObject({
      status: 'FAIL',
      reasons: [{ code: 'notes_problem', problem: { code: 'snapshot_missing', source: 'S2' } }],
    });

    // The research report was delivered, cited, with no repository anywhere.
    const r = evidence.research as { dest: string };
    expect(readdirSync(r.dest).sort()).toEqual(['manifest.json', 'report.md']);
    const report = readFileSync(join(r.dest, 'report.md'), 'utf8');
    expect(report).toBe(evidence.researchText as string);
    expect(report).toContain('Sales grew by 18% in 2025. [1]');
    expect(report).toContain('2. Installer survey: https://example.org/S2 (undated;');
    const c = evidence.content as { dest: string };
    expect(readFileSync(join(c.dest, 'newsletter.md'), 'utf8')).toBe(
      evidence.contentText as string
    );
    expect(existsSync(join(root, '.git'))).toBe(false);

    // Every run finishes and frees its slot; the scheduler has nothing left running.
    const admission = runAdmission(f.db, f.ws, { clock: f.clock, maxActiveRuns: 4 });
    for (const a of round.started) {
      const v = await f.db.query<{ version: number }>(
        'SELECT version FROM owf_tasks WHERE id = $1',
        [a.claim.taskId]
      );
      await transitionTask(
        f.db,
        f.ws,
        {
          taskId: a.claim.taskId,
          expectedVersion: Number(v.rows[0]?.version),
          to: 'VERIFYING',
          claim: a.claim,
        },
        { clock: f.clock }
      );
      await admission.release(a.claim);
    }
    expect(await admission.activeSlots()).toEqual([]);
  });

  test('content cannot reach GitHub, deployment or publishing unless authorized', async () => {
    const f = await factoryFixture('p10-auth');
    const registry = roleRegistry(f.db, f.ws, { clock: f.clock });
    await installRoleDefaults(registry);
    // The content workflow uses no forge, deploy or shell tool, and its roles may not.
    const roles = await Promise.all(
      ['writer', 'editor', 'fact_checker'].map(id => registry.resolve(id))
    );
    const tools = CONTENT_WORKFLOW.steps.flatMap(
      s => ('tools' in s ? [...s.tools] : []) as string[]
    );
    expect(tools.some(t => /^(git|forge|deploy|shell)\./.test(t))).toBe(false);
    for (const role of roles) {
      for (const tool of [
        'forge.pr.read',
        'forge.pr.review',
        'git.push_branch',
        'deploy.status',
        'shell.exec',
      ])
        expect(() => assertToolAllowed(role, tool)).toThrow(/may not use/);
      for (const op of ['deploy', 'merge', 'push_default_branch', 'approve'] as const)
        expect(() => assertOperationAllowed(role, op)).toThrow(/may not/);
    }
    // Deployment: a content task was never merged, so nothing deploys it, whatever is asked.
    const project = await f.project('newsletter', { workflowProfile: 'content' });
    const taskId = await f.task(project.id);
    const root = join(f.path, '..');
    const staging = localStagingDeployment({
      root: join(root, 'staging'),
      environments: ['staging'],
      artifact: () => undefined,
    });
    const control = deploymentControl(f.db, f.ws, {
      policy: {
        id: 'content-deploy',
        version: 1,
        mode: 'deploy',
        environments: [{ name: 'staging', kind: 'staging', provider: 'local' }],
        approvers: [],
      },
      providers: { local: () => staging },
      secrets: { resolve: () => undefined } as never,
      clock: f.clock,
    });
    await failsWith(
      control.request({
        taskId,
        environment: 'staging',
        artifactDigest: `sha256:${'a'.repeat(64)}`,
      }),
      'gate_failed'
    );
    // Publishing: refused until the owner approves exact public content for an allowed target.
    const store = await LocalArtifactStore.open(join(root, 'artifacts'), { maxBytes: 1_000_000 });
    const admission = runAdmission(f.db, f.ws, { clock: f.clock });
    const started = await admission.start({
      taskId,
      owner: 'scheduler',
      expectedVersion: 1,
      leaseMs: 60_000,
      contextSnapshotId: newId(),
    });
    const doc = await artifactRepository(f.db, store, f.ws, { clock: f.clock }).save({
      projectId: project.id,
      taskId,
      runId: started.claim.runId,
      type: 'output',
      name: 'newsletter.md',
      mime: 'text/markdown',
      sensitivity: 'public',
      createdBy: 'editor#1',
      retentionPolicy: 'forever',
      bytes: new TextEncoder().encode('# Newsletter\n'),
    });
    const sent: string[] = [];
    const channel: PublishPort = {
      type: 'memory',
      async publish(input, idem) {
        sent.push(`${input.target}:${idem}`);
        return { externalId: 'post-1', location: 'https://blog.example/1' };
      },
    };
    const publisher = restrictedPublisher(f.db, f.ws, {
      policy: {
        schemaVersion: 1,
        id: 'publishing',
        version: 1,
        channels: [{ id: 'blog', targets: ['blog:news'], approvers: ['owner'] }],
      },
      channels: { blog: channel },
      store,
      clock: f.clock,
    });
    const at = { taskId, channel: 'blog', target: 'blog:news', artifactId: doc.id };
    await failsWith(publisher.publish(at, 'pub-1'), 'policy_denied');
    await failsWith(publisher.approve({ ...at, approver: 'writer#1' }), 'policy_denied');
    expect(sent).toEqual([]);
    await publisher.approve({ ...at, approver: 'owner' });
    expect((await publisher.publish(at, 'pub-1')).location).toBe('https://blog.example/1');
    expect(sent).toEqual(['blog:news:owf-publish:pub-1']);
  });

  test('a valid custom workflow installs; an unbounded loop and a forbidden tool are rejected', async () => {
    const f = await factoryFixture('p10-packs');
    await installRoleDefaults(roleRegistry(f.db, f.ws, { clock: f.clock }));
    const packs = packRegistry(f.db, f.ws, { capabilities: new Set(['delivery']), clock: f.clock });
    const custom = PACK_TEMPLATES.custom;
    expect((await packs.import(custom, 'local:owner')).created).toBe(true);
    expect((await packs.workflow('summaries')).version).toBe(1);
    expect((await packs.assertMcpToolAllowed('summarizer', 1, 'mcp.docs.search')).effect).toBe(
      'read'
    );

    const variant = (id: string, edit: (steps: Record<string, unknown>[]) => void) => {
      const pack = JSON.parse(JSON.stringify(custom)) as {
        id: string;
        workflows: { id: string; steps: Record<string, unknown>[] }[];
      };
      pack.id = id;
      (pack.workflows[0] as { id: string }).id = `${id}-flow`;
      edit(pack.workflows[0]?.steps ?? []);
      return pack;
    };
    const loop = variant('looping', steps => {
      delete steps[0]?.budget;
      // approve → summarize without waiting for the human: an unbounded loop.
      (steps[1] as { outcomes: Record<string, string> }).outcomes.retry = 'summarize';
    });
    const loopError = await failsWith(packs.import(loop, 'local:owner'), 'validation_failed');
    expect(JSON.stringify(loopError.details)).toContain('unbounded_loop');
    const forbidden = variant('forbidden', steps => {
      (steps[0] as { tools: string[] }).tools.push('forge.pr.review');
    });
    const toolError = await failsWith(packs.import(forbidden, 'local:owner'), 'validation_failed');
    expect(JSON.stringify(toolError.details)).toContain('tool_not_allowed');
    expect((await packs.list()).map(p => p.id)).toEqual(['custom-summaries']);
    // The installed workflow is valid against the registry's roles.
    const summarizer = (await roleRegistry(f.db, f.ws).resolve('summarizer')).role;
    expect(
      validateGenericWorkflow(await packs.workflow('summaries'), {
        roles: [summarizer],
        capabilities: new Set(['delivery']),
      })
    ).toEqual([]);
  });
});
