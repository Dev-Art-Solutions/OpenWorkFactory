import { createHash } from 'node:crypto';
import {
  type ContextSnapshot,
  FactoryError,
  contextSnapshotSchema,
  parseVersioned,
} from '@archon/factory-contracts';
import type { FactoryDb } from './db';

/**
 * Context snapshots (P06-02a): the frozen inputs a run was given, and the
 * assembled context itself. Written once, never updated: there is no update
 * function, and a second write of the same id is a `conflict`. Reading checks the
 * bundle against its sha256, so storage edits are detected.
 */

export interface StoredContextSnapshot {
  snapshot: ContextSnapshot;
  projectId: string;
  /** Canonical JSON of the assembled context. */
  bundle: string;
  bundleSha256: string;
  createdAt: string;
}

interface SnapshotRow {
  id: string;
  project_id: string;
  task_id: string;
  source_version: string;
  repo_sha: string | null;
  policy_version: string;
  knowledge_versions: string;
  artifact_refs: string;
  hashes: string;
  provenance: string;
  created_at: string;
  sha256: string | null;
  bundle: string | null;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export async function saveContextSnapshot(
  db: FactoryDb,
  workspaceId: string,
  input: { snapshot: ContextSnapshot; projectId: string; bundle: string; createdAt: string }
): Promise<StoredContextSnapshot> {
  const snapshot = parseVersioned(contextSnapshotSchema, input.snapshot, 'context snapshot');
  const bundleSha256 = sha256Hex(input.bundle);
  return db.withTransaction(async query => {
    const existing = await query<{ id: string }>(
      'SELECT id FROM owf_context_snapshots WHERE workspace_id = $1 AND id = $2',
      [workspaceId, snapshot.id]
    );
    if (existing.rows[0]) {
      throw new FactoryError('conflict', `context snapshot ${snapshot.id} already exists`, false);
    }
    const task = await query<{ project_id: string }>(
      'SELECT project_id FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
      [workspaceId, snapshot.taskId]
    );
    if (task.rows[0]?.project_id !== input.projectId) {
      throw new FactoryError(
        'cross_scope_reference',
        `task ${snapshot.taskId} is not in project ${input.projectId} of this workspace`
      );
    }
    await query(
      `INSERT INTO owf_context_snapshots (id, workspace_id, project_id, task_id, source_version, repo_sha,
        policy_version, knowledge_versions, artifact_refs, hashes, provenance, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        snapshot.id,
        workspaceId,
        input.projectId,
        snapshot.taskId,
        snapshot.sourceVersion,
        snapshot.repoSha ?? null,
        snapshot.policyVersion,
        JSON.stringify(snapshot.knowledgeVersions),
        JSON.stringify(snapshot.artifactRefs),
        JSON.stringify(snapshot.hashes),
        JSON.stringify(snapshot.provenance),
        input.createdAt,
      ]
    );
    await query(
      `INSERT INTO owf_context_bundles (workspace_id, snapshot_id, sha256, bundle, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [workspaceId, snapshot.id, bundleSha256, input.bundle, input.createdAt]
    );
    return {
      snapshot,
      projectId: input.projectId,
      bundle: input.bundle,
      bundleSha256,
      createdAt: input.createdAt,
    };
  });
}

export async function getContextSnapshot(
  db: FactoryDb,
  workspaceId: string,
  snapshotId: string
): Promise<StoredContextSnapshot | undefined> {
  const row = (
    await db.query<SnapshotRow>(
      `SELECT s.*, b.sha256, b.bundle FROM owf_context_snapshots s
       LEFT JOIN owf_context_bundles b ON b.workspace_id = s.workspace_id AND b.snapshot_id = s.id
       WHERE s.workspace_id = $1 AND s.id = $2`,
      [workspaceId, snapshotId]
    )
  ).rows[0];
  if (!row) return undefined;
  if (row.bundle === null || row.sha256 === null || sha256Hex(row.bundle) !== row.sha256) {
    throw new FactoryError(
      'internal',
      `context snapshot ${snapshotId} has no intact bundle; it was changed in storage`
    );
  }
  const snapshot = parseVersioned(
    contextSnapshotSchema,
    {
      schemaVersion: 1,
      id: row.id,
      taskId: row.task_id,
      sourceVersion: row.source_version,
      ...(row.repo_sha ? { repoSha: row.repo_sha } : {}),
      policyVersion: row.policy_version,
      knowledgeVersions: JSON.parse(row.knowledge_versions),
      artifactRefs: JSON.parse(row.artifact_refs),
      hashes: JSON.parse(row.hashes),
      provenance: JSON.parse(row.provenance),
    },
    'context snapshot'
  );
  return {
    snapshot,
    projectId: row.project_id,
    bundle: row.bundle,
    bundleSha256: row.sha256,
    createdAt: row.created_at,
  };
}
