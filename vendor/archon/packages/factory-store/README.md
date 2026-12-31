# @archon/factory-store

OpenWorkFactory's durable store: `owf_*` tables in Archon's own database, created and
upgraded through an ordered list of additive, idempotent steps (Archon's schema rule:
never rename, retype or drop a shipped table or column), plus scoped repositories on top.
Works on any `IDatabase` from `@archon/core` (`$1` placeholders, `withTransaction`); the
tests use Archon's `SqliteAdapter`. Added by OpenWorkFactory (not part of upstream Archon).
