import {
  FactoryError,
  type FactoryErrorCode,
  type Priority,
  type Project,
  type TaskStatus,
  newId,
} from '@archon/factory-contracts';
import {
  createWorkspace,
  migrateFactoryStore,
  projectRepository,
  taskRepository,
} from '@archon/factory-store';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { removeTempTree } from '@archon/paths/test-utils';
import { expect } from 'bun:test';

/** Test-only: a migrated scratch database with one workspace and a fake clock. */

const open: SqliteAdapter[] = [];
const roots: string[] = [];

/** Call from `afterEach`. */
export async function cleanupFixtures(): Promise<void> {
  for (const db of open.splice(0)) await db.close().catch(() => undefined);
  for (const root of roots.splice(0)) await removeTempTree(root);
}

export async function failsWith(
  promise: Promise<unknown>,
  code: FactoryErrorCode
): Promise<FactoryError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).code).toBe(code);
    return error as FactoryError;
  }
  throw new Error(`expected ${code}, but it succeeded`);
}

export async function factoryFixture(name: string) {
  const root = mkdtempSync(join(tmpdir(), `owf-${name}-`));
  roots.push(root);
  const path = join(root, 'archon.db');
  const db = new SqliteAdapter(path);
  open.push(db);
  await migrateFactoryStore(db);
  const ws = newId();
  await createWorkspace(db, {
    schemaVersion: 1,
    id: ws,
    name,
    integrationConfigRefs: [],
    policies: {},
    createdAt: '2026-12-31T00:00:00.000Z',
  });
  let now = new Date('2026-12-31T12:00:00.000Z');
  const clock = () => now;
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  const reopen = () => {
    const again = new SqliteAdapter(path);
    open.push(again);
    return again;
  };
  const project = (projectName: string, extra: Partial<Project> = {}) =>
    projectRepository(db, ws).create({
      schemaVersion: 1,
      id: newId(),
      workspaceId: ws,
      name: projectName,
      sourceRef: `local:${projectName}`,
      repositoryRefs: [],
      knowledgeRefs: [],
      workflowProfile: 'engineering',
      priorityWeight: 0,
      maxActiveTasks: 10,
      enabled: true,
      privacyPolicy: 'local_only',
      ...extra,
    });
  let seq = 0;
  /** A task with the workflow mapping intake would have recorded. */
  const task = async (
    projectId: string,
    opts: { status?: TaskStatus; priority?: Priority; dependencies?: string[] } = {}
  ) => {
    const id = newId();
    const stamp = clock().toISOString();
    seq++;
    await taskRepository(db, ws).create({
      schemaVersion: 1,
      id,
      workspaceId: ws,
      projectId,
      sourceType: 'local',
      externalId: `T-${seq}`,
      externalVersion: '1',
      title: `T-${seq}`,
      description: '',
      type: 'feature',
      priority: opts.priority ?? 'p2',
      risk: 'low',
      acceptanceCriteria: [],
      dependencies: opts.dependencies ?? [],
      status: opts.status ?? 'READY',
      generation: 0,
      createdAt: stamp,
      updatedAt: stamp,
    });
    await db.query(
      `INSERT INTO owf_task_workflows (workspace_id, task_id, profile, workflow, workflow_version, mapped_at)
       VALUES ($1, $2, 'engineering', 'build', '1', $3)`,
      [ws, id, stamp]
    );
    return id;
  };
  const taskRow = async (taskId: string) => (await taskRepository(db, ws).get(taskId))?.task;
  return { db, ws, path, clock, advance, reopen, project, task, taskRow };
}
