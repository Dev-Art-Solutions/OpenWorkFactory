import { describe, expect, test } from 'bun:test';
import {
  CrossScopeError,
  assertSameScope,
  newId,
  nowTimestamp,
  projectSchema,
  taskSchema,
  taskSourceKey,
  TASK_STATUSES,
  workspaceSchema,
  type Task,
} from './index';

const workspaceId = newId();
const projectId = newId();

function task(overrides: Partial<Task> = {}): Task {
  const now = nowTimestamp();
  return {
    schemaVersion: 1,
    id: newId(),
    workspaceId,
    projectId,
    sourceType: 'github',
    externalId: 'owner/repo#42',
    externalVersion: '2026-12-31T00:00:00Z',
    title: 'Add a thing',
    description: 'Details',
    type: 'feature',
    priority: 'p1',
    risk: 'medium',
    acceptanceCriteria: ['It works'],
    dependencies: [],
    status: 'DISCOVERED',
    generation: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('core contracts', () => {
  test('workspace, project and task survive a JSON roundtrip unchanged', () => {
    const workspace = workspaceSchema.parse({
      schemaVersion: 1,
      id: workspaceId,
      name: 'Acme',
      integrationConfigRefs: ['config://github/acme'],
      policies: { approvals: 'policy://approvals/v1' },
      createdAt: nowTimestamp(),
    });
    const project = projectSchema.parse({
      schemaVersion: 1,
      id: projectId,
      workspaceId,
      name: 'web',
      sourceRef: 'github:acme/web',
      repositoryRefs: ['https://github.com/acme/web'],
      knowledgeRefs: [],
      workflowProfile: 'engineering',
      priorityWeight: 10,
      maxActiveTasks: 2,
      enabled: true,
      privacyPolicy: 'approved_providers',
    });
    const original = task({ parentEpicId: newId(), dependencies: [newId()] });
    for (const [schema, value] of [
      [workspaceSchema, workspace],
      [projectSchema, project],
      [taskSchema, original],
    ] as const) {
      const roundtrip = (schema as typeof taskSchema).parse(JSON.parse(JSON.stringify(value)));
      expect(roundtrip).toEqual(value as never);
    }
  });

  test('a task without its scope is rejected', () => {
    const { workspaceId: _w, ...noWorkspace } = task();
    const { projectId: _p, ...noProject } = task();
    const a = taskSchema.safeParse(noWorkspace);
    const b = taskSchema.safeParse(noProject);
    expect(a.success).toBe(false);
    expect(b.success).toBe(false);
    expect(a.error?.issues.map(i => i.path.join('.'))).toContain('workspaceId');
    expect(b.error?.issues.map(i => i.path.join('.'))).toContain('projectId');
  });

  test('invalid enum values are rejected', () => {
    for (const [field, value] of [
      ['status', 'FINISHED'],
      ['risk', 'extreme'],
      ['priority', 'urgent'],
      ['sourceType', 'email'],
      ['type', 'idea'],
    ] as const) {
      const result = taskSchema.safeParse({ ...task(), [field]: value });
      expect(result.success, field).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual([field]);
    }
    expect(projectSchema.safeParse({ privacyPolicy: 'public' }).success).toBe(false);
  });

  test('ids, timestamps, schema version and unknown keys are strict', () => {
    expect(taskSchema.safeParse({ ...task(), id: 'task-1' }).success).toBe(false);
    expect(taskSchema.safeParse({ ...task(), id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }).success).toBe(
      true
    );
    expect(
      taskSchema.safeParse({ ...task(), createdAt: '2026-12-31T10:00:00+02:00' }).success
    ).toBe(false);
    expect(taskSchema.safeParse({ ...task(), schemaVersion: 2 }).success).toBe(false);
    expect(taskSchema.safeParse({ ...task(), extra: true }).success).toBe(false);
    expect(taskSchema.safeParse({ ...task(), generation: -1 }).success).toBe(false);
  });

  test('every state machine state is a valid status', () => {
    expect(TASK_STATUSES).toHaveLength(25);
    for (const status of TASK_STATUSES)
      expect(taskSchema.safeParse(task({ status })).success).toBe(true);
  });

  test('source identity and cross-scope references', () => {
    expect(taskSourceKey(task())).toBe(taskSourceKey(task({ id: newId() })));
    expect(taskSourceKey(task())).not.toBe(taskSourceKey(task({ externalId: 'owner/repo#43' })));
    expect(() =>
      assertSameScope({ workspaceId, projectId }, { workspaceId, projectId }, 'dep')
    ).not.toThrow();
    expect(() => assertSameScope({ workspaceId }, { workspaceId: newId() }, 'dep')).toThrow(
      CrossScopeError
    );
    expect(() =>
      assertSameScope({ workspaceId, projectId }, { workspaceId, projectId: newId() }, 'dep')
    ).toThrow('belongs to another project');
  });
});
