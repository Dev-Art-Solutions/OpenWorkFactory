import {
  type Artifact,
  FactoryError,
  type PublishPolicy,
  type PublishPort,
  type PublishReceipt,
  newId,
  publishPolicySchema,
} from '@archon/factory-contracts';
import { type FactoryDb, type LocalArtifactStore, artifactRepository } from '@archon/factory-store';
import { checkIdempotencyKey } from './idempotency';

/**
 * Restricted external publishing: the content pack's optional publish adapter, and the only
 * way content leaves the factory for an outside channel.
 *
 * Nothing is published by default. `publish` stops at the first reason not to:
 *  - the workspace's publish policy must name the channel, and the exact target on it;
 *  - a channel adapter must be configured for it;
 *  - the artifact must be stored for the task and marked `public`;
 *  - one of the channel's approvers must have approved that exact content (its sha256) for
 *    that channel and target under the current policy version. An approval of other content
 *    for the same place is `stale_approval`; an approver no longer on the policy's list no
 *    longer counts.
 * Then the publication is recorded `starting` and the channel is called with a key derived
 * from the caller's; a lost answer leaves it `starting`, and the retry (checked again
 * against the policy and the approval) calls the channel again under the same key (channels are idempotent on it), never publishing twice. A
 * repeat after success answers the recorded publication without calling the channel. A key
 * reused for another publication is a `conflict`.
 */

export interface PublishApproval {
  approvalId: string;
  digest: string;
}

export interface PublicationRecord extends PublishReceipt {
  publicationId: string;
  digest: string;
}

interface PublicationRow {
  id: string;
  task_id: string;
  channel: string;
  target: string;
  artifact_id: string;
  digest: string;
  approval_id: string;
  status: 'starting' | 'published';
  external_id: string | null;
  location: string | null;
}

export function restrictedPublisher(
  db: FactoryDb,
  workspaceId: string,
  options: {
    policy: unknown;
    channels: Readonly<Record<string, PublishPort>>;
    store: LocalArtifactStore;
    clock?: () => Date;
  }
) {
  const parsed = publishPolicySchema.safeParse(options.policy);
  if (!parsed.success)
    throw new FactoryError(
      'validation_failed',
      `invalid publish policy: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    );
  const policy: PublishPolicy = parsed.data;
  const policyRef = `${policy.id}@${policy.version}`;
  const artifacts = artifactRepository(db, options.store, workspaceId, { clock: options.clock });
  const now = () => (options.clock ?? (() => new Date()))().toISOString();
  const deny = (message: string, details?: Record<string, unknown>) =>
    new FactoryError('policy_denied', message, false, details);

  /** The channel and target, if the policy allows publishing there. */
  const place = (channelId: string, target: string) => {
    const channel = policy.channels.find(c => c.id === channelId);
    if (!channel)
      throw deny(`publishing on ${channelId} is not allowed by ${policyRef}`, {
        channel: channelId,
      });
    if (!channel.targets.includes(target))
      throw deny(`${target} is not an allowed target on ${channelId} under ${policyRef}`, {
        channel: channelId,
        target,
      });
    return channel;
  };

  /** The artifact, stored for this task and marked public. */
  const publicArtifact = async (taskId: string, artifactId: string): Promise<Artifact> => {
    const artifact = await artifacts.get(artifactId);
    if (!artifact || artifact.taskId !== taskId)
      throw new FactoryError(
        'not_found',
        `artifact ${artifactId} is not stored for task ${taskId}`
      );
    if (artifact.sensitivity !== 'public')
      throw deny(`${artifact.name} is ${artifact.sensitivity}; only public content is published`, {
        sensitivity: artifact.sensitivity,
      });
    return artifact;
  };

  const byKey = async (idem: string) =>
    (
      await db.query<PublicationRow>(
        `SELECT id, task_id, channel, target, artifact_id, digest, approval_id, status, external_id, location
           FROM owf_publications WHERE workspace_id = $1 AND idempotency_key = $2`,
        [workspaceId, idem]
      )
    ).rows[0];

  const callChannel = async (port: PublishPort, row: PublicationRow, idem: string) => {
    const artifact = await artifacts.get(row.artifact_id);
    if (!artifact) throw new FactoryError('not_found', `artifact ${row.artifact_id} is gone`);
    // read() verifies the bytes against the digest recorded when they were stored.
    const bytes = await artifacts.read(row.artifact_id);
    const receipt = await port.publish(
      {
        channel: row.channel,
        target: row.target,
        name: artifact.name,
        mime: artifact.mime,
        digest: row.digest,
        bytes,
      },
      `owf-publish:${idem}`
    );
    await db.query(
      `UPDATE owf_publications SET status = 'published', external_id = $1, location = $2, updated_at = $3
        WHERE workspace_id = $4 AND id = $5`,
      [receipt.externalId, receipt.location, now(), workspaceId, row.id]
    );
    return { publicationId: row.id, digest: row.digest, ...receipt };
  };

  return {
    policy,

    /** An approver approves this exact content for this channel and target. */
    async approve(input: {
      taskId: string;
      channel: string;
      target: string;
      artifactId: string;
      approver: string;
    }): Promise<PublishApproval> {
      const channel = place(input.channel, input.target);
      if (!channel.approvers.includes(input.approver))
        throw deny(`${input.approver} may not approve publishing on ${channel.id}`, {
          approver: input.approver,
        });
      const artifact = await publicArtifact(input.taskId, input.artifactId);
      const existing = (
        await db.query<{ id: string }>(
          `SELECT id FROM owf_publish_approvals WHERE workspace_id = $1 AND task_id = $2
             AND channel = $3 AND target = $4 AND digest = $5`,
          [workspaceId, input.taskId, channel.id, input.target, artifact.sha256]
        )
      ).rows[0];
      if (existing) return { approvalId: existing.id, digest: artifact.sha256 };
      const approvalId = newId();
      await db.query(
        `INSERT INTO owf_publish_approvals (workspace_id, id, task_id, channel, target, artifact_id,
           digest, policy_id, policy_version, approver, approved_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          workspaceId,
          approvalId,
          input.taskId,
          channel.id,
          input.target,
          artifact.id,
          artifact.sha256,
          policy.id,
          policy.version,
          input.approver,
          now(),
        ]
      );
      return { approvalId, digest: artifact.sha256 };
    },

    /** Publish approved public content to an allowed target; see the module comment. */
    async publish(
      input: { taskId: string; channel: string; target: string; artifactId: string },
      idem: string
    ): Promise<PublicationRecord> {
      checkIdempotencyKey(idem);
      const previous = await byKey(idem);
      if (
        previous &&
        (previous.task_id !== input.taskId ||
          previous.channel !== input.channel ||
          previous.target !== input.target ||
          previous.artifact_id !== input.artifactId)
      )
        throw new FactoryError(
          'conflict',
          `idempotency key ${idem} was used for another publication`
        );
      if (previous?.status === 'published')
        return {
          publicationId: previous.id,
          digest: previous.digest,
          externalId: previous.external_id as string,
          location: previous.location as string,
        };

      const channel = place(input.channel, input.target);
      const port = options.channels[channel.id];
      if (!port)
        throw new FactoryError(
          'validation_failed',
          `no adapter is configured for channel ${channel.id}`
        );
      const artifact = await publicArtifact(input.taskId, input.artifactId);

      const approvals = (
        await db.query<{ id: string; digest: string; approver: string; policy_version: number }>(
          `SELECT id, digest, approver, policy_version FROM owf_publish_approvals
            WHERE workspace_id = $1 AND task_id = $2 AND channel = $3 AND target = $4 AND policy_id = $5
            ORDER BY approved_at, id`,
          [workspaceId, input.taskId, channel.id, input.target, policy.id]
        )
      ).rows.filter(
        a => Number(a.policy_version) === policy.version && channel.approvers.includes(a.approver)
      );
      const approval = approvals.find(a => a.digest === artifact.sha256);
      if (!approval) {
        if (approvals.length > 0)
          throw new FactoryError(
            'stale_approval',
            `publishing on ${channel.id} was approved for other content, not ${artifact.sha256}`,
            false,
            { approved: approvals.map(a => a.digest), current: artifact.sha256 }
          );
        throw deny(
          `publishing ${artifact.name} to ${input.target} on ${channel.id} needs an approval by ${channel.approvers.join(', ')}`,
          { digest: artifact.sha256 }
        );
      }
      // A started publication is retried only while it is still allowed and approved.
      if (previous) return callChannel(port, previous, idem);
      const stamp = now();
      const row: PublicationRow = {
        id: newId(),
        task_id: input.taskId,
        channel: channel.id,
        target: input.target,
        artifact_id: artifact.id,
        digest: artifact.sha256,
        approval_id: approval.id,
        status: 'starting',
        external_id: null,
        location: null,
      };
      await db.query(
        `INSERT INTO owf_publications (workspace_id, id, task_id, channel, target, artifact_id, digest,
           approval_id, idempotency_key, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'starting', $10, $10)`,
        [
          workspaceId,
          row.id,
          row.task_id,
          row.channel,
          row.target,
          row.artifact_id,
          row.digest,
          row.approval_id,
          idem,
          stamp,
        ]
      );
      return callChannel(port, row, idem);
    },

    /** The task's publications, oldest first. */
    async publications(taskId: string) {
      const rows = await db.query<PublicationRow>(
        `SELECT id, task_id, channel, target, artifact_id, digest, approval_id, status, external_id, location
           FROM owf_publications WHERE workspace_id = $1 AND task_id = $2 ORDER BY created_at, id`,
        [workspaceId, taskId]
      );
      return rows.rows.map(r => ({
        publicationId: r.id,
        channel: r.channel,
        target: r.target,
        digest: r.digest,
        status: r.status,
        location: r.location,
      }));
    },
  };
}
