import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  type RefinementQuestion,
  type RefinementSpec,
  buildPolicySchema,
  designGuidanceSchema,
  finalEvidencePolicySchema,
  newId,
} from '@archon/factory-contracts';
import {
  buildPolicyHash,
  buildRunner,
  checkDocs,
  gateRecorder,
  qaPreflight,
  qaWebRunner,
  type ReviewSnapshot,
  regressionRunner,
  reviewSnapshot,
  visualPolicyHash,
  visualPolicySchema,
  visualReviewer,
  webDefects,
} from '@archon/factory-adapters';
import {
  LocalArtifactStore,
  artifactRepository,
  claimService,
  transitionTask,
} from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  type ReviewAgent,
  buildContextSnapshot,
  decisionInbox,
  defectOutcome,
  finalEvidenceGate,
  finalEvidencePolicyHash,
  installRoleDefaults,
  poRefinement,
  recordCommit,
  recordGate,
  recordOutcome,
  reviewOutcome,
  roleRegistry,
  runIndependentReview,
  specContentHash,
  startRepair,
  taskStatusAfter,
} from './index';
import { cleanupFixtures, factoryFixture } from './test-utils';

/**
 * P07-GATE: the engineering team end to end on a real web app fixture, a real backend
 * fixture and real commits. The PO, developer and reviewer answers are scripted (no model
 * runs here); every check is the real one: the build runner, the review gate, Playwright in
 * Chromium, the visual review, the docs check and the final evidence gate.
 */

setDefaultTimeout(600_000);

const ADAPTERS = resolve(import.meta.dir, '..', '..', 'factory-adapters');
const FIXTURES = join(ADAPTERS, 'src', 'test', 'fixtures');
const RUNNER = realpathSync(join(ADAPTERS, 'node_modules', '@playwright', 'test'));
const roots: string[] = [];
const links: string[] = [];
const snapshots: ReviewSnapshot[] = [];
function link(modules: string) {
  const at = join(modules, '@playwright', 'test');
  mkdirSync(join(modules, '@playwright'), { recursive: true });
  symlinkSync(RUNNER, at, 'junction');
  links.push(at);
}
afterEach(async () => {
  for (const s of snapshots.splice(0)) s.dispose();
  for (const at of links.splice(0)) if (existsSync(at)) unlinkSync(at);
  for (const root of roots.splice(0)) await removeTempTree(root);
  await cleanupFixtures();
});

const probeRoot = mkdtempSync(join(tmpdir(), 'owf-p07-probe-'));
link(join(probeRoot, 'node_modules'));
const probe = await qaPreflight({ worktree: probeRoot, scratchRoot: `${probeRoot}-scratch` });
for (const at of links.splice(0)) unlinkSync(at);
await removeTempTree(probeRoot);
await removeTempTree(`${probeRoot}-scratch`);
const browserReady = probe.status === 'PASS';
if (!browserReady && process.env.OWF_QA_BROWSER === 'required')
  throw new Error('OWF_QA_BROWSER=required but no browser build is installed');

const OWNER = { id: 'owner@example.test', authenticated: true };
const V = '0.21.2';
const EXECUTORS = {
  build: { name: 'owf-build', version: V },
  qa: { name: 'owf-qa-runner', version: V },
  design: { name: 'owf-design-runner', version: V },
  factory: { name: 'owf-factory', version: V },
};
const TRUSTED = Object.values(EXECUTORS).map(e => `${e.name}@${e.version}`);

function repoOf(root: string, fixture: string) {
  const repo = join(root, 'repo');
  cpSync(join(FIXTURES, fixture), repo, { recursive: true });
  writeFileSync(join(repo, '.gitignore'), readFileSync(join(repo, 'gitignore.txt')));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        repo,
        '-c',
        'user.name=owf-test',
        '-c',
        'user.email=owf-test@example.invalid',
        ...args,
      ],
      { encoding: 'utf8' }
    ).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  /** Apply the edits to the files and commit them: the next head. */
  const commit = (message: string, edits: Record<string, (text: string) => string>) => {
    for (const [path, edit] of Object.entries(edits)) {
      const full = join(repo, path);
      const before = readFileSync(full, 'utf8');
      const after = edit(before);
      if (after === before) throw new Error(`the edit to ${path} changed nothing`);
      writeFileSync(full, after);
    }
    git('commit', '-q', '-am', message);
    return git('rev-parse', 'HEAD');
  };
  return { repo, git, base: git('rev-parse', 'HEAD'), commit };
}

/** The developer's change to the invoices page, with its three mistakes. */
const ADD_TOTAL = (page: string) =>
  page
    .replace(
      '      .meta { color: #6b6b6b; }\n',
      '      .meta { color: #6b6b6b; }\n      .total { color: #a3a3a3; }\n'
    )
    .replace(
      '    <p class="meta">Two open invoices</p>\n',
      '    <p class="meta">Two open invoices</p>\n    <p class="total">Open total: <output id="total">35.00</output></p>\n    <p id="note"></p>\n'
    )
    .replace(
      '    <button type="button">Add invoice</button>\n',
      [
        '    <button type="button" data-amount="25">Add invoice</button>',
        '    <script>',
        "      const button = document.querySelector('button');",
        "      const out = document.getElementById('total');",
        '      let total = 35;',
        "      button.addEventListener('click', () => {",
        '        total = total + button.dataset.amount;',
        '        out.textContent = Number(total).toFixed(2);',
        '      });',
        "      document.getElementById('note').innerHTML = decodeURIComponent(location.hash.slice(1));",
        '    </script>',
        '',
      ].join('\n')
    );

const GUIDE_UPDATE = (guide: string) =>
  `${guide}
## Adding an invoice

**Add invoice** adds an invoice of 25.00 and raises the open total shown under the list.

\`\`\`html owf-example=index.html
    <button type="button" data-amount="25">Add invoice</button>
\`\`\`
`;

const SPEC: RefinementSpec = {
  goal: 'The invoices page shows the open total, and adding an invoice raises it.',
  expectedBehavior: 'Add invoice adds an invoice of 25.00; the open total rises by 25.00.',
  acceptanceCriteria: ['the open total is shown', 'adding an invoice raises it by 25.00'],
  scope: { repositories: ['web'], inScope: ['invoices page'], outOfScope: ['currencies'] },
  dependencies: [],
  risk: 'medium',
  modelTier: 'medium',
  testImpact: 'The invoices end-to-end test gains a total case.',
  decisionRefs: [],
};

const AMOUNT: RefinementQuestion = {
  type: 'choice',
  criterion: 'acceptance',
  question: 'What amount does Add invoice add?',
  options: [
    { id: '25', label: '25.00' },
    { id: 'ask', label: 'Ask the user each time' },
  ],
  recommendation: '25.00, as the sales notes describe.',
  impact: 'Asking would need a form and its validation.',
};

/** A run of the factory on one fixture: the stores, the checks, the recorder and the gate. */
async function factory(name: string, root: string) {
  const f = await factoryFixture(name);
  const registry = roleRegistry(f.db, f.ws, { clock: f.clock });
  await installRoleDefaults(registry, ['engineering']);
  const store = await LocalArtifactStore.open(join(root, 'artifacts'), { maxBytes: 200_000_000 });
  const artifacts = artifactRepository(f.db, store, f.ws, { clock: f.clock });
  const project = await f.project('web');
  const recorder = gateRecorder(f.db, f.ws, {
    artifacts,
    executor: EXECUTORS.factory,
    clock: f.clock,
  });
  const finalGate = finalEvidenceGate(f.db, f.ws, { artifacts });
  return { f, registry, artifacts, project, recorder, finalGate };
}

describe('P07-GATE', () => {
  test.skipIf(!browserReady)(
    'web app: one PO question, review defect, QA bug, design finding, docs update, final manifest at the exact SHA',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'owf-p07-gate-'));
      roots.push(root);
      const { f, registry, artifacts, project, recorder, finalGate } = await factory(
        'p07-gate',
        root
      );
      const roles = {
        po: await registry.resolve('po'),
        reviewer: await registry.resolve('pr_reviewer'),
      };

      // 1. The PO asks one question nobody has answered; the task cannot start until a human does.
      const taskId = await f.task(project.id, { status: 'REFINING' });
      const refinement = poRefinement(f.db, f.ws, { clock: f.clock });
      const inbox = decisionInbox(f.db, f.ws, { clock: f.clock });
      const round = async () => {
        const { stored } = await buildContextSnapshot(
          f.db,
          {
            workspaceId: f.ws,
            projectId: project.id,
            taskId,
            role: roles.po,
            policy: { version: 'policy-1', rules: ['Never invent an answer.'] },
            tokenBudget: 4000,
          },
          { clock: f.clock }
        );
        f.advance(1000);
        return (
          await refinement.start(taskId, { role: roles.po, contextSnapshotId: stored.snapshot.id })
        ).runId;
      };
      const asked = await refinement.apply(
        await round(),
        { schemaVersion: 1, outcome: 'questions', questions: [AMOUNT], evidence: [] },
        { requestedBy: 'po-1' }
      );
      if (asked.outcome !== 'questions') throw new Error('expected a question');
      expect(asked.asked).toHaveLength(1);
      expect(asked.reused).toEqual([]);
      expect((await f.taskRow(taskId))?.status).not.toBe('READY');
      const version = async () =>
        Number(
          (
            await f.db.query<{ version: number }>(
              'SELECT version FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
              [f.ws, taskId]
            )
          ).rows[0]?.version
        );
      const claims = claimService(f.db, f.ws, { clock: f.clock });
      const claimRequest = {
        taskId,
        owner: 'developer',
        leaseMs: 600_000,
        workflowVersion: 'engineering@1',
        contextSnapshotId: newId(),
      };
      await expect(
        claims.claim({ ...claimRequest, expectedVersion: await version() })
      ).rejects.toHaveProperty('code');
      expect(await refinement.resumeAnswered()).toEqual([]);
      await inbox.answer(asked.asked[0]?.groupId as string, {
        answer: '25',
        expectedRevision: 1,
        principal: OWNER,
      });
      expect(await refinement.resumeAnswered()).toEqual([taskId]);
      await transitionTask(f.db, f.ws, {
        taskId,
        expectedVersion: await version(),
        to: 'REFINING',
      });
      const ready = await refinement.apply(
        await round(),
        { schemaVersion: 1, outcome: 'ready', spec: SPEC, evidence: [] },
        { requestedBy: 'po-1' }
      );
      expect(ready.outcome).toBe('ready');
      expect((await f.taskRow(taskId))?.status).toBe('READY');
      const claim = await claims.claim({
        ...claimRequest,
        expectedVersion: await version(),
      });
      const ids = { projectId: project.id, taskId, runId: claim.runId };

      // The repository, the checks and the policies the project approved.
      const { repo, base, commit, git } = repoOf(root, 'gate-web');
      link(join(repo, 'node_modules'));
      const scratchRoot = join(root, 'scratch');
      mkdirSync(scratchRoot);
      const changeId = newId();
      const buildPolicy = buildPolicySchema.parse({
        id: 'web-build',
        version: 1,
        steps: [
          {
            name: 'build',
            gate: 'G2',
            argv: ['node', '--check', 'server.mjs'],
            timeoutMs: 30_000,
            required: true,
          },
        ],
        env: {},
      });
      const qaPolicy = buildPolicySchema.parse({
        id: 'web-qa',
        version: 1,
        steps: [
          {
            name: 'e2e',
            gate: 'G4',
            argv: ['node', 'node_modules/@playwright/test/cli.js', 'test'],
            timeoutMs: 150_000,
            required: true,
            reports: ['qa-report/report.json'],
          },
        ],
        env: {},
      });
      const visualPolicy = visualPolicySchema.parse({
        id: 'invoices-ui',
        version: 1,
        serve: { argv: ['node', 'server.mjs'], readyPath: '/', timeoutMs: 15_000 },
        pages: [{ name: 'invoices', path: '/' }],
      });
      const docsPolicy = {
        id: 'web-docs',
        version: 1,
        docs: ['docs'],
        areas: [{ name: 'invoices page', sources: ['index.html'], docs: ['docs/guide.md'] }],
      };
      const finalPolicy = finalEvidencePolicySchema.parse({
        id: 'web-final',
        version: 1,
        trustedExecutors: TRUSTED,
        required: ['G2:build', 'G3:review', 'G4:e2e', 'G5:visual', 'G6:docs'].map(gateId => ({
          gateId,
        })),
      });
      const guidance = designGuidanceSchema.parse({
        schemaVersion: 1,
        kind: 'design-guidance',
        projectId: project.id,
        version: 1,
        brief: { specId: newId(), specHash: 'a'.repeat(64) },
        tokens: {
          color: { text: '#1a1a1a', surface: '#ffffff', accent: '#0b57d0', muted: '#6b6b6b' },
          space: { md: 16 },
          radius: { control: 8 },
          font: { body: { family: 'Inter', sizePx: 16, weight: 400, lineHeight: 1.5 } },
        },
        rules: [
          {
            id: 'text-contrast',
            area: 'accessibility',
            text: 'Text meets 4.5:1.',
            check: { kind: 'min-contrast', ratio: 4.5, foreground: 'text', background: 'surface' },
          },
          {
            id: 'targets',
            area: 'accessibility',
            text: '44px targets.',
            check: { kind: 'min-target', px: 44 },
          },
          {
            id: 'widths',
            area: 'responsive',
            text: 'Holds at 360 and 1280px.',
            check: { kind: 'breakpoints', widths: [360, 1280] },
          },
        ],
        examples: [],
      });
      const specBody = {
        schemaVersion: 1 as const,
        kind: 'spec' as const,
        id: newId(),
        taskId,
        version: 1,
        goal: SPEC.goal,
        acceptance: SPEC.acceptanceCriteria,
        inScope: ['index.html', 'docs/guide.md'],
        outOfScope: [],
        risk: 'medium' as const,
        testImpact: SPEC.testImpact,
        decisionRefs: [],
        approvedBy: 'user:owner',
        approvedAt: '2026-12-31T10:00:00.000Z',
      };
      const spec = { ...specBody, contentHash: specContentHash(specBody) };

      const build = async (head: string) => {
        f.advance(1000);
        const r = await buildRunner(f.db, f.ws, {
          artifacts,
          executor: EXECUTORS.build,
          clock: f.clock,
        }).run({
          ...ids,
          worktree: repo,
          commit: head,
          policy: buildPolicy,
          approvedPolicyHash: buildPolicyHash(buildPolicy),
        });
        return r.status;
      };
      const reviewed: { head: string; decision: string }[] = [];
      // The scripted reviewer reads the page through its read-only tools and returns any HTML
      // taken from the URL as a grounded blocker; it does not run the page, so it misses the total.
      const agent = (): ReviewAgent => ({
        runId: newId(),
        sessionId: `sess-review-${reviewed.length + 1}`,
        async review(packet, tools) {
          const page = (await tools.call('fs.read', { path: 'index.html' })) as string;
          const lines = page.split(/\r?\n/);
          const at = lines.findIndex(l => l.includes('.innerHTML ='));
          const decision = at < 0 ? 'approve' : 'return';
          reviewed.push({ head: packet.change.headSha, decision });
          if (at < 0) return { findings: [], decision, summary: 'the change matches the spec' };
          return {
            findings: [
              {
                severity: 'blocker',
                file: 'index.html',
                line: at + 1,
                evidence: lines[at].trim(),
                requirement: 'text from the address is shown as text, never run as HTML',
                rationale: 'innerHTML from location.hash runs any markup a link carries',
                suggestion: 'set textContent instead',
                verification: 'open /#<img src=x onerror=alert(1)> and see the text',
                uncertain: false,
              },
            ],
            decision,
            summary: 'unsafe HTML from the address',
          };
        },
      });
      const review = async (head: string, by: ReviewAgent = agent()) => {
        const tree = await reviewSnapshot({
          repoPath: repo,
          root: join(root, 'factory'),
          headSha: head,
          baseSha: base,
        });
        snapshots.push(tree);
        const change = {
          schemaVersion: 1,
          kind: 'change',
          id: changeId,
          taskId,
          runId: claim.runId,
          repo: 'acme/web',
          branch: 'owf/task/run',
          baseSha: base,
          headSha: head,
          specId: spec.id,
          specHash: spec.contentHash,
          files: git('diff', '--name-only', base, head)
            .split('\n')
            .map(path => ({ path, status: 'modified' })),
          createdAt: '2026-12-31T11:00:00.000Z',
        };
        const result = await runIndependentReview({
          change,
          spec,
          reviewer: roles.reviewer,
          author: { roleId: 'developer', runId: claim.runId, sessionId: 'sess-dev' },
          agent: by,
          tree,
        });
        f.advance(1000);
        await recorder.record({
          ...ids,
          gate: 'G3',
          check: 'review',
          status: result.gate.status,
          commit: head,
          policyVersion: `pr_reviewer@${roles.reviewer.role.version}`,
          commandRef: 'factory://review/independent',
          result: {
            verdict: result.verdict,
            findings: result.findings,
            packetHash: result.packetHash,
          },
        });
        return result;
      };
      const qa = async (head: string) => {
        f.advance(1000);
        const r = await qaWebRunner(f.db, f.ws, {
          artifacts,
          executor: EXECUTORS.qa,
          clock: f.clock,
        }).run({
          ...ids,
          worktree: repo,
          commit: head,
          policy: qaPolicy,
          approvedPolicyHash: buildPolicyHash(qaPolicy),
          report: 'qa-report/report.json',
          scratchRoot,
        });
        return {
          result: r,
          defects: webDefects(r, { changeId, commit: head, executor: EXECUTORS.qa }),
        };
      };
      const design = async (head: string) => {
        f.advance(1000);
        return visualReviewer(f.db, f.ws, {
          artifacts,
          executor: EXECUTORS.design,
          clock: f.clock,
        }).run({
          ...ids,
          changeId,
          worktree: repo,
          commit: head,
          policy: visualPolicy,
          approvedPolicyHash: visualPolicyHash(visualPolicy),
          guidance,
          designRef: 'design@1',
          scratchRoot,
          reviewer: { runId: newId(), sessionId: 'sess-design' },
          author: { runId: claim.runId, sessionId: 'sess-dev' },
        });
      };
      const docs = async (head: string) => {
        const result = await checkDocs({
          worktree: repo,
          commit: head,
          baseSha: base,
          policy: docsPolicy,
        });
        f.advance(1000);
        await recorder.record({
          ...ids,
          gate: 'G6',
          check: 'docs',
          status: result.status,
          commit: head,
          policyVersion: `${docsPolicy.id}@${docsPolicy.version}`,
          commandRef: 'factory://docs/check',
          result,
        });
        return result;
      };
      const final = (head: string) =>
        finalGate.evaluate({
          ...ids,
          headSha: head,
          policy: finalPolicy,
          approvedPolicyHash: finalEvidencePolicyHash(finalPolicy),
          knownGaps: ['QA and visual runs are not network-isolated (P07-02b)'],
        });

      // 2. The developer builds h1. The independent reviewer finds the unsafe HTML.
      const h1 = commit('show the open total', { 'index.html': ADD_TOTAL });
      let loop = startRepair({ taskId, headSha: h1 });
      expect(await build(h1)).toBe('PASS');
      loop = recordGate(loop, 'G2', h1, 'PASS');
      // A blocker that does not quote the line it cites is refused, and records nothing.
      const misquoting: ReviewAgent = {
        runId: newId(),
        sessionId: 'sess-review-misquote',
        async review() {
          return {
            findings: [
              {
                severity: 'blocker',
                file: 'index.html',
                line: 1,
                evidence: 'eval(location.hash)',
                requirement: 'no code from the address',
                rationale: 'it runs code from a link',
                suggestion: 'remove it',
                verification: 'read the line',
                uncertain: false,
              },
            ],
            decision: 'return',
            summary: 'unsafe code',
          };
        },
      };
      await expect(review(h1, misquoting)).rejects.toMatchObject({ code: 'validation_failed' });
      const r1 = await review(h1);
      expect(r1.gate.status).toBe('FAIL');
      expect(r1.findings).toHaveLength(1);
      expect(r1.findings[0]).toMatchObject({ severity: 'blocker', file: 'index.html' });
      let step = recordOutcome(loop, reviewOutcome(r1));
      expect(step.action).toMatchObject({
        kind: 'route',
        to: 'developer',
        stage: 'review',
        attempt: 1,
      });
      expect(taskStatusAfter(step.action)).toBe('CHANGES_REQUIRED');

      // 3. The fix, h2: the review passes; QA in Chromium finds the total wrong.
      const h2 = commit('show the note as text', {
        'index.html': p =>
          p.replace('.innerHTML = decodeURIComponent', '.textContent = decodeURIComponent'),
      });
      loop = recordCommit(step.state, h2).state;
      expect(await build(h2)).toBe('PASS');
      loop = recordGate(loop, 'G2', h2, 'PASS');
      const r2 = await review(h2);
      expect(r2.gate.status).toBe('PASS');
      loop = recordOutcome(loop, reviewOutcome(r2)).state;
      const q2 = await qa(h2);
      expect(q2.result.status).toBe('FAIL');
      expect(q2.defects.map(d => d.title)).toEqual([
        'web: invoices.pw.mjs › adding an invoice raises the open total',
      ]);
      expect(q2.defects[0].actual).toContain('60.00');
      step = recordOutcome(
        loop,
        defectOutcome({ stage: 'qa', headSha: h2, defects: q2.defects, status: q2.result.status })
      );
      expect(step.action).toMatchObject({
        kind: 'route',
        to: 'developer',
        stage: 'qa',
        attempt: 1,
      });
      // Not ready: the evidence of h2 has a failed required test and no design or docs result.
      const blocked2 = await final(h2);
      expect(blocked2.status).toBe('FAIL');
      expect(blocked2.problems.map(p => [p.kind, p.gateId])).toEqual([
        ['failed', 'G4:e2e'],
        ['missing', 'G5:visual'],
        ['missing', 'G6:docs'],
      ]);
      await expect(finalGate.require({ ...ids, headSha: h2 })).rejects.toMatchObject({
        code: 'gate_failed',
      });

      // 4. The fix, h3: a fresh review, then QA again, both pass; the designer finds the total too pale.
      const h3 = commit('add amounts as numbers', {
        'index.html': p =>
          p.replace(
            'total = total + button.dataset.amount;',
            'total = total + Number(button.dataset.amount);'
          ),
      });
      loop = recordCommit(step.state, h3).state;
      expect(await build(h3)).toBe('PASS');
      loop = recordGate(loop, 'G2', h3, 'PASS');
      loop = recordOutcome(loop, reviewOutcome(await review(h3))).state;
      const q3 = await qa(h3);
      expect(q3.result.status).toBe('PASS');
      step = recordOutcome(
        loop,
        defectOutcome({ stage: 'qa', headSha: h3, defects: q3.defects, status: q3.result.status })
      );
      expect(step.action).toEqual({ kind: 'advance', stage: 'qa', gate: 'G4', headSha: h3 });
      expect(step.state.problems[q2.defects[0].fingerprint]).toMatchObject({ resolvedOn: h3 });
      loop = step.state;
      const d3 = await design(h3);
      expect(d3.status).toBe('FAIL');
      expect(
        d3.defects.some(d => d.title.startsWith('contrast on invoices') && d.severity === 'major')
      ).toBe(true);
      step = recordOutcome(
        loop,
        defectOutcome({ stage: 'design', headSha: h3, defects: d3.defects, status: d3.status })
      );
      expect(step.action).toMatchObject({ kind: 'route', to: 'developer', stage: 'design' });

      // 5. The fix, h4: review, QA and design pass. The docs were not updated: G6 fails.
      const h4 = commit('total in the text colour', {
        'index.html': p => p.replace('.total { color: #a3a3a3; }', '.total { color: #1a1a1a; }'),
      });
      loop = recordCommit(step.state, h4).state;
      expect(await build(h4)).toBe('PASS');
      loop = recordGate(loop, 'G2', h4, 'PASS');
      loop = recordOutcome(loop, reviewOutcome(await review(h4))).state;
      const q4 = await qa(h4);
      loop = recordOutcome(
        loop,
        defectOutcome({ stage: 'qa', headSha: h4, defects: q4.defects, status: q4.result.status })
      ).state;
      const d4 = await design(h4);
      expect(d4.status).toBe('PASS');
      step = recordOutcome(
        loop,
        defectOutcome({ stage: 'design', headSha: h4, defects: d4.defects, status: d4.status })
      );
      expect(step.action).toEqual({ kind: 'advance', stage: 'design', gate: 'G5', headSha: h4 });
      loop = step.state;
      const g6at4 = await docs(h4);
      expect(g6at4.status).toBe('FAIL');
      expect(g6at4.problems).toEqual([
        {
          kind: 'not_aligned',
          area: 'invoices page',
          sources: ['index.html'],
          docs: ['docs/guide.md'],
        },
      ]);
      loop = recordGate(loop, 'G6', h4, 'FAIL');
      expect(loop.gates).toEqual({ G2: 'PASS', G3: 'PASS', G4: 'PASS', G5: 'PASS', G6: 'FAIL' });
      const blocked4 = await final(h4);
      expect(blocked4.status).toBe('FAIL');
      expect(blocked4.problems.map(p => [p.kind, p.gateId])).toEqual([['failed', 'G6:docs']]);

      // 6. The documentation role updates the guide, h5. A docs-only commit voids every gate.
      const h5 = commit('guide: adding an invoice', { 'docs/guide.md': GUIDE_UPDATE });
      const voided = recordCommit(loop, h5);
      expect(voided.invalidated).toEqual(['G2', 'G3', 'G4', 'G5', 'G6']);
      loop = voided.state;
      const stale = await final(h5);
      expect(stale.status).toBe('BLOCKED');
      expect(stale.problems.every(p => p.kind === 'stale')).toBe(true);

      // 7. Every check again on h5, then the final evidence at the exact SHA.
      expect(await build(h5)).toBe('PASS');
      loop = recordGate(loop, 'G2', h5, 'PASS');
      loop = recordOutcome(loop, reviewOutcome(await review(h5))).state;
      const q5 = await qa(h5);
      loop = recordOutcome(
        loop,
        defectOutcome({ stage: 'qa', headSha: h5, defects: q5.defects, status: q5.result.status })
      ).state;
      const d5 = await design(h5);
      loop = recordOutcome(
        loop,
        defectOutcome({ stage: 'design', headSha: h5, defects: d5.defects, status: d5.status })
      ).state;
      const g6 = await docs(h5);
      expect(g6.problems).toEqual([]);
      loop = recordGate(loop, 'G6', h5, g6.status);
      expect(loop.gates).toEqual({ G2: 'PASS', G3: 'PASS', G4: 'PASS', G5: 'PASS', G6: 'PASS' });
      expect(loop.status).not.toBe('escalated');

      const passed = await final(h5);
      expect(passed.problems).toEqual([]);
      expect(passed.status).toBe('PASS');
      const manifest = passed.manifest;
      expect(manifest?.headSha).toBe(h5);
      expect(manifest?.gates.map(g => [g.gateId, g.status, g.executor])).toEqual([
        ['G2:build', 'passed', 'owf-build@0.21.2'],
        ['G3:review', 'passed', 'owf-factory@0.21.2'],
        ['G4:e2e', 'passed', 'owf-qa-runner@0.21.2'],
        ['G5:visual', 'passed', 'owf-design-runner@0.21.2'],
        ['G6:docs', 'passed', 'owf-factory@0.21.2'],
      ]);
      const types = new Set(manifest?.gates.flatMap(g => g.artifacts.map(a => a.type)));
      for (const t of [
        'build-log',
        'gate-evidence',
        'gate-record',
        'design-review',
        'design-screenshot',
        'build-report',
      ])
        expect(types.has(t)).toBe(true);
      for (const g of manifest?.gates ?? [])
        for (const a of g.artifacts) expect((await artifacts.get(a.id))?.sha256).toBe(a.sha256);
      expect(manifest?.knownGaps).toEqual([
        'QA and visual runs are not network-isolated (P07-02b)',
      ]);
      const ok = await finalGate.require({ ...ids, headSha: h5 });
      expect(ok.manifestHash).toBe(passed.manifestHash as string);
      await expect(finalGate.require({ ...ids, headSha: h4 })).rejects.toMatchObject({
        code: 'gate_failed',
      });

      expect(reviewed).toEqual([
        { head: h1, decision: 'return' },
        { head: h2, decision: 'approve' },
        { head: h3, decision: 'approve' },
        { head: h4, decision: 'approve' },
        { head: h5, decision: 'approve' },
      ]);
    }
  );

  test('backend: the integration suite runs on a fresh database; its failure fails the final evidence', async () => {
    const root = mkdtempSync(join(tmpdir(), 'owf-p07-backend-'));
    roots.push(root);
    const { f, artifacts, project, finalGate } = await factory('p07-backend', root);
    const taskId = await f.task(project.id);
    const claim = await claimService(f.db, f.ws, { clock: f.clock }).claim({
      taskId,
      owner: 'qa',
      expectedVersion: 1,
      leaseMs: 600_000,
      workflowVersion: 'engineering@1',
      contextSnapshotId: newId(),
    });
    const ids = { projectId: project.id, taskId, runId: claim.runId };
    const { repo, commit } = repoOf(root, 'qa-api');
    const BUN = process.execPath;
    const policy = buildPolicySchema.parse({
      id: 'api-qa',
      version: 1,
      steps: [
        {
          name: 'unit',
          gate: 'G4',
          argv: [BUN, 'tests/unit.ts'],
          timeoutMs: 60_000,
          required: true,
          reports: ['qa-report/unit.xml'],
        },
        {
          name: 'api',
          gate: 'G4',
          argv: [BUN, 'tests/api.ts'],
          timeoutMs: 60_000,
          required: true,
          reports: ['qa-report/api.xml'],
        },
      ],
      env: {},
    });
    const inventory = {
      schemaVersion: 1,
      projectId: project.id,
      version: 1,
      suites: [
        { id: 'unit', kind: 'unit', step: 'unit', report: 'qa-report/unit.xml' },
        { id: 'api', kind: 'api', step: 'api', report: 'qa-report/api.xml' },
      ],
      capabilities: [
        {
          id: 'invoice-create',
          description: 'an account creates invoices of a positive amount',
          risk: 'high',
          needs: ['normal', 'error'],
          tests: [
            { suite: 'api', name: 'creates an invoice', kind: 'normal' },
            { suite: 'api', name: 'rejects a non-positive amount', kind: 'error' },
          ],
        },
      ],
    };
    const scratchRoot = join(root, 'scratch');
    mkdirSync(scratchRoot);
    const finalPolicy = finalEvidencePolicySchema.parse({
      id: 'api-final',
      version: 1,
      trustedExecutors: TRUSTED,
      required: [{ gateId: 'G4:unit' }, { gateId: 'G4:api' }],
    });
    const run = (head: string) => {
      f.advance(1000);
      return regressionRunner(f.db, f.ws, {
        artifacts,
        executor: EXECUTORS.qa,
        clock: f.clock,
      }).run({
        ...ids,
        worktree: repo,
        commit: head,
        policy,
        approvedPolicyHash: buildPolicyHash(policy),
        inventory,
        changeId: newId(),
        seed: 'db/seed.sql',
        scratchRoot,
      });
    };
    const final = (head: string) =>
      finalGate.evaluate({
        ...ids,
        headSha: head,
        policy: finalPolicy,
        approvedPolicyHash: finalEvidencePolicyHash(finalPolicy),
      });

    const h1 = commit('document amounts', {
      'app.ts': a =>
        a.replace(
          '/** The invoices API',
          '/** Amounts are whole cents. */\n\n/** The invoices API'
        ),
    });
    const good = await run(h1);
    expect(good.status).toBe('PASS');
    expect(good.coverage).toMatchObject({ notRun: [], uncovered: [] });
    const passed = await final(h1);
    expect(passed.status).toBe('PASS');
    expect(
      passed.manifest?.gates.flatMap(g =>
        g.artifacts.filter(a => a.type === 'build-report').map(a => a.name)
      )
    ).toEqual(['qa-report/unit.xml', 'qa-report/api.xml']);

    const h2 = commit('drop the amount check', {
      'app.ts': a => a.replace(' || cents <= 0)', ')'),
    });
    const bad = await run(h2);
    expect(bad.status).toBe('FAIL');
    expect(bad.defects.map(d => d.title)).toEqual(['api: rejects a non-positive amount']);
    const failed = await final(h2);
    expect(failed.status).toBe('FAIL');
    expect(failed.problems.map(p => [p.kind, p.gateId])).toEqual([['failed', 'G4:api']]);
    await expect(finalGate.require({ ...ids, headSha: h2 })).rejects.toMatchObject({
      code: 'gate_failed',
    });
  });

  test('a failing required test, a timeout or a missing review: no final evidence, nothing ready', async () => {
    const root = mkdtempSync(join(tmpdir(), 'owf-p07-fail-'));
    roots.push(root);
    const { f, artifacts, project, recorder, finalGate } = await factory('p07-fail', root);
    const taskId = await f.task(project.id);
    const claim = await claimService(f.db, f.ws, { clock: f.clock }).claim({
      taskId,
      owner: 'developer',
      expectedVersion: 1,
      leaseMs: 600_000,
      workflowVersion: 'engineering@1',
      contextSnapshotId: newId(),
    });
    const ids = { projectId: project.id, taskId, runId: claim.runId };
    const { repo, git } = repoOf(root, 'gate-web');
    const head = git('rev-parse', 'HEAD');
    const step = (name: string, script: string, timeoutMs = 30_000) => ({
      name,
      gate: 'G2' as const,
      argv: ['node', '-e', script],
      timeoutMs,
      required: true,
    });
    const policy = buildPolicySchema.parse({
      id: 'web-build',
      version: 1,
      steps: [
        step('build', 'process.exit(0)'),
        step('unit', 'console.error("expected 60.00, got 3525.00"); process.exit(1)'),
        step('slow', 'setTimeout(() => {}, 60_000)', 1_000),
      ],
      env: {},
    });
    f.advance(1000);
    const result = await buildRunner(f.db, f.ws, {
      artifacts,
      executor: EXECUTORS.build,
      clock: f.clock,
    }).run({
      ...ids,
      worktree: repo,
      commit: head,
      policy,
      approvedPolicyHash: buildPolicyHash(policy),
    });
    expect(result.steps.map(s => [s.step, s.evidence.status])).toEqual([
      ['build', 'PASS'],
      ['unit', 'FAIL'],
      ['slow', 'NOT_RUN'],
    ]);
    const finalPolicy = finalEvidencePolicySchema.parse({
      id: 'web-final',
      version: 1,
      trustedExecutors: TRUSTED,
      required: ['G2:build', 'G2:unit', 'G2:slow', 'G3:review'].map(gateId => ({ gateId })),
    });
    const evaluate = () =>
      finalGate.evaluate({
        ...ids,
        headSha: head,
        policy: finalPolicy,
        approvedPolicyHash: finalEvidencePolicyHash(finalPolicy),
      });
    // The failed test fails; the step after it never ran; the review is missing.
    let r = await evaluate();
    expect(r.status).toBe('FAIL');
    expect(r.problems.map(p => [p.kind, p.gateId])).toEqual([
      ['failed', 'G2:unit'],
      ['not_passed', 'G2:slow'],
      ['missing', 'G3:review'],
    ]);
    await expect(finalGate.require({ ...ids, headSha: head })).rejects.toMatchObject({
      code: 'gate_failed',
    });

    // With the test fixed, the slow step runs into its timeout: BLOCKED, never a pass.
    const fixed = buildPolicySchema.parse({
      ...policy,
      version: 2,
      steps: [policy.steps[0], step('unit', 'process.exit(0)'), policy.steps[2]],
    });
    f.advance(1000);
    const timed = await buildRunner(f.db, f.ws, {
      artifacts,
      executor: EXECUTORS.build,
      clock: f.clock,
    }).run({
      ...ids,
      worktree: repo,
      commit: head,
      policy: fixed,
      approvedPolicyHash: buildPolicyHash(fixed),
    });
    expect(timed.status).toBe('BLOCKED');
    expect(timed.steps[2].evidence).toMatchObject({ status: 'BLOCKED' });
    expect(timed.steps[2].evidence.signal).toBeDefined();
    r = await evaluate();
    expect(r.status).toBe('BLOCKED');
    expect(r.problems.map(p => [p.kind, p.gateId])).toEqual([
      ['not_passed', 'G2:slow'],
      ['missing', 'G3:review'],
    ]);

    // A review written by the developer's own agent is not a trusted review.
    f.advance(1000);
    await gateRecorder(f.db, f.ws, {
      artifacts,
      executor: { name: 'developer-agent', version: '1.0.0' },
      clock: f.clock,
    }).record({
      ...ids,
      gate: 'G3',
      check: 'review',
      status: 'PASS',
      commit: head,
      policyVersion: 'self-review@1',
      commandRef: 'agent://developer/self-review',
      result: {},
    });
    r = await evaluate();
    expect(r.status).toBe('FAIL');
    expect(r.problems.map(p => [p.kind, p.gateId])).toEqual([
      ['not_passed', 'G2:slow'],
      ['untrusted_executor', 'G3:review'],
    ]);

    // A trusted review recorded, the timeout still stands: still nothing ready.
    f.advance(1000);
    await recorder.record({
      ...ids,
      gate: 'G3',
      check: 'review',
      status: 'PASS',
      commit: head,
      policyVersion: 'pr_reviewer@1',
      commandRef: 'factory://review/independent',
      result: {},
    });
    r = await evaluate();
    expect(r.problems.map(p => [p.kind, p.gateId])).toEqual([['not_passed', 'G2:slow']]);
    await expect(finalGate.require({ ...ids, headSha: head })).rejects.toMatchObject({
      code: 'gate_failed',
    });
    expect((await artifacts.listByRun(claim.runId)).some(a => a.type === 'final-manifest')).toBe(
      false
    );
  });
});
