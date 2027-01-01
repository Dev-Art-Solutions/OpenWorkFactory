import { newId } from '@archon/factory-contracts';
import { type FactoryDb, type FactoryQuery, appendEvent } from '@archon/factory-store';

/**
 * Forge intents in the durable outbox. Before the factory sends a forge mutation whose answer
 * could be lost with the process (a pull request create, a merge), it records the intent in
 * the same transaction as its own in-flight row, as an event with an outbox row for the
 * `forge` destination. The intent is settled once the outcome is recorded. One still pending
 * after a crash is what `forgeRecovery` reconciles, by asking the forge what happened first.
 */

export const FORGE_DESTINATION = 'forge';
export const PR_CREATE_INTENT = 'forge.pr_create_intended';
export const MERGE_INTENT = 'forge.merge_intended';
export type ForgeIntentKind = typeof PR_CREATE_INTENT | typeof MERGE_INTENT;

/** Record an intent with the caller's transaction; the same operation id records it once. */
export async function recordForgeIntent(
  query: FactoryQuery,
  workspaceId: string,
  intent: {
    kind: ForgeIntentKind;
    taskId: string;
    taskVersion: number;
    operationId: string;
    at: string;
    payload: Record<string, unknown>;
  }
): Promise<void> {
  await appendEvent(query, workspaceId, {
    event: {
      schemaVersion: 1,
      id: newId(),
      aggregateId: intent.taskId,
      aggregateVersion: Math.max(1, intent.taskVersion),
      correlationId: newId(),
      kind: intent.kind,
      timestamp: intent.at,
      payload: intent.payload,
      idempotencyKey: `forge:${intent.operationId}`,
    },
    destinations: [FORGE_DESTINATION],
  });
}

/** Settle every intent of this kind still open for the task: its outcome is recorded. */
export async function settleForgeIntents(
  db: FactoryDb,
  workspaceId: string,
  taskId: string,
  kind: ForgeIntentKind
): Promise<number> {
  const result = await db.query(
    `UPDATE owf_outbox SET dispatch_state = 'dispatched', attempts = attempts + 1, last_error = NULL
      WHERE workspace_id = $1 AND destination = $2 AND dispatch_state IN ('pending', 'failed')
        AND event_id IN (SELECT id FROM owf_events WHERE workspace_id = $1 AND aggregate_id = $3 AND kind = $4)`,
    [workspaceId, FORGE_DESTINATION, taskId, kind]
  );
  return result.rowCount;
}

export interface ForgeIntent {
  outboxId: string;
  kind: ForgeIntentKind;
  taskId: string;
  attempts: number;
  payload: Record<string, unknown>;
}

/** The workspace's open intents due at `now`, oldest first. */
export async function dueForgeIntents(
  db: FactoryDb,
  workspaceId: string,
  now: string,
  limit = 100
): Promise<ForgeIntent[]> {
  const { rows } = await db.query<{
    id: string;
    attempts: number;
    kind: string;
    aggregate_id: string;
    payload: string | null;
  }>(
    `SELECT o.id, o.attempts, e.kind, e.aggregate_id, e.payload
       FROM owf_outbox o JOIN owf_events e ON e.workspace_id = o.workspace_id AND e.id = o.event_id
      WHERE o.workspace_id = $1 AND o.destination = $2 AND o.dispatch_state IN ('pending', 'failed')
        AND o.next_attempt_at <= $3 AND e.kind IN ($4, $5)
      ORDER BY o.next_attempt_at, o.id
      LIMIT $6`,
    [workspaceId, FORGE_DESTINATION, now, PR_CREATE_INTENT, MERGE_INTENT, limit]
  );
  return rows.map(r => ({
    outboxId: r.id,
    kind: r.kind as ForgeIntentKind,
    taskId: r.aggregate_id,
    attempts: r.attempts,
    payload: r.payload ? (JSON.parse(r.payload) as Record<string, unknown>) : {},
  }));
}
