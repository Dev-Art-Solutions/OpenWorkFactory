import {
  FactoryError,
  type NotificationPort,
  type TaskStatus,
  newId,
} from '@archon/factory-contracts';
import { type FactoryDb, transitionTask } from '@archon/factory-store';
import type { deploymentControl } from './deployment-control';

/**
 * Post-deploy verification: what decides that a deployed task is done.
 *
 * `verify` takes a task in POST_DEPLOY_VERIFY and its deployment:
 *  - a deployment still `starting`/`pending`/`running` is waited on, never passed;
 *  - the version running in the environment (`VersionProbe`) must be the deployed merge
 *    commit and artifact digest;
 *  - the safe smoke/regression checks (`SmokeRunner`: read-only checks, nothing that writes
 *    to the environment) must pass; while they are pending the task waits.
 * All pass: the verdict is recorded and the task is DONE. Anything else (a failed
 * deployment, another version running, a failed check) records the failed verdict, opens an
 * incident, pauses the environment (deployment control refuses new deployments to it) and
 * tells the owner, in one go. When the failed task's deployment is live and an earlier
 * good deployment exists, the incident proposes rolling back to it and the task goes to
 * ROLLBACK_REQUIRED; otherwise (nothing to roll back to, or the deployment never went
 * live) to INCIDENT.
 *
 * A proposed rollback runs only when one of the policy's approvers asks (`rollback`), under
 * a key derived from the incident, through the environment's provider; `followRollback`
 * follows it. The environment stays paused until an approver resumes it, which needs no
 * rollback in flight.
 */

export interface VersionProbe {
  /** What runs in the environment now, as the environment itself reports it. */
  running(environment: string): Promise<{ commit: string; digest: string } | undefined>;
}

export interface SmokeCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface SmokeRunner {
  /** Safe, read-only checks against the environment. */
  run(input: {
    environment: string;
    targetCommit: string;
    artifactDigest: string;
  }): Promise<{ status: 'pass' | 'fail' | 'pending'; checks: SmokeCheck[] }>;
}

export type IncidentReason = 'deployment_failed' | 'version_mismatch' | 'smoke_failed';

export type VerificationOutcome =
  | { outcome: 'waiting'; taskId: string; reason: 'deployment_in_progress' | 'smoke_pending' }
  | { outcome: 'passed'; taskId: string; taskStatus: TaskStatus }
  | {
      outcome: 'incident';
      taskId: string;
      incidentId: string;
      reason: IncidentReason;
      taskStatus: TaskStatus;
      rollback?: { ref: string; commit: string; digest: string };
    };

interface DeploymentRow {
  project_id: string;
  status: string;
  target_commit: string;
  artifact_digest: string;
  operation_id: string | null;
}

interface IncidentRow {
  id: string;
  project_id: string;
  task_id: string;
  environment: string;
  reason: IncidentReason;
  status: 'open' | 'resolved';
  rollback_ref: string | null;
  rollback_commit: string | null;
  rollback_digest: string | null;
  rollback_operation_id: string | null;
  rollback_status: 'proposed' | 'starting' | 'pending' | 'running' | 'succeeded' | 'failed' | null;
}

const IN_FLIGHT = new Set(['starting', 'pending', 'running']);

export function postDeployVerification(
  db: FactoryDb,
  workspaceId: string,
  options: {
    control: ReturnType<typeof deploymentControl>;
    probe: VersionProbe;
    smoke: SmokeRunner;
    notifier: NotificationPort;
    recipient?: string;
    clock?: () => Date;
  }
) {
  const { control } = options;
  const now = () => (options.clock ?? (() => new Date()))().toISOString();
  const deny = (message: string) => new FactoryError('policy_denied', message);

  const taskRow = async (taskId: string) => {
    const task = (
      await db.query<{ status: TaskStatus; version: number; external_id: string }>(
        'SELECT status, version, external_id FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
        [workspaceId, taskId]
      )
    ).rows[0];
    if (!task) throw new FactoryError('not_found', `task ${taskId} not found`);
    return task;
  };
  async function moveFrom(taskId: string, from: TaskStatus, to: TaskStatus, reason: string) {
    const task = await taskRow(taskId);
    if (task.status !== from) return task.status;
    await transitionTask(
      db,
      workspaceId,
      { taskId, expectedVersion: task.version, to, context: { reason } },
      { clock: options.clock }
    );
    return to;
  }
  const incidentOf = async (where: string, params: unknown[]) =>
    (
      await db.query<IncidentRow>(
        `SELECT id, project_id, task_id, environment, reason, status, rollback_ref, rollback_commit,
           rollback_digest, rollback_operation_id, rollback_status
          FROM owf_incidents WHERE workspace_id = $1 AND ${where}`,
        [workspaceId, ...params]
      )
    ).rows[0];
  const incident = async (incidentId: string) => {
    const row = await incidentOf('id = $2', [incidentId]);
    if (!row) throw new FactoryError('not_found', `incident ${incidentId} not found`);
    return row;
  };
  const approverOnly = (approver: string, what: string) => {
    if (!control.policy.approvers.includes(approver))
      throw deny(
        `${approver} may not ${what} under ${control.policy.id}@${control.policy.version}`
      );
  };

  /** The outcome a recorded verdict stands for; finishes the task's move if it was cut short. */
  async function recorded(taskId: string, environment: string, status: 'pass' | 'fail') {
    if (status === 'pass') {
      const taskStatus = await moveFrom(taskId, 'POST_DEPLOY_VERIFY', 'DONE', 'verified');
      return { outcome: 'passed', taskId, taskStatus } as const;
    }
    const row = (await incidentOf('task_id = $2 AND environment = $3', [
      taskId,
      environment,
    ])) as IncidentRow;
    const rollback =
      row.rollback_ref && row.rollback_commit && row.rollback_digest
        ? { ref: row.rollback_ref, commit: row.rollback_commit, digest: row.rollback_digest }
        : undefined;
    const taskStatus = await moveFrom(
      taskId,
      'POST_DEPLOY_VERIFY',
      rollback ? 'ROLLBACK_REQUIRED' : 'INCIDENT',
      `incident:${row.reason}`
    );
    return {
      outcome: 'incident',
      taskId,
      incidentId: row.id,
      reason: row.reason,
      taskStatus,
      ...(rollback ? { rollback } : {}),
    } as const;
  }

  return {
    async verify(input: { taskId: string; environment: string }): Promise<VerificationOutcome> {
      const env = control.environment(input.environment);
      const deployment = (
        await db.query<DeploymentRow>(
          `SELECT project_id, status, target_commit, artifact_digest, operation_id FROM owf_deployments
            WHERE workspace_id = $1 AND task_id = $2 AND environment = $3`,
          [workspaceId, input.taskId, env.name]
        )
      ).rows[0];
      if (!deployment)
        throw new FactoryError(
          'not_found',
          `task ${input.taskId} has no deployment to ${env.name}`
        );
      if (IN_FLIGHT.has(deployment.status))
        return { outcome: 'waiting', taskId: input.taskId, reason: 'deployment_in_progress' };
      const verdict = (
        await db.query<{ status: 'pass' | 'fail' }>(
          `SELECT status FROM owf_deploy_verifications
            WHERE workspace_id = $1 AND task_id = $2 AND environment = $3`,
          [workspaceId, input.taskId, env.name]
        )
      ).rows[0];
      if (verdict) return recorded(input.taskId, env.name, verdict.status);
      const task = await taskRow(input.taskId);
      if (task.status !== 'POST_DEPLOY_VERIFY')
        throw new FactoryError(
          'invalid_transition',
          `task ${input.taskId} is ${task.status}, not POST_DEPLOY_VERIFY`
        );

      let reason: IncidentReason | undefined;
      let observed: { commit: string; digest: string } | undefined;
      let checks: SmokeCheck[] = [];
      if (deployment.status !== 'succeeded') reason = 'deployment_failed';
      else {
        observed = await options.probe.running(env.name);
        if (
          observed?.commit !== deployment.target_commit ||
          observed?.digest !== deployment.artifact_digest
        )
          reason = 'version_mismatch';
        else {
          const smoke = await options.smoke.run({
            environment: env.name,
            targetCommit: deployment.target_commit,
            artifactDigest: deployment.artifact_digest,
          });
          checks = smoke.checks;
          if (smoke.status === 'pending')
            return { outcome: 'waiting', taskId: input.taskId, reason: 'smoke_pending' };
          if (smoke.status !== 'pass' || smoke.checks.some(c => !c.ok)) reason = 'smoke_failed';
        }
      }

      const at = now();
      // A rollback is proposed only when the failed deployment is live and a good one preceded it.
      const previous =
        reason && deployment.status === 'succeeded' && env.rollback
          ? (
              await db.query<{
                operation_id: string;
                target_commit: string;
                artifact_digest: string;
              }>(
                `SELECT d.operation_id, d.target_commit, d.artifact_digest FROM owf_deployments d
                  JOIN owf_deploy_verifications v ON v.workspace_id = d.workspace_id
                    AND v.task_id = d.task_id AND v.environment = d.environment AND v.status = 'pass'
                  WHERE d.workspace_id = $1 AND d.project_id = $2 AND d.environment = $3
                    AND d.task_id <> $4
                  ORDER BY d.updated_at DESC, v.verified_at DESC`,
                [workspaceId, deployment.project_id, env.name, input.taskId]
              )
            ).rows[0]
          : undefined;
      const incidentId = newId();
      await db.withTransaction(async query => {
        await query(
          `INSERT INTO owf_deploy_verifications (workspace_id, task_id, environment, status,
             observed_commit, observed_digest, checks, verified_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            workspaceId,
            input.taskId,
            env.name,
            reason ? 'fail' : 'pass',
            observed?.commit ?? null,
            observed?.digest ?? null,
            JSON.stringify(checks),
            at,
          ]
        );
        if (!reason) return;
        await query(
          `INSERT INTO owf_incidents (workspace_id, id, project_id, task_id, environment, reason, status,
             rollback_ref, rollback_commit, rollback_digest, rollback_status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, $8, $9, $10, $11, $11)`,
          [
            workspaceId,
            incidentId,
            deployment.project_id,
            input.taskId,
            env.name,
            reason,
            previous?.operation_id ?? null,
            previous?.target_commit ?? null,
            previous?.artifact_digest ?? null,
            previous ? 'proposed' : null,
            at,
          ]
        );
        await query(
          `INSERT INTO owf_environment_pauses (workspace_id, project_id, environment, incident_id, paused_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (workspace_id, project_id, environment) DO NOTHING`,
          [workspaceId, deployment.project_id, env.name, incidentId, at]
        );
      });
      if (reason) {
        const failed = checks.filter(c => !c.ok).map(c => `${c.name}: ${c.detail ?? 'failed'}`);
        await options.notifier.notify(
          {
            recipient: options.recipient ?? 'owner',
            subject: `Incident on ${env.name}: ${task.external_id} (${reason})`,
            body: [
              `Deployment of ${deployment.target_commit} as ${deployment.artifact_digest} to ${env.name} failed verification: ${reason}.`,
              observed ? `Running: ${observed.commit} as ${observed.digest}.` : '',
              ...failed,
              `${env.name} is paused: no deployment until an approver resumes it.`,
              previous
                ? `Proposed rollback to ${previous.target_commit} (${previous.artifact_digest}); an approver must ask for it.`
                : 'No rollback is proposed.',
            ]
              .filter(Boolean)
              .join('\n'),
            links: [],
          },
          `owf-incident/${incidentId}`
        );
      }
      return recorded(input.taskId, env.name, reason ? 'fail' : 'pass');
    },

    /** Run an incident's proposed rollback; an approver must ask. Repeats follow the same one. */
    async rollback(input: { incidentId: string; approver: string }) {
      approverOnly(input.approver, 'roll back');
      const row = await incident(input.incidentId);
      if (row.status !== 'open') throw deny(`incident ${row.id} is ${row.status}`);
      if (!row.rollback_ref || !row.rollback_commit || !row.rollback_digest)
        throw new FactoryError('validation_failed', `incident ${row.id} proposes no rollback`);
      if (row.rollback_operation_id) return this.followRollback(row.id);
      const at = now();
      await db.query(
        `UPDATE owf_incidents SET rollback_status = 'starting', rollback_approver = $3, updated_at = $4
          WHERE workspace_id = $1 AND id = $2 AND rollback_operation_id IS NULL`,
        [workspaceId, row.id, input.approver, at]
      );
      const provider = await control.providerFor(row.environment);
      const { operationId } = await provider.rollback(
        {
          taskId: row.task_id,
          environment: row.environment,
          targetCommit: row.rollback_commit,
          artifactDigest: row.rollback_digest,
          rollbackRef: row.rollback_ref,
        },
        `owf-rollback/${row.id}`
      );
      await db.query(
        `UPDATE owf_incidents SET rollback_operation_id = $3, rollback_status = 'pending', updated_at = $4
          WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, row.id, operationId, now()]
      );
      return { incidentId: row.id, operationId, status: 'pending' as const };
    },

    /** Follow a started rollback; a successful one marks the failed deployment rolled back. */
    async followRollback(incidentId: string) {
      const row = await incident(incidentId);
      if (!row.rollback_operation_id)
        throw new FactoryError('not_found', `incident ${row.id} has no rollback running`);
      const operationId = row.rollback_operation_id;
      if (row.rollback_status === 'succeeded' || row.rollback_status === 'failed')
        return { incidentId: row.id, operationId, status: row.rollback_status };
      const provider = await control.providerFor(row.environment);
      const status = await provider.getStatus(operationId);
      if (status === 'rolled_back')
        throw new FactoryError('internal', `rollback ${operationId} reports rolled_back`);
      await db.withTransaction(async query => {
        await query(
          `UPDATE owf_incidents SET rollback_status = $3, updated_at = $4 WHERE workspace_id = $1 AND id = $2`,
          [workspaceId, row.id, status, now()]
        );
        if (status === 'succeeded')
          await query(
            `UPDATE owf_deployments SET status = 'rolled_back', updated_at = $4
              WHERE workspace_id = $1 AND task_id = $2 AND environment = $3`,
            [workspaceId, row.task_id, row.environment, now()]
          );
      });
      return { incidentId: row.id, operationId, status };
    },

    /** Resolve an incident and lift its pause; an approver must, with no rollback in flight. */
    async resume(input: { incidentId: string; approver: string }) {
      approverOnly(input.approver, 'resume an environment');
      const row = await incident(input.incidentId);
      if (row.rollback_status && IN_FLIGHT.has(row.rollback_status))
        throw new FactoryError(
          'conflict',
          `incident ${row.id}'s rollback is still ${row.rollback_status}`
        );
      const at = now();
      await db.withTransaction(async query => {
        await query(
          `UPDATE owf_incidents SET status = 'resolved', resolved_by = $3, updated_at = $4
            WHERE workspace_id = $1 AND id = $2`,
          [workspaceId, row.id, input.approver, at]
        );
        await query(
          `DELETE FROM owf_environment_pauses
            WHERE workspace_id = $1 AND project_id = $2 AND environment = $3 AND incident_id = $4`,
          [workspaceId, row.project_id, row.environment, row.id]
        );
      });
      return { incidentId: row.id, status: 'resolved' as const };
    },
  };
}
