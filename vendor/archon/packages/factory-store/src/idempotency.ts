import { FactoryError, canonicalJson, idempotencyKeySchema } from '@archon/factory-contracts';
import type { FactoryDb } from './db';

/**
 * A durable idempotency ledger in `owf_idempotency`, so a retried adapter write
 * is answered from its record even after a restart.
 *
 * `run` first claims the key with a `pending` row (the primary key makes one
 * caller win), runs the write, then stores its result as `done`. A write that
 * throws deletes its pending row so the key can be retried. A second caller
 * arriving while the first is pending gets a retryable `conflict`; a pending row
 * older than `staleAfterMs` (a writer that crashed) is taken over.
 */
export interface DurableLedgerOptions {
  clock?: () => Date;
  staleAfterMs?: number;
}

interface Row {
  input_fingerprint: string;
  state: 'pending' | 'done';
  result: string | null;
  created_at: string;
}

export function sqlIdempotencyLedger(
  db: FactoryDb,
  workspaceId: string,
  options: DurableLedgerOptions = {}
) {
  const clock = options.clock ?? (() => new Date());
  const staleAfterMs = options.staleAfterMs ?? 5 * 60_000;
  return {
    async run<T>(scope: string, key: string, input: unknown, write: () => Promise<T>): Promise<T> {
      if (!idempotencyKeySchema.safeParse(key).success) {
        throw new FactoryError(
          'validation_failed',
          `invalid idempotency key ${JSON.stringify(key)}`,
          false,
          { key }
        );
      }
      const fingerprint = canonicalJson(input);
      const claimed = await db.withTransaction(async query => {
        const now = clock();
        const { rows } = await query<Row>(
          'SELECT input_fingerprint, state, result, created_at FROM owf_idempotency WHERE workspace_id = $1 AND scope = $2 AND idem_key = $3',
          [workspaceId, scope, key]
        );
        const row = rows[0];
        if (row) {
          if (row.input_fingerprint !== fingerprint) {
            throw new FactoryError(
              'conflict',
              `idempotency key ${key} was already used for a different request`,
              false,
              {
                key,
                scope,
              }
            );
          }
          if (row.state === 'done')
            return { replay: row.result === null ? undefined : JSON.parse(row.result) };
          if (now.getTime() - Date.parse(row.created_at) < staleAfterMs) {
            throw new FactoryError(
              'conflict',
              `a write with idempotency key ${key} is still in progress`,
              true,
              {
                key,
                scope,
              }
            );
          }
          await query(
            'UPDATE owf_idempotency SET created_at = $4 WHERE workspace_id = $1 AND scope = $2 AND idem_key = $3',
            [workspaceId, scope, key, now.toISOString()]
          );
          return { claimed: true };
        }
        await query(
          `INSERT INTO owf_idempotency (workspace_id, scope, idem_key, input_fingerprint, state, created_at)
           VALUES ($1, $2, $3, $4, 'pending', $5)`,
          [workspaceId, scope, key, fingerprint, now.toISOString()]
        );
        return { claimed: true };
      });
      if ('replay' in claimed) return claimed.replay as T;
      let result: T;
      try {
        result = await write();
      } catch (error) {
        await db.query(
          'DELETE FROM owf_idempotency WHERE workspace_id = $1 AND scope = $2 AND idem_key = $3 AND state = $4',
          [workspaceId, scope, key, 'pending']
        );
        throw error;
      }
      await db.query(
        `UPDATE owf_idempotency SET state = 'done', result = $4, completed_at = $5
         WHERE workspace_id = $1 AND scope = $2 AND idem_key = $3`,
        [
          workspaceId,
          scope,
          key,
          result === undefined ? null : JSON.stringify(result),
          clock().toISOString(),
        ]
      );
      return result;
    },
  };
}
