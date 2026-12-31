import {
  type DecisionInput,
  FactoryError,
  KNOWLEDGE_METHOD_CAPABILITY,
  type KnowledgeCapabilities,
  type KnowledgeProvider,
  type SourceRef,
  TASK_SOURCE_METHOD_CAPABILITY,
  type TaskSourceAdapter,
  type TaskSourceCapabilities,
  artifactAttachmentSchema,
  decisionInputSchema,
  knowledgeCandidateSchema,
  knowledgeFiltersSchema,
  missingCapability,
  newTaskInputSchema,
  sourceRefSchema,
  taskPatchSchema,
  taskSourceCapabilitiesSchema,
} from '@archon/factory-contracts';
import { checkIdempotencyKey } from './idempotency';

function parse<T>(
  schema: {
    safeParse(
      v: unknown
    ):
      | { success: true; data: T }
      | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
  },
  value: unknown,
  what: string
): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new FactoryError(
      'validation_failed',
      `${what}: ${result.error.issues.map(i => `${i.path.map(String).join('.') || '<root>'}: ${i.message}`).join('; ')}`
    );
  }
  return result.data;
}

/**
 * Wrap a task source so every call is checked before it reaches the adapter:
 * capabilities are validated once and an optional method whose capability is off
 * fails with `missing_capability`; refs must belong to this source; patches,
 * inputs and idempotency keys are validated against their contracts.
 */
export function guardTaskSource(adapter: TaskSourceAdapter): TaskSourceAdapter {
  let capabilities: Promise<TaskSourceCapabilities> | undefined;
  const caps = (): Promise<TaskSourceCapabilities> => {
    capabilities ??= adapter
      .capabilities()
      .then(
        c =>
          parse(
            taskSourceCapabilitiesSchema,
            c,
            `${adapter.source} capabilities`
          ) as TaskSourceCapabilities
      );
    return capabilities;
  };
  const need = async (method: keyof typeof TASK_SOURCE_METHOD_CAPABILITY): Promise<void> => {
    const capability = TASK_SOURCE_METHOD_CAPABILITY[method];
    if (!(await caps())[capability]) throw missingCapability(adapter.source, method, capability);
  };
  const ref = (value: SourceRef, what = 'ref'): SourceRef => {
    const parsed = parse(sourceRefSchema, value, what);
    if (parsed.source !== adapter.source) {
      throw new FactoryError(
        'validation_failed',
        `${what} belongs to source ${parsed.source}, not ${adapter.source}`
      );
    }
    return parsed;
  };
  return {
    source: adapter.source,
    capabilities: () => caps(),
    listProjects: cursor => adapter.listProjects(cursor),
    listTasks: (scope, cursor) => adapter.listTasks(scope, cursor),
    getTask: async r => adapter.getTask(ref(r)),
    async claimTask(r, claim, idem) {
      await need('claimTask');
      return adapter.claimTask(ref(r), claim, checkIdempotencyKey(idem));
    },
    async updateTask(r, patch, expectedVersion, idem) {
      await need('updateTask');
      return adapter.updateTask(
        ref(r),
        parse(taskPatchSchema, patch, 'patch'),
        expectedVersion,
        checkIdempotencyKey(idem)
      );
    },
    async createChildTask(epic, input, idem) {
      await need('createChildTask');
      return adapter.createChildTask(
        ref(epic, 'epic'),
        parse(newTaskInputSchema, input, 'task input'),
        checkIdempotencyKey(idem)
      );
    },
    async requestDecision(r, input: DecisionInput, idem) {
      await need('requestDecision');
      return adapter.requestDecision(
        ref(r),
        parse(decisionInputSchema, input, 'decision input'),
        checkIdempotencyKey(idem)
      );
    },
    async listDecisions(r, cursor) {
      await need('listDecisions');
      return adapter.listDecisions(ref(r), cursor);
    },
    async attachArtifact(r, artifact, idem) {
      await need('attachArtifact');
      return adapter.attachArtifact(
        ref(r),
        parse(artifactAttachmentSchema, artifact, 'artifact'),
        checkIdempotencyKey(idem)
      );
    },
    async releaseClaim(r, claim, idem) {
      await need('releaseClaim');
      return adapter.releaseClaim(ref(r), claim, checkIdempotencyKey(idem));
    },
  };
}

/** The same guard for a knowledge provider. */
export function guardKnowledgeProvider(provider: KnowledgeProvider): KnowledgeProvider {
  let capabilities: Promise<KnowledgeCapabilities> | undefined;
  const caps = () => {
    capabilities ??= provider.capabilities();
    return capabilities;
  };
  const need = async (method: keyof typeof KNOWLEDGE_METHOD_CAPABILITY): Promise<void> => {
    const capability = KNOWLEDGE_METHOD_CAPABILITY[method];
    if (!(await caps())[capability]) throw missingCapability(provider.source, method, capability);
  };
  return {
    source: provider.source,
    capabilities: () => caps(),
    async search(scope, query, filters) {
      await need('search');
      if (query.trim().length === 0)
        throw new FactoryError('validation_failed', 'empty knowledge query');
      return provider.search(scope, query, parse(knowledgeFiltersSchema, filters ?? {}, 'filters'));
    },
    get: (scope, id, version) => provider.get(scope, id, version),
    async propose(scope, candidate, idem) {
      await need('propose');
      return provider.propose(
        scope,
        parse(knowledgeCandidateSchema, candidate, 'candidate'),
        checkIdempotencyKey(idem)
      );
    },
  };
}
