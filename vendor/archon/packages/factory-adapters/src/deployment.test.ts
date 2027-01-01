import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type DeploymentInput,
  type DeploymentProvider,
  FactoryError,
  newId,
} from '@archon/factory-contracts';
import { removeTempTree } from '@archon/paths/test-utils';
import { type LocalStagingProvider, localStagingDeployment, noDeployProvider } from './deployment';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const C1 = 'a'.repeat(40);
const C2 = 'b'.repeat(40);

async function failsWith(promise: Promise<unknown>, code: string) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).code).toBe(code as FactoryError['code']);
    return error as FactoryError;
  }
  throw new Error(`expected ${code}, but it succeeded`);
}

/** A staging root with two built artifacts, addressed by their digests. */
function stage(opts: { autoAdvance?: boolean; environments?: string[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'owf-deploy-'));
  roots.push(root);
  const built = join(root, 'built');
  mkdirSync(built);
  const byDigest = new Map<string, string>();
  const build = (name: string, text: string) => {
    const path = join(built, name);
    writeFileSync(path, text);
    const digest = `sha256:${createHash('sha256').update(text).digest('hex')}`;
    byDigest.set(digest, path);
    return digest;
  };
  const d1 = build('app-1.tgz', 'release one');
  const d2 = build('app-2.tgz', 'release two');
  let now = new Date('2026-12-31T12:00:00.000Z');
  const make = () =>
    localStagingDeployment({
      root: join(root, 'staging'),
      environments: opts.environments ?? ['staging'],
      artifact: d => byDigest.get(d),
      autoAdvance: opts.autoAdvance,
      clock: () => {
        now = new Date(now.getTime() + 1000);
        return now;
      },
    });
  return { root, built, byDigest, d1, d2, make, provider: make() };
}

const taskId = newId();
const input = (digest: string, commit = C1, environment = 'staging'): DeploymentInput => ({
  taskId,
  environment,
  targetCommit: commit,
  artifactDigest: digest,
});

/** Drive an operation to its end through the port alone (status reads) or the test control. */
async function settle(
  provider: DeploymentProvider & Partial<LocalStagingProvider>,
  operationId: string,
  auto: boolean
) {
  const seen = [];
  if (auto) {
    for (let i = 0; i < 5; i++) {
      const s = await provider.getStatus(operationId);
      seen.push(s);
      if (s !== 'pending' && s !== 'running') break;
    }
  } else {
    seen.push(await provider.getStatus(operationId));
    provider.advance?.(operationId);
    seen.push(await provider.getStatus(operationId));
    provider.advance?.(operationId);
    seen.push(await provider.getStatus(operationId));
  }
  return seen;
}

for (const auto of [false, true]) {
  describe(`deployment provider contract: local staging (${auto ? 'self-advancing' : 'advanced by hand'})`, () => {
    test('preflight reports every check and decides nothing', async () => {
      const s = stage({ autoAdvance: auto });
      expect(await s.provider.preflight(input(s.d1))).toEqual({
        ok: true,
        checks: [
          { name: 'environment', ok: true },
          { name: 'artifact', ok: true },
          { name: 'lock', ok: true },
        ],
      });
      // An unknown environment, a missing artifact, and an artifact that is not the digest.
      const bad = await s.provider.preflight(input(`sha256:${'0'.repeat(64)}`, C1, 'qa'));
      expect(bad.ok).toBe(false);
      expect(bad.checks.filter(c => !c.ok).map(c => c.name)).toEqual(['environment', 'artifact']);
      writeFileSync(s.byDigest.get(s.d2) as string, 'tampered');
      const tampered = await s.provider.preflight(input(s.d2));
      expect(tampered.checks.find(c => c.name === 'artifact')).toMatchObject({
        ok: false,
        detail: expect.stringContaining("the artifact's digest is sha256:"),
      });
      expect(s.provider.operations()).toEqual([]);
      expect(s.provider.current('staging')).toBeUndefined();
      // Malformed input is refused before any check.
      await failsWith(
        s.provider.preflight({ ...input(s.d1), targetCommit: 'main' }),
        'validation_failed'
      );
      await failsWith(
        s.provider.preflight({ ...input(s.d1), artifactDigest: 'latest' }),
        'validation_failed'
      );
    });

    test('a deploy answers pending, is not success until it ran, then the digest is live', async () => {
      const s = stage({ autoAdvance: auto });
      const { operationId } = await s.provider.deploy(input(s.d1), 'deploy-1');
      expect(s.provider.current('staging')).toBeUndefined();
      const seen = await settle(s.provider, operationId, auto);
      expect(seen).toEqual(['pending', 'running', 'succeeded']);
      const live = s.provider.current('staging');
      expect(live).toMatchObject({ operationId, artifactDigest: s.d1, targetCommit: C1 });
      expect(readFileSync(live?.path as string, 'utf8')).toBe('release one');
      expect(await s.provider.getStatus(operationId)).toBe('succeeded');
    });

    test('retries with the same key answer the same operation; another input under it conflicts', async () => {
      const s = stage({ autoAdvance: auto });
      const one = await s.provider.deploy(input(s.d1), 'deploy-1');
      // The answer was lost: the caller retries, here through a fresh provider over the same root.
      const two = await s.make().deploy(input(s.d1), 'deploy-1');
      expect(two).toEqual(one);
      expect(s.provider.operations()).toHaveLength(1);
      await failsWith(s.provider.deploy(input(s.d2), 'deploy-1'), 'conflict');
      // A second deployment while the first is in flight is refused by the lock.
      await failsWith(s.provider.deploy(input(s.d2), 'deploy-2'), 'gate_failed');
      await settle(s.provider, one.operationId, auto);
      // A retry after it ran still answers the same operation, and starts nothing.
      expect(await s.provider.deploy(input(s.d1), 'deploy-1')).toEqual(one);
      expect(s.provider.operations()).toHaveLength(1);
      await failsWith(s.provider.deploy(input(s.d1), ''), 'validation_failed');
    });

    test('a failed preflight starts nothing', async () => {
      const s = stage({ autoAdvance: auto });
      await failsWith(
        s.provider.deploy(input(`sha256:${'0'.repeat(64)}`), 'deploy-x'),
        'gate_failed'
      );
      await failsWith(s.provider.deploy(input(s.d1, C1, 'qa'), 'deploy-y'), 'gate_failed');
      expect(s.provider.operations()).toEqual([]);
      // The key was not spent: the same key works once the input is good.
      const ok = await s.provider.deploy(input(s.d1), 'deploy-x');
      expect(s.provider.operations().map(o => o.id)).toEqual([ok.operationId]);
    });

    test('rollback returns the environment to an earlier good deployment, idempotently', async () => {
      const s = stage({ autoAdvance: auto });
      const first = await s.provider.deploy(input(s.d1, C1), 'deploy-1');
      await settle(s.provider, first.operationId, auto);
      const second = await s.provider.deploy(input(s.d2, C2), 'deploy-2');
      await settle(s.provider, second.operationId, auto);
      expect(s.provider.current('staging')?.artifactDigest).toBe(s.d2);

      const back = { ...input(s.d1, C1), rollbackRef: first.operationId };
      // Refused: what is already current, a deployment named by other input, an unknown one.
      await failsWith(
        s.provider.rollback({ ...input(s.d2, C2), rollbackRef: second.operationId }, 'rb-0'),
        'validation_failed'
      );
      await failsWith(
        s.provider.rollback({ ...back, artifactDigest: s.d2 }, 'rb-0'),
        'validation_failed'
      );
      await failsWith(
        s.provider.rollback({ ...back, rollbackRef: newId() }, 'rb-0'),
        'validation_failed'
      );
      await failsWith(s.provider.rollback({ ...back, environment: 'qa' }, 'rb-0'), 'policy_denied');

      const rb = await s.provider.rollback(back, 'rb-1');
      expect(await s.make().rollback(back, 'rb-1')).toEqual(rb);
      await failsWith(
        s.provider.rollback({ ...back, rollbackRef: second.operationId }, 'rb-1'),
        'conflict'
      );
      expect(s.provider.current('staging')?.artifactDigest).toBe(s.d2);
      await settle(s.provider, rb.operationId, auto);
      const live = s.provider.current('staging');
      expect(live).toMatchObject({ operationId: first.operationId, artifactDigest: s.d1 });
      expect(readFileSync(live?.path as string, 'utf8')).toBe('release one');
      expect(await s.provider.getStatus(second.operationId)).toBe('rolled_back');
      expect(s.provider.operations().map(o => o.kind)).toEqual(['deploy', 'deploy', 'rollback']);
      // A rollback is no rollback target, even one whose input matches.
      await failsWith(
        s.provider.rollback({ ...back, rollbackRef: rb.operationId }, 'rb-2'),
        'validation_failed'
      );
      // No rollback while another operation is still in flight on the environment.
      const third = await s.provider.deploy(input(s.d2, C2), 'deploy-3');
      await failsWith(
        s.provider.rollback({ ...input(s.d2, C2), rollbackRef: second.operationId }, 'rb-3'),
        'conflict'
      );
      expect(
        s.provider
          .operations()
          .map(o => o.id)
          .at(-1)
      ).toBe(third.operationId);
    });

    test('a rollback stays within its environment', async () => {
      const s = stage({ autoAdvance: auto, environments: ['staging', 'preview'] });
      const there = await s.provider.deploy(input(s.d1, C1, 'preview'), 'deploy-p');
      await settle(s.provider, there.operationId, auto);
      const here = await s.provider.deploy(input(s.d2, C2), 'deploy-s');
      await settle(s.provider, here.operationId, auto);
      await failsWith(
        s.provider.rollback({ ...input(s.d1, C1), rollbackRef: there.operationId }, 'rb-1'),
        'validation_failed'
      );
      expect(s.provider.current('staging')?.operationId).toBe(here.operationId);
      expect(s.provider.current('preview')?.operationId).toBe(there.operationId);
    });

    test('concurrent retries of one key start one deployment', async () => {
      const s = stage({ autoAdvance: auto });
      const answers = await Promise.all([
        s.provider.deploy(input(s.d1), 'deploy-1'),
        s.make().deploy(input(s.d1), 'deploy-1'),
      ]);
      expect(answers[1]).toEqual(answers[0]);
      expect(s.provider.operations()).toHaveLength(1);
    });

    test('a failed deployment leaves the last good one live', async () => {
      const s = stage({ autoAdvance: auto });
      const first = await s.provider.deploy(input(s.d1), 'deploy-1');
      await settle(s.provider, first.operationId, auto);
      const second = await s.provider.deploy(input(s.d2, C2), 'deploy-2');
      s.provider.advance(second.operationId, 'failed');
      expect(await s.provider.getStatus(second.operationId)).toBe('failed');
      expect(s.provider.current('staging')?.operationId).toBe(first.operationId);
      // A failed or finished operation does not move again; an unknown one is not found.
      expect(() => s.provider.advance(second.operationId)).toThrow('already failed');
      await failsWith(s.provider.getStatus(newId()), 'not_found');
      // A failed deployment is no rollback target.
      await failsWith(
        s.provider.rollback({ ...input(s.d2, C2), rollbackRef: second.operationId }, 'rb-1'),
        'validation_failed'
      );
    });
  });
}

describe('local staging provider', () => {
  test('serves staging only: a production name is refused at construction', () => {
    for (const name of ['production', 'prod', 'eu-prod', 'live', 'prod-eu']) {
      expect(() =>
        localStagingDeployment({
          root: mkdtempSync(join(tmpdir(), 'owf-deploy-prod-')),
          environments: ['staging', name],
          artifact: () => undefined,
        })
      ).toThrow('deploys to staging only');
    }
    for (const name of ['staging', 'preview', 'product-demo', 'qa']) {
      const root = mkdtempSync(join(tmpdir(), 'owf-deploy-ok-'));
      roots.push(root);
      expect(
        localStagingDeployment({ root, environments: [name], artifact: () => undefined }).type
      ).toBe('local-staging');
    }
  });

  test('steps go pending, running, succeeded in order and only once', async () => {
    const s = stage();
    const { operationId } = await s.provider.deploy(input(s.d1), 'deploy-1');
    expect(() => s.provider.advance(operationId, 'succeeded')).toThrow('has not started running');
    expect(s.provider.advance(operationId, 'running')).toBe('running');
    expect(() => s.provider.advance(operationId, 'running')).toThrow('already running');
    expect(s.provider.advance(operationId)).toBe('succeeded');
    expect(() => s.provider.advance(operationId)).toThrow('already succeeded');
    const op = s.provider.operations()[0];
    expect(op).toMatchObject({ status: 'succeeded', kind: 'deploy', idempotencyKey: 'deploy-1' });
    expect(op?.finishedAt).toBeDefined();
  });
});

describe('no-deploy provider', () => {
  test('preflight says no, and every deployment or rollback is refused', async () => {
    const p = noDeployProvider();
    const anything = input(`sha256:${'1'.repeat(64)}`);
    expect(await p.preflight(anything)).toEqual({
      ok: false,
      checks: [{ name: 'mode', ok: false, detail: 'no-deploy mode: this project does not deploy' }],
    });
    await failsWith(p.deploy(anything, 'deploy-1'), 'policy_denied');
    await failsWith(p.rollback({ ...anything, rollbackRef: 'x' }, 'rb-1'), 'policy_denied');
    await failsWith(p.getStatus('op-1'), 'not_found');
    await failsWith(p.preflight({ ...anything, targetCommit: 'HEAD' }), 'validation_failed');
  });
});
