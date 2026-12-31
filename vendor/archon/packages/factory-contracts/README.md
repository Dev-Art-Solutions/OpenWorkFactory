# @archon/factory-contracts

OpenWorkFactory's pure domain contracts: identifiers, tenant scope and the durable
records the factory stores (workspaces, projects, tasks, runs, evidence). Zod schemas
with a `schemaVersion` on every durable record; no I/O, no imports from other
`@archon/*` packages. Added by OpenWorkFactory (not part of upstream Archon).
