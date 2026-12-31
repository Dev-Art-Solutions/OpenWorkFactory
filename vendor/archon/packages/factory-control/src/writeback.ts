import {
  FactoryError,
  type SourceRef,
  type TaskPatch,
  type TaskSourceAdapter,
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
        `${failure.code}: ${failure.message}`,
        new Date(clock().getTime() + delay).toISOString(),
        failure.retryable ? maxAttempts : 1
      );
      report.failed.push({ outboxId: entry.id, code: failure.code, state });
    }
  }
  return report;
}
