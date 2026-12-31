import type { FactoryDb } from './db';
import { SCHEMA_STEPS, type SchemaStep } from './schema';

const STEPS_TABLE = `CREATE TABLE IF NOT EXISTS owf_schema_steps (
  id TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
)`;

export interface MigrationReport {
  /** Steps whose statements ran in this call and were not recorded before. */
  applied: string[];
  /** Steps already recorded; their statements still ran (they are idempotent). */
  alreadyApplied: string[];
}

/**
 * Bring the factory tables up to date. Each step runs in one transaction with its
 * record in `owf_schema_steps`, so a failing step leaves nothing half-created.
 * Every step's statements run even when recorded: `IF NOT EXISTS` makes that a
 * no-op on a current database and repairs one whose table was lost. The record is
 * diagnostic (which build first applied what), never a gate, as in Archon.
 */
export async function migrateFactoryStore(
  db: FactoryDb,
  steps: readonly SchemaStep[] = SCHEMA_STEPS
): Promise<MigrationReport> {
  const ids = steps.map(step => step.id);
  if (new Set(ids).size !== ids.length) throw new Error('duplicate schema step id');
  await db.query(STEPS_TABLE);
  const recorded = new Set(
    (await db.query<{ id: string }>('SELECT id FROM owf_schema_steps')).rows.map(row => row.id)
  );
  const report: MigrationReport = { applied: [], alreadyApplied: [] };
  for (const step of steps) {
    await db.withTransaction(async query => {
      for (const statement of step.statements) await query(statement);
      if (!recorded.has(step.id)) {
        await query('INSERT INTO owf_schema_steps (id, applied_at) VALUES ($1, $2)', [
          step.id,
          new Date().toISOString(),
        ]);
      }
    });
    (recorded.has(step.id) ? report.alreadyApplied : report.applied).push(step.id);
  }
  return report;
}
