import { describe, expect, test } from 'bun:test';
import {
  FactoryError,
  contextSnapshotSchema,
  decisionRequestSchema,
  eventSchema,
  factoryErrorSchema,
  leaseSchema,
  newId,
  nowTimestamp,
  outboxRecordSchema,
  parseVersioned,
  stepRunSchema,
  taskRunSchema,
} from './index';

const now = nowTimestamp();
const sha = 'a'.repeat(40);

const fixtures = {
  taskRun: () => ({
    schemaVersion: 1,
    id: newId(),
    taskId: newId(),
    generation: 2,
    workflowVersion: 'engineering@1',
    roleAssignment: { implementer: 'engineer@3' },
    status: 'running',
    attempt: 1,
    startedAt: now,
    contextSnapshotId: newId(),
    baseSha: sha,
  }),
  stepRun: () => ({
    schemaVersion: 1,
    id: newId(),
    taskRunId: newId(),
    stepId: 'implement',
    iteration: 0,
    roleVersion: 'engineer@3',
    state: 'succeeded',
    attempts: 1,
    provider: 'claude',
    model: 'm',
    usage: { inputTokens: 10, outputTokens: 5 },
    outputRefs: ['artifact://x'],
    timestamp: now,
  }),
  lease: () => ({
    schemaVersion: 1,
    key: 'task:1',
    owner: 'worker-a',
    fencingToken: 7,
    expiresAt: now,
    generation: 0,
    renewedAt: now,
  }),
  decision: () => ({
    schemaVersion: 1,
    id: newId(),
    taskId: newId(),
    runId: newId(),
    type: 'choice',
    question: 'Which base?',
    options: [
      { id: 'main', label: 'main' },
      { id: 'dev', label: 'dev' },
    ],
    recommendation: 'main',
    consequence: 'Base branch of the change',
    blockingScope: 'task',
    status: 'open',
    decisionVersion: 1,
    evidenceRefs: [],
  }),
  context: () => ({
    schemaVersion: 1,
    id: newId(),
    taskId: newId(),
    sourceVersion: 'v3',
    repoSha: sha,
    policyVersion: 'p1',
    knowledgeVersions: [{ ref: 'kb://a', version: '2' }],
    artifactRefs: [],
    hashes: [{ ref: 'kb://a', sha256: 'b'.repeat(64) }],
    provenance: [{ ref: 'kb://a', source: 'notion', fetchedAt: now }],
  }),
  event: () => ({
    schemaVersion: 1,
    id: newId(),
    aggregateId: newId(),
    aggregateVersion: 3,
    correlationId: newId(),
    kind: 'task.claimed',
    timestamp: now,
    payload: { fence: 7 },
    idempotencyKey: 'claim-1',
  }),
  outbox: () => ({
    schemaVersion: 1,
    id: newId(),
    eventId: newId(),
    destination: 'github',
    dispatchState: 'pending',
    attempts: 0,
    idempotencyKey: 'claim-1',
  }),
};
const schemas = {
  taskRun: taskRunSchema,
  stepRun: stepRunSchema,
  lease: leaseSchema,
  decision: decisionRequestSchema,
  context: contextSnapshotSchema,
  event: eventSchema,
  outbox: outboxRecordSchema,
} as const;

describe('run and event contracts', () => {
  for (const name of Object.keys(fixtures) as (keyof typeof fixtures)[]) {
    test(`${name}: valid record roundtrips; wrong schema version is refused as such`, () => {
      const value = fixtures[name]();
      expect(
        parseVersioned(schemas[name] as never, JSON.parse(JSON.stringify(value)), name)
      ).toEqual(value as never);
      for (const version of [0, 2, '1']) {
        try {
          parseVersioned(schemas[name] as never, { ...value, schemaVersion: version }, name);
          throw new Error('accepted');
        } catch (error) {
          expect(error).toBeInstanceOf(FactoryError);
          expect((error as FactoryError).code).toBe('unsupported_schema_version');
        }
      }
    });
  }

  test('malformed payloads are refused as validation_failed with the field path', () => {
    const cases: [keyof typeof schemas, Record<string, unknown>, string][] = [
      ['taskRun', { ...fixtures.taskRun(), attempt: 0 }, 'attempt'],
      ['taskRun', { ...fixtures.taskRun(), baseSha: 'abc' }, 'baseSha'],
      [
        'stepRun',
        { ...fixtures.stepRun(), usage: { inputTokens: -1, outputTokens: 0 } },
        'usage.inputTokens',
      ],
      ['lease', { ...fixtures.lease(), fencingToken: 0 }, 'fencingToken'],
      ['decision', { ...fixtures.decision(), status: 'answered' }, 'status'],
      [
        'decision',
        {
          ...fixtures.decision(),
          options: [
            { id: 'a', label: 'A' },
            { id: 'a', label: 'B' },
          ],
        },
        'options',
      ],
      [
        'context',
        { ...fixtures.context(), hashes: [{ ref: 'x', sha256: 'short' }] },
        'hashes.0.sha256',
      ],
      ['event', { ...fixtures.event(), kind: 'Claimed' }, 'kind'],
      ['outbox', { ...fixtures.outbox(), dispatchState: 'sent' }, 'dispatchState'],
      ['event', { ...fixtures.event(), unexpected: 1 }, '<root>'],
    ];
    for (const [name, input, path] of cases) {
      try {
        parseVersioned(schemas[name] as never, input, name);
        throw new Error(`${name} accepted ${path}`);
      } catch (error) {
        expect(error).toBeInstanceOf(FactoryError);
        expect((error as FactoryError).code).toBe('validation_failed');
        expect((error as FactoryError).message).toContain(path);
      }
    }
    expect(() => parseVersioned(taskRunSchema, 'not an object', 'taskRun')).toThrow(FactoryError);
  });

  test('an answered decision with its resolution is valid', () => {
    const answered = {
      ...fixtures.decision(),
      status: 'answered',
      resolvedBy: 'iliya',
      resolvedAt: now,
      answer: 'main',
    };
    expect(decisionRequestSchema.safeParse(answered).success).toBe(true);
  });

  test('typed errors serialize to the versioned error schema', () => {
    const record = new FactoryError('invalid_transition', 'READY -> DONE is not allowed', false, {
      from: 'READY',
    }).toRecord();
    expect(factoryErrorSchema.parse(JSON.parse(JSON.stringify(record)))).toEqual(record);
    expect(factoryErrorSchema.safeParse({ ...record, code: 'oops' }).success).toBe(false);
    expect(factoryErrorSchema.safeParse({ ...record, schemaVersion: 2 }).success).toBe(false);
  });
});
