import { FactoryError, canonicalJson, newId } from '@archon/factory-contracts';
import type { FactoryDb } from './db';
import { appendEvent } from './events';

/**
 * Delivery approvals, deliveries and notifications, bound to one workspace.
 *
 * An approval names the sha256 digest of the exact content a human approved
 * for a task; a delivery must cite the approval of the digest it delivers, so
 * changed content needs a new approval. Approving the same digest again returns
 * the first approval. Deliveries and notifications are idempotent per key: the
 * same key with the same content returns the first record, with different
 * content a `conflict`. Approvals and deliveries append audit events.
 */

const DIGEST = /^[0-9a-f]{64}$/;

export interface DeliveryApproval {
  id: string;
  taskId: string;
  digest: string;
  decidedBy: string;
  decidedAt: string;
}

export interface DeliveryRecord {
  id: string;
  taskId: string;
  target: string;
  digest: string;
  approvalId: string;
  location: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface StoredNotification {
  id: string;
  channel: string;
  recipient: string;
  subject: string;
  body: string;
  links: { label: string; url: string }[];
  createdAt: string;
}

type RepositoryOptions = { clock?: () => Date; eventDestinations?: readonly string[] };

export function deliveryRepository(
  db: FactoryDb,
  workspaceId: string,
  options: RepositoryOptions = {}
) {
  const now = () => (options.clock ?? (() => new Date()))().toISOString();
  const destinations = options.eventDestinations ?? ['audit'];
  const approvalFrom = (r: Record<string, string>): DeliveryApproval => ({
    id: r.id as string,
    taskId: r.task_id as string,
    digest: r.digest as string,
    decidedBy: r.decided_by as string,
    decidedAt: r.decided_at as string,
  });
  const deliveryFrom = (r: Record<string, string>): DeliveryRecord => ({
    id: r.id as string,
    taskId: r.task_id as string,
    target: r.target as string,
    digest: r.digest as string,
    approvalId: r.approval_id as string,
    location: r.location as string,
    detail: JSON.parse(r.detail as string) as Record<string, unknown>,
    createdAt: r.created_at as string,
  });

  return {
    /** Record that `decidedBy` approved delivering exactly `digest` for the task. */
    async approve(taskId: string, digest: string, decidedBy: string): Promise<DeliveryApproval> {
      if (!DIGEST.test(digest))
        throw new FactoryError('validation_failed', 'the digest must be a sha256 hex digest');
      if (!decidedBy.trim())
        throw new FactoryError('validation_failed', 'an approval needs who approved it');
      return db.withTransaction(async query => {
        const task = (
          await query<{ id: string }>(
            'SELECT id FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
            [workspaceId, taskId]
          )
        ).rows[0];
        if (!task)
          throw new FactoryError('not_found', `task ${taskId} not found in this workspace`);
        const existing = (
          await query<Record<string, string>>(
            'SELECT * FROM owf_delivery_approvals WHERE workspace_id = $1 AND task_id = $2 AND digest = $3',
            [workspaceId, taskId, digest]
          )
        ).rows[0];
        if (existing) return approvalFrom(existing);
        const approval: DeliveryApproval = {
          id: newId(),
          taskId,
          digest,
          decidedBy: decidedBy.trim(),
          decidedAt: now(),
        };
        await query(
          `INSERT INTO owf_delivery_approvals (id, workspace_id, task_id, digest, decided_by, decided_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [approval.id, workspaceId, taskId, digest, approval.decidedBy, approval.decidedAt]
        );
        await appendEvent(query, workspaceId, {
          destinations,
          event: {
            schemaVersion: 1,
            id: newId(),
            aggregateId: taskId,
            aggregateVersion: 1,
            correlationId: approval.id,
            kind: 'delivery.approved',
            timestamp: approval.decidedAt,
            payload: { digest, decidedBy: approval.decidedBy },
            idempotencyKey: `delivery.approved:${approval.id}`,
          },
        });
        return approval;
      });
    },

    async findApproval(taskId: string, digest: string): Promise<DeliveryApproval | undefined> {
      const { rows } = await db.query<Record<string, string>>(
        'SELECT * FROM owf_delivery_approvals WHERE workspace_id = $1 AND task_id = $2 AND digest = $3',
        [workspaceId, taskId, digest]
      );
      return rows[0] ? approvalFrom(rows[0]) : undefined;
    },

    async approvals(taskId: string): Promise<DeliveryApproval[]> {
      const { rows } = await db.query<Record<string, string>>(
        'SELECT * FROM owf_delivery_approvals WHERE workspace_id = $1 AND task_id = $2 ORDER BY decided_at, id',
        [workspaceId, taskId]
      );
      return rows.map(approvalFrom);
    },

    async byIdempotencyKey(key: string): Promise<DeliveryRecord | undefined> {
      const { rows } = await db.query<Record<string, string>>(
        'SELECT * FROM owf_deliveries WHERE workspace_id = $1 AND idempotency_key = $2',
        [workspaceId, key]
      );
      return rows[0] ? deliveryFrom(rows[0]) : undefined;
    },

    /** Record a delivery made under `approvalId`; idempotent per key. */
    async record(
      input: Omit<DeliveryRecord, 'id' | 'createdAt'>,
      idempotencyKey: string
    ): Promise<DeliveryRecord> {
      return db.withTransaction(async query => {
        const approval = (
          await query<Record<string, string>>(
            'SELECT * FROM owf_delivery_approvals WHERE workspace_id = $1 AND id = $2',
            [workspaceId, input.approvalId]
          )
        ).rows[0];
        if (!approval || approval.task_id !== input.taskId || approval.digest !== input.digest) {
          throw new FactoryError(
            'policy_denied',
            `no approval of ${input.digest} for task ${input.taskId}`
          );
        }
        const existing = (
          await query<Record<string, string>>(
            'SELECT * FROM owf_deliveries WHERE workspace_id = $1 AND idempotency_key = $2',
            [workspaceId, idempotencyKey]
          )
        ).rows[0];
        if (existing) {
          const record = deliveryFrom(existing);
          if (
            record.taskId === input.taskId &&
            record.digest === input.digest &&
            record.target === input.target
          )
            return record;
          throw new FactoryError(
            'conflict',
            `idempotency key ${idempotencyKey} was used for another delivery`
          );
        }
        const record: DeliveryRecord = { ...input, id: newId(), createdAt: now() };
        await query(
          `INSERT INTO owf_deliveries (id, workspace_id, task_id, target, digest, approval_id, location, detail,
            idempotency_key, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            record.id,
            workspaceId,
            record.taskId,
            record.target,
            record.digest,
            record.approvalId,
            record.location,
            canonicalJson(record.detail),
            idempotencyKey,
            record.createdAt,
          ]
        );
        await appendEvent(query, workspaceId, {
          destinations,
          event: {
            schemaVersion: 1,
            id: newId(),
            aggregateId: record.taskId,
            aggregateVersion: 1,
            correlationId: record.approvalId,
            kind: 'delivery.delivered',
            timestamp: record.createdAt,
            payload: { deliveryId: record.id, digest: record.digest, location: record.location },
            idempotencyKey: `delivery.delivered:${record.id}`,
          },
        });
        return record;
      });
    },

    async get(id: string): Promise<DeliveryRecord | undefined> {
      const { rows } = await db.query<Record<string, string>>(
        'SELECT * FROM owf_deliveries WHERE workspace_id = $1 AND id = $2',
        [workspaceId, id]
      );
      return rows[0] ? deliveryFrom(rows[0]) : undefined;
    },

    async listByTask(taskId: string): Promise<DeliveryRecord[]> {
      const { rows } = await db.query<Record<string, string>>(
        'SELECT * FROM owf_deliveries WHERE workspace_id = $1 AND task_id = $2 ORDER BY created_at, id',
        [workspaceId, taskId]
      );
      return rows.map(deliveryFrom);
    },
  };
}
export type DeliveryRepository = ReturnType<typeof deliveryRepository>;

export function notificationRepository(
  db: FactoryDb,
  workspaceId: string,
  options: RepositoryOptions = {}
) {
  const now = () => (options.clock ?? (() => new Date()))().toISOString();
  const from = (r: Record<string, string>): StoredNotification => ({
    id: r.id as string,
    channel: r.channel as string,
    recipient: r.recipient as string,
    subject: r.subject as string,
    body: r.body as string,
    links: JSON.parse(r.links as string) as StoredNotification['links'],
    createdAt: r.created_at as string,
  });
  return {
    async create(
      input: Omit<StoredNotification, 'id' | 'createdAt'>,
      idempotencyKey: string
    ): Promise<StoredNotification> {
      if (!input.recipient.trim() || !input.subject.trim()) {
        throw new FactoryError(
          'validation_failed',
          'a notification needs a recipient and a subject'
        );
      }
      return db.withTransaction(async query => {
        const existing = (
          await query<Record<string, string>>(
            'SELECT * FROM owf_notifications WHERE workspace_id = $1 AND idempotency_key = $2',
            [workspaceId, idempotencyKey]
          )
        ).rows[0];
        if (existing) {
          const stored = from(existing);
          const same =
            canonicalJson({ ...input }) ===
            canonicalJson({
              channel: stored.channel,
              recipient: stored.recipient,
              subject: stored.subject,
              body: stored.body,
              links: stored.links,
            });
          if (same) return stored;
          throw new FactoryError(
            'conflict',
            `idempotency key ${idempotencyKey} was used for another notification`
          );
        }
        const stored: StoredNotification = { ...input, id: newId(), createdAt: now() };
        await query(
          `INSERT INTO owf_notifications (id, workspace_id, channel, recipient, subject, body, links, idempotency_key,
            created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            stored.id,
            workspaceId,
            stored.channel,
            stored.recipient,
            stored.subject,
            stored.body,
            JSON.stringify(stored.links),
            idempotencyKey,
            stored.createdAt,
          ]
        );
        return stored;
      });
    },
    async list(): Promise<StoredNotification[]> {
      const { rows } = await db.query<Record<string, string>>(
        'SELECT * FROM owf_notifications WHERE workspace_id = $1 ORDER BY created_at, id',
        [workspaceId]
      );
      return rows.map(from);
    },
  };
}
export type NotificationRepository = ReturnType<typeof notificationRepository>;
