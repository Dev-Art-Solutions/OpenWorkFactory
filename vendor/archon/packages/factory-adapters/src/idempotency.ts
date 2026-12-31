import { FactoryError, idempotencyKeySchema } from '@archon/factory-contracts';

/**
 * Idempotency for adapter writes. `run(scope, key, input, write)` performs
 * `write` once per (scope, key): a retry with the same input returns the first
 * result, a retry with different input is a `conflict` (the key was reused for
 * another request), and a write that throws records nothing, so it can be retried.
 */
export interface IdempotencyLedger {
  run<T>(scope: string, key: string, input: unknown, write: () => Promise<T>): Promise<T>;
}

/** JSON with object keys sorted, so equal inputs give equal strings. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function checkIdempotencyKey(key: string): string {
  const parsed = idempotencyKeySchema.safeParse(key);
  if (!parsed.success) {
    throw new FactoryError(
      'validation_failed',
      `invalid idempotency key ${JSON.stringify(key)}`,
      false,
      {
        key,
      }
    );
  }
  return parsed.data;
}

/** A ledger in memory: for fakes and tests, and for adapters whose source dedupes itself. */
export class InMemoryIdempotencyLedger implements IdempotencyLedger {
  private readonly entries = new Map<string, { input: string; result: unknown }>();
  private readonly inFlight = new Map<string, Promise<unknown>>();

  async run<T>(scope: string, key: string, input: unknown, write: () => Promise<T>): Promise<T> {
    checkIdempotencyKey(key);
    const id = `${scope}\u0000${key}`;
    const fingerprint = canonicalJson(input);
    const pending = this.inFlight.get(id);
    if (pending) await pending.catch(() => undefined);
    const seen = this.entries.get(id);
    if (seen) {
      if (seen.input !== fingerprint) {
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
      return structuredClone(seen.result) as T;
    }
    const attempt = write();
    this.inFlight.set(id, attempt);
    try {
      const result = await attempt;
      this.entries.set(id, { input: fingerprint, result: structuredClone(result) });
      return result;
    } finally {
      this.inFlight.delete(id);
    }
  }
}
