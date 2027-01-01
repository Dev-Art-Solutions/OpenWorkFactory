import {
  type Artifact,
  artifactSchema,
  assertArtifactPath,
  FactoryError,
  newId,
  parseVersioned,
} from '@archon/factory-contracts';
import type { LocalArtifactStore } from './artifact-store';
import type { FactoryDb } from './db';

/**
 * Artifact metadata in `owf_artifacts`, bytes in a `LocalArtifactStore`, behind
 * one workspace-bound port. Every read, listing and removal is filtered by the
 * workspace; another workspace's artifact is `not_found`, and saving against a
 * run of another workspace or project is `cross_scope_reference`. Bytes are read
 * back against the digest recorded at write time.
 *
 * Retention policies: `forever`, or a duration `<n>h` / `<n>d` after `createdAt`;
 * `expire()` removes what is past it.
 */

export interface SaveArtifact {
  projectId: string;
  taskId: string;
  runId: string;
  type: string;
  name: string;
  mime: string;
  sensitivity: Artifact['sensitivity'];
  createdBy: string;
  retentionPolicy: string;
  bytes: Uint8Array | AsyncIterable<Uint8Array>;
}

export interface ArtifactRepository {
  readonly workspaceId: string;
  save(input: SaveArtifact): Promise<Artifact>;
  get(artifactId: string): Promise<Artifact | undefined>;
  /** The artifact's bytes, verified against its recorded SHA-256. */
  read(artifactId: string): Promise<Uint8Array>;
  listByRun(runId: string): Promise<Artifact[]>;
  /** Every artifact of a task, across its runs, oldest first. */
  listByTask(taskId: string): Promise<Artifact[]>;
  /** Remove metadata and bytes; returns false when this workspace has no such artifact. */
  remove(artifactId: string): Promise<boolean>;
  /** Remove every artifact of this workspace whose retention ended by now; returns their ids. */
  expire(): Promise<string[]>;
}

const RETENTION = /^(forever|([1-9][0-9]{0,5})([hd]))$/;

/** The retention length in milliseconds, or `null` for `forever`. */
export function retentionMs(policy: string): number | null {
  const match = RETENTION.exec(policy);
  if (!match) {
    throw new FactoryError(
      'validation_failed',
      `retention policy ${JSON.stringify(policy)} is not "forever", "<n>h" or "<n>d"`
    );
  }
  if (match[1] === 'forever') return null;
  return Number(match[2]) * (match[3] === 'h' ? 3_600_000 : 86_400_000);
}

interface ArtifactRow {
  id: string;
  workspace_id: string;
  project_id: string;
  task_id: string;
  run_id: string;
  type: string;
  name: string;
  mime: string;
  storage_ref: string;
  sha256: string;
  size: number;
  sensitivity: string;
  created_by: string;
  created_at: string;
  retention_policy: string;
}

function fromRow(row: ArtifactRow): Artifact {
  return parseVersioned(
    artifactSchema,
    {
      schemaVersion: 1,
      id: row.id,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      taskId: row.task_id,
      runId: row.run_id,
      type: row.type,
      name: row.name,
      mime: row.mime,
      storageRef: row.storage_ref,
      sha256: row.sha256,
      size: row.size,
      sensitivity: row.sensitivity,
      createdBy: row.created_by,
      createdAt: row.created_at,
      retentionPolicy: row.retention_policy,
    },
    'stored artifact'
  );
}

export function artifactRepository(
  db: FactoryDb,
  store: LocalArtifactStore,
  workspaceId: string,
  options: { clock?: () => Date } = {}
): ArtifactRepository {
  const clock = options.clock ?? (() => new Date());
  const select = async (artifactId: string): Promise<ArtifactRow | undefined> =>
    (
      await db.query<ArtifactRow>(
        'SELECT * FROM owf_artifacts WHERE workspace_id = $1 AND id = $2',
        [workspaceId, artifactId]
      )
    ).rows[0];

  const removeRow = async (row: ArtifactRow): Promise<boolean> => {
    const deleted = await db.query(
      'DELETE FROM owf_artifacts WHERE workspace_id = $1 AND id = $2',
      [workspaceId, row.id]
    );
    if (deleted.rowCount === 0) return false;
    // Metadata first: a crash between the two leaves an orphan file, never a row
    // pointing at nothing.
    await store.remove(row.storage_ref);
    return true;
  };

  return {
    workspaceId,

    async save(input) {
      retentionMs(input.retentionPolicy);
      // Before anything is stored: a name becomes a file name when the artifact is delivered.
      assertArtifactPath(input.name);
      const owner = await db.query<{ ok: number }>(
        `SELECT 1 AS ok FROM owf_task_runs WHERE workspace_id = $1 AND project_id = $2 AND task_id = $3 AND id = $4`,
        [workspaceId, input.projectId, input.taskId, input.runId]
      );
      if (owner.rows.length === 0) {
        throw new FactoryError(
          'cross_scope_reference',
          `run ${input.runId} is not a run of task ${input.taskId} in this workspace and project`
        );
      }
      const id = newId();
      const storageRef = `${workspaceId}/${input.projectId}/${input.runId}/${id}`;
      const stored = await store.put(storageRef, input.bytes);
      const artifact = parseVersioned(
        artifactSchema,
        {
          schemaVersion: 1,
          id,
          workspaceId,
          projectId: input.projectId,
          taskId: input.taskId,
          runId: input.runId,
          type: input.type,
          name: input.name,
          mime: input.mime,
          storageRef,
          sha256: stored.sha256,
          size: stored.size,
          sensitivity: input.sensitivity,
          createdBy: input.createdBy,
          createdAt: clock().toISOString(),
          retentionPolicy: input.retentionPolicy,
        },
        'artifact'
      );
      try {
        await db.query(
          `INSERT INTO owf_artifacts (id, workspace_id, project_id, task_id, run_id, type, name, mime, storage_ref,
            sha256, size, sensitivity, created_by, created_at, retention_policy)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
          [
            artifact.id,
            workspaceId,
            artifact.projectId,
            artifact.taskId,
            artifact.runId,
            artifact.type,
            artifact.name,
            artifact.mime,
            artifact.storageRef,
            artifact.sha256,
            artifact.size,
            artifact.sensitivity,
            artifact.createdBy,
            artifact.createdAt,
            artifact.retentionPolicy,
          ]
        );
      } catch (error) {
        // No metadata, so the bytes must not stay either.
        await store.remove(storageRef);
        throw error;
      }
      return artifact;
    },

    async get(artifactId) {
      const row = await select(artifactId);
      return row ? fromRow(row) : undefined;
    },

    async read(artifactId) {
      const row = await select(artifactId);
      if (!row)
        throw new FactoryError('not_found', `artifact ${artifactId} not found in this workspace`);
      return store.read(row.storage_ref, row.sha256);
    },

    async listByRun(runId) {
      const { rows } = await db.query<ArtifactRow>(
        'SELECT * FROM owf_artifacts WHERE workspace_id = $1 AND run_id = $2 ORDER BY created_at, id',
        [workspaceId, runId]
      );
      return rows.map(fromRow);
    },

    async listByTask(taskId) {
      const { rows } = await db.query<ArtifactRow>(
        'SELECT * FROM owf_artifacts WHERE workspace_id = $1 AND task_id = $2 ORDER BY created_at, id',
        [workspaceId, taskId]
      );
      return rows.map(fromRow);
    },

    async remove(artifactId) {
      const row = await select(artifactId);
      return row ? removeRow(row) : false;
    },

    async expire() {
      const now = clock().getTime();
      const { rows } = await db.query<ArtifactRow>(
        `SELECT * FROM owf_artifacts WHERE workspace_id = $1 AND retention_policy <> 'forever' ORDER BY created_at, id`,
        [workspaceId]
      );
      const removed: string[] = [];
      for (const row of rows) {
        const ms = retentionMs(row.retention_policy);
        if (ms !== null && Date.parse(row.created_at) + ms <= now && (await removeRow(row)))
          removed.push(row.id);
      }
      return removed;
    },
  };
}
