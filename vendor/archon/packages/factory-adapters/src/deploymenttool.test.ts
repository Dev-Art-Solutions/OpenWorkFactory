import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DeploymentInput, newId } from '@archon/factory-contracts';
import { removeTempTree } from '@archon/paths/test-utils';
import { deploymentControl } from './deployment-control';
import { DeploymentToolMcpClient, deploymentToolProvider } from './deploymenttool';
import { envSecretResolver } from './registry';
import { AT, MERGED_AT, cleanupDeployFixtures, failsWith, setup } from './test/deploy-fixture';
import {
  OPERATOR_TOKEN,
  OTHER_SITE,
  SITE,
  VIEWER_TOKEN,
  fakeDeploymentTool,
} from './test/fake-deploymenttool';
import contract from './test/fixtures/deploymenttool-mcp-contract.json';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTempTree(root);
  await cleanupDeployFixtures();
});

const C1 = '1'.repeat(40);
const C2 = '2'.repeat(40);
const TASK_A = newId();
const TASK_B = newId();
const DIGEST = `sha256:${'f'.repeat(64)}`;
const CONFIG = {
  endpoint: 'https://deploy.example.test/mcp',
  environments: { staging: { siteId: SITE }, preview: { siteId: OTHER_SITE } },
  artifact: 'built-from-commit',
};

function rig(opts: { token?: string; config?: unknown } = {}) {
  const server = fakeDeploymentTool();
  server.site.commits = [C1, C2];
  const stateDir = mkdtempSync(join(tmpdir(), 'owf-deploymenttool-'));
  roots.push(stateDir);
  const make = () =>
    deploymentToolProvider({
      config: opts.config ?? CONFIG,
      token: opts.token ?? OPERATOR_TOKEN,
      stateDir,
      fetch: server.fetch,
      clock: () => new Date(AT),
    });
  return { server, stateDir, make, provider: make() };
}

const input = (over: Partial<DeploymentInput> = {}): DeploymentInput => ({
  taskId: newId(),
  environment: 'staging',
  targetCommit: C1,
  artifactDigest: DIGEST,
  ...over,
});
const writes = (calls: { name: string }[]) => calls.filter(c => c.name === 'deploy_site').length;

describe('DeploymentTool adapter: the pinned contract', () => {
  test('the adapter calls only granted tools, with inputs their schemas accept', () => {
    const used = [
      'get_site_pipeline',
      'list_site_commits',
      'get_site_health',
      'deploy_site',
      'get_deployment',
    ];
    for (const name of used) expect(contract.roles.operator).toContain(name);
    expect(contract.roles.viewer).not.toContain('deploy_site');
    expect(contract.tools.deploy_site.inputSchema.required).toEqual(['siteId']);
    expect(
      new RegExp(contract.tools.deploy_site.inputSchema.properties.commit.pattern).test(C1)
    ).toBe(true);
    expect(contract.tools.get_deployment.inputSchema.required).toEqual(['id']);
    expect(contract.transport.observed).toMatchObject({
      status: 200,
      contentType: 'application/json',
    });
    expect(contract.source.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  test('a tool outside the adapter set is refused before any request leaves', async () => {
    const { server } = rig();
    const client = new DeploymentToolMcpClient(CONFIG.endpoint, OPERATOR_TOKEN, {
      fetch: server.fetch,
    });
    await failsWith(client.call('set_vault_entry' as never, {}), 'policy_denied');
    expect(server.calls).toEqual([]);
  });

  test('configuration: a site id per environment, and the server-build acknowledgement', () => {
    expect(() => rig({ config: { ...CONFIG, artifact: undefined } })).toThrow();
    expect(() =>
      rig({ config: { ...CONFIG, environments: { staging: { siteId: 'x' } } } })
    ).toThrow();
    expect(() => rig({ config: { ...CONFIG, environments: {} } })).toThrow();
  });
});

describe('DeploymentTool adapter: dry run', () => {
  test('preflight reads and queues nothing; every check passes for a commit on the branch', async () => {
    const { server, provider } = rig();
    const result = await provider.preflight(input());
    expect(result.ok).toBe(true);
    expect(result.checks.map(c => c.name)).toEqual([
      'artifact',
      'connection',
      'site',
      'worker',
      'rollback',
      'health check',
      'branch',
      'commit',
    ]);
    expect(writes(server.calls)).toBe(0);
    expect(server.deployments.size).toBe(0);
  });

  test('preflight fails, still without writing, on each unmet condition', async () => {
    const cases: [
      string,
      (s: ReturnType<typeof rig>['server']) => void,
      Partial<DeploymentInput>,
    ][] = [
      ['commit', () => undefined, { targetCommit: '3'.repeat(40) }],
      [
        'worker',
        s => {
          s.site.workerStatus = 'stale';
        },
        {},
      ],
      [
        'site',
        s => {
          s.site.provisioning = true;
        },
        {},
      ],
      [
        'rollback',
        s => {
          s.site.rollbackOnFailure = false;
        },
        {},
      ],
    ];
    for (const [check, arrange, over] of cases) {
      const { server, provider } = rig();
      arrange(server);
      const result = await provider.preflight(input(over));
      expect(result.ok).toBe(false);
      expect(result.checks.find(c => c.name === check)?.ok).toBe(false);
      expect(writes(server.calls)).toBe(0);
    }
    // A branch the pipeline does not allow.
    const branchRig = rig({
      config: { ...CONFIG, environments: { staging: { siteId: SITE, branch: 'hotfix' } } },
    });
    const branch = await branchRig.provider.preflight(input());
    expect(branch.checks.find(c => c.name === 'branch')).toMatchObject({ ok: false });
    // A site outside the connection's scope.
    const scope = await rig().provider.preflight(input({ environment: 'preview' }));
    expect(scope.checks.find(c => c.name === 'site')).toMatchObject({ ok: false });
    expect(scope.ok).toBe(false);
    // An environment with no site.
    const none = await rig().provider.preflight(input({ environment: 'qa' }));
    expect(none).toEqual({
      ok: false,
      checks: [
        { name: 'environment', ok: false, detail: 'qa has no DeploymentTool site configured' },
      ],
    });
  });
});

describe('DeploymentTool adapter: missing capability', () => {
  test('a viewer connection cannot deploy: preflight says so, and a deploy is refused with nothing queued', async () => {
    const { server, provider, stateDir } = rig({ token: VIEWER_TOKEN });
    const result = await provider.preflight(input());
    expect(result.checks.find(c => c.name === 'connection')).toMatchObject({ ok: false });
    expect(result.ok).toBe(false);
    await failsWith(provider.deploy(input(), 'idem-viewer-1'), 'source_unavailable');
    expect(server.deployments.size).toBe(0);
    // The refusal was an answer: nothing is left pending in the journal.
    expect(
      JSON.parse(readFileSync(join(stateDir, 'deploymenttool-journal.json'), 'utf8')).keys
    ).toEqual({});
  });

  test('rollback, an unknown environment and a wrong token are refused', async () => {
    const { provider } = rig();
    await failsWith(
      provider.rollback({ ...input(), rollbackRef: 'x' }, 'idem-rb-1'),
      'missing_capability',
      'no rollback operation'
    );
    await failsWith(
      provider.deploy(input({ environment: 'qa' }), 'idem-qa-1'),
      'missing_capability'
    );
    const bad = rig({ token: `dtm_${'x'.repeat(43)}` });
    await failsWith(bad.provider.deploy(input(), 'idem-bad-1'), 'forbidden');
    expect(bad.server.deployments.size).toBe(0);
  });
});

describe('DeploymentTool adapter: deploy and queued status polling', () => {
  test('a deployment is queued once and reads pending, running, then succeeded', async () => {
    const { server, provider } = rig();
    const { operationId } = await provider.deploy(input(), 'idem-one-1');
    expect(server.calls.find(c => c.name === 'deploy_site')?.args).toEqual({
      siteId: SITE,
      commit: C1,
    });
    expect(await provider.getStatus(operationId)).toBe('pending');
    server.set(operationId, 'running');
    expect(await provider.getStatus(operationId)).toBe('running');
    server.set(operationId, 'success');
    expect(await provider.getStatus(operationId)).toBe('succeeded');
    await failsWith(provider.getStatus('not-an-id'), 'not_found');
  });

  test('a failed deployment reads failed, or rolled_back when the pipeline put the previous release back', async () => {
    const { server, provider } = rig();
    const a = await provider.deploy(input(), 'idem-fail-1');
    server.set(a.operationId, 'failed');
    expect(await provider.getStatus(a.operationId)).toBe('failed');
    const b = await provider.deploy(input({ targetCommit: C2 }), 'idem-fail-2');
    server.set(b.operationId, 'failed', true);
    expect(await provider.getStatus(b.operationId)).toBe('rolled_back');
  });

  test('the configured branch is sent with the commit', async () => {
    const { server, provider } = rig({
      config: { ...CONFIG, environments: { staging: { siteId: SITE, branch: 'release' } } },
    });
    await provider.deploy(input(), 'idem-branch-1');
    expect(server.calls.find(c => c.name === 'deploy_site')?.args).toEqual({
      siteId: SITE,
      branch: 'release',
      commit: C1,
    });
  });
});

describe('DeploymentTool adapter: idempotency without a server key', () => {
  test('a repeat returns the same deployment; a key reused for other input conflicts; the journal survives a restart', async () => {
    const r = rig();
    const first = await r.provider.deploy(input({ taskId: TASK_A }), 'idem-repeat-1');
    const again = await r.make().deploy(input({ taskId: TASK_A }), 'idem-repeat-1');
    expect(again).toEqual(first);
    expect(writes(r.server.calls)).toBe(1);
    await failsWith(
      r.provider.deploy(input({ taskId: TASK_A, targetCommit: C2 }), 'idem-repeat-1'),
      'conflict',
      'another deployment'
    );
  });

  test('a lost answer is never sent again: it waits for a person to settle it from the history', async () => {
    const r = rig();
    const sent = input();
    r.server.loseNextAnswer();
    await failsWith(r.provider.deploy(sent, 'idem-lost-1'), 'source_unavailable');
    expect(r.server.deployments.size).toBe(1); // it was queued
    const unknown = await failsWith(
      r.make().deploy(sent, 'idem-lost-1'),
      'conflict',
      'answer was lost'
    );
    expect(unknown.details).toMatchObject({ outcome: 'unknown', siteId: SITE });
    expect(writes(r.server.calls)).toBe(1);
    // The person finds the deployment in DeploymentTool's history.
    const [queued] = [...r.server.deployments.keys()];
    r.provider.settleUnknown('idem-lost-1', { operationId: queued as string }, 'owner');
    expect(await r.provider.deploy(sent, 'idem-lost-1')).toEqual({ operationId: queued as string });
    expect(writes(r.server.calls)).toBe(1);
    expect(() => r.provider.settleUnknown('idem-lost-1', 'none', 'owner')).toThrow(
      'no unknown outcome'
    );
  });

  test('settled as not deployed, the same key sends once more', async () => {
    const r = rig();
    r.server.loseNextAnswer();
    await failsWith(
      r.provider.deploy(input({ taskId: TASK_B }), 'idem-lost-2'),
      'source_unavailable'
    );
    r.provider.settleUnknown('idem-lost-2', 'none', 'owner');
    const { operationId } = await r.provider.deploy(input({ taskId: TASK_B }), 'idem-lost-2');
    expect(writes(r.server.calls)).toBe(2);
    expect(await r.provider.getStatus(operationId)).toBe('pending');
  });
});

describe('DeploymentTool adapter: confirmation through the environment policy', () => {
  test('production through DeploymentTool: nothing is queued before the approver confirms the exact commit', async () => {
    const t = await setup();
    const server = fakeDeploymentTool();
    server.site.commits = [MERGED_AT];
    const stateDir = mkdtempSync(join(tmpdir(), 'owf-deploymenttool-'));
    roots.push(stateDir);
    const policy = {
      id: 'shop-env',
      version: 1,
      mode: 'deploy',
      approvers: ['owner'],
      environments: [
        {
          name: 'production',
          kind: 'production',
          provider: 'devart',
          credential: 'env:OWF_DEPLOYMENTTOOL_TOKEN',
        },
      ],
    };
    const control = deploymentControl(t.db, t.ws, {
      policy,
      providers: {
        devart: credential =>
          deploymentToolProvider({
            config: { ...CONFIG, environments: { production: { siteId: SITE } } },
            token: credential ?? '',
            stateDir,
            fetch: server.fetch,
          }),
      },
      secrets: envSecretResolver({ OWF_DEPLOYMENTTOOL_TOKEN: OPERATOR_TOKEN }),
      clock: () => new Date(AT),
    });
    const taskId = await t.task();
    const ask = () => control.request({ taskId, environment: 'production', artifactDigest: t.d1 });
    await failsWith(ask(), 'policy_denied', 'needs an approval');
    expect(writes(server.calls)).toBe(0);
    await control.approve({
      approver: 'owner',
      taskId,
      environment: 'production',
      artifactDigest: t.d1,
    });
    const started = await ask();
    expect(started).toMatchObject({ outcome: 'started', status: 'pending' });
    expect(writes(server.calls)).toBe(1);
    expect(server.calls.find(c => c.name === 'deploy_site')?.args).toEqual({
      siteId: SITE,
      commit: MERGED_AT,
    });
    // Follow the queued deployment to its end.
    const [id] = [...server.deployments.keys()];
    server.set(id as string, 'success');
    const done = await control.reconcile();
    expect(done).toMatchObject([{ outcome: 'finished', status: 'succeeded' }]);
    // The token is stored nowhere.
    const stored =
      JSON.stringify((await t.db.query('SELECT * FROM owf_deployments')).rows) +
      readFileSync(join(stateDir, 'deploymenttool-journal.json'), 'utf8');
    expect(stored).not.toContain(OPERATOR_TOKEN);
  });
});
