/**
 * The factory store's schema as an ordered list of additive steps. Every statement
 * is idempotent (`IF NOT EXISTS`), so a step can run on a fresh database, on one an
 * older build created, and again on one already current. Shipped steps are never
 * edited or removed; a change is a new step appended at the end.
 */
export interface SchemaStep {
  /** Stable id, recorded in `owf_schema_steps` when applied. */
  id: string;
  statements: readonly string[];
}

export const PROJECT_TASK_STEP: SchemaStep = {
  id: '0001_projects_tasks',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_workspaces (
      id TEXT PRIMARY KEY,
      schema_version INTEGER NOT NULL DEFAULT 1,
      name TEXT NOT NULL,
      integration_config_refs TEXT NOT NULL DEFAULT '[]',
      policies TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS owf_projects (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      schema_version INTEGER NOT NULL DEFAULT 1,
      name TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      repository_refs TEXT NOT NULL DEFAULT '[]',
      knowledge_refs TEXT NOT NULL DEFAULT '[]',
      workflow_profile TEXT NOT NULL,
      priority_weight INTEGER NOT NULL DEFAULT 0,
      max_active_tasks INTEGER NOT NULL DEFAULT 1 CHECK (max_active_tasks >= 1),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      privacy_policy TEXT NOT NULL,
      UNIQUE (workspace_id, id),
      UNIQUE (workspace_id, name)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_tasks (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      schema_version INTEGER NOT NULL DEFAULT 1,
      source_type TEXT NOT NULL,
      external_id TEXT NOT NULL,
      external_version TEXT NOT NULL,
      parent_epic_id TEXT,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL,
      priority TEXT NOT NULL,
      risk TEXT NOT NULL,
      acceptance_criteria TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
      version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id, project_id) REFERENCES owf_projects(workspace_id, id),
      FOREIGN KEY (workspace_id, project_id, parent_epic_id) REFERENCES owf_tasks(workspace_id, project_id, id),
      UNIQUE (workspace_id, source_type, external_id),
      UNIQUE (workspace_id, project_id, id)
    )`,
    // The scheduler's question: which tasks of a project are READY, best first.
    `CREATE INDEX IF NOT EXISTS owf_tasks_eligibility
      ON owf_tasks (workspace_id, project_id, status, priority, created_at)`,
    `CREATE TABLE IF NOT EXISTS owf_task_external_mappings (
      workspace_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      system TEXT NOT NULL,
      external_ref TEXT NOT NULL,
      external_version TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (task_id, system),
      FOREIGN KEY (workspace_id, project_id, task_id) REFERENCES owf_tasks(workspace_id, project_id, id),
      UNIQUE (workspace_id, system, external_ref)
    )`,
    // Both ends share workspace and project, enforced by the composite foreign keys.
    `CREATE TABLE IF NOT EXISTS owf_task_dependencies (
      workspace_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      depends_on_task_id TEXT NOT NULL,
      PRIMARY KEY (task_id, depends_on_task_id),
      CHECK (task_id <> depends_on_task_id),
      FOREIGN KEY (workspace_id, project_id, task_id) REFERENCES owf_tasks(workspace_id, project_id, id),
      FOREIGN KEY (workspace_id, project_id, depends_on_task_id) REFERENCES owf_tasks(workspace_id, project_id, id)
    )`,
    `CREATE INDEX IF NOT EXISTS owf_task_dependencies_reverse
      ON owf_task_dependencies (depends_on_task_id)`,
  ],
};

export const RUN_LEASE_STEP: SchemaStep = {
  id: '0002_runs_leases',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_task_runs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      schema_version INTEGER NOT NULL DEFAULT 1,
      generation INTEGER NOT NULL CHECK (generation >= 0),
      workflow_version TEXT NOT NULL,
      role_assignment TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
      checkpoint_ref TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      context_snapshot_id TEXT NOT NULL,
      base_sha TEXT,
      head_sha TEXT,
      FOREIGN KEY (workspace_id, project_id, task_id) REFERENCES owf_tasks(workspace_id, project_id, id),
      UNIQUE (workspace_id, project_id, id),
      UNIQUE (task_id, generation, attempt)
    )`,
    `CREATE INDEX IF NOT EXISTS owf_task_runs_by_task ON owf_task_runs (task_id, status)`,
    `CREATE TABLE IF NOT EXISTS owf_step_runs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      task_run_id TEXT NOT NULL,
      schema_version INTEGER NOT NULL DEFAULT 1,
      step_id TEXT NOT NULL,
      iteration INTEGER NOT NULL DEFAULT 0 CHECK (iteration >= 0),
      role_version TEXT NOT NULL,
      state TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      provider TEXT,
      model TEXT,
      usage TEXT,
      output_refs TEXT NOT NULL DEFAULT '[]',
      error_code TEXT,
      timestamp TEXT NOT NULL,
      FOREIGN KEY (workspace_id, project_id, task_run_id) REFERENCES owf_task_runs(workspace_id, project_id, id),
      UNIQUE (task_run_id, step_id, iteration)
    )`,
    // One row per lease key ever claimed; the row survives release so the fencing
    // token keeps growing. A lease is active while owner IS NOT NULL and unexpired.
    `CREATE TABLE IF NOT EXISTS owf_leases (
      lease_key TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      owner TEXT,
      fencing_token INTEGER NOT NULL CHECK (fencing_token >= 1),
      expires_at TEXT,
      generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
      renewed_at TEXT,
      CHECK ((owner IS NULL) = (expires_at IS NULL)),
      FOREIGN KEY (workspace_id) REFERENCES owf_workspaces(id)
    )`,
    `CREATE INDEX IF NOT EXISTS owf_leases_expiry ON owf_leases (expires_at) WHERE owner IS NOT NULL`,
    // A claim records which run holds a task under which fence.
    `CREATE TABLE IF NOT EXISTS owf_task_claims (
      task_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      lease_key TEXT NOT NULL REFERENCES owf_leases(lease_key),
      fencing_token INTEGER NOT NULL CHECK (fencing_token >= 1),
      claimed_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id, project_id, task_id) REFERENCES owf_tasks(workspace_id, project_id, id),
      FOREIGN KEY (workspace_id, project_id, run_id) REFERENCES owf_task_runs(workspace_id, project_id, id)
    )`,
  ],
};

/** Every step, in order. Append only. */
export const SCHEMA_STEPS: readonly SchemaStep[] = [PROJECT_TASK_STEP, RUN_LEASE_STEP];

export const OWF_TABLES = [
  'owf_schema_steps',
  'owf_workspaces',
  'owf_projects',
  'owf_tasks',
  'owf_task_external_mappings',
  'owf_task_dependencies',
  'owf_task_runs',
  'owf_step_runs',
  'owf_leases',
  'owf_task_claims',
] as const;
