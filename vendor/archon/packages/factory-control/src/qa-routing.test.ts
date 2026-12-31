import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildPolicySchema, isTransitionAllowed, newId } from '@archon/factory-contracts';
import {
  type ReviewSnapshot,
  buildPolicyHash,
  regressionRunner,
  reviewSnapshot,
} from '@archon/factory-adapters';
import { LocalArtifactStore, artifactRepository, claimService } from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  type ReviewAgent,
  defectOutcome,
  installRoleDefaults,
  recordCommit,
  recordOutcome,
  reviewOutcome,
  roleRegistry,
  runIndependentReview,
  specContentHash,
  startRepair,
  taskStatusAfter,
} from './index';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

setDefaultTimeout(180_000);

const roots: string[] = [];
const snapshots: ReviewSnapshot[] = [];
afterEach(async () => {
  for (const s of snapshots.splice(0)) s.dispose();
  for (const root of roots.splice(0)) await removeTempTree(root);
  await cleanupFixtures();
});

const BUN = process.execPath;
const FIXTURE = resolve(
  import.meta.dir,
  '..',
  '..',
  'factory-adapters',
  'src',
  'test',
  'fixtures',
  'qa-api'
);

/**
 * A QA failure goes to the developer, then to a fresh independent review, then to QA again
 * (roles §6.2 step 6), with the real reviewer and the real regression runner.
 */
describe('a QA failure routes to the developer, then the reviewer, then QA', () => {
  test('end to end on real commits', async () => {
    const root = mkdtempSync(join(tmpdir(), 'owf-qa-routing-'));
    roots.push(root);
    const repo = join(root, 'repo');
    cpSync(FIXTURE, repo, { recursive: true });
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
    const base = git('rev-parse', 'HEAD');
    const app = join(repo, 'app.ts');
    const original = readFileSync(app, 'utf8');
    const documented = original.replace(
      '/** The invoices API',
      '/** Amounts are whole cents. */\n\n/** The invoices API'
    );
    // The developer's change: a documentation line, and, by mistake, no amount check.
    writeFileSync(app, documented.replace(' || cents <= 0)', ')'));
    git('commit', '-q', '-am', 'document amounts');
    const h1 = git('rev-parse', 'HEAD');

    const f = await factoryFixture('qa-routing');
    const registry = roleRegistry(f.db, f.ws, { clock: f.clock });
    await installRoleDefaults(registry);
    const reviewer = await registry.resolve('pr_reviewer');
    const project = await f.project('api');
    const taskId = await f.task(project.id);
    const claim = await claimService(f.db, f.ws, { clock: f.clock }).claim({
      taskId,
      owner: 'qa',
      expectedVersion: 1,
      leaseMs: 600_000,
      workflowVersion: 'engineering@1',
      contextSnapshotId: newId(),
    });
    const store = await LocalArtifactStore.open(join(root, 'artifacts'), { maxBytes: 50_000_000 });
    const artifacts = artifactRepository(f.db, store, f.ws);
    const qa = regressionRunner(f.db, f.ws, {
      artifacts,
      executor: { name: 'owf-qa-runner', version: '0.21.2' },
    });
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
    const changeId = newId();
    const runQa = (commit: string) =>
      qa.run({
        projectId: project.id,
        taskId,
        runId: claim.runId,
        worktree: repo,
        commit,
        policy,
        approvedPolicyHash: buildPolicyHash(policy),
        inventory,
        changeId,
        seed: 'db/seed.sql',
        scratchRoot,
      });

    const specBody = {
      schemaVersion: 1 as const,
      kind: 'spec' as const,
      id: newId(),
      taskId,
      version: 1,
      goal: 'document invoice amounts',
      acceptance: ['amounts stay positive whole cents'],
      inScope: ['app.ts'],
      outOfScope: [],
      risk: 'low' as const,
      testImpact: 'api regression',
      decisionRefs: [],
      approvedBy: 'user:owner',
      approvedAt: '2026-12-31T10:00:00.000Z',
    };
    const spec = { ...specBody, contentHash: specContentHash(specBody) };
    const author = { roleId: 'developer', runId: claim.runId, sessionId: 'sess-dev' };
    const reviewed: string[] = [];
    // A scripted reviewer that approves: the review alone does not catch the bug.
    const agent = (): ReviewAgent => ({
      runId: newId(),
      sessionId: `sess-review-${reviewed.length + 1}`,
      async review(packet) {
        reviewed.push(packet.change.headSha);
        return { findings: [], decision: 'approve', summary: 'the diff matches the spec' };
      },
    });
    const review = async (head: string) => {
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
        repo: 'acme/api',
        branch: 'owf/task/run',
        baseSha: base,
        headSha: head,
        specId: spec.id,
        specHash: spec.contentHash,
        files: [{ path: 'app.ts', status: 'modified' }],
        createdAt: '2026-12-31T11:00:00.000Z',
      };
      return runIndependentReview({ change, spec, reviewer, author, agent: agent(), tree });
    };

    // 1. Review of h1 approves, QA of h1 finds the defect and routes it to the developer.
    let loop = startRepair({ taskId, headSha: h1 });
    loop = recordOutcome(loop, reviewOutcome(await review(h1))).state;
    const qa1 = await runQa(h1);
    expect(qa1.status).toBe('FAIL');
    expect(qa1.defects.map(d => d.title)).toEqual(['api: rejects a non-positive amount']);
    const routed = recordOutcome(
      loop,
      defectOutcome({ stage: 'qa', headSha: h1, defects: qa1.defects, status: qa1.status })
    );
    expect(routed.action).toMatchObject({
      kind: 'route',
      to: 'developer',
      stage: 'qa',
      attempt: 1,
    });
    expect(taskStatusAfter(routed.action)).toBe('CHANGES_REQUIRED');
    expect(isTransitionAllowed('VERIFYING', 'CHANGES_REQUIRED')).toBe(true);

    // 2. The developer fixes it on a new commit: every gate of h1 is void.
    writeFileSync(app, documented);
    git('commit', '-q', '-am', 'check amounts again');
    const h2 = git('rev-parse', 'HEAD');
    const commit = recordCommit(routed.state, h2);
    expect(commit.invalidated).toEqual(['G3', 'G4']);
    loop = commit.state;

    // 3. QA may not go first: the new head needs a fresh independent review.
    const qa2 = await runQa(h2);
    expect(qa2.status).toBe('PASS');
    const early = await failsWith(
      Promise.resolve().then(() =>
        recordOutcome(
          loop,
          defectOutcome({ stage: 'qa', headSha: h2, defects: [], status: qa2.status })
        )
      ),
      'dependency_not_ready'
    );
    expect(early.message).toContain('waits for an independent review');

    // 4. Review of h2, then QA of h2: the change advances, and the defect is resolved.
    loop = recordOutcome(loop, reviewOutcome(await review(h2))).state;
    const done = recordOutcome(
      loop,
      defectOutcome({ stage: 'qa', headSha: h2, defects: qa2.defects, status: qa2.status })
    );
    expect(done.action).toEqual({ kind: 'advance', stage: 'qa', gate: 'G4', headSha: h2 });
    expect(done.state.gates).toEqual({ G3: 'PASS', G4: 'PASS' });
    expect(done.state.problems[qa1.defects[0].fingerprint]).toMatchObject({
      resolvedOn: h2,
      streak: 0,
    });
    expect(reviewed).toEqual([h1, h2]);
  });
});
