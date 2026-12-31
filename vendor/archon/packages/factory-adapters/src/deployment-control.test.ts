import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import {
  type DeploymentInput,
  type DeploymentProvider,
  FactoryError,
  type TaskStatus,
  newId,
} from '@archon/factory-contracts';
import { type FactoryDb, createWorkspace, migrateFactoryStore } from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { localStagingDeployment } from './deployment';
import { deploymentControl } from './deployment-control';
import { envSecretResolver } from './registry';

const roots: string[] = [];
const dbs: SqliteAdapter[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close();
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const AT = '2026-12-31T12:00:00.000Z';
const MERGED_AT = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);

async function failsWith(promise: Promise<unknown>, code: string, text?: string) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).code).toBe(code as FactoryError['code']);
    if (text) expect((error as FactoryError).message).toContain(text);
    return error as FactoryError;
  }
  throw new Error(`expected ${code}, but it succeeded`);
}

function crashing(db: FactoryDb, at: RegExp): FactoryDb {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'query')
        return async (sql: string, params?: unknown[]) => {
          if (at.test(sql)) throw new Error('process killed');
          return target.query(sql, params);
        };
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** A remote provider in memory for a production environment; it keeps the credential it was built with. */
function remoteProvider() {
  const ops = new Map<
    string,
    { input: DeploymentInput; status: 'pending' | 'running' | 'succeeded' | 'failed' }
  >();
  const keys = new Map<string, string>();
  const credentials: (string | undefined)[] = [];
  const make = (credential: string | undefined): DeploymentProvider => {
    credentials.push(credential);
    return {
      type: 'remote',
      async preflight() {
        return { ok: true, checks: [{ name: 'remote', ok: true }] };
      },
      async deploy(input, idem) {
        const known = keys.get(idem);
        if (known) return { operationId: known };
        const id = `op-${ops.size + 1}`;
        ops.set(id, { input, status: 'pending' });
        keys.set(idem, id);
        return { operationId: id };
      },
      async getStatus(id) {
        const op = ops.get(id);
        if (!op) throw new FactoryError('not_found', id);
        return op.status;
      },
      async rollback() {
        throw new Error('not in this test');
      },
    };
  };
  return { make, ops, credentials };
}

const POLICY = {
  id: 'web-env',
  version: 2,
  mode: 'deploy',
  approvers: ['owner'],
  environments: [
    { name: 'staging', kind: 'staging', provider: 'local' },
    {
      name: 'production',
      kind: 'production',
      provider: 'remote',
      credential: 'env:OWF_DEPLOY_TOKEN',
    },
  ],
};

async function setup(opts: { policy?: unknown; env?: Record<string, string> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'owf-deploy-control-'));
  roots.push(root);
  const db = new SqliteAdapter(join(root, 'archon.db'));
  dbs.push(db);
  await migrateFactoryStore(db);
  const ws = newId();
  await createWorkspace(db, {
    schemaVersion: 1,
    id: ws,
    name: 'w',
    integrationConfigRefs: [],
    policies: {},
    createdAt: AT,
  });
  const projectId = newId();
  await db.query(
    `INSERT INTO owf_projects (id, workspace_id, name, source_ref, workflow_profile, privacy_policy)
     VALUES ($1, $2, 'web', 'github:acme/web', 'engineering', 'approved_providers')`,
    [projectId, ws]
  );
  // Two built artifacts, addressed by digest.
  const built = join(root, 'built');
  mkdirSync(built);
  const byDigest = new Map<string, string>();
  const build = (text: string) => {
    const path = join(built, `${byDigest.size}.tgz`);
    writeFileSync(path, text);
    const digest = `sha256:${createHash('sha256').update(text).digest('hex')}`;
    byDigest.set(digest, path);
    return digest;
  };
  const d1 = build('build one');
  const d2 = build('build two');
  const staging = localStagingDeployment({
    root: join(root, 'staging'),
    environments: ['staging'],
    artifact: d => byDigest.get(d),
    clock: () => new Date(AT),
  });
  const remote = remoteProvider();
  const providers = { local: () => staging, remote: remote.make };
  const secrets = envSecretResolver(opts.env ?? { OWF_DEPLOY_TOKEN: 'deploy-secret' });
  const control = (over: { db?: FactoryDb; policy?: unknown } = {}) =>
    deploymentControl(over.db ?? db, ws, {
      policy: over.policy ?? opts.policy ?? POLICY,
      providers,
      secrets,
      clock: () => new Date(AT),
    });
  let seq = 0;
  /** A task in `status`, merged through the queue as `mergeCommit` unless that is null. */
  const task = async (
    status: TaskStatus = 'MERGED',
    mergeCommit: string | null = MERGED_AT,
    queueStatus = 'merged'
  ) => {
    const taskId = newId();
    seq++;
    await db.query(
      `INSERT INTO owf_tasks (id, workspace_id, project_id, source_type, external_id, external_version, title, type,
        priority, risk, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'github', $4, '1', 'Change', 'feature', 'p1', 'low', $5, $6, $6)`,
      [taskId, ws, projectId, `acme/web#${seq}`, status, AT]
    );
    if (mergeCommit)
      await db.query(
        `INSERT INTO owf_merge_queue (workspace_id, project_id, task_id, run_id, seq, repo, base_branch, number,
           head_sha, author, status, merge_commit, enqueued_at, updated_at)
         VALUES ($1, $2, $3, 'run', $4, 'github.com/acme/web', 'main', $4, $5, '{}', $8, $6, $7, $7)`,
        [ws, projectId, taskId, seq, 'e'.repeat(40), mergeCommit, AT, queueStatus]
      );
    return taskId;
  };
  const statusOf = async (taskId: string) =>
    (
      await db.query<{ status: TaskStatus }>(
        'SELECT status FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
        [ws, taskId]
      )
    ).rows[0]?.status;
  const rows = async () =>
    (
      await db.query<{
        task_id: string;
        status: string;
        operation_id: string | null;
        approval_id: string | null;
      }>(
        'SELECT task_id, status, operation_id, approval_id FROM owf_deployments WHERE workspace_id = $1 ORDER BY created_at, task_id',
        [ws]
      )
    ).rows;
  const locks = async () =>
    (
      await db.query<{ task_id: string }>(
        'SELECT task_id FROM owf_deploy_locks WHERE workspace_id = $1',
        [ws]
      )
    ).rows;
  return { db, ws, d1, d2, staging, remote, control, task, statusOf, rows, locks, byDigest };
}

describe('deployment control', () => {
  test('staging: the merge commit deploys, pending is not success, success hands over to verification', async () => {
    const t = await setup();
    const taskId = await t.task();
    const c = t.control();
    const started = await c.request({ taskId, environment: 'staging', artifactDigest: t.d1 });
    expect(started).toMatchObject({ outcome: 'started', status: 'pending' });
    const op = started.outcome === 'started' ? started.operationId : '';
    expect(await t.statusOf(taskId)).toBe('DEPLOYING');
    expect(t.staging.operations()[0]?.input).toEqual({
      taskId,
      environment: 'staging',
      targetCommit: MERGED_AT,
      artifactDigest: t.d1,
    });
    // Pending, then running: never success, the task stays DEPLOYING and the lock held.
    expect(await c.poll(taskId, 'staging')).toMatchObject({
      outcome: 'in_progress',
      status: 'pending',
    });
    t.staging.advance(op);
    expect(await c.poll(taskId, 'staging')).toMatchObject({
      outcome: 'in_progress',
      status: 'running',
    });
    expect(await t.rows()).toMatchObject([{ status: 'running', operation_id: op }]);
    expect(await t.statusOf(taskId)).toBe('DEPLOYING');
    expect(await t.locks()).toEqual([{ task_id: taskId }]);
    t.staging.advance(op);
    expect(await c.poll(taskId, 'staging')).toEqual({
      outcome: 'finished',
      taskId,
      operationId: op,
      status: 'succeeded',
      taskStatus: 'POST_DEPLOY_VERIFY',
    });
    expect(await t.locks()).toEqual([]);
    expect(t.staging.current('staging')?.artifactDigest).toBe(t.d1);
    // Asking again deploys nothing more.
    expect(await c.request({ taskId, environment: 'staging', artifactDigest: t.d1 })).toMatchObject(
      {
        outcome: 'finished',
        status: 'succeeded',
      }
    );
    expect(t.staging.operations()).toHaveLength(1);
  });

  test('duplicate deploy: a repeat resumes, another digest conflicts, one provider operation', async () => {
    const t = await setup();
    const taskId = await t.task();
    const c = t.control();
    const first = await c.request({ taskId, environment: 'staging', artifactDigest: t.d1 });
    const again = await c.request({ taskId, environment: 'staging', artifactDigest: t.d1 });
    expect(again).toMatchObject({
      outcome: 'in_progress',
      operationId: first.outcome === 'started' ? first.operationId : 'x',
    });
    await failsWith(
      c.request({ taskId, environment: 'staging', artifactDigest: t.d2 }),
      'conflict'
    );
    expect(t.staging.operations()).toHaveLength(1);
    expect(await t.rows()).toHaveLength(1);
  });

  test('a lost answer is reconciled before any retry: the provider is asked under the same key', async () => {
    const t = await setup();
    const taskId = await t.task();
    // The provider starts the deployment; the process dies before recording its operation.
    const dying = t.control({ db: crashing(t.db, /SET status = 'pending', operation_id/) });
    await expect(
      dying.request({ taskId, environment: 'staging', artifactDigest: t.d1 })
    ).rejects.toThrow('process killed');
    expect(await t.rows()).toMatchObject([{ status: 'starting', operation_id: null }]);
    expect(await t.statusOf(taskId)).toBe('DEPLOY_PENDING');
    expect(t.staging.operations()).toHaveLength(1);
    // The recovery sweep resumes it: same operation, nothing new started.
    const [resumed] = await t.control().reconcile();
    expect(resumed).toMatchObject({
      outcome: 'started',
      operationId: t.staging.operations()[0]?.id,
    });
    expect(t.staging.operations()).toHaveLength(1);
    expect(await t.statusOf(taskId)).toBe('DEPLOYING');
    // A plain retry after that is only a status read.
    expect(
      await t.control().request({ taskId, environment: 'staging', artifactDigest: t.d1 })
    ).toMatchObject({
      outcome: 'in_progress',
    });
    expect(t.staging.operations()).toHaveLength(1);
  });

  test('a lost provider answer leaves the row starting; the retry gets the same operation', async () => {
    const t = await setup();
    const taskId = await t.task();
    const lossy = deploymentControl(t.db, t.ws, {
      policy: POLICY,
      providers: {
        local: () => ({
          ...t.staging,
          async deploy(input, idem) {
            await t.staging.deploy(input, idem);
            throw new FactoryError('retryable', 'the answer was lost', true);
          },
        }),
      },
      secrets: envSecretResolver({}),
      clock: () => new Date(AT),
    });
    await failsWith(
      lossy.request({ taskId, environment: 'staging', artifactDigest: t.d1 }),
      'retryable'
    );
    expect(await t.rows()).toMatchObject([{ status: 'starting' }]);
    const retried = await t
      .control()
      .request({ taskId, environment: 'staging', artifactDigest: t.d1 });
    expect(retried).toMatchObject({
      outcome: 'started',
      operationId: t.staging.operations()[0]?.id,
    });
    expect(t.staging.operations()).toHaveLength(1);
  });

  test('only the exact merge commit deploys', async () => {
    const t = await setup();
    const c = t.control();
    const taskId = await t.task();
    await failsWith(
      c.request({ taskId, environment: 'staging', artifactDigest: t.d1, targetCommit: OTHER }),
      'policy_denied',
      `merged as ${MERGED_AT}`
    );
    const unmerged = await t.task('MERGED', null);
    await failsWith(
      c.request({ taskId: unmerged, environment: 'staging', artifactDigest: t.d1 }),
      'gate_failed'
    );
    // A queue entry that did not merge is no merge, whatever commit it carries.
    const removed = await t.task('MERGED', MERGED_AT, 'removed');
    await failsWith(
      c.request({ taskId: removed, environment: 'staging', artifactDigest: t.d1 }),
      'gate_failed'
    );
    const done = await t.task('DONE');
    await failsWith(
      c.request({ taskId: done, environment: 'staging', artifactDigest: t.d1 }),
      'invalid_transition'
    );
    await failsWith(
      c.request({ taskId, environment: 'staging', artifactDigest: 'latest' }),
      'validation_failed'
    );
    expect(await t.rows()).toEqual([]);
    expect(t.staging.operations()).toEqual([]);
    // Naming the right commit is fine.
    expect(
      await c.request({
        taskId,
        environment: 'staging',
        artifactDigest: t.d1,
        targetCommit: MERGED_AT,
      })
    ).toMatchObject({ outcome: 'started' });
  });

  test('production needs an approver’s approval of the exact commit, digest and policy version', async () => {
    const t = await setup();
    const c = t.control();
    const taskId = await t.task();
    const ask = (digest = t.d1, control = c) =>
      control.request({ taskId, environment: 'production', artifactDigest: digest });
    await failsWith(ask(), 'policy_denied', 'needs an approval');
    // Nobody else may approve.
    await failsWith(
      c.approve({ approver: 'developer', taskId, environment: 'production', artifactDigest: t.d1 }),
      'policy_denied'
    );
    await failsWith(ask(), 'policy_denied');
    const approved = await c.approve({
      approver: 'owner',
      taskId,
      environment: 'production',
      artifactDigest: t.d1,
    });
    expect(approved.targetCommit).toBe(MERGED_AT);
    // The approval is of d1: d2 is not approved; a new policy version voids it; so does removing the approver.
    await failsWith(ask(t.d2), 'policy_denied');
    await failsWith(ask(t.d1, t.control({ policy: { ...POLICY, version: 3 } })), 'policy_denied');
    await failsWith(
      ask(t.d1, t.control({ policy: { ...POLICY, approvers: ['someone-else'] } })),
      'policy_denied'
    );
    expect(t.remote.ops.size).toBe(0);
    expect(await t.rows()).toEqual([]);
    const started = await ask();
    expect(started).toMatchObject({ outcome: 'started' });
    expect(await t.rows()).toMatchObject([{ approval_id: approved.approvalId }]);
    // The provider was built with the resolved secret, which is stored nowhere.
    expect(t.remote.credentials.at(-1)).toBe('deploy-secret');
    const stored = JSON.stringify(
      (await t.db.query('SELECT * FROM owf_deployments')).rows.concat(
        (await t.db.query('SELECT * FROM owf_deploy_approvals')).rows
      )
    );
    expect(stored).not.toContain('deploy-secret');
    // An approval for staging does not reach production, and approving a merged-elsewhere commit is impossible.
    const other = await t.task('MERGED', null);
    await failsWith(
      c.approve({
        approver: 'owner',
        taskId: other,
        environment: 'production',
        artifactDigest: t.d1,
      }),
      'gate_failed'
    );
  });

  test('a missing credential or adapter stops before anything is recorded', async () => {
    const noSecret = await setup({ env: {} });
    const taskId = await noSecret.task();
    const c = noSecret.control();
    await c.approve({
      approver: 'owner',
      taskId,
      environment: 'production',
      artifactDigest: noSecret.d1,
    });
    await failsWith(
      c.request({ taskId, environment: 'production', artifactDigest: noSecret.d1 }),
      'validation_failed'
    );
    expect(await noSecret.rows()).toEqual([]);
    expect(await noSecret.statusOf(taskId)).toBe('MERGED');

    const t = await setup({
      policy: {
        ...POLICY,
        environments: [{ name: 'staging', kind: 'staging', provider: 'elsewhere' }],
      },
    });
    const id = await t.task();
    await failsWith(
      t.control().request({ taskId: id, environment: 'staging', artifactDigest: t.d1 }),
      'missing_capability'
    );
    expect(await t.rows()).toEqual([]);
  });

  test('policy: no-deploy and unknown environments are refused', async () => {
    const t = await setup({ policy: { id: 'lib', version: 1, mode: 'no_deploy' } });
    const taskId = await t.task();
    await failsWith(
      t.control().request({ taskId, environment: 'staging', artifactDigest: t.d1 }),
      'policy_denied',
      'is no-deploy'
    );
    await failsWith(
      t.control({ policy: POLICY }).request({ taskId, environment: 'qa', artifactDigest: t.d1 }),
      'policy_denied',
      'not in policy'
    );
    await failsWith(
      t
        .control()
        .approve({ approver: 'owner', taskId, environment: 'staging', artifactDigest: t.d1 }),
      'policy_denied'
    );
    expect(await t.rows()).toEqual([]);
  });

  test('a failed preflight starts nothing and leaves the task merged', async () => {
    const t = await setup();
    const taskId = await t.task();
    const refused = await t
      .control()
      .request({ taskId, environment: 'staging', artifactDigest: `sha256:${'0'.repeat(64)}` });
    expect(refused).toMatchObject({ outcome: 'refused', reason: 'preflight_failed' });
    expect(
      refused.outcome === 'refused' && refused.checks.filter(c => !c.ok).map(c => c.name)
    ).toEqual(['artifact']);
    expect(await t.rows()).toEqual([]);
    expect(await t.locks()).toEqual([]);
    expect(await t.statusOf(taskId)).toBe('MERGED');
  });

  test('one deployment at a time per environment; the next goes when the lock is released', async () => {
    const t = await setup();
    const c = t.control();
    const a = await t.task();
    const b = await t.task();
    const first = await c.request({ taskId: a, environment: 'staging', artifactDigest: t.d1 });
    // The provider's own lock check would refuse too; the factory's lock answers first and records nothing.
    const remoteFirst = await t.task();
    await c.approve({
      approver: 'owner',
      taskId: remoteFirst,
      environment: 'production',
      artifactDigest: t.d1,
    });
    expect(
      await c.request({ taskId: remoteFirst, environment: 'production', artifactDigest: t.d1 })
    ).toMatchObject({
      outcome: 'started',
    });
    const remoteSecond = await t.task();
    await c.approve({
      approver: 'owner',
      taskId: remoteSecond,
      environment: 'production',
      artifactDigest: t.d2,
    });
    expect(
      await c.request({ taskId: remoteSecond, environment: 'production', artifactDigest: t.d2 })
    ).toEqual({
      outcome: 'waiting',
      taskId: remoteSecond,
      reason: 'locked',
      holder: remoteFirst,
    });
    expect(await t.statusOf(remoteSecond)).toBe('MERGED');
    expect(t.remote.ops.size).toBe(1);
    // Staging: the first finishes, then b deploys.
    const op = first.outcome === 'started' ? first.operationId : '';
    t.staging.advance(op);
    t.staging.advance(op);
    expect(await c.poll(a, 'staging')).toMatchObject({ outcome: 'finished', status: 'succeeded' });
    expect(
      await c.request({ taskId: b, environment: 'staging', artifactDigest: t.d2 })
    ).toMatchObject({
      outcome: 'started',
    });
  });

  test('a failed deployment releases the lock and hands over to verification', async () => {
    const t = await setup();
    const taskId = await t.task();
    const c = t.control();
    const started = await c.request({ taskId, environment: 'staging', artifactDigest: t.d1 });
    t.staging.advance(started.outcome === 'started' ? started.operationId : '', 'failed');
    expect(await c.poll(taskId, 'staging')).toMatchObject({
      outcome: 'finished',
      status: 'failed',
      taskStatus: 'POST_DEPLOY_VERIFY',
    });
    expect(await t.locks()).toEqual([]);
    expect(await t.rows()).toMatchObject([{ status: 'failed' }]);
    await failsWith(c.poll(newId(), 'staging'), 'not_found');
    // A finished deployment is answered from the record: the provider is not asked again.
    const offline = deploymentControl(t.db, t.ws, {
      policy: POLICY,
      providers: {},
      secrets: envSecretResolver({}),
      clock: () => new Date(AT),
    });
    expect(await offline.poll(taskId, 'staging')).toMatchObject({
      outcome: 'finished',
      status: 'failed',
    });
  });
});
