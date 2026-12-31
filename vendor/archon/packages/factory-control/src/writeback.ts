import {
  FactoryError,
  type SourceRef,
  type TaskPatch,
  type TaskSourceAdapter,
  type TaskStatus,
  newId,
  sourceRefSchema,
  taskPatchSchema,
} from '@archon/factory-contracts';
import {
  type FactoryDb,
  type FactoryQuery,
  type OutboxEntry,
  appendEvent,
  dueOutbox,
  markDispatched,
  markFailed,
} from '@archon/factory-store';

/**
 * Write-back to task sources through the outbox (P05-03b).
 *
 * A change OWF wants in a source is recorded as a `source.task_update_requested`
 * event in the same transaction as the OWF change that caused it, with one outbox
 * row for the source's destination. The dispatcher delivers due rows later, so a
 * source that is down never blocks or rolls back OWF's own state:
 *
 * - success → `dispatched`;
 * - a retryable failure → `failed`, due again after an exponential backoff (or the
 *   source's `retryAfterMs`), until `maxAttempts`, then `dead`;
 * - a final failure (e.g. `version_conflict`: someone changed the task) → `dead`
 *   at once, with the error kept for an operator.
 *
 * Delivery is at least once: a crash after the source accepted a write but before
 * the row was marked delivers it again. The row's idempotency key is the write's
 * key, and a source that can recognise a write it already holds (Atelier
 * re-reads the task) turns the second delivery into a no-op.
 */

export const SOURCE_UPDATE_EVENT = 'source.task_update_requested';

interface UpdatePayload {
  ref: SourceRef;
  patch: TaskPatch;
  expectedVersion: string;
}

function parseUpdatePayload(value: unknown): UpdatePayload | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const keys = Object.keys(raw).sort().join(',');
  const ref = sourceRefSchema.safeParse(raw.ref);
  const patch = taskPatchSchema.safeParse(raw.patch);
  const version = raw.expectedVersion;
  if (keys !== 'expectedVersion,patch,ref' || !ref.success || !patch.success) return undefined;
  if (typeof version !== 'string' || version.length === 0 || version.length > 256) return undefined;
  return { ref: ref.data, patch: patch.data, expectedVersion: version };
}

export interface SourceUpdateRequest {
  /** The OWF task the update belongs to (the event's aggregate). */
  taskId: string;
  /** The task's aggregate version after the OWF change that asks for this write. */
  aggregateVersion: number;
  /** The outbox destination: the source's name, e.g. `atelier`. */
  destination: string;
  ref: SourceRef;
  patch: TaskPatch;
  expectedVersion: string;
  idempotencyKey: string;
  correlationId?: string;
  now: string;
}

/** Record a source write inside the caller's transaction. A repeated key writes nothing. */
export async function requestSourceUpdate(
  query: FactoryQuery,
  workspaceId: string,
  request: SourceUpdateRequest
): Promise<{ eventId: string; duplicate: boolean }> {
  const payload = parseUpdatePayload({
    ref: request.ref,
    patch: request.patch,
    expectedVersion: request.expectedVersion,
  });
  if (!payload) throw new FactoryError('validation_failed', 'invalid source update request');
  const result = await appendEvent(query, workspaceId, {
    event: {
      schemaVersion: 1,
      id: newId(),
      aggregateId: request.taskId,
      aggregateVersion: request.aggregateVersion,
      correlationId: request.correlationId ?? newId(),
      kind: SOURCE_UPDATE_EVENT,
      timestamp: request.now,
      payload: { ...payload },
      idempotencyKey: request.idempotencyKey,
    },
    destinations: [request.destination],
  });
  return { eventId: result.eventId, duplicate: result.duplicate };
}

export type OutboxHandler = (entry: OutboxEntry) => Promise<void>;

/** Delivers `source.task_update_requested` rows to one task source. */
export function taskSourceWriteHandler(source: TaskSourceAdapter): OutboxHandler {
  return async entry => {
    if (entry.event.kind !== SOURCE_UPDATE_EVENT) {
      throw new FactoryError(
        'validation_failed',
        `${source.source} cannot deliver ${entry.event.kind}`,
        false
      );
    }
    const parsed = parseUpdatePayload(entry.event.payload);
    if (!parsed) {
      throw new FactoryError('validation_failed', 'malformed source update payload', false);
    }
    const { ref, patch, expectedVersion } = parsed;
    if (ref.source !== source.source) {
      throw new FactoryError(
        'cross_scope_reference',
        `a ${ref.source} write reached the ${source.source} handler`,
        false
      );
    }
    await source.updateTask(ref, patch, expectedVersion, entry.idempotencyKey);
  };
}

/** OWF statuses written back to a source by default: in review, and done. */
export const DEFAULT_SYNCED_STATUSES: readonly TaskStatus[] = ['WAITING_USER_REVIEW', 'DONE'];

/**
 * Delivers `task.status_changed` rows to the task's source (P05-05b): a status
 * in `statuses` becomes a compare-and-set write of that status, against the
 * source version OWF last saw (`external_version`), keyed by the event. The
 * source's binding maps the OWF status to its own (Atelier's `statusMap`); an
 * unmapped status is a configuration error kept on the row.
 *
 * - A task of another source, a status not synced, or a task that has already
 *   moved to another status (a later event carries it) is a no-op.
 * - After the write, `external_version` becomes the source's new version, so the
 *   next poll does not read OWF's own write as a change, and the next sync
 *   compares against it. The OWF aggregate version does not move: nothing in
 *   OWF's own state changed.
 * - A person's change in the source since OWF last read it is a
 *   `version_conflict`: the row goes dead with the error and nothing is overwritten.
 */
export function sourceStatusHandler(
  db: FactoryDb,
  source: TaskSourceAdapter,
  options: { statuses?: readonly TaskStatus[] } = {}
): OutboxHandler {
  const statuses = new Set<string>(options.statuses ?? DEFAULT_SYNCED_STATUSES);
  return async entry => {
    if (entry.event.kind !== 'task.status_changed') {
      throw new FactoryError(
        'validation_failed',
        `the ${source.source} status sync cannot deliver ${entry.event.kind}`,
        false
      );
    }
    const to = (entry.event.payload as { to?: unknown } | undefined)?.to;
    if (typeof to !== 'string') {
      throw new FactoryError('validation_failed', 'malformed status change payload', false);
    }
    if (!statuses.has(to)) return;
    const { rows } = await db.query<{
      source_type: string;
      external_id: string;
      external_version: string;
      status: string;
    }>(
      `SELECT source_type, external_id, external_version, status FROM owf_tasks
       WHERE workspace_id = $1 AND id = $2`,
      [entry.workspaceId, entry.event.aggregateId]
    );
    const task = rows[0];
    if (!task) {
      throw new FactoryError(
        'not_found',
        `task ${entry.event.aggregateId} is not in this workspace`,
        false
      );
    }
    if (task.source_type !== source.source || task.status !== to) return;
    const updated = await source.updateTask(
      { source: source.source, externalId: task.external_id },
      { status: to as TaskStatus },
      task.external_version,
      entry.idempotencyKey
    );
    await db.query(
      `UPDATE owf_tasks SET external_version = $4
       WHERE workspace_id = $1 AND id = $2 AND external_version = $3`,
      [entry.workspaceId, entry.event.aggregateId, task.external_version, updated.externalVersion]
    );
  };
}

export interface OutboxDispatchOptions {
  /** Destination → handler. Rows of other destinations are left for their own dispatcher. */
  handlers: Readonly<Record<string, OutboxHandler>>;
  clock?: () => Date;
  /** Rows read per run. Default 100. */
  limit?: number;
  /** Deliveries per row, the first included. Default 5. */
  maxAttempts?: number;
  /** Backoff before attempt n+1 is base × 2^(n-1), capped at one hour. Default 30 s. */
  retryBaseMs?: number;
  /** Stops before the next row once aborted; the row in flight finishes. */
  signal?: AbortSignal;
  /**
   * Values never written to a row's `last_error` (tokens, keys): each is replaced
   * by `[redacted]`. Adapters redact their own secrets too; this is the backstop
   * for an error from a library that echoes a credential.
   */
  secrets?: readonly string[];
}

export interface OutboxDispatchReport {
  dispatched: string[];
  failed: { outboxId: string; code: string; state: 'failed' | 'dead' | 'unchanged' }[];
  /** Due rows no handler here owns. */
  skipped: string[];
  cancelled: boolean;
}

export async function dispatchOutbox(
  db: FactoryDb,
  options: OutboxDispatchOptions
): Promise<OutboxDispatchReport> {
  const clock = options.clock ?? (() => new Date());
  const maxAttempts = options.maxAttempts ?? 5;
  const base = options.retryBaseMs ?? 30_000;
  const report: OutboxDispatchReport = {
    dispatched: [],
    failed: [],
    skipped: [],
    cancelled: false,
  };
  const due = await dueOutbox(db, clock().toISOString(), options.limit ?? 100);
  for (const entry of due) {
    if (options.signal?.aborted) {
      report.cancelled = true;
      break;
    }
    const handler = Object.hasOwn(options.handlers, entry.destination)
      ? options.handlers[entry.destination]
      : undefined;
    if (!handler) {
      report.skipped.push(entry.id);
      continue;
    }
    try {
      await handler(entry);
      if (await markDispatched(db, entry.id)) report.dispatched.push(entry.id);
    } catch (error) {
      const failure =
        error instanceof FactoryError
          ? error
          : new FactoryError(
              'internal',
              error instanceof Error ? error.message : String(error),
              true
            );
      const hinted = Number(
        (failure.details as { retryAfterMs?: unknown } | undefined)?.retryAfterMs
      );
      const backoff = Math.min(3_600_000, base * 2 ** entry.attempts);
      const delay = Number.isFinite(hinted) && hinted > 0 ? Math.max(hinted, backoff) : backoff;
      const state = await markFailed(
        db,
        entry.id,
        redact(`${failure.code}: ${failure.message}`, options.secrets ?? []),
        new Date(clock().getTime() + delay).toISOString(),
        failure.retryable ? maxAttempts : 1
      );
      report.failed.push({ outboxId: entry.id, code: failure.code, state });
    }
  }
  return report;
}

function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  // Longest first, so a secret that contains another is removed whole.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length >= 4) out = out.split(secret).join('[redacted]');
  }
  return out;
}
