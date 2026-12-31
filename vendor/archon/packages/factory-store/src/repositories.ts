import {
  FactoryError,
  type Project,
  type Task,
  type TaskSourceType,
  type TaskStatus,
  type Workspace,
  parseVersioned,
  projectSchema,
  taskSchema,
  workspaceSchema,
} from '@archon/factory-contracts';
import type { FactoryDb, FactoryQuery } from './db';

/**
 * Read/write ports for workspaces, projects and tasks. A project or task
 * repository is bound to one workspace: every read is filtered by it, every write
 * is refused unless the record names it, and a reference to a project or task of
 * another workspace (or another project) is reported as `cross_scope_reference`.
 * Records are validated against their contract on the way in and on the way out.
 */

interface WorkspaceRow {
  id: string;
  schema_version: number;
  name: string;
  integration_config_refs: string;
  policies: string;
  created_at: string;
}

interface ProjectRow {
  id: string;
  workspace_id: string;
  schema_version: number;
  name: string;
  source_ref: string;
  repository_refs: string;
  knowledge_refs: string;
  workflow_profile: string;
  priority_weight: number;
  max_active_tasks: number;
  enabled: number;
  privacy_policy: string;
}

interface TaskRow {
  id: string;
  workspace_id: string;
  project_id: string;
  schema_version: number;
  source_type: string;
  external_id: string;
  external_version: string;
  parent_epic_id: string | null;
  title: string;
  description: string;
  type: string;
  priority: string;
  risk: string;
  acceptance_criteria: string;
  status: string;
  generation: number;
  version: number;
  created_at: string;
  updated_at: string;
}

/** A task with its storage version, the value a compare-and-set update must name. */
export interface VersionedTask {
  task: Task;
  version: number;
}

function workspaceFromRow(row: WorkspaceRow): Workspace {
  return parseVersioned(
    workspaceSchema,
    {
      schemaVersion: row.schema_version,
      id: row.id,
      name: row.name,
      integrationConfigRefs: JSON.parse(row.integration_config_refs),
      policies: JSON.parse(row.policies),
      createdAt: row.created_at,
    },
    'stored workspace'
  );
}

function projectFromRow(row: ProjectRow): Project {
  return parseVersioned(
    projectSchema,
    {
      schemaVersion: row.schema_version,
      id: row.id,
      workspaceId: row.workspace_id,
      name: row.name,
      sourceRef: row.source_ref,
      repositoryRefs: JSON.parse(row.repository_refs),
      knowledgeRefs: JSON.parse(row.knowledge_refs),
      workflowProfile: row.workflow_profile,
      priorityWeight: row.priority_weight,
      maxActiveTasks: row.max_active_tasks,
      enabled: row.enabled === 1,
      privacyPolicy: row.privacy_policy,
    },
    'stored project'
  );
}

function taskFromRow(row: TaskRow, dependencies: string[]): Task {
  return parseVersioned(
    taskSchema,
    {
      schemaVersion: row.schema_version,
      id: row.id,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      sourceType: row.source_type,
      externalId: row.external_id,
      externalVersion: row.external_version,
      ...(row.parent_epic_id ? { parentEpicId: row.parent_epic_id } : {}),
      title: row.title,
      description: row.description,
      type: row.type,
      priority: row.priority,
      risk: row.risk,
      acceptanceCriteria: JSON.parse(row.acceptance_criteria),
      dependencies,
      status: row.status,
      generation: row.generation,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    },
    'stored task'
  );
}

function crossScope(message: string): FactoryError {
  return new FactoryError('cross_scope_reference', message);
}

function notFound(what: string, id: string): FactoryError {
  return new FactoryError('not_found', `${what} ${id} not found in this workspace`, false, { id });
}

export async function createWorkspace(db: FactoryDb, input: Workspace): Promise<Workspace> {
  const ws = parseVersioned(workspaceSchema, input, 'workspace');
  await db.withTransaction(async query => {
    const existing = await query('SELECT 1 FROM owf_workspaces WHERE id = $1', [ws.id]);
    if (existing.rows.length > 0) {
      throw new FactoryError('conflict', `workspace ${ws.id} already exists`);
    }
    await query(
      `INSERT INTO owf_workspaces (id, schema_version, name, integration_config_refs, policies, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        ws.id,
        ws.schemaVersion,
        ws.name,
        JSON.stringify(ws.integrationConfigRefs),
        JSON.stringify(ws.policies),
        ws.createdAt,
      ]
    );
  });
  return ws;
}

export async function getWorkspace(db: FactoryDb, id: string): Promise<Workspace | undefined> {
  const { rows } = await db.query<WorkspaceRow>('SELECT * FROM owf_workspaces WHERE id = $1', [id]);
  return rows[0] ? workspaceFromRow(rows[0]) : undefined;
}

export interface ProjectRepository {
  readonly workspaceId: string;
  create(project: Project): Promise<Project>;
  get(projectId: string): Promise<Project | undefined>;
  list(): Promise<Project[]>;
  /** Replace a project's settings; its id and workspace cannot change. */
  update(project: Project): Promise<Project>;
}

export function projectRepository(db: FactoryDb, workspaceId: string): ProjectRepository {
  const checkScope = (project: Project): void => {
    if (project.workspaceId !== workspaceId) {
      throw crossScope(`project ${project.id} belongs to another workspace`);
    }
  };
  const nameTaken = async (query: FactoryQuery, project: Project): Promise<boolean> => {
    const { rows } = await query(
      'SELECT 1 FROM owf_projects WHERE workspace_id = $1 AND name = $2 AND id <> $3',
      [workspaceId, project.name, project.id]
    );
    return rows.length > 0;
  };
  const params = (p: Project): unknown[] => [
    p.id,
    p.workspaceId,
    p.schemaVersion,
    p.name,
    p.sourceRef,
    JSON.stringify(p.repositoryRefs),
    JSON.stringify(p.knowledgeRefs),
    p.workflowProfile,
    p.priorityWeight,
    p.maxActiveTasks,
    p.enabled ? 1 : 0,
    p.privacyPolicy,
  ];

  return {
    workspaceId,
    async create(input) {
      const project = parseVersioned(projectSchema, input, 'project');
      checkScope(project);
      await db.withTransaction(async query => {
        const ws = await query('SELECT 1 FROM owf_workspaces WHERE id = $1', [workspaceId]);
        if (ws.rows.length === 0) throw notFound('workspace', workspaceId);
        const existing = await query<{ workspace_id: string }>(
          'SELECT workspace_id FROM owf_projects WHERE id = $1',
          [project.id]
        );
        if (existing.rows.length > 0) {
          throw new FactoryError('conflict', `project ${project.id} already exists`);
        }
        if (await nameTaken(query, project)) {
          throw new FactoryError('conflict', `a project named ${project.name} already exists`);
        }
        await query(
          `INSERT INTO owf_projects (id, workspace_id, schema_version, name, source_ref, repository_refs,
            knowledge_refs, workflow_profile, priority_weight, max_active_tasks, enabled, privacy_policy)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          params(project)
        );
      });
      return project;
    },
    async get(projectId) {
      const { rows } = await db.query<ProjectRow>(
        'SELECT * FROM owf_projects WHERE workspace_id = $1 AND id = $2',
        [workspaceId, projectId]
      );
      return rows[0] ? projectFromRow(rows[0]) : undefined;
    },
    async list() {
      const { rows } = await db.query<ProjectRow>(
        'SELECT * FROM owf_projects WHERE workspace_id = $1 ORDER BY name',
        [workspaceId]
      );
      return rows.map(projectFromRow);
    },
    async update(input) {
      const project = parseVersioned(projectSchema, input, 'project');
      checkScope(project);
      await db.withTransaction(async query => {
        const existing = await query(
          'SELECT 1 FROM owf_projects WHERE workspace_id = $1 AND id = $2',
          [workspaceId, project.id]
        );
        if (existing.rows.length === 0) throw notFound('project', project.id);
        if (await nameTaken(query, project)) {
          throw new FactoryError('conflict', `a project named ${project.name} already exists`);
        }
        const result = await query(
          `UPDATE owf_projects SET schema_version = $3, name = $4, source_ref = $5, repository_refs = $6,
            knowledge_refs = $7, workflow_profile = $8, priority_weight = $9, max_active_tasks = $10,
            enabled = $11, privacy_policy = $12
           WHERE id = $1 AND workspace_id = $2`,
          params(project)
        );
        if (result.rowCount === 0) throw notFound('project', project.id);
      });
      return project;
    },
  };
}

export interface TaskQuery {
  status?: TaskStatus;
}

export interface TaskRepository {
  readonly workspaceId: string;
  /** Insert a new task with its dependencies; version starts at 1. */
  create(task: Task): Promise<VersionedTask>;
  get(taskId: string): Promise<VersionedTask | undefined>;
  getByExternalId(
    sourceType: TaskSourceType,
    externalId: string
  ): Promise<VersionedTask | undefined>;
  listByProject(projectId: string, filter?: TaskQuery): Promise<VersionedTask[]>;
  /**
   * Replace a task if its stored version is still `expectedVersion`
   * (`version_conflict` otherwise). Identity fields (id, workspace, project,
   * source, external id, createdAt) cannot change.
   */
  update(task: Task, expectedVersion: number): Promise<VersionedTask>;
  /** Remove a task, its dependencies and mappings; refused while anything else references it. */
  delete(taskId: string): Promise<void>;
}

export function taskRepository(db: FactoryDb, workspaceId: string): TaskRepository {
  const read: FactoryQuery = (sql, params) => db.query(sql, params);
  const loadDependencies = async (query: FactoryQuery, taskId: string): Promise<string[]> => {
    const { rows } = await query<{ depends_on_task_id: string }>(
      `SELECT depends_on_task_id FROM owf_task_dependencies
       WHERE workspace_id = $1 AND task_id = $2 ORDER BY depends_on_task_id`,
      [workspaceId, taskId]
    );
    return rows.map(r => r.depends_on_task_id);
  };
  const load = async (
    query: FactoryQuery,
    row: TaskRow | undefined
  ): Promise<VersionedTask | undefined> =>
    row
      ? { task: taskFromRow(row, await loadDependencies(query, row.id)), version: row.version }
      : undefined;

  /** Each referenced task must exist in this workspace and the task's own project. */
  const checkReferences = async (query: FactoryQuery, task: Task): Promise<void> => {
    if (task.workspaceId !== workspaceId) {
      throw crossScope(`task ${task.id} belongs to another workspace`);
    }
    const project = await query('SELECT 1 FROM owf_projects WHERE workspace_id = $1 AND id = $2', [
      workspaceId,
      task.projectId,
    ]);
    if (project.rows.length === 0) {
      throw crossScope(`project ${task.projectId} is not a project of this workspace`);
    }
    const refs = [...task.dependencies, ...(task.parentEpicId ? [task.parentEpicId] : [])];
    if (task.dependencies.includes(task.id)) {
      throw new FactoryError('validation_failed', `task ${task.id} cannot depend on itself`);
    }
    for (const ref of refs) {
      const { rows } = await query(
        'SELECT 1 FROM owf_tasks WHERE workspace_id = $1 AND project_id = $2 AND id = $3',
        [workspaceId, task.projectId, ref]
      );
      if (rows.length === 0) {
        throw crossScope(`task ${ref} is not a task of project ${task.projectId}`);
      }
    }
  };
  const writeDependencies = async (query: FactoryQuery, task: Task): Promise<void> => {
    await query('DELETE FROM owf_task_dependencies WHERE workspace_id = $1 AND task_id = $2', [
      workspaceId,
      task.id,
    ]);
    for (const dep of new Set(task.dependencies)) {
      await query(
        `INSERT INTO owf_task_dependencies (workspace_id, project_id, task_id, depends_on_task_id)
         VALUES ($1, $2, $3, $4)`,
        [workspaceId, task.projectId, task.id, dep]
      );
    }
  };

  return {
    workspaceId,
    async create(input) {
      const task = parseVersioned(taskSchema, input, 'task');
      await db.withTransaction(async query => {
        await checkReferences(query, task);
        const sameId = await query('SELECT 1 FROM owf_tasks WHERE id = $1', [task.id]);
        if (sameId.rows.length > 0)
          throw new FactoryError('conflict', `task ${task.id} already exists`);
        const sameSource = await query<{ id: string }>(
          'SELECT id FROM owf_tasks WHERE workspace_id = $1 AND source_type = $2 AND external_id = $3',
          [workspaceId, task.sourceType, task.externalId]
        );
        if (sameSource.rows[0]) {
          throw new FactoryError(
            'duplicate_external_identity',
            `${task.sourceType} ${task.externalId} is already task ${sameSource.rows[0].id}`,
            false,
            { existingTaskId: sameSource.rows[0].id }
          );
        }
        await query(
          `INSERT INTO owf_tasks (id, workspace_id, project_id, schema_version, source_type, external_id,
            external_version, parent_epic_id, title, description, type, priority, risk, acceptance_criteria,
            status, generation, version, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 1, $17, $18)`,
          [
            task.id,
            task.workspaceId,
            task.projectId,
            task.schemaVersion,
            task.sourceType,
            task.externalId,
            task.externalVersion,
            task.parentEpicId ?? null,
            task.title,
            task.description,
            task.type,
            task.priority,
            task.risk,
            JSON.stringify(task.acceptanceCriteria),
            task.status,
            task.generation,
            task.createdAt,
            task.updatedAt,
          ]
        );
        await writeDependencies(query, task);
      });
      return { task, version: 1 };
    },
    async get(taskId) {
      const { rows } = await db.query<TaskRow>(
        'SELECT * FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
        [workspaceId, taskId]
      );
      return load(read, rows[0]);
    },
    async getByExternalId(sourceType, externalId) {
      const { rows } = await db.query<TaskRow>(
        'SELECT * FROM owf_tasks WHERE workspace_id = $1 AND source_type = $2 AND external_id = $3',
        [workspaceId, sourceType, externalId]
      );
      return load(read, rows[0]);
    },
    async listByProject(projectId, filter = {}) {
      const params: unknown[] = [workspaceId, projectId];
      let sql = 'SELECT * FROM owf_tasks WHERE workspace_id = $1 AND project_id = $2';
      if (filter.status) {
        params.push(filter.status);
        sql += ' AND status = $3';
      }
      const { rows } = await db.query<TaskRow>(`${sql} ORDER BY priority, created_at, id`, params);
      const out: VersionedTask[] = [];
      for (const row of rows) {
        const loaded = await load(read, row);
        if (loaded) out.push(loaded);
      }
      return out;
    },
    async update(input, expectedVersion) {
      const task = parseVersioned(taskSchema, input, 'task');
      return db.withTransaction(async query => {
        const { rows } = await query<TaskRow>(
          'SELECT * FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
          [workspaceId, task.id]
        );
        const current = rows[0];
        if (!current) {
          if (task.workspaceId !== workspaceId) {
            throw crossScope(`task ${task.id} belongs to another workspace`);
          }
          throw notFound('task', task.id);
        }
        if (
          task.workspaceId !== current.workspace_id ||
          task.projectId !== current.project_id ||
          task.sourceType !== current.source_type ||
          task.externalId !== current.external_id ||
          task.createdAt !== current.created_at
        ) {
          throw new FactoryError(
            'validation_failed',
            `task ${task.id}: identity fields cannot change`
          );
        }
        await checkReferences(query, task);
        const result = await query(
          `UPDATE owf_tasks SET external_version = $4, parent_epic_id = $5, title = $6, description = $7,
            type = $8, priority = $9, risk = $10, acceptance_criteria = $11, status = $12, generation = $13,
            updated_at = $14, version = version + 1
           WHERE workspace_id = $1 AND id = $2 AND version = $3`,
          [
            workspaceId,
            task.id,
            expectedVersion,
            task.externalVersion,
            task.parentEpicId ?? null,
            task.title,
            task.description,
            task.type,
            task.priority,
            task.risk,
            JSON.stringify(task.acceptanceCriteria),
            task.status,
            task.generation,
            task.updatedAt,
          ]
        );
        if (result.rowCount === 0) {
          throw new FactoryError(
            'version_conflict',
            `task ${task.id} is at version ${current.version}, not ${expectedVersion}`,
            true,
            { currentVersion: current.version, expectedVersion }
          );
        }
        await writeDependencies(query, task);
        return { task, version: expectedVersion + 1 };
      });
    },
    async delete(taskId) {
      await db.withTransaction(async query => {
        const { rows } = await query(
          'SELECT 1 FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
          [workspaceId, taskId]
        );
        if (rows.length === 0) throw notFound('task', taskId);
        const dependents = await query(
          'SELECT 1 FROM owf_task_dependencies WHERE workspace_id = $1 AND depends_on_task_id = $2',
          [workspaceId, taskId]
        );
        const runs = await query(
          'SELECT 1 FROM owf_task_runs WHERE workspace_id = $1 AND task_id = $2',
          [workspaceId, taskId]
        );
        const children = await query(
          'SELECT 1 FROM owf_tasks WHERE workspace_id = $1 AND parent_epic_id = $2',
          [workspaceId, taskId]
        );
        if (dependents.rows.length + runs.rows.length + children.rows.length > 0) {
          throw new FactoryError('conflict', `task ${taskId} is still referenced`);
        }
        await query('DELETE FROM owf_task_dependencies WHERE workspace_id = $1 AND task_id = $2', [
          workspaceId,
          taskId,
        ]);
        await query(
          'DELETE FROM owf_task_external_mappings WHERE workspace_id = $1 AND task_id = $2',
          [workspaceId, taskId]
        );
        await query('DELETE FROM owf_tasks WHERE workspace_id = $1 AND id = $2', [
          workspaceId,
          taskId,
        ]);
      });
    },
  };
}
