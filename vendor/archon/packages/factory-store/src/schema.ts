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

/** Decisions, context snapshots, evidence (artifacts, gate results) and the event outbox. */
export const DECISION_EVIDENCE_STEP: SchemaStep = {
  id: '0003_decisions_evidence',
  statements: [
    // Frozen inputs a run was given; list fields are JSON arrays.
    `CREATE TABLE IF NOT EXISTS owf_context_snapshots (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      source_version TEXT NOT NULL,
      repo_sha TEXT CHECK (repo_sha IS NULL OR length(repo_sha) = 40),
      policy_version TEXT NOT NULL,
      knowledge_versions TEXT NOT NULL DEFAULT '[]',
      artifact_refs TEXT NOT NULL DEFAULT '[]',
      hashes TEXT NOT NULL DEFAULT '[]',
      provenance TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      UNIQUE (workspace_id, project_id, id),
      FOREIGN KEY (workspace_id, project_id, task_id) REFERENCES owf_tasks(workspace_id, project_id, id)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_decisions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      context_snapshot_id TEXT,
      type TEXT NOT NULL CHECK (type IN ('clarification','approval','choice','risk_acceptance','scope_change')),
      question TEXT NOT NULL,
      options TEXT NOT NULL DEFAULT '[]',
      recommendation TEXT NOT NULL DEFAULT '',
      consequence TEXT NOT NULL DEFAULT '',
      blocking_scope TEXT NOT NULL CHECK (blocking_scope IN ('task','run','step','none')),
      status TEXT NOT NULL CHECK (status IN ('open','answered','withdrawn','expired','stale')),
      decision_version INTEGER NOT NULL DEFAULT 1 CHECK (decision_version >= 1),
      resolved_by TEXT,
      resolved_at TEXT,
      answer TEXT,
      evidence_refs TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      CHECK (status <> 'answered' OR (resolved_by IS NOT NULL AND resolved_at IS NOT NULL AND answer IS NOT NULL)),
      CHECK (status <> 'open' OR (resolved_at IS NULL AND answer IS NULL)),
      FOREIGN KEY (workspace_id, project_id, task_id) REFERENCES owf_tasks(workspace_id, project_id, id),
      FOREIGN KEY (workspace_id, project_id, run_id) REFERENCES owf_task_runs(workspace_id, project_id, id),
      FOREIGN KEY (workspace_id, project_id, context_snapshot_id)
        REFERENCES owf_context_snapshots(workspace_id, project_id, id)
    )`,
    // The decision inbox: open questions per project, oldest first.
    `CREATE INDEX IF NOT EXISTS owf_decisions_open
      ON owf_decisions (workspace_id, project_id, created_at) WHERE status = 'open'`,
    `CREATE TABLE IF NOT EXISTS owf_artifacts (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      mime TEXT NOT NULL,
      storage_ref TEXT NOT NULL,
      sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
      size INTEGER NOT NULL CHECK (size >= 0),
      sensitivity TEXT NOT NULL CHECK (sensitivity IN ('public','internal','confidential','restricted')),
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      retention_policy TEXT NOT NULL,
      UNIQUE (workspace_id, project_id, id),
      FOREIGN KEY (workspace_id, project_id, task_id) REFERENCES owf_tasks(workspace_id, project_id, id),
      FOREIGN KEY (workspace_id, project_id, run_id) REFERENCES owf_task_runs(workspace_id, project_id, id)
    )`,
    `CREATE INDEX IF NOT EXISTS owf_artifacts_by_run ON owf_artifacts (run_id, type)`,
    `CREATE TABLE IF NOT EXISTS owf_gate_results (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      gate_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('passed','failed','error','skipped','pending')),
      trusted_executor TEXT NOT NULL,
      command_ref TEXT NOT NULL,
      evidence_refs TEXT NOT NULL DEFAULT '[]',
      target_commit TEXT CHECK (target_commit IS NULL OR length(target_commit) = 40),
      environment_ref TEXT,
      policy_version TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      FOREIGN KEY (workspace_id, project_id, run_id) REFERENCES owf_task_runs(workspace_id, project_id, id)
    )`,
    // Latest result of each gate for a run.
    `CREATE INDEX IF NOT EXISTS owf_gate_results_latest ON owf_gate_results (run_id, gate_id, timestamp)`,
    `CREATE TABLE IF NOT EXISTS owf_events (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      aggregate_id TEXT NOT NULL,
      aggregate_version INTEGER NOT NULL CHECK (aggregate_version >= 1),
      correlation_id TEXT NOT NULL,
      causation_id TEXT,
      kind TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      payload TEXT,
      payload_ref TEXT,
      idempotency_key TEXT NOT NULL,
      UNIQUE (workspace_id, id),
      UNIQUE (workspace_id, idempotency_key)
    )`,
    `CREATE INDEX IF NOT EXISTS owf_events_by_aggregate ON owf_events (aggregate_id, aggregate_version)`,
    `CREATE TABLE IF NOT EXISTS owf_outbox (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      destination TEXT NOT NULL,
      dispatch_state TEXT NOT NULL CHECK (dispatch_state IN ('pending','dispatched','failed','dead')),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      next_attempt_at TEXT,
      last_error TEXT,
      idempotency_key TEXT NOT NULL,
      UNIQUE (destination, idempotency_key),
      FOREIGN KEY (workspace_id, event_id) REFERENCES owf_events(workspace_id, id)
    )`,
    // The dispatcher's queue: rows still to send, by due time.
    `CREATE INDEX IF NOT EXISTS owf_outbox_due
      ON owf_outbox (next_attempt_at) WHERE dispatch_state IN ('pending','failed')`,
  ],
};

/** Idempotency records for adapter writes (one per workspace, scope and key). */
export const IDEMPOTENCY_STEP: SchemaStep = {
  id: '0004_idempotency',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_idempotency (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      scope TEXT NOT NULL,
      idem_key TEXT NOT NULL,
      input_fingerprint TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'done')),
      result TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      PRIMARY KEY (workspace_id, scope, idem_key),
      CHECK ((state = 'done') = (completed_at IS NOT NULL))
    )`,
  ],
};

/**
 * Human decisions on knowledge (approve / reject), bound to the exact content
 * they were made on: a decision applies only while the document's sha256 still
 * matches, so an edit after approval needs a new approval.
 */
export const KNOWLEDGE_APPROVAL_STEP: SchemaStep = {
  id: '0005_knowledge_approvals',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_knowledge_approvals (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      knowledge_id TEXT NOT NULL,
      version TEXT NOT NULL,
      content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
      decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
      decided_by TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      decided_at TEXT NOT NULL,
      UNIQUE (workspace_id, knowledge_id, version, content_hash)
    )`,
  ],
};

/**
 * Local delivery: human approvals bound to the digest of the exact content to
 * deliver, the deliveries made, and notifications persisted for the owner.
 */
export const DELIVERY_STEP: SchemaStep = {
  id: '0006_deliveries',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_delivery_approvals (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      task_id TEXT NOT NULL,
      digest TEXT NOT NULL CHECK (length(digest) = 64),
      decided_by TEXT NOT NULL,
      decided_at TEXT NOT NULL,
      UNIQUE (workspace_id, task_id, digest)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_deliveries (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      task_id TEXT NOT NULL,
      target TEXT NOT NULL,
      digest TEXT NOT NULL CHECK (length(digest) = 64),
      approval_id TEXT NOT NULL REFERENCES owf_delivery_approvals(id),
      location TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '{}',
      idempotency_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (workspace_id, idempotency_key)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_notifications (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      channel TEXT NOT NULL,
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      links TEXT NOT NULL DEFAULT '[]',
      idempotency_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (workspace_id, idempotency_key)
    )`,
  ],
};

/**
 * Durable intake: one cursor per source and scope, committed in the same
 * transaction as the rows of the page it follows; an inbox row per source event so
 * a page read again changes nothing; and the workflow each ingested task maps to.
 */
export const INTAKE_STEP: SchemaStep = {
  id: '0007_intake',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_intake_cursors (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      source TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      cursor TEXT,
      version INTEGER NOT NULL CHECK (version >= 1),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, source, scope_key)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_inbox (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      source TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      event_key TEXT NOT NULL,
      task_id TEXT,
      outcome TEXT NOT NULL CHECK (outcome IN ('created', 'updated', 'unchanged', 'deferred', 'rejected')),
      detail TEXT NOT NULL DEFAULT '{}',
      received_at TEXT NOT NULL,
      UNIQUE (workspace_id, source, event_key)
    )`,
    `CREATE INDEX IF NOT EXISTS owf_inbox_by_outcome ON owf_inbox (workspace_id, outcome)`,
    `CREATE TABLE IF NOT EXISTS owf_task_workflows (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      task_id TEXT NOT NULL,
      profile TEXT NOT NULL,
      workflow TEXT NOT NULL,
      workflow_version TEXT NOT NULL,
      mapped_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, task_id)
    )`,
  ],
};

/**
 * Run admission slots: a run holds one slot of its project (`project:<id>`, up to
 * the project's `maxActiveTasks`) and one of each conflict key (`repo:<ref>` …).
 * The primary key makes two holders of one slot impossible on either dialect. A
 * slot counts only while the task lease it names is live with the same fencing
 * token, so a run that lost its lease cannot keep, or release, a slot.
 */
export const RUN_SLOT_STEP: SchemaStep = {
  id: '0008_run_slots',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_run_slots (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      slot_key TEXT NOT NULL,
      slot INTEGER NOT NULL CHECK (slot >= 0),
      task_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      lease_key TEXT NOT NULL,
      fencing_token INTEGER NOT NULL CHECK (fencing_token >= 1),
      acquired_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, slot_key, slot)
    )`,
    `CREATE INDEX IF NOT EXISTS owf_run_slots_by_run ON owf_run_slots (workspace_id, run_id)`,
  ],
};

/** The fair queue counts each project's recent run starts. */
export const SCHEDULER_INDEX_STEP: SchemaStep = {
  id: '0009_scheduler_indexes',
  statements: [
    `CREATE INDEX IF NOT EXISTS owf_task_runs_by_project_start
      ON owf_task_runs (workspace_id, project_id, started_at)`,
  ],
};

/**
 * Persisted waits: a run that waits for a clarification, an approval, CI, a
 * resource or a retry is paused at its checkpoint and gives its lease and slots
 * back. A wait moves waiting → woken → resumed once each; the partial unique index
 * allows one open wait per run.
 */
export const RUN_WAIT_STEP: SchemaStep = {
  id: '0010_run_waits',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_run_waits (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('clarification', 'approval', 'ci', 'resource', 'retry')),
      wake_key TEXT NOT NULL,
      checkpoint_ref TEXT,
      not_before TEXT,
      detail TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL CHECK (state IN ('waiting', 'woken', 'resumed', 'stale')),
      woken_by TEXT,
      created_at TEXT NOT NULL,
      woken_at TEXT,
      FOREIGN KEY (workspace_id, project_id, run_id) REFERENCES owf_task_runs(workspace_id, project_id, id)
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS owf_run_waits_open
      ON owf_run_waits (workspace_id, run_id) WHERE state IN ('waiting', 'woken')`,
    `CREATE INDEX IF NOT EXISTS owf_run_waits_by_key ON owf_run_waits (workspace_id, kind, wake_key, state)`,
  ],
};

/**
 * Decision inbox: the same question asked by several tasks of one project is one
 * group with one answer. A group never spans projects (the unique key includes
 * the project), its revision is bumped by every change, and each member is the
 * per-task `owf_decisions` row plus who asked it (who may therefore not answer).
 */
export const DECISION_INBOX_STEP: SchemaStep = {
  id: '0011_decision_inbox',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_decision_groups (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      dedup_key TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 1),
      status TEXT NOT NULL CHECK (status IN ('open', 'answered')),
      answer TEXT,
      answered_by TEXT,
      answered_at TEXT,
      created_at TEXT NOT NULL,
      CHECK (status <> 'answered' OR (answer IS NOT NULL AND answered_by IS NOT NULL AND answered_at IS NOT NULL))
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS owf_decision_groups_open
      ON owf_decision_groups (workspace_id, project_id, dedup_key) WHERE status = 'open'`,
    `CREATE TABLE IF NOT EXISTS owf_decision_members (
      decision_id TEXT PRIMARY KEY REFERENCES owf_decisions(id),
      group_id TEXT NOT NULL REFERENCES owf_decision_groups(id),
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      task_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS owf_decision_members_by_group ON owf_decision_members (group_id)`,
  ],
};

/**
 * Operator controls per project. No row means `active`. Paused, draining and
 * stopped projects start nothing new; a draining project becomes `drained` once
 * its in-flight runs are done; a stopped project's runs were parked at their
 * checkpoint and resume when it is resumed.
 */
export const PROJECT_CONTROL_STEP: SchemaStep = {
  id: '0012_project_controls',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_project_controls (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'draining', 'drained', 'stopped')),
      reason TEXT NOT NULL DEFAULT '',
      changed_by TEXT NOT NULL,
      changed_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, project_id)
    )`,
  ],
};

/**
 * Versioned role, skill and policy definitions, immutable per (kind, id, version),
 * and the role instances running them (P06-01).
 */
export const ROLE_REGISTRY_STEP: SchemaStep = {
  id: '0013_role_registry',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_role_definitions (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      kind TEXT NOT NULL CHECK (kind IN ('role', 'skill', 'policy')),
      definition_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version >= 1),
      content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
      definition TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, kind, definition_id, version)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_role_instances (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      role_version INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      label TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('idle', 'busy', 'draining', 'offline')),
      heartbeat_at TEXT NOT NULL,
      current_run TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, id)
    )`,
    `CREATE INDEX IF NOT EXISTS owf_role_instances_active
      ON owf_role_instances (workspace_id, role_id, state)`,
  ],
};

/**
 * The assembled context a snapshot froze: canonical JSON and its sha256, written
 * once with the snapshot (P06-02a).
 */
export const CONTEXT_BUNDLE_STEP: SchemaStep = {
  id: '0014_context_bundles',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_context_bundles (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      snapshot_id TEXT NOT NULL,
      sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
      bundle TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, snapshot_id)
    )`,
  ],
};

/**
 * PO refinement results (P06-03): each round's typed outcome, its hash, the run
 * and the context snapshot it was made from. Written once, never updated.
 */
export const REFINEMENT_STEP: SchemaStep = {
  id: '0015_refinements',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_refinements (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('ready', 'questions', 'blocked')),
      result TEXT NOT NULL,
      sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
      context_snapshot_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS owf_refinements_by_task ON owf_refinements (workspace_id, task_id, created_at)`,
  ],
};

/**
 * Epic decompositions (P06-04): the proposal an epic is split by, its hash and
 * the scope decision it waits on; and each child by its logical key, with the
 * source reference and task it became. A child row is written once.
 */
export const DECOMPOSITION_STEP: SchemaStep = {
  id: '0016_decompositions',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_decompositions (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      epic_task_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      proposal TEXT NOT NULL,
      proposal_sha256 TEXT NOT NULL CHECK (length(proposal_sha256) = 64),
      status TEXT NOT NULL CHECK (status IN ('awaiting_scope', 'creating', 'created')),
      scope_decision_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, epic_task_id)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_epic_children (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      epic_task_id TEXT NOT NULL,
      child_key TEXT NOT NULL,
      source TEXT NOT NULL,
      external_id TEXT NOT NULL,
      task_id TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, epic_task_id, child_key)
    )`,
  ],
};

/**
 * Approved answers (P06-05): a human's answer to a project question, kept as a
 * fact or an assumption, versioned per question key, with its expiry and the
 * decision it came from. A version is written once; a newer one supersedes it.
 */
export const APPROVED_ANSWER_STEP: SchemaStep = {
  id: '0017_approved_answers',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_approved_answers (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      dedup_key TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version >= 1),
      question TEXT NOT NULL,
      answer TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('fact', 'assumption')),
      decision_id TEXT NOT NULL,
      approved_by TEXT NOT NULL,
      approved_at TEXT NOT NULL,
      expires_at TEXT,
      superseded_by TEXT,
      sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
      knowledge_ref TEXT,
      CHECK (kind <> 'assumption' OR expires_at IS NOT NULL),
      UNIQUE (workspace_id, project_id, dedup_key, version)
    )`,
  ],
};

/**
 * Forge events (P08-01b): every webhook delivery the factory accepted, once per delivery id
 * and once per body, and the latest known state of each pull request, from events or polls.
 */
export const FORGE_EVENT_STEP: SchemaStep = {
  id: '0018_forge_events',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_forge_deliveries (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      delivery_id TEXT NOT NULL,
      body_sha256 TEXT NOT NULL CHECK (length(body_sha256) = 64),
      event TEXT NOT NULL,
      action TEXT,
      repo TEXT,
      subject_number INTEGER,
      outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'stale', 'ignored')),
      received_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, delivery_id),
      UNIQUE (workspace_id, body_sha256)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_forge_pull_requests (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      repo TEXT NOT NULL,
      number INTEGER NOT NULL CHECK (number >= 1),
      head_sha TEXT NOT NULL CHECK (length(head_sha) = 40),
      state TEXT NOT NULL CHECK (state IN ('open', 'closed', 'merged')),
      forge_updated_at TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('event', 'poll')),
      observed_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, repo, number)
    )`,
  ],
};

/**
 * Pull request delivery (P08-02): one pull request per task, the head and evidence it was
 * opened or last updated for, and the forge operation in flight, so a lost answer is
 * recovered by reading the forge rather than by creating again.
 */
export const PR_DELIVERY_STEP: SchemaStep = {
  id: '0019_pr_deliveries',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_pr_deliveries (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      repo TEXT NOT NULL,
      head_branch TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      head_sha TEXT NOT NULL CHECK (length(head_sha) = 40),
      manifest_hash TEXT NOT NULL CHECK (length(manifest_hash) = 64),
      draft INTEGER NOT NULL CHECK (draft IN (0, 1)),
      status TEXT NOT NULL CHECK (status IN ('creating', 'open')),
      operation_id TEXT NOT NULL,
      number INTEGER CHECK (number IS NULL OR number >= 1),
      url TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, task_id),
      FOREIGN KEY (workspace_id, project_id, task_id) REFERENCES owf_tasks(workspace_id, project_id, id)
    )`,
  ],
};

/**
 * Pull request feedback (P08-03): every review and comment the factory read on a task's pull
 * request, once each, with how it was classified and what was done about it; and the human
 * approvals of an exact head, until a new head or a later change request invalidates them.
 */
export const PR_FEEDBACK_STEP: SchemaStep = {
  id: '0020_pr_feedback',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_pr_feedback (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('review', 'review_comment', 'comment')),
      author_host TEXT,
      author_id TEXT,
      author_login TEXT,
      commit_sha TEXT,
      classification TEXT NOT NULL CHECK (classification IN ('approval', 'stale_approval',
        'unauthorized_approval', 'change_request', 'question', 'comment', 'ignored')),
      status TEXT NOT NULL CHECK (status IN ('recorded', 'applied', 'answered', 'needs_human',
        'stale', 'noted')),
      body TEXT NOT NULL,
      url TEXT NOT NULL,
      policy_version TEXT NOT NULL,
      answer_url TEXT,
      recorded_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, task_id, item_id),
      FOREIGN KEY (workspace_id, project_id, task_id) REFERENCES owf_tasks(workspace_id, project_id, id)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_pr_approvals (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      number INTEGER NOT NULL CHECK (number >= 1),
      head_sha TEXT NOT NULL CHECK (length(head_sha) = 40),
      review_id TEXT NOT NULL,
      approver_host TEXT NOT NULL,
      approver_id TEXT NOT NULL,
      approver_login TEXT,
      policy_version TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation >= 0),
      approved_at TEXT NOT NULL,
      invalidated_at TEXT,
      invalidated_reason TEXT,
      UNIQUE (workspace_id, task_id, review_id),
      FOREIGN KEY (workspace_id, project_id, task_id) REFERENCES owf_tasks(workspace_id, project_id, id)
    )`,
  ],
};

/**
 * Merge queue (P08-04): approved pull requests waiting to merge, in order per repository and
 * base branch, with the exact head they were approved at, who wrote them, and how each left
 * the queue (merged, or removed and why).
 */
export const MERGE_QUEUE_STEP: SchemaStep = {
  id: '0021_merge_queue',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_merge_queue (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      seq INTEGER NOT NULL CHECK (seq >= 1),
      repo TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      number INTEGER NOT NULL CHECK (number >= 1),
      head_sha TEXT NOT NULL CHECK (length(head_sha) = 40),
      author TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued', 'merging', 'merged', 'removed')),
      reason TEXT,
      operation_id TEXT,
      merge_commit TEXT,
      enqueued_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, task_id, seq),
      UNIQUE (workspace_id, seq),
      FOREIGN KEY (workspace_id, project_id, task_id) REFERENCES owf_tasks(workspace_id, project_id, id)
    )`,
  ],
};

/**
 * Deployments (P09-03): one deployment per task and environment, bound to the task's exact
 * merge commit and artifact digest, with the idempotency key the provider saw; the lock that
 * lets one deployment at a time run per project environment; and human approvals of an exact
 * (environment, commit, digest) under a policy version.
 */
export const DEPLOYMENT_STEP: SchemaStep = {
  id: '0022_deployments',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_deployments (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      environment TEXT NOT NULL,
      provider TEXT NOT NULL,
      target_commit TEXT NOT NULL CHECK (length(target_commit) = 40),
      artifact_digest TEXT NOT NULL CHECK (length(artifact_digest) = 71),
      idempotency_key TEXT NOT NULL,
      policy_id TEXT NOT NULL,
      policy_version INTEGER NOT NULL,
      approval_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('starting', 'pending', 'running', 'succeeded', 'failed', 'rolled_back')),
      operation_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, task_id, environment),
      UNIQUE (workspace_id, idempotency_key),
      FOREIGN KEY (workspace_id, project_id, task_id) REFERENCES owf_tasks(workspace_id, project_id, id)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_deploy_locks (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      environment TEXT NOT NULL,
      task_id TEXT NOT NULL,
      acquired_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, project_id, environment)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_deploy_approvals (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      environment TEXT NOT NULL,
      target_commit TEXT NOT NULL CHECK (length(target_commit) = 40),
      artifact_digest TEXT NOT NULL CHECK (length(artifact_digest) = 71),
      policy_id TEXT NOT NULL,
      policy_version INTEGER NOT NULL,
      approver TEXT NOT NULL,
      approved_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, id),
      FOREIGN KEY (workspace_id, project_id, task_id) REFERENCES owf_tasks(workspace_id, project_id, id)
    )`,
  ],
};

/**
 * Post-deploy verification (P09-04): the verdict on each deployment (the running version
 * and the safe smoke checks); incidents opened by a failed one, with the rollback they
 * propose and how it went; and the environments an incident paused until an approver
 * resumes them.
 */
export const POST_DEPLOY_STEP: SchemaStep = {
  id: '0023_post_deploy',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_deploy_verifications (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      task_id TEXT NOT NULL,
      environment TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pass', 'fail')),
      observed_commit TEXT,
      observed_digest TEXT,
      checks TEXT NOT NULL,
      verified_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, task_id, environment)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_incidents (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      environment TEXT NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
      rollback_ref TEXT,
      rollback_commit TEXT,
      rollback_digest TEXT,
      rollback_operation_id TEXT,
      rollback_status TEXT CHECK (rollback_status IN ('proposed', 'starting', 'pending', 'running', 'succeeded', 'failed')),
      rollback_approver TEXT,
      resolved_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, id),
      UNIQUE (workspace_id, task_id, environment),
      FOREIGN KEY (workspace_id, project_id, task_id) REFERENCES owf_tasks(workspace_id, project_id, id)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_environment_pauses (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      environment TEXT NOT NULL,
      incident_id TEXT NOT NULL,
      paused_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, project_id, environment)
    )`,
  ],
};

/**
 * Restricted external publishing (P10-03): an approver's approval of exact content (its
 * sha256) for one channel and target under one publish policy version, and each
 * publication, written `starting` before the channel is called so a lost answer is retried
 * under the same key and never published twice.
 */
export const PUBLICATION_STEP: SchemaStep = {
  id: '0024_publications',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_publish_approvals (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      target TEXT NOT NULL,
      artifact_id TEXT NOT NULL,
      digest TEXT NOT NULL CHECK (length(digest) = 64),
      policy_id TEXT NOT NULL,
      policy_version INTEGER NOT NULL,
      approver TEXT NOT NULL,
      approved_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, id),
      UNIQUE (workspace_id, task_id, channel, target, digest)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_publications (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      target TEXT NOT NULL,
      artifact_id TEXT NOT NULL,
      digest TEXT NOT NULL CHECK (length(digest) = 64),
      approval_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('starting', 'published')),
      external_id TEXT,
      location TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, id),
      UNIQUE (workspace_id, idempotency_key)
    )`,
  ],
};

/**
 * Factory packs (P10-05): each imported pack version as it was imported (its canonical
 * content and hash, by whom, when), and the generic workflow versions packs publish, which
 * like roles are immutable once published.
 */
export const PACK_STEP: SchemaStep = {
  id: '0025_packs',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_packs (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      pack_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version >= 1),
      content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
      definition TEXT NOT NULL,
      imported_by TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, pack_id, version)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_workflow_definitions (
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      workflow_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version >= 1),
      content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
      definition TEXT NOT NULL,
      pack_id TEXT NOT NULL,
      pack_version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, workflow_id, version)
    )`,
  ],
};

/**
 * P11-04: the Harness2 version registry. A candidate is one proposed role harness for one
 * project (separate per project and role), with its parent version, evidence and status;
 * promotions record the active harness per project and role, so a rollback returns to the
 * one before. Lessons are proposals for the scoped knowledge provider, never authoritative.
 */
const HARNESS_STEP: SchemaStep = {
  id: '0026_harness',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_harness_candidates (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      role_version INTEGER NOT NULL CHECK (role_version >= 1),
      harness_version INTEGER NOT NULL CHECK (harness_version >= 1),
      parent_harness_version INTEGER,
      experiment_id TEXT NOT NULL,
      label TEXT NOT NULL,
      tree_sha256 TEXT NOT NULL CHECK (length(tree_sha256) = 64),
      diff_sha256 TEXT NOT NULL CHECK (length(diff_sha256) = 64),
      files TEXT NOT NULL,
      evaluation TEXT NOT NULL,
      proposed_by TEXT NOT NULL,
      status TEXT NOT NULL,
      security_review TEXT,
      approval TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (workspace_id, project_id, role_id, harness_version)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_harness_promotions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      seq INTEGER NOT NULL CHECK (seq >= 1),
      action TEXT NOT NULL,
      harness_version INTEGER,
      candidate_id TEXT,
      actor TEXT NOT NULL,
      reason TEXT NOT NULL,
      at TEXT NOT NULL,
      UNIQUE (workspace_id, project_id, role_id, seq)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_harness_lessons (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
      lesson TEXT NOT NULL,
      provenance TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (workspace_id, project_id, role_id, content_sha256)
    )`,
  ],
};

/**
 * P11-05: outcome metrics per harness version, and the experiment ledger the background
 * quotas count against.
 */
const HARNESS_METRICS_STEP: SchemaStep = {
  id: '0027_harness_metrics',
  statements: [
    `CREATE TABLE IF NOT EXISTS owf_harness_run_metrics (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      harness_version INTEGER NOT NULL CHECK (harness_version >= 1),
      run_ref TEXT NOT NULL,
      success INTEGER NOT NULL CHECK (success IN (0, 1)),
      first_pass_ci INTEGER NOT NULL CHECK (first_pass_ci IN (0, 1)),
      human_interventions INTEGER NOT NULL CHECK (human_interventions >= 0),
      accepted_output_ms INTEGER,
      cost_usd REAL NOT NULL CHECK (cost_usd >= 0),
      recorded_at TEXT NOT NULL,
      UNIQUE (workspace_id, run_ref)
    )`,
    `CREATE TABLE IF NOT EXISTS owf_harness_experiments (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES owf_workspaces(id),
      project_id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
      outcome TEXT
    )`,
  ],
};

/** Every step, in order. Append only. */
export const SCHEMA_STEPS: readonly SchemaStep[] = [
  PROJECT_TASK_STEP,
  RUN_LEASE_STEP,
  DECISION_EVIDENCE_STEP,
  IDEMPOTENCY_STEP,
  KNOWLEDGE_APPROVAL_STEP,
  DELIVERY_STEP,
  INTAKE_STEP,
  RUN_SLOT_STEP,
  SCHEDULER_INDEX_STEP,
  RUN_WAIT_STEP,
  DECISION_INBOX_STEP,
  PROJECT_CONTROL_STEP,
  ROLE_REGISTRY_STEP,
  CONTEXT_BUNDLE_STEP,
  REFINEMENT_STEP,
  DECOMPOSITION_STEP,
  APPROVED_ANSWER_STEP,
  FORGE_EVENT_STEP,
  PR_DELIVERY_STEP,
  PR_FEEDBACK_STEP,
  MERGE_QUEUE_STEP,
  DEPLOYMENT_STEP,
  POST_DEPLOY_STEP,
  PUBLICATION_STEP,
  PACK_STEP,
  HARNESS_STEP,
  HARNESS_METRICS_STEP,
];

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
  'owf_context_snapshots',
  'owf_decisions',
  'owf_artifacts',
  'owf_gate_results',
  'owf_events',
  'owf_outbox',
  'owf_idempotency',
  'owf_knowledge_approvals',
  'owf_delivery_approvals',
  'owf_deliveries',
  'owf_notifications',
  'owf_intake_cursors',
  'owf_inbox',
  'owf_task_workflows',
  'owf_run_slots',
  'owf_run_waits',
  'owf_decision_groups',
  'owf_decision_members',
  'owf_project_controls',
  'owf_role_definitions',
  'owf_role_instances',
  'owf_context_bundles',
  'owf_refinements',
  'owf_decompositions',
  'owf_epic_children',
  'owf_approved_answers',
  'owf_forge_deliveries',
  'owf_forge_pull_requests',
  'owf_pr_deliveries',
  'owf_pr_feedback',
  'owf_pr_approvals',
  'owf_merge_queue',
  'owf_deployments',
  'owf_deploy_locks',
  'owf_deploy_approvals',
  'owf_deploy_verifications',
  'owf_incidents',
  'owf_environment_pauses',
  'owf_publish_approvals',
  'owf_publications',
  'owf_packs',
  'owf_workflow_definitions',
  'owf_harness_candidates',
  'owf_harness_promotions',
  'owf_harness_lessons',
  'owf_harness_run_metrics',
  'owf_harness_experiments',
] as const;
