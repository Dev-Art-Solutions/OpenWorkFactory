# Upgrading OpenWorkFactory

This guide covers moving an existing install to a newer OpenWorkFactory version, and what happens to its database.

## Versions

- **OpenWorkFactory** follows [semantic versioning](https://semver.org). The version is `OWF_VERSION` in `vendor/archon/packages/factory-cli/src/version.ts`. Every version has a section in [CHANGELOG.md](../../CHANGELOG.md).
- **Before 1.0.0**, a minor version (0.1 → 0.2) may change commands or behaviour. The changelog says what changed and what to do.
- **The Archon engine** keeps its own upstream version (`vendor/archon/package.json`). OpenWorkFactory never renumbers it.
- `bash scripts/owf version` prints all of it: the OpenWorkFactory version, the engine, the Bun runtime, the schema steps and the pinned upstream commits.

## What an upgrade changes

The factory keeps its tables in the same database as Archon: `archon.db` in the OWF home, or PostgreSQL when `DATABASE_URL` is set.

Schema changes are **schema steps** (`factory-store/src/schema.ts`), and they follow these rules:

- **Additive only.** A step adds tables, columns or indexes. It never renames, retypes or drops anything that shipped.
- **Idempotent.** Every statement is `IF NOT EXISTS` or equivalent. Running a step again changes nothing.
- **One transaction per step**, together with its record in `owf_schema_steps`. A step that fails leaves nothing half-created.

Every factory command brings the schema up to date before it runs. How it does that depends on the database:

| Database | Fresh (no step recorded) | Existing, with new steps |
| --- | --- | --- |
| SQLite | migrated, no backup | copied to `<OWF home>/backups/archon-<time>-before-<first step>.db`, then migrated |
| PostgreSQL | migrated | refused until you confirm a backup (below); nothing is changed |

## Upgrade procedure

1. **Read the changelog** for every version between yours and the new one.
2. **Stop the server** (`owf serve`, or `docker compose down`), and any worker process. Without this, a worker could write while the schema changes.
3. **Update the checkout** to the release commit, then reinstall:

   ```bash
   git fetch origin
   git checkout <release tag or commit>
   bash scripts/install.sh
   ```

   `install.sh` checks the pinned sources and the lockfile, then runs doctor. On SQLite, doctor's first run takes the backup and applies the new steps. The backup path is printed on stderr.

4. **PostgreSQL only: back up, then confirm.**

   ```bash
   pg_dump --format=custom --file=owf-before-upgrade.dump "$DATABASE_URL"
   OWF_POSTGRES_BACKUP_CONFIRMED=1 bash scripts/owf doctor
   ```

   With Compose, run `pg_dump` in the `postgres` container. Set `OWF_POSTGRES_BACKUP_CONFIRMED=1` for the one command that applies the steps; later commands do not need it.

5. **Check the result:**

   ```bash
   bash scripts/owf version     # the new version and schema step count
   bash scripts/owf doctor      # database: every schema step applied; integrity ok on SQLite
   ```

6. **Start the server again.**

With Compose, the same steps are `docker compose build`, then `bash scripts/owf-compose doctor` (the backup lands in the `owf_data` volume under `backups/`), then `docker compose up -d`.

## If something goes wrong

- **A step fails.** Its transaction rolls back, and the command exits with the error. The steps before it stay applied, which is safe because each step stands alone. Fix the cause (disk space, permissions), then run again.
- **The SQLite integrity check fails, or data looks wrong.** Stop everything. Move `archon.db` aside, copy the backup in its place under the name `archon.db`, and start the previous version.
- **PostgreSQL.** Restore the dump into an empty database with `pg_restore`, then point `DATABASE_URL` at it.

## Going back to an older version

- **Without restoring:** an older version finds steps it does not know in `owf_schema_steps`, and tables it does not use. Because steps are additive, it is expected to run, but this is **not tested**. Restoring the backup is the supported way back.
- **With the backup:** restore it as above, then check out and install the older version.

## Moving between SQLite and PostgreSQL

There is no data migration between the two. Start on the other database with a fresh OWF home or a fresh Compose volume ([Quickstart](../setup/quickstart.md)).

## What this guide does not cover

- **Upstream engine updates** (a newer Archon, factory pack or Harness²) are a separate, reviewed procedure: [Upstream updates](upstream-updates.md).
- **Archon's own tables** are migrated by Archon itself, when it opens the database.
