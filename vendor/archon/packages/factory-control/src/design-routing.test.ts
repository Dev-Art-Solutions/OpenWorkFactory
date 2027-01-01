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
import { designGuidanceSchema, newId } from '@archon/factory-contracts';
import {
  qaPreflight,
  visualPolicyHash,
  visualPolicySchema,
  visualReviewer,
} from '@archon/factory-adapters';
import { LocalArtifactStore, artifactRepository, claimService } from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  assertIndependentRole,
  defectOutcome,
  installRoleDefaults,
  recordCommit,
  recordOutcome,
  roleRegistry,
  startRepair,
  taskStatusAfter,
} from './index';
import { cleanupFixtures, factoryFixture } from './test-utils';

setDefaultTimeout(180_000);

const ADAPTERS = resolve(import.meta.dir, '..', '..', 'factory-adapters');
const FIXTURE = join(ADAPTERS, 'src', 'test', 'fixtures', 'design-ui');
const RUNNER = realpathSync(join(ADAPTERS, 'node_modules', '@playwright', 'test'));
const roots: string[] = [];
const links: string[] = [];
function link(modules: string) {
  const at = join(modules, '@playwright', 'test');
  mkdirSync(join(modules, '@playwright'), { recursive: true });
  symlinkSync(RUNNER, at, 'junction');
  links.push(at);
}
afterEach(async () => {
  for (const at of links.splice(0)) if (existsSync(at)) unlinkSync(at);
  for (const root of roots.splice(0)) await removeTempTree(root);
  await cleanupFixtures();
});

const probeRoot = mkdtempSync(join(tmpdir(), 'owf-design-probe-'));
link(join(probeRoot, 'node_modules'));
const probe = await qaPreflight({ worktree: probeRoot, scratchRoot: `${probeRoot}-scratch` });
for (const at of links.splice(0)) unlinkSync(at);
await removeTempTree(probeRoot);
await removeTempTree(`${probeRoot}-scratch`);
const browserReady = probe.status === 'PASS';
if (!browserReady && process.env.OWF_QA_BROWSER === 'required')
  throw new Error('OWF_QA_BROWSER=required but no browser build is installed');

describe('design defects go to the correction loop', () => {
  test('the designer, not the developer, reviews; its role declares independence', async () => {
    const f = await factoryFixture('design-roles');
    const registry = roleRegistry(f.db, f.ws, { clock: f.clock });
    await installRoleDefaults(registry);
    assertIndependentRole(await registry.resolve('designer'), 'developer');
    const developer = await registry.resolve('developer');
    expect(() => assertIndependentRole(developer, 'developer')).toThrow(
      expect.objectContaining({ code: 'policy_denied' })
    );
    const documentation = await registry.resolve('documentation');
    expect(() => assertIndependentRole(documentation, 'developer')).toThrow(
      expect.objectContaining({ code: 'policy_denied' })
    );
  });

  test.skipIf(!browserReady)(
    'an inconsistent UI is routed back to the developer, and the fix voids the old head',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'owf-design-routing-'));
      roots.push(root);
      const repo = join(root, 'repo');
      cpSync(FIXTURE, repo, { recursive: true });
      writeFileSync(join(repo, '.gitignore'), readFileSync(join(repo, 'gitignore.txt')));
      link(join(repo, 'node_modules'));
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
      git('commit', '-q', '-m', 'ui');
      const page = join(repo, 'index.html');
      const good = readFileSync(page, 'utf8');
      writeFileSync(page, good.replace('.meta { color: #6b6b6b; }', '.meta { color: #a3a3a3; }'));
      git('commit', '-q', '-am', 'lighter meta text');
      const h1 = git('rev-parse', 'HEAD');

      const f = await factoryFixture('design-routing');
      const project = await f.project('ui');
      const taskId = await f.task(project.id);
      const claim = await claimService(f.db, f.ws, { clock: f.clock }).claim({
        taskId,
        owner: 'designer',
        expectedVersion: 1,
        leaseMs: 600_000,
        workflowVersion: 'engineering@1',
        contextSnapshotId: newId(),
      });
      const store = await LocalArtifactStore.open(join(root, 'artifacts'), {
        maxBytes: 50_000_000,
      });
      const reviewer = visualReviewer(f.db, f.ws, {
        artifacts: artifactRepository(f.db, store, f.ws),
        executor: { name: 'owf-design-runner', version: '0.21.2' },
      });
      const policy = visualPolicySchema.parse({
        id: 'invoices-ui',
        version: 1,
        serve: { argv: ['node', 'server.mjs'], readyPath: '/', timeoutMs: 15_000 },
        pages: [{ name: 'invoices', path: '/' }],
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
      const scratchRoot = join(root, 'scratch');
      mkdirSync(scratchRoot);
      const review = (commit: string) =>
        reviewer.run({
          projectId: project.id,
          taskId,
          runId: claim.runId,
          changeId: newId(),
          worktree: repo,
          commit,
          policy,
          approvedPolicyHash: visualPolicyHash(policy),
          guidance,
          designRef: 'design@1',
          scratchRoot,
          reviewer: { runId: newId(), sessionId: 'sess-design' },
          author: { runId: claim.runId, sessionId: 'sess-dev' },
        });

      // The code review passed h1; the design review finds the low-contrast text.
      let loop = startRepair({ taskId, headSha: h1 });
      loop = recordOutcome(loop, {
        stage: 'review',
        gate: 'G3',
        headSha: h1,
        status: 'PASS',
        items: [],
      }).state;
      const first = await review(h1);
      expect(first.status).toBe('FAIL');
      const routed = recordOutcome(
        loop,
        defectOutcome({
          stage: 'design',
          headSha: h1,
          defects: first.defects,
          status: first.status,
        })
      );
      expect(routed.action).toMatchObject({ kind: 'route', to: 'developer', stage: 'design' });
      if (routed.action.kind !== 'route') throw new Error('expected a route');
      expect(routed.action.items[0]).toMatchObject({ severity: 'major', blocking: true });
      expect(taskStatusAfter(routed.action)).toBe('CHANGES_REQUIRED');

      // The developer restores the colour; the design gate of h1 is void.
      writeFileSync(page, good);
      git('commit', '-q', '-am', 'restore meta colour');
      const h2 = git('rev-parse', 'HEAD');
      const commit = recordCommit(routed.state, h2);
      expect(commit.invalidated).toEqual(['G3', 'G5']);
      loop = recordOutcome(commit.state, {
        stage: 'review',
        gate: 'G3',
        headSha: h2,
        status: 'PASS',
        items: [],
      }).state;
      const second = await review(h2);
      expect(second.status).toBe('PASS');
      const done = recordOutcome(
        loop,
        defectOutcome({
          stage: 'design',
          headSha: h2,
          defects: second.defects,
          status: second.status,
        })
      );
      expect(done.action).toEqual({ kind: 'advance', stage: 'design', gate: 'G5', headSha: h2 });
      const fixed = first.defects.find(d => d.title === 'contrast on invoices: body > p');
      expect(done.state.problems[fixed?.fingerprint as string]).toMatchObject({ resolvedOn: h2 });
    }
  );
});
