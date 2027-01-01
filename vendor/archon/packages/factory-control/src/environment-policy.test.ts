import { describe, expect, test } from 'bun:test';
import {
  checkDeploymentInput,
  deploymentNeedsApproval,
  isTransitionAllowed,
  newId,
} from '@archon/factory-contracts';

import { deploymentRoute, parseEnvironmentPolicy } from './environment-policy';
import { failsWith } from './test-utils';

const staging = { name: 'staging', kind: 'staging', provider: 'local-staging' };
const production = { name: 'production', kind: 'production', provider: 'acme-deploy' };
const deploying = {
  id: 'web-env',
  version: 3,
  mode: 'deploy',
  approvers: ['owner'],
  environments: [staging, production],
};
const noDeploy = { id: 'lib-env', version: 1, mode: 'no_deploy' };

describe('environment policy', () => {
  test('a policy says deploy with environments, or no-deploy with none; there is no default', () => {
    expect(parseEnvironmentPolicy(noDeploy) as unknown).toEqual({
      ...noDeploy,
      environments: [],
      approvers: [],
    });
    expect(parseEnvironmentPolicy(deploying).environments[0] as unknown).toEqual({
      ...staging,
      rollback: true,
    });
    const refused = [
      { id: 'x', version: 1, environments: [staging] },
      { id: 'x', version: 1, mode: 'no_deploy', environments: [staging] },
      { id: 'x', version: 1, mode: 'deploy', environments: [] },
      {
        id: 'x',
        version: 1,
        mode: 'deploy',
        environments: [staging, { ...staging, kind: 'production' }],
      },
      { id: 'x', version: 1, mode: 'deploy', environments: [{ ...staging, kind: 'preview' }] },
      { id: 'x', version: 1, mode: 'deploy', environments: [{ ...staging, name: 'Staging' }] },
      { id: 'x', version: 1, mode: 'deploy', environments: [{ ...staging, token: 'x' }] },
      { id: 'x', version: 0, mode: 'no_deploy' },
      // Production always needs approval, and someone who may give it.
      {
        id: 'x',
        version: 1,
        mode: 'deploy',
        approvers: ['o'],
        environments: [{ ...production, approval: 'none' }],
      },
      { id: 'x', version: 1, mode: 'deploy', environments: [production] },
      { id: 'x', version: 1, mode: 'deploy', environments: [{ ...staging, approval: 'required' }] },
      // A credential is a secret reference, never a value.
      {
        id: 'x',
        version: 1,
        mode: 'deploy',
        environments: [{ ...staging, credential: 'ghp_abcdefghijklmnopqrstuvwxyz' }],
      },
    ];
    for (const policy of refused)
      expect(() => parseEnvironmentPolicy(policy)).toThrow('invalid environment policy');
    const issues = (policy: unknown) => {
      try {
        parseEnvironmentPolicy(policy);
        return '';
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(issues(refused[8])).toContain('production always requires approval');
    expect(issues(refused[9])).toContain('nobody may approve');
    expect(issues(refused[10])).toContain('nobody may approve');
    // A staging environment may need approval too; credentials are references.
    const strict = parseEnvironmentPolicy({
      id: 'x',
      version: 1,
      mode: 'deploy',
      approvers: ['owner'],
      environments: [
        { ...staging, approval: 'required', credential: 'env:OWF_STAGING_TOKEN' },
        { ...production, approval: 'required', credential: 'secret://vault/deploy/web' },
      ],
    });
    expect(strict.environments.map(e => deploymentNeedsApproval(e))).toEqual([true, true]);
    expect(
      deploymentNeedsApproval(parseEnvironmentPolicy(deploying).environments[0] as never)
    ).toBe(false);
    expect(
      deploymentNeedsApproval(parseEnvironmentPolicy(deploying).environments[1] as never)
    ).toBe(true);
  });

  test('a no-deploy project: merged is done, and no environment can be asked for', async () => {
    const route = deploymentRoute(noDeploy);
    expect(route).toEqual({
      route: 'no_deploy',
      next: 'DONE',
      policy: { id: 'lib-env', version: 1 },
    });
    expect(isTransitionAllowed('MERGED', route.next)).toBe(true);
    for (const env of ['staging', 'production'])
      await failsWith(
        Promise.resolve().then(() => deploymentRoute(noDeploy, env)),
        'policy_denied'
      );
  });

  test('a deploying project: merged waits for one of its own environments', async () => {
    const route = deploymentRoute(deploying, 'staging');
    expect(route).toMatchObject({
      route: 'deploy',
      next: 'DEPLOY_PENDING',
      environment: { name: 'staging', kind: 'staging', provider: 'local-staging' },
      policy: { id: 'web-env', version: 3 },
    });
    expect(isTransitionAllowed('MERGED', route.next)).toBe(true);
    expect(deploymentRoute(deploying, 'production')).toMatchObject({
      environment: { kind: 'production', provider: 'acme-deploy' },
    });
    await failsWith(
      Promise.resolve().then(() => deploymentRoute(deploying, 'qa')),
      'policy_denied'
    );
    // Two environments: the task must say which; one environment is the default.
    await failsWith(
      Promise.resolve().then(() => deploymentRoute(deploying)),
      'validation_failed'
    );
    const single = { ...deploying, environments: [staging] };
    expect(deploymentRoute(single)).toMatchObject({
      route: 'deploy',
      environment: { name: 'staging' },
    });
    await failsWith(
      Promise.resolve().then(() => deploymentRoute({ ...deploying, mode: 'later' })),
      'validation_failed'
    );
  });

  test('deployment input names an exact commit and digest', () => {
    const ok = {
      taskId: newId(),
      environment: 'staging',
      targetCommit: 'c'.repeat(40),
      artifactDigest: `sha256:${'d'.repeat(64)}`,
    };
    expect(checkDeploymentInput(ok)).toEqual(ok);
    for (const bad of [
      { ...ok, targetCommit: 'main' },
      { ...ok, targetCommit: 'C'.repeat(40) },
      { ...ok, artifactDigest: 'latest' },
      { ...ok, artifactDigest: `sha256:${'d'.repeat(63)}` },
      { ...ok, environment: '../prod' },
      { ...ok, taskId: 'T-1' },
      { ...ok, extra: 1 },
    ])
      expect(() => checkDeploymentInput(bad)).toThrow('invalid deployment input');
  });
});
