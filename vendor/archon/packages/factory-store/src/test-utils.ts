import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';

/** A scratch Archon SQLite database (Archon's own schema included) and its cleanup. */
export function scratchDb(): { path: string; open: () => SqliteAdapter; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'owf-store-'));
  const path = join(dir, 'archon.db');
  const opened: SqliteAdapter[] = [];
  return {
    path,
    open: () => {
      const db = new SqliteAdapter(path);
      opened.push(db);
      return db;
    },
    cleanup: () => {
      for (const db of opened) void db.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
