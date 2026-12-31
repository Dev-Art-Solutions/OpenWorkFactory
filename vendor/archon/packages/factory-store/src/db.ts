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
