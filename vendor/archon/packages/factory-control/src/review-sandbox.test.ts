import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FactoryError, type FactoryErrorCode } from '@archon/factory-contracts';
import { type ReviewSnapshot, reviewSnapshot } from '@archon/factory-adapters';
import type { ContainerBackendConfig } from '@archon/isolation/types';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  ROLE_SANDBOX,
  archonBackends,
  installRoleDefaults,
  resolveSandbox,
  reviewTools,
  roleRegistry,
} from './index';
import { cleanupFixtures, factoryFixture } from './test-utils';

setDefaultTimeout(30_000);

const roots: string[] = [];
const snapshots: ReviewSnapshot[] = [];
afterEach(async () => {
  for (const s of snapshots.splice(0)) s.dispose();
  for (const root of roots.splice(0)) await removeTempTree(root);
  await cleanupFixtures();
});

async function denied(promise: Promise<unknown>, code: FactoryErrorCode): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).code).toBe(code);
    return (error as FactoryError).message;
  }
  throw new Error(`expected ${code}, but it succeeded`);
}

/** A repository with one change, a snapshot of its head, and the real resolved roles. */
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-review-'));
  roots.push(root);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  writeFileSync(join(root, 'secret.txt'), 'outside\n');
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
  writeFileSync(join(repo, 'app.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'app.ts'), 'export const a = 2;\n');
  git('commit', '-q', '-am', 'head');
  const head = git('rev-parse', 'HEAD');
  const snapshot = await reviewSnapshot({
    repoPath: repo,
    root: join(root, 'factory'),
    headSha: head,
    baseSha: base,
  });
  snapshots.push(snapshot);
  const f = await factoryFixture('review-sandbox');
  const registry = roleRegistry(f.db, f.ws, { clock: f.clock });
  await installRoleDefaults(registry);
  return {
    root,
    head,
    snapshot,
    reviewer: await registry.resolve('pr_reviewer'),
    developer: await registry.resolve('developer'),
  };
}

describe('review tools over a read-only snapshot', () => {
  test('the reviewer reads the exact head and its diff', async () => {
    const { snapshot, reviewer, head } = await setup();
    const tools = reviewTools(reviewer, snapshot);
    expect(tools.headSha).toBe(head);
    expect(await tools.call('fs.read', { path: 'app.ts' })).toBe('export const a = 2;\n');
    expect(await tools.call('git.read', { path: 'files' })).toEqual(['app.ts']);
    expect(await tools.call('git.read')).toContain('+export const a = 2;');
  });

  test('the reviewer has no tool that writes or executes', async () => {
    const { snapshot, reviewer } = await setup();
    const tools = reviewTools(reviewer, snapshot);
    for (const tool of ['fs.write', 'git.commit', 'git.push_branch', 'shell.exec', 'test.run']) {
      await denied(tools.call(tool, { path: 'app.ts' }), 'policy_denied');
    }
    expect(snapshot.verify().intact).toBe(true);
  });

  test('a read tool the role does not hold is refused by the role registry', async () => {
    const { snapshot, reviewer } = await setup();
    expect(reviewer.tools).not.toContain('web.fetch');
    const message = await denied(
      reviewTools(reviewer, snapshot).call('web.fetch', { path: 'app.ts' }),
      'policy_denied'
    );
    expect(message).toContain('may not use web.fetch');
  });

  test('even a role that may write gets no write over a review snapshot', async () => {
    const { snapshot, developer } = await setup();
    expect(developer.tools).toContain('fs.write');
    const tools = reviewTools(developer, snapshot);
    const message = await denied(tools.call('fs.write', { path: 'app.ts' }), 'policy_denied');
    expect(message).toContain('offers only reads');
    await denied(tools.call('shell.exec'), 'policy_denied');
    expect(await tools.call('fs.read', { path: 'app.ts' })).toBe('export const a = 2;\n');
    expect(snapshot.verify().intact).toBe(true);
  });

  test('a path outside the snapshot is denied through the tools too', async () => {
    const { snapshot, reviewer, root } = await setup();
    const tools = reviewTools(reviewer, snapshot);
    await denied(tools.call('fs.read', { path: '../../../secret.txt' }), 'policy_denied');
    await denied(tools.call('fs.read', { path: join(root, 'secret.txt') }), 'policy_denied');
    await denied(tools.call('fs.read', {}), 'validation_failed');
  });
});

describe('sandbox policy on the isolation contract', () => {
  const runner = { image: 'archon-runner:test', memoryMb: 2048, pidsLimit: 256 };

  test('no Archon backend runs a reviewer both without network and as non-root', () => {
    for (const isRoot of [false, true]) {
      let error: unknown;
      try {
        resolveSandbox(
          ROLE_SANDBOX.pr_reviewer as NonNullable<(typeof ROLE_SANDBOX)['pr_reviewer']>,
          archonBackends({ isRoot }),
          runner
        );
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(FactoryError);
      expect((error as FactoryError).code).toBe('missing_capability');
      expect((error as FactoryError).details).toEqual({
        lacks: {
          container: ['non-root execution'],
          'in-place': isRoot ? ['egress none', 'non-root execution'] : ['egress none'],
        },
      });
    }
  });

  test('without the non-root requirement, no egress resolves to a container with network none', () => {
    const resolved = resolveSandbox(
      { egress: 'none', nonRoot: false, writes: 'none' },
      archonBackends({ isRoot: false }),
      runner
    );
    if (resolved.backend !== 'container') throw new Error('expected the container backend');
    // The resolved settings are Archon's own container contract, field for field.
    const config: ContainerBackendConfig = resolved.config;
    expect(config).toEqual({ ...runner, network: 'none' });
  });

  test('open egress as a non-root host user runs in place; as root it does not', () => {
    const open = { egress: 'open', nonRoot: true, writes: 'worktree' } as const;
    expect(resolveSandbox(open, archonBackends({ isRoot: false }), runner)).toEqual({
      backend: 'in-place',
    });
    expect(() => resolveSandbox(open, archonBackends({ isRoot: true }), runner)).toThrow(
      'non-root execution'
    );
  });

  test('every engineering role that touches code has a sandbox with no egress', () => {
    for (const role of ['pr_reviewer', 'developer', 'qa', 'designer', 'documentation']) {
      expect(ROLE_SANDBOX[role]?.egress).toBe('none');
      expect(ROLE_SANDBOX[role]?.nonRoot).toBe(true);
    }
    expect(ROLE_SANDBOX.pr_reviewer?.writes).toBe('none');
  });
});
