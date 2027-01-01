/** The query result shape of `@archon/core`'s `IDatabase`. */
export interface FactoryQueryResult<T> {
  readonly rows: readonly T[];
  readonly rowCount: number;
}

export type FactoryQuery = <U>(sql: string, params?: unknown[]) => Promise<FactoryQueryResult<U>>;

/**
 * The part of `@archon/core`'s `IDatabase` the factory store uses. Declared here so
 * this package's runtime depends only on its contracts; any `IDatabase` satisfies it.
 */
export interface FactoryDb {
  query: FactoryQuery;
  withTransaction<T>(fn: (query: FactoryQuery) => Promise<T>): Promise<T>;
  readonly dialect: 'postgres' | 'sqlite';
}

/**
 * A `FactoryDb` bound to an open transaction's `query`, so repositories can run
 * inside a caller's transaction: their reads see its writes, and their own
 * `withTransaction` joins it instead of opening another. There are no savepoints:
 * a throw that escapes rolls back the caller's whole transaction.
 */
export function transactionDb(query: FactoryQuery, dialect: FactoryDb['dialect']): FactoryDb {
  return { query, dialect, withTransaction: fn => fn(query) };
}

/**
 * Did a write lose a race on a unique key to a concurrent transaction? PostgreSQL says
 * `23505`; SQLite says `SQLITE_CONSTRAINT_PRIMARYKEY` or `SQLITE_CONSTRAINT_UNIQUE`. The
 * constraint kept the data right; callers turn this into a typed, retryable conflict.
 */
export function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (
    code === '23505' ||
    code === 'SQLITE_CONSTRAINT_PRIMARYKEY' ||
    code === 'SQLITE_CONSTRAINT_UNIQUE'
  );
}
