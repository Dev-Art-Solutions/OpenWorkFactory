#!/usr/bin/env bun
/**
 * Entry point for the OWF factory commands, started by `scripts/owf` with the OWF
 * profile already in the environment (ARCHON_HOME is the OWF home). Opens the
 * database (PostgreSQL when DATABASE_URL is set, as in the Compose `postgres`
 * profile; otherwise the home's SQLite file), brings the owf schema up to date,
 * runs one command. Artifacts stay in the home either way.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { PostgresAdapter } from '@archon/core/db/adapters/postgres';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { migrateFactoryStore } from '@archon/factory-store';
import { getArchonHome, setLogDestination } from '@archon/paths';
import { runFactoryCli } from './commands';

setLogDestination('stderr');

async function main(): Promise<number> {
  const home = getArchonHome();
  mkdirSync(home, { recursive: true });
  const url = process.env.DATABASE_URL;
  const db = url ? new PostgresAdapter(url) : new SqliteAdapter(join(home, 'archon.db'));
  try {
    await migrateFactoryStore(db);
    return await runFactoryCli(process.argv.slice(2), {
      db,
      home,
      out: line => process.stdout.write(`${line}\n`),
      err: line => process.stderr.write(`${line}\n`),
    });
  } finally {
    await db.close();
  }
}

process.exitCode = await main();
