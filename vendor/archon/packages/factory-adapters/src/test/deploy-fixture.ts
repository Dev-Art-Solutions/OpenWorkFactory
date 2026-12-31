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
import { expect } from 'bun:test';
import { localStagingDeployment } from '../deployment';
import { deploymentControl } from '../deployment-control';
import { envSecretResolver } from '../registry';

/** Test-only: a workspace with merged tasks, two built artifacts, local staging and a remote production provider. */

const roots: string[] = [];
const dbs: SqliteAdapter[] = [];
/** Call from `afterEach`. */
export async function cleanupDeployFixtures(): Promise<void> {
  for (const db of dbs.splice(0)) await db.close();
  for (const root of roots.splice(0)) await removeTempTree(root);
}

export const AT = '2026-12-31T12:00:00.000Z';
export const MERGED_AT = 'c'.repeat(40);
export const OTHER = 'd'.repeat(40);

export async function failsWith(promise: Promise<unknown>, code: string, text?: string) {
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

export function crashing(db: FactoryDb, at: RegExp): FactoryDb {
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
export function remoteProvider() {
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

export const POLICY = {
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

export async function setup(opts: { policy?: unknown; env?: Record<string, string> } = {}) {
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
