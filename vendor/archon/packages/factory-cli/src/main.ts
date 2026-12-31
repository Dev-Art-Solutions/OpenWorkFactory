#!/usr/bin/env bun
/**
 * Entry point for the OWF factory commands, started by `scripts/owf` with the OWF
 * profile already in the environment (ARCHON_HOME is the OWF home). Opens the
 * home's SQLite database, brings the owf schema up to date, runs one command.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { migrateFactoryStore } from '@archon/factory-store';
import { getArchonHome, setLogDestination } from '@archon/paths';
import { runFactoryCli } from './commands';

setLogDestination('stderr');

async function main(): Promise<number> {
  if (process.env.DATABASE_URL) {
    process.stderr.write(
      'owf: DATABASE_URL is set, but the factory store is verified on SQLite only (PostgreSQL profile pending); unset it to use the OWF home database\n'
    );
    return 2;
  }
  const home = getArchonHome();
  mkdirSync(home, { recursive: true });
  const db = new SqliteAdapter(join(home, 'archon.db'));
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
