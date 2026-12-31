import { afterEach, describe, expect, test } from 'bun:test';
import type { RoleDefinition } from '@archon/factory-contracts';
import {
  DEFAULT_POLICIES,
  DEFAULT_SKILLS,
  ENGINEERING_ROLES,
  GENERIC_ROLES,
  assertOperationAllowed,
  assertToolAllowed,
  installRoleDefaults,
  roleRegistry,
} from './index';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

afterEach(cleanupFixtures);

async function setup() {
  const f = await factoryFixture('roles');
  const registry = roleRegistry(f.db, f.ws, { clock: f.clock });
  await installRoleDefaults(registry);
  return { ...f, registry };
}

const developer = ENGINEERING_ROLES.find(r => r.id === 'developer') as RoleDefinition;
const reviewer = ENGINEERING_ROLES.find(r => r.id === 'pr_reviewer') as RoleDefinition;

describe('role registry', () => {
  test('engineering and generic defaults install once and resolve with the baseline policy', async () => {
    const { registry } = await setup();
    const again = await installRoleDefaults(registry);
    expect(Object.values(again).every(r => !r.created)).toBe(true);
    expect(Object.keys(again)).toHaveLength(
      DEFAULT_POLICIES.length +
        DEFAULT_SKILLS.length +
        ENGINEERING_ROLES.length +
        GENERIC_ROLES.length
    );
    for (const role of [...ENGINEERING_ROLES, ...GENERIC_ROLES]) {
      const resolved = await registry.resolve(role.id);
      expect(resolved.binding.version).toBe(1);
      // No default role merges, deploys or approves on its own.
      for (const op of ['merge', 'deploy', 'approve', 'push_default_branch'] as const) {
        expect(() => assertOperationAllowed(resolved, op)).toThrow();
      }
    }
    const dev = await registry.resolve('developer');
    assertToolAllowed(dev, 'fs.write');
    const review = await registry.resolve('pr_reviewer');
    expect(review.tools).toEqual([
      'fs.read',
      'git.read',
      'knowledge.search',
      'task.read',
      'forge.pr.read',
      'forge.pr.review',
    ]);
    expect(() => assertToolAllowed(review, 'fs.write')).toThrow('may not use fs.write');
    // QA runs tests but the verifier policy takes away editing.
    const qa = await registry.resolve('qa');
    expect(qa.tools).toContain('test.run');
    expect(qa.tools).not.toContain('git.commit');
  });

  test('invalid roles are refused with the reason', async () => {
    const { registry } = await setup();
    const bad = (change: Record<string, unknown>) =>
      failsWith(
        registry.publishRole({ ...developer, version: 9, ...change } as RoleDefinition),
        'validation_failed'
      );
    // A tool OWF does not know cannot be enabled.
    await bad({ allowedTools: [...developer.allowedTools, 'shell.sudo'] });
    await bad({ deniedTools: ['fs.write'] }); // allowed and denied at once
    await bad({ readOnly: true }); // a read-only role with write and exec tools
    await bad({ independencePolicy: { distinctFrom: ['developer'] } });
    await bad({ id: 'Developer!' });
    await bad({ maxInstances: 0 });
    await bad({ allowEverything: true }); // unknown fields are not ignored
    // A retrieval budget is bounded: no zero queries, no unbounded candidates, no unknown keys.
    await bad({ retrieval: { maxQueries: 0, maxCandidates: 10, focus: [] } });
    await bad({ retrieval: { maxQueries: 2, maxCandidates: 1000, focus: [] } });
    await bad({ retrieval: { maxQueries: 2, maxCandidates: 10, focus: [''] } });
    await bad({ retrieval: { maxQueries: 2, maxCandidates: 10, focus: [], sources: ['web'] } });
    const unknownSkill = await bad({ skills: [{ id: 'implementation', version: 7 }] });
    expect(unknownSkill.message).toContain('implementation v7, which is not published');
    // A skill needing a tool the role's policies take away.
    const denied = await bad({
      policies: [
        { id: 'owf-baseline', version: 1 },
        { id: 'owf-independent-verifier', version: 1 },
      ],
    });
    expect(denied.message).toContain('needs fs.write, git.commit');
    expect(await registry.versions('developer')).toEqual([1]);
  });

  test('a published version is immutable; a run keeps the version it was bound to', async () => {
    const { db, ws, registry } = await setup();
    const v1 = await registry.resolve('developer');
    expect((await registry.publishRole(developer)).created).toBe(false);
    await failsWith(
      registry.publishRole({
        ...developer,
        allowedTools: [...developer.allowedTools, 'web.fetch'],
      }),
      'conflict'
    );
    // v2 removes shell access; the latest is v2, the bound run still has v1.
    await registry.publishRole({
      ...developer,
      version: 2,
      allowedTools: developer.allowedTools.filter(t => t !== 'shell.exec'),
    });
    expect(await registry.versions('developer')).toEqual([1, 2]);
    expect((await registry.resolve('developer')).tools).not.toContain('shell.exec');
    const bound = await registry.load(v1.binding);
    expect(bound.tools).toContain('shell.exec');
    expect(bound.binding).toEqual(v1.binding);
    // A binding with another hash is refused.
    await failsWith(registry.load({ ...v1.binding, contentHash: 'f'.repeat(64) }), 'conflict');
    // A definition edited in storage no longer resolves.
    await db.query(
      `UPDATE owf_role_definitions SET definition = REPLACE(definition, 'shell.exec', 'web.fetch')
       WHERE workspace_id = $1 AND kind = 'role' AND definition_id = 'developer' AND version = 1`,
      [ws]
    );
    await failsWith(registry.load(v1.binding), 'internal');
  });

  test('a new policy version does not change roles bound to the old one', async () => {
    const { registry } = await setup();
    const before = await registry.resolve('pr_reviewer');
    await registry.publishPolicy({
      ...DEFAULT_POLICIES[1],
      version: 2,
      deniedTools: ['fs.write', 'git.commit', 'git.push_branch', 'forge.pr.review'],
    } as (typeof DEFAULT_POLICIES)[number]);
    const after = await registry.resolve('pr_reviewer');
    expect(after.binding).toEqual(before.binding);
    expect(after.tools).toContain('forge.pr.review');
    expect(reviewer.policies).toEqual([
      { id: 'owf-baseline', version: 1 },
      { id: 'owf-independent-verifier', version: 1 },
    ]);
  });

  test('role instances respect the limit across versions; offline instances do not count', async () => {
    const { registry, advance } = await setup();
    const v1 = (await registry.resolve('po')).binding; // maxInstances 2
    const a = await registry.startInstance(v1, 'po-a');
    advance(1000); // instances list in start order
    await registry.startInstance(v1, 'po-b');
    const full = await failsWith(registry.startInstance(v1, 'po-c'), 'conflict');
    expect(full.retryable).toBe(true);
    expect(full.details).toMatchObject({ reason: 'instance_limit', limit: 2, active: 2 });
    const po = ENGINEERING_ROLES.find(r => r.id === 'po') as RoleDefinition;
    await registry.publishRole({ ...po, version: 2 });
    const v2 = (await registry.resolve('po')).binding;
    await failsWith(registry.startInstance(v2, 'po-v2'), 'conflict');
    expect((await registry.setInstanceState(a.id, 'busy', 'run-1')).currentRun).toBe('run-1');
    await registry.setInstanceState(a.id, 'offline');
    advance(1000);
    const started = await registry.startInstance(v2, 'po-v2');
    expect(started.roleVersion).toBe(2);
    expect((await registry.instances('po')).map(i => [i.label, i.state])).toEqual([
      ['po-a', 'offline'],
      ['po-b', 'idle'],
      ['po-v2', 'idle'],
    ]);
    // A binding that does not match is refused before anything starts.
    await failsWith(
      registry.startInstance({ ...v1, contentHash: '0'.repeat(64) }, 'x'),
      'conflict'
    );
  });
});
