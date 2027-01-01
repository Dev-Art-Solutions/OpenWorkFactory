/**
 * The upgrade step every factory command runs first: bring the owf schema up to
 * date, and back up first when that changes an existing database.
 *
 * - A fresh database (no step recorded yet) is migrated with no backup: there is
 *   nothing to lose.
 * - An existing SQLite database with pending steps is copied to
 *   `<home>/backups/` with `VACUUM INTO` before the first pending step runs.
 * - An existing PostgreSQL database with pending steps is not changed until the
 *   operator confirms a backup (`OWF_POSTGRES_BACKUP_CONFIRMED=1`): this process
 *   cannot take one itself. The refusal names the pending steps and a `pg_dump`.
 *
 * Schema steps are additive only, so a backup is for a failed or interrupted
 * upgrade, not for undoing a successful one.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  type FactoryDb,
  type MigrationReport,
  SCHEMA_STEPS,
  type SchemaStep,
  backupSqlite,
  migrateFactoryStore,
} from '@archon/factory-store';

export const POSTGRES_BACKUP_CONFIRMED = 'OWF_POSTGRES_BACKUP_CONFIRMED';

export interface UpgradeOptions {
  home: string;
  env?: Record<string, string | undefined>;
  clock?: () => Date;
  /** Progress lines (stderr in the CLI). */
  log?: (line: string) => void;
  steps?: readonly SchemaStep[];
}

export interface UpgradeReport extends MigrationReport {
  /** The SQLite copy taken before the pending steps ran, when one was needed. */
  backup?: string;
}

export class UpgradeRefused extends Error {
  constructor(
    message: string,
    readonly pending: string[]
  ) {
    super(message);
    this.name = 'UpgradeRefused';
  }
}

/** `2027-01-01T05:08:14.123Z` → `20270101T050814Z`, safe in a file name on every OS. */
function stamp(at: Date): string {
  return `${at.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
}

export async function upgradeFactoryStore(
  db: FactoryDb,
  options: UpgradeOptions
): Promise<UpgradeReport> {
  const steps = options.steps ?? SCHEMA_STEPS;
  const env = options.env ?? process.env;
  const log = options.log ?? (() => undefined);
  let backup: string | undefined;
  const report = await migrateFactoryStore(db, steps, {
    beforeApply: async pending => {
      const existing = pending.length < steps.length;
      if (!existing) return;
      if (db.dialect === 'postgres') {
        if (env[POSTGRES_BACKUP_CONFIRMED] === '1') {
          log(
            `upgrading PostgreSQL: ${pending.length} schema step(s) pending (${pending.join(', ')}); backup confirmed by ${POSTGRES_BACKUP_CONFIRMED}`
          );
          return;
        }
        throw new UpgradeRefused(
          `this OpenWorkFactory version adds ${pending.length} schema step(s) to an existing PostgreSQL database (${pending.join(', ')}). ` +
            `Back it up first, for example: pg_dump --format=custom --file=owf-before-upgrade.dump "$DATABASE_URL". ` +
            `Then run again with ${POSTGRES_BACKUP_CONFIRMED}=1. Nothing was changed.`,
          pending
        );
      }
      const dir = join(options.home, 'backups');
      mkdirSync(dir, { recursive: true });
      const at = (options.clock ?? (() => new Date()))();
      backup = join(dir, `archon-${stamp(at)}-before-${pending[0]}.db`);
      await backupSqlite(db, backup);
      log(`backed up the database to ${backup} before ${pending.length} schema step(s)`);
    },
  });
  return backup ? { ...report, backup } : report;
}
