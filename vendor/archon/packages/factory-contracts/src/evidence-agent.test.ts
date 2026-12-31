import { describe, expect, test } from 'bun:test';
import {
  CrossScopeError,
  agentInstanceSchema,
  agentRoleSchema,
  artifactSchema,
  assertArtifactInScope,
  assertInferenceInScope,
  assertTaskReferencesInScope,
  deploymentSchema,
  gateResultSchema,
  harnessVersionSchema,
  inferenceRequestSchema,
  knowledgeEntrySchema,
  newId,
  nowTimestamp,
  pullRequestRefSchema,
  taskSchema,
  workflowDefinitionSchema,
  type Artifact,
  type InferenceRequest,
  type Task,
  type TaskRun,
} from './index';

const now = nowTimestamp();
const sha = 'c'.repeat(40);
const hex = 'd'.repeat(64);
const ws = newId();
const pj = newId();

const task = (o: Partial<Task> = {}): Task =>
  taskSchema.parse({
    schemaVersion: 1,
    id: newId(),
    workspaceId: ws,
    projectId: pj,
    sourceType: 'local',
    externalId: 'T-1',
    externalVersion: '1',
    title: 't',
    description: '',
    type: 'feature',
    priority: 'p2',
    risk: 'low',
    acceptanceCriteria: [],
    dependencies: [],
    status: 'READY',
    generation: 0,
    createdAt: now,
    updatedAt: now,
    ...o,
  });
const run = (taskId: string): TaskRun => ({
  schemaVersion: 1,
  id: newId(),
  taskId,
  generation: 0,
  workflowVersion: 'w@1',
  roleAssignment: {},
  status: 'running',
  attempt: 1,
  startedAt: now,
  contextSnapshotId: newId(),
});
const artifact = (t: Task, r: TaskRun, o: Partial<Artifact> = {}): Artifact =>
  artifactSchema.parse({
    schemaVersion: 1,
    id: newId(),
    workspaceId: t.workspaceId,
    projectId: t.projectId,
    taskId: t.id,
    runId: r.id,
    type: 'log',
    name: 'build.log',
    mime: 'text/plain',
    storageRef: 'ws/pj/build.log',
    sha256: hex,
    size: 12,
    sensitivity: 'internal',
    createdBy: 'gate',
    createdAt: now,
    retentionPolicy: '30d',
    ...o,
  });

const valid = {
  gate: {
    schemaVersion: 1,
    id: newId(),
    runId: newId(),
    gateId: 'tests',
    status: 'passed',
    trustedExecutor: 'ci',
    commandRef: 'cmd://bun-test',
    evidenceRefs: [],
    targetCommit: sha,
    policyVersion: 'p1',
    timestamp: now,
  },
  pr: {
    schemaVersion: 1,
    taskId: newId(),
    repo: 'acme/web',
    number: 7,
    url: 'https://github.com/acme/web/pull/7',
    headSha: sha,
    baseSha: sha,
    reviewStatus: 'pending',
    ciStatus: 'passing',
    state: 'open',
  },
  deployment: {
    schemaVersion: 1,
    id: newId(),
    taskId: newId(),
    environment: 'staging',
    provider: 'compose',
    targetCommit: sha,
    artifactDigest: `sha256:${hex}`,
    status: 'running',
    providerOperationId: 'op-1',
    startedAt: now,
  },
  knowledge: {
    schemaVersion: 1,
    id: newId(),
    scope: `project:${pj}`,
    category: 'convention',
    sourceRef: 'kb://x',
    sourceVersion: '3',
    author: 'a',
    status: 'approved',
    trustLevel: 'reviewed',
    contentHash: hex,
    validFrom: now,
    approvals: [],
  },
  harness: {
    schemaVersion: 1,
    id: newId(),
    roleId: newId(),
    scope: 'project',
    configHash: hex,
    evaluationRefs: [],
    status: 'candidate',
    createdAt: now,
  },
  inference: {
    schemaVersion: 1,
    id: newId(),
    workspaceId: ws,
    projectId: pj,
    runId: newId(),
    roleId: newId(),
    requestedModelClass: 'large',
    provider: 'claude',
    model: 'm',
    privacy: 'approved_providers',
    priority: 50,
    state: 'queued',
    deadline: now,
    attempt: 1,
  },
  role: {
    schemaVersion: 1,
    id: newId(),
    version: 1,
    domain: 'engineering',
    instructionsRef: 'roles://engineer',
    skillRefs: [],
    knowledgeScopes: [],
    allowedTools: ['bash'],
    capabilities: ['code'],
    modelPolicy: { modelClass: 'large', providers: ['claude'] },
    outputSchema: 'schema://change',
    independencePolicy: { distinctFrom: ['reviewer'] },
  },
  instance: {
    schemaVersion: 1,
    id: newId(),
    roleId: newId(),
    roleVersion: 1,
    label: 'engineer-1',
    state: 'idle',
    heartbeatAt: now,
    maxActiveRuns: 1,
  },
  workflow: {
    schemaVersion: 1,
    id: newId(),
    version: 1,
    graphRef: 'pack:owf/build',
    inputSchemaRef: 'schema://in',
    outputSchemaRef: 'schema://out',
    gateRules: [{ gateId: 'tests', required: true }],
    approvalRules: [{ stage: 'merge', approvers: ['owner'] }],
    trustedRevision: sha,
  },
};
const schemas = {
  gate: gateResultSchema,
  pr: pullRequestRefSchema,
  deployment: deploymentSchema,
  knowledge: knowledgeEntrySchema,
  harness: harnessVersionSchema,
  inference: inferenceRequestSchema,
  role: agentRoleSchema,
  instance: agentInstanceSchema,
  workflow: workflowDefinitionSchema,
} as const;

describe('evidence and provider contracts', () => {
  test('valid records of every type roundtrip through JSON', () => {
    for (const [name, value] of Object.entries(valid)) {
      const schema = schemas[name as keyof typeof schemas] as typeof gateResultSchema;
      expect(schema.parse(JSON.parse(JSON.stringify(value))), name).toEqual(value as never);
    }
    const t = task();
    const a = artifact(t, run(t.id));
    expect(artifactSchema.parse(JSON.parse(JSON.stringify(a)))).toEqual(a);
  });

  test('missing or invalid required attributes are rejected', () => {
    const cases: [keyof typeof schemas, Record<string, unknown>][] = [
      ['gate', { ...valid.gate, trustedExecutor: undefined }],
      ['gate', { ...valid.gate, status: 'ok' }],
      ['pr', { ...valid.pr, repo: 'web' }],
      ['pr', { ...valid.pr, headSha: 'HEAD' }],
      ['deployment', { ...valid.deployment, artifactDigest: hex }],
      ['knowledge', { ...valid.knowledge, scope: 'global' }],
      ['harness', { ...valid.harness, configHash: 'abc' }],
      ['inference', { ...valid.inference, attempt: 0 }],
      ['inference', { ...valid.inference, privacy: 'public' }],
      ['role', { ...valid.role, modelPolicy: { modelClass: 'large', providers: [] } }],
      ['instance', { ...valid.instance, maxActiveRuns: 0 }],
      ['workflow', { ...valid.workflow, trustedRevision: 'main' }],
      ['workflow', { ...valid.workflow, approvalRules: [{ stage: 'merge', approvers: [] }] }],
    ];
    for (const [name, input] of cases) {
      expect(
        schemas[name].safeParse(input).success,
        `${name} ${JSON.stringify(input).slice(0, 60)}`
      ).toBe(false);
    }
    const t = task();
    const r = run(t.id);
    for (const storageRef of ['/etc/passwd', '../escape', 'a/../../b', 'C:\\x']) {
      expect(() => artifact(t, r, { storageRef }), storageRef).toThrow();
    }
    expect(() => artifact(t, r, { mime: 'text' })).toThrow();
    expect(() => artifact(t, r, { size: -1 })).toThrow();
  });

  test('cross-scope references are refused', () => {
    const t = task();
    const r = run(t.id);
    const a = artifact(t, r);
    expect(() => assertArtifactInScope(a, t, r)).not.toThrow();
    const foreignWs = task({ workspaceId: newId() });
    const foreignPj = task({ projectId: newId() });
    expect(() => assertArtifactInScope({ ...a, workspaceId: foreignWs.workspaceId }, t, r)).toThrow(
      CrossScopeError
    );
    expect(() => assertArtifactInScope({ ...a, projectId: foreignPj.projectId }, t, r)).toThrow(
      CrossScopeError
    );
    expect(() => assertArtifactInScope(a, t, run(newId()))).toThrow(CrossScopeError);
    expect(() => assertArtifactInScope({ ...a, taskId: newId() }, t, r)).toThrow(CrossScopeError);
    expect(() => assertTaskReferencesInScope(t, [task(), task()])).not.toThrow();
    expect(() => assertTaskReferencesInScope(t, [task(), foreignWs])).toThrow('another workspace');
    expect(() => assertTaskReferencesInScope(t, [foreignPj])).toThrow('another project');
    const req = valid.inference as InferenceRequest;
    expect(() => assertInferenceInScope(req, t)).not.toThrow();
    expect(() => assertInferenceInScope({ ...req, workspaceId: newId() }, t)).toThrow(
      CrossScopeError
    );
  });
});
