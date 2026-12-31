import {
  type DeploymentEnvironment,
  type DeploymentInput,
  type DeploymentProvider,
  type EnvironmentPolicy,
  FactoryError,
  type PreflightResult,
  type TaskStatus,
  checkDeploymentInput,
  deploymentNeedsApproval,
  environmentPolicySchema,
  newId,
} from '@archon/factory-contracts';
import { type FactoryDb, transitionTask } from '@archon/factory-store';
import type { SecretResolver } from './registry';

/**
 * Deployment control: the one way a merged task reaches an environment.
 *
 * `request` deploys a task, stopping at the first reason not to:
 *  - the project's environment policy must deploy, and name the environment;
 *  - the task must be merged through the merge queue: the target is its exact merge
 *    commit, never a branch, and the caller cannot name another;
 *  - an environment that needs approval (production always does) needs a recorded human
 *    approval, by one of the policy's approvers, of that exact environment, commit, digest
 *    and policy version;
 *  - the provider is the one the policy names, built with the policy's trusted secret
 *    reference resolved here, and nowhere stored;
 *  - the provider's preflight must pass;
 *  - one deployment at a time per project environment: a lock held by another task makes
 *    the request wait;
 *  - an environment paused by an incident takes no new deployment until it is resumed.
 * Then the deployment row (`starting`) and the lock are written in one transaction, and
 * the task moves to DEPLOY_PENDING, before the provider is called with a key derived from task, environment,
 * commit and digest. A lost answer leaves the row `starting`: the retry reconciles first,
 * calling the provider again under the same key (the provider answers the operation it
 * already started), and never starts a second one. A row that has its operation is only
 * polled. A retry naming another digest is a `conflict`.
 *
 * `poll` follows the operation: `pending`/`running` wait (never success); a finished one
 * releases the lock and moves the task to POST_DEPLOY_VERIFY, where post-deploy
 * verification decides between DONE, INCIDENT and rollback.
 */

export type DeploymentOutcome =
  | { outcome: 'waiting'; taskId: string; reason: 'locked'; holder: string }
  | {
      outcome: 'refused';
      taskId: string;
      reason: 'preflight_failed';
      checks: PreflightResult['checks'];
    }
  | {
      outcome: 'started' | 'in_progress';
      taskId: string;
      operationId: string;
      status: 'pending' | 'running';
    }
  | {
      outcome: 'finished';
      taskId: string;
      operationId: string;
      status: 'succeeded' | 'failed' | 'rolled_back';
      taskStatus: TaskStatus;
    };

interface DeploymentRow {
  project_id: string;
  task_id: string;
  environment: string;
  provider: string;
  target_commit: string;
  artifact_digest: string;
  idempotency_key: string;
  status: 'starting' | 'pending' | 'running' | 'succeeded' | 'failed' | 'rolled_back';
  operation_id: string | null;
}

/** Builds a configured provider; `credential` is the resolved secret, when the policy names one. */
export type ProviderFactory = (credential: string | undefined) => DeploymentProvider;

export function deploymentControl(
  db: FactoryDb,
  workspaceId: string,
  options: {
    /** The project's environment policy. */
    policy: unknown;
    /** Configured deployment adapters, by the provider id the policy names. */
    providers: Record<string, ProviderFactory>;
    secrets: SecretResolver;
    clock?: () => Date;
  }
) {
  const policy: EnvironmentPolicy = environmentPolicySchema.parse(options.policy);
  const now = () => (options.clock ?? (() => new Date()))().toISOString();
  const deny = (message: string, details: Record<string, unknown> = {}) =>
    new FactoryError('policy_denied', message, false, details);
  const policyRef = `${policy.id}@${policy.version}`;

  function environmentOf(name: string): DeploymentEnvironment {
    if (policy.mode === 'no_deploy')
      throw deny(`policy ${policyRef} is no-deploy: nothing deploys to ${name}`);
    const env = policy.environments.find(e => e.name === name);
    if (!env)
      throw deny(`environment ${name} is not in policy ${policyRef}`, { environment: name });
    return env;
  }

  const taskRow = async (taskId: string) => {
    const task = (
      await db.query<{ status: TaskStatus; version: number; project_id: string }>(
        'SELECT status, version, project_id FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
        [workspaceId, taskId]
      )
    ).rows[0];
    if (!task) throw new FactoryError('not_found', `task ${taskId} not found`);
    return task;
  };

  /** The commit the merge queue landed for the task: the only commit it may deploy. */
  async function mergeCommitOf(taskId: string): Promise<string> {
    const { rows } = await db.query<{ merge_commit: string | null }>(
      `SELECT merge_commit FROM owf_merge_queue
        WHERE workspace_id = $1 AND task_id = $2 AND status = 'merged' ORDER BY seq DESC`,
      [workspaceId, taskId]
    );
    const commit = rows[0]?.merge_commit;
    if (!commit)
      throw new FactoryError(
        'gate_failed',
        `task ${taskId} has no merge through the merge queue to deploy`
      );
    return commit;
  }

  async function provider(env: DeploymentEnvironment): Promise<DeploymentProvider> {
    const make = options.providers[env.provider];
    if (!make)
      throw new FactoryError(
        'missing_capability',
        `no deployment adapter ${env.provider} is configured for ${env.name}`
      );
    const credential = env.credential ? await options.secrets.resolve(env.credential) : undefined;
    return make(credential);
  }

  const keyOf = (input: DeploymentInput) =>
    `owf-deploy/${input.taskId}/${input.environment}/${input.targetCommit.slice(0, 12)}/${input.artifactDigest.slice(7, 19)}`;

  async function approvalFor(input: DeploymentInput): Promise<string | undefined> {
    const { rows } = await db.query<{ id: string; approver: string }>(
      `SELECT id, approver FROM owf_deploy_approvals
        WHERE workspace_id = $1 AND task_id = $2 AND environment = $3 AND target_commit = $4
          AND artifact_digest = $5 AND policy_id = $6 AND policy_version = $7
        ORDER BY approved_at DESC`,
      [
        workspaceId,
        input.taskId,
        input.environment,
        input.targetCommit,
        input.artifactDigest,
        policy.id,
        policy.version,
      ]
    );
    // An approver removed from the policy no longer counts.
    return rows.find(r => policy.approvers.includes(r.approver))?.id;
  }

  const rowOf = async (taskId: string, environment: string) =>
    (
      await db.query<DeploymentRow>(
        `SELECT project_id, task_id, environment, provider, target_commit, artifact_digest,
           idempotency_key, status, operation_id
          FROM owf_deployments WHERE workspace_id = $1 AND task_id = $2 AND environment = $3`,
        [workspaceId, taskId, environment]
      )
    ).rows[0];

  const inputOf = (row: DeploymentRow): DeploymentInput => ({
    taskId: row.task_id,
    environment: row.environment,
    targetCommit: row.target_commit,
    artifactDigest: row.artifact_digest,
  });

  /**
   * Move the task to `to` when it is at `from`; otherwise leave it. Each step of a deployment
   * may be cut short between its row write and its move, so every step finishes the last.
   */
  async function moveFrom(taskId: string, from: TaskStatus, to: TaskStatus, reason: string) {
    const task = await taskRow(taskId);
    if (task.status !== from) return;
    await transitionTask(
      db,
      workspaceId,
      { taskId, expectedVersion: task.version, to, context: { reason } },
      { clock: options.clock }
    );
  }

  /** Call the provider for a `starting` row: under its key, so a repeat starts nothing new. */
  async function start(row: DeploymentRow, env: DeploymentEnvironment): Promise<DeploymentOutcome> {
    await moveFrom(row.task_id, 'MERGED', 'DEPLOY_PENDING', `deploy:${row.environment}`);
    const { operationId } = await (await provider(env)).deploy(inputOf(row), row.idempotency_key);
    await db.query(
      `UPDATE owf_deployments SET status = 'pending', operation_id = $4, updated_at = $5
        WHERE workspace_id = $1 AND task_id = $2 AND environment = $3 AND status = 'starting'`,
      [workspaceId, row.task_id, row.environment, operationId, now()]
    );
    await moveFrom(row.task_id, 'DEPLOY_PENDING', 'DEPLOYING', 'deployment_started');
    return { outcome: 'started', taskId: row.task_id, operationId, status: 'pending' };
  }

  async function poll(taskId: string, environment: string): Promise<DeploymentOutcome> {
    const env = environmentOf(environment);
    const row = await rowOf(taskId, environment);
    if (!row)
      throw new FactoryError('not_found', `task ${taskId} has no deployment to ${environment}`);
    if (row.status === 'starting') return start(row, env);
    const operationId = row.operation_id as string;
    if (row.status !== 'pending' && row.status !== 'running')
      return {
        outcome: 'finished',
        taskId,
        operationId,
        status: row.status,
        taskStatus: (await taskRow(taskId)).status,
      };
    const status = await (await provider(env)).getStatus(operationId);
    if (status === 'pending' || status === 'running') {
      if (status !== row.status)
        await db.query(
          `UPDATE owf_deployments SET status = $4, updated_at = $5
            WHERE workspace_id = $1 AND task_id = $2 AND environment = $3`,
          [workspaceId, taskId, environment, status, now()]
        );
      await moveFrom(taskId, 'DEPLOY_PENDING', 'DEPLOYING', 'deployment_started');
      return { outcome: 'in_progress', taskId, operationId, status };
    }
    await db.withTransaction(async query => {
      await query(
        `UPDATE owf_deployments SET status = $4, updated_at = $5
          WHERE workspace_id = $1 AND task_id = $2 AND environment = $3`,
        [workspaceId, taskId, environment, status, now()]
      );
      await query(
        `DELETE FROM owf_deploy_locks
          WHERE workspace_id = $1 AND project_id = $2 AND environment = $3 AND task_id = $4`,
        [workspaceId, row.project_id, environment, taskId]
      );
    });
    await moveFrom(taskId, 'DEPLOY_PENDING', 'DEPLOYING', 'deployment_started');
    await moveFrom(taskId, 'DEPLOYING', 'POST_DEPLOY_VERIFY', `deployment_${status}`);
    return {
      outcome: 'finished',
      taskId,
      operationId,
      status,
      taskStatus: (await taskRow(taskId)).status,
    };
  }

  return {
    policy,
    /** The policy's environment by name; refused like a request would be. */
    environment: environmentOf,
    /** The configured provider of an environment, with its credential resolved now. */
    providerFor: async (name: string) => provider(environmentOf(name)),

    /**
     * Record a human approval of deploying the task's exact merge commit and `artifactDigest`
     * to `environment` under this policy version. Only the policy's approvers may.
     */
    async approve(input: {
      approver: string;
      taskId: string;
      environment: string;
      artifactDigest: string;
    }): Promise<{ approvalId: string; targetCommit: string }> {
      const env = environmentOf(input.environment);
      if (!policy.approvers.includes(input.approver))
        throw deny(`${input.approver} may not approve deployments under ${policyRef}`, {
          approver: input.approver,
        });
      const task = await taskRow(input.taskId);
      const targetCommit = await mergeCommitOf(input.taskId);
      const valid = checkDeploymentInput({
        taskId: input.taskId,
        environment: env.name,
        targetCommit,
        artifactDigest: input.artifactDigest,
      });
      const approvalId = newId();
      await db.query(
        `INSERT INTO owf_deploy_approvals (workspace_id, id, project_id, task_id, environment,
           target_commit, artifact_digest, policy_id, policy_version, approver, approved_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          workspaceId,
          approvalId,
          task.project_id,
          valid.taskId,
          valid.environment,
          valid.targetCommit,
          valid.artifactDigest,
          policy.id,
          policy.version,
          input.approver,
          now(),
        ]
      );
      return { approvalId, targetCommit };
    },

    /** Deploy the task's merge commit as `artifactDigest` to `environment`, or resume doing so. */
    async request(input: {
      taskId: string;
      environment: string;
      artifactDigest: string;
      /** When given, must be the task's merge commit. */
      targetCommit?: string;
    }): Promise<DeploymentOutcome> {
      const env = environmentOf(input.environment);
      const mergeCommit = await mergeCommitOf(input.taskId);
      if (input.targetCommit !== undefined && input.targetCommit !== mergeCommit)
        throw deny(
          `task ${input.taskId} merged as ${mergeCommit}; ${input.targetCommit} is not what was approved and merged`
        );
      const wanted = checkDeploymentInput({
        taskId: input.taskId,
        environment: env.name,
        targetCommit: mergeCommit,
        artifactDigest: input.artifactDigest,
      });

      // Reconcile before any retry: a deployment already recorded is resumed, never restarted.
      const existing = await rowOf(input.taskId, env.name);
      if (existing) {
        if (
          existing.artifact_digest !== wanted.artifactDigest ||
          existing.target_commit !== wanted.targetCommit
        )
          throw new FactoryError(
            'conflict',
            `task ${input.taskId} is already deploying ${existing.artifact_digest} at ${existing.target_commit} to ${env.name}`
          );
        return poll(input.taskId, env.name);
      }

      const task = await taskRow(input.taskId);
      const paused = (
        await db.query<{ incident_id: string }>(
          `SELECT incident_id FROM owf_environment_pauses
            WHERE workspace_id = $1 AND project_id = $2 AND environment = $3`,
          [workspaceId, task.project_id, env.name]
        )
      ).rows[0];
      if (paused)
        throw deny(`${env.name} is paused by incident ${paused.incident_id}`, {
          environment: env.name,
          incident: paused.incident_id,
        });
      if (task.status !== 'MERGED')
        throw new FactoryError(
          'invalid_transition',
          `task ${input.taskId} is ${task.status}, not MERGED: nothing to deploy`
        );
      const approvalId = deploymentNeedsApproval(env) ? await approvalFor(wanted) : undefined;
      if (deploymentNeedsApproval(env) && !approvalId)
        throw deny(
          `deploying to ${env.name} (${env.kind}) needs an approval of ${wanted.targetCommit} as ${wanted.artifactDigest} under ${policyRef}`,
          { environment: env.name }
        );
      const preflight = await (await provider(env)).preflight(wanted);
      if (!preflight.ok)
        return {
          outcome: 'refused',
          taskId: input.taskId,
          reason: 'preflight_failed',
          checks: preflight.checks,
        };

      const row: DeploymentRow = {
        project_id: task.project_id,
        task_id: wanted.taskId,
        environment: env.name,
        provider: env.provider,
        target_commit: wanted.targetCommit,
        artifact_digest: wanted.artifactDigest,
        idempotency_key: keyOf(wanted),
        status: 'starting',
        operation_id: null,
      };
      const holder = await db.withTransaction(async query => {
        const lock = (
          await query<{ task_id: string }>(
            `SELECT task_id FROM owf_deploy_locks
              WHERE workspace_id = $1 AND project_id = $2 AND environment = $3`,
            [workspaceId, task.project_id, env.name]
          )
        ).rows[0];
        if (lock && lock.task_id !== wanted.taskId) return lock.task_id;
        const at = now();
        await query(
          `INSERT INTO owf_deploy_locks (workspace_id, project_id, environment, task_id, acquired_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [workspaceId, task.project_id, env.name, wanted.taskId, at]
        );
        await query(
          `INSERT INTO owf_deployments (workspace_id, project_id, task_id, environment, provider,
             target_commit, artifact_digest, idempotency_key, policy_id, policy_version, approval_id,
             status, operation_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'starting', NULL, $12, $12)`,
          [
            workspaceId,
            task.project_id,
            wanted.taskId,
            env.name,
            env.provider,
            wanted.targetCommit,
            wanted.artifactDigest,
            row.idempotency_key,
            policy.id,
            policy.version,
            approvalId ?? null,
            at,
          ]
        );
        return undefined;
      });
      if (holder) return { outcome: 'waiting', taskId: input.taskId, reason: 'locked', holder };
      return start(row, env);
    },

    poll,

    /** Resume every deployment left `starting` (a lost answer) and follow every running one. */
    async reconcile(): Promise<DeploymentOutcome[]> {
      const { rows } = await db.query<{ task_id: string; environment: string }>(
        `SELECT task_id, environment FROM owf_deployments
          WHERE workspace_id = $1 AND status IN ('starting', 'pending', 'running')
          ORDER BY created_at, task_id`,
        [workspaceId]
      );
      const results: DeploymentOutcome[] = [];
      for (const row of rows) results.push(await poll(row.task_id, row.environment));
      return results;
    },
  };
}
