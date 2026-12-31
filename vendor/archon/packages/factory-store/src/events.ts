import {
  type DomainEvent,
  FactoryError,
  eventSchema,
  newId,
  parseVersioned,
} from '@archon/factory-contracts';
import type { FactoryDb, FactoryQuery } from './db';

/**
 * Domain events and their outbox rows, written by the same transaction as the
 * change they record. A dispatcher reads due outbox rows later and delivers them;
 * if the transaction rolls back, neither the change, nor the event, nor any outbox
 * row exists, so nothing is ever sent for a change that did not happen.
 */

export interface PendingEvent {
  event: DomainEvent;
  /** Where the dispatcher must deliver it, e.g. `audit`, `github`, `slack`. */
  destinations: readonly string[];
}

export interface AppendResult {
  eventId: string;
  outboxIds: string[];
  /** True when an event with the same idempotency key already existed; nothing was written. */
  duplicate: boolean;
}

/**
 * Append one event and an outbox row per destination using the caller's
 * transaction `query`. An event whose idempotency key this workspace already
 * recorded is not written again (`duplicate: true`), so a retried mutation does
 * not emit twice.
 */
export async function appendEvent(
  query: FactoryQuery,
  workspaceId: string,
  pending: PendingEvent
): Promise<AppendResult> {
  const event = parseVersioned(eventSchema, pending.event, 'event');
  if (
    pending.destinations.length === 0 ||
    new Set(pending.destinations).size !== pending.destinations.length
  ) {
    throw new FactoryError('validation_failed', 'an event needs distinct destinations');
  }
  const existing = await query<{ id: string }>(
    'SELECT id FROM owf_events WHERE workspace_id = $1 AND idempotency_key = $2',
    [workspaceId, event.idempotencyKey]
  );
  if (existing.rows[0]) {
    return { eventId: existing.rows[0].id, outboxIds: [], duplicate: true };
  }
  await query(
    `INSERT INTO owf_events (id, workspace_id, aggregate_id, aggregate_version, correlation_id, causation_id, kind,
      timestamp, payload, payload_ref, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      event.id,
      workspaceId,
      event.aggregateId,
      event.aggregateVersion,
      event.correlationId,
      event.causationId ?? null,
      event.kind,
      event.timestamp,
      event.payload === undefined ? null : JSON.stringify(event.payload),
      event.payloadRef ?? null,
      event.idempotencyKey,
    ]
  );
  const outboxIds: string[] = [];
  for (const destination of pending.destinations) {
    const id = newId();
    await query(
      `INSERT INTO owf_outbox (id, workspace_id, event_id, destination, dispatch_state, attempts, next_attempt_at,
        idempotency_key)
       VALUES ($1, $2, $3, $4, 'pending', 0, $5, $6)`,
      [id, workspaceId, event.id, destination, event.timestamp, event.idempotencyKey]
    );
    outboxIds.push(id);
  }
  return { eventId: event.id, outboxIds, duplicate: false };
}

/**
 * Run a mutation and append the events it returns in one transaction. Any throw,
 * from the mutation or from writing an event, rolls everything back.
 */
export async function mutateWithEvents<T>(
  db: FactoryDb,
  workspaceId: string,
  mutation: (query: FactoryQuery) => Promise<{ result: T; events: readonly PendingEvent[] }>
): Promise<{ result: T; appended: AppendResult[] }> {
  return db.withTransaction(async query => {
    const { result, events } = await mutation(query);
    const appended: AppendResult[] = [];
    for (const pending of events) appended.push(await appendEvent(query, workspaceId, pending));
    return { result, appended };
  });
}

export interface OutboxEntry {
  id: string;
  workspaceId: string;
  eventId: string;
  destination: string;
  attempts: number;
  idempotencyKey: string;
  event: DomainEvent;
}

interface OutboxJoinRow {
  id: string;
  workspace_id: string;
  event_id: string;
  destination: string;
  attempts: number;
  idempotency_key: string;
  aggregate_id: string;
  aggregate_version: number;
  correlation_id: string;
  causation_id: string | null;
  kind: string;
  timestamp: string;
  payload: string | null;
  payload_ref: string | null;
}

/** Outbox rows due for delivery at `now` (pending, or failed and past their retry time), oldest first. */
export async function dueOutbox(db: FactoryDb, now: string, limit = 100): Promise<OutboxEntry[]> {
  const { rows } = await db.query<OutboxJoinRow>(
    `SELECT o.id, o.workspace_id, o.event_id, o.destination, o.attempts, o.idempotency_key,
       e.aggregate_id, e.aggregate_version, e.correlation_id, e.causation_id, e.kind, e.timestamp, e.payload, e.payload_ref
     FROM owf_outbox o JOIN owf_events e ON e.workspace_id = o.workspace_id AND e.id = o.event_id
     WHERE o.dispatch_state IN ('pending', 'failed') AND o.next_attempt_at <= $1
     ORDER BY o.next_attempt_at, o.id
     LIMIT $2`,
    [now, limit]
  );
  return rows.map(row => ({
    id: row.id,
    workspaceId: row.workspace_id,
    eventId: row.event_id,
    destination: row.destination,
    attempts: row.attempts,
    idempotencyKey: row.idempotency_key,
    event: parseVersioned(
      eventSchema,
      {
        schemaVersion: 1,
        id: row.event_id,
        aggregateId: row.aggregate_id,
        aggregateVersion: row.aggregate_version,
        correlationId: row.correlation_id,
        ...(row.causation_id ? { causationId: row.causation_id } : {}),
        kind: row.kind,
        timestamp: row.timestamp,
        ...(row.payload !== null ? { payload: JSON.parse(row.payload) } : {}),
        ...(row.payload_ref ? { payloadRef: row.payload_ref } : {}),
        idempotencyKey: row.idempotency_key,
      },
      'stored event'
    ),
  }));
}

/** Record a delivery. Only a row still waiting is changed; returns whether it was. */
export async function markDispatched(db: FactoryDb, outboxId: string): Promise<boolean> {
  const result = await db.query(
    `UPDATE owf_outbox SET dispatch_state = 'dispatched', attempts = attempts + 1, last_error = NULL
     WHERE id = $1 AND dispatch_state IN ('pending', 'failed')`,
    [outboxId]
  );
  return result.rowCount === 1;
}

/**
 * Record a failed delivery: retry at `nextAttemptAt`, or mark the row `dead` once
 * it has used `maxAttempts`.
 */
export async function markFailed(
  db: FactoryDb,
  outboxId: string,
  error: string,
  nextAttemptAt: string,
  maxAttempts: number
): Promise<'failed' | 'dead' | 'unchanged'> {
  return db.withTransaction(async query => {
    const { rows } = await query<{ attempts: number }>(
      `SELECT attempts FROM owf_outbox WHERE id = $1 AND dispatch_state IN ('pending', 'failed')`,
      [outboxId]
    );
    if (!rows[0]) return 'unchanged';
    const attempts = rows[0].attempts + 1;
    const state = attempts >= maxAttempts ? 'dead' : 'failed';
    await query(
      `UPDATE owf_outbox SET dispatch_state = $2, attempts = $3, last_error = $4, next_attempt_at = $5 WHERE id = $1`,
      [outboxId, state, attempts, error.slice(0, 4000), state === 'dead' ? null : nextAttemptAt]
    );
    return state;
  });
}
