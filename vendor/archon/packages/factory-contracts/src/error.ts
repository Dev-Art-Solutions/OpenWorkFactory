import { z } from 'zod';
import { schemaVersionSchema } from './ids';

/** Stable machine-readable error codes; messages are for people and may change. */
export const FACTORY_ERROR_CODES = [
  'validation_failed',
  'unsupported_schema_version',
  'cross_scope_reference',
  'not_found',
  'conflict',
  'version_conflict',
  'invalid_transition',
  'lease_lost',
  'stale_fencing_token',
  'stale_approval',
  'dependency_not_ready',
  'duplicate_external_identity',
  'forbidden',
  'internal',
  'missing_capability',
  'policy_denied',
  'source_unavailable',
  'budget_exceeded',
  'retryable',
  'gate_failed',
] as const;
/**
 * The error names architecture §10 (P01-04) lists, mapped to the codes above.
 * Several were already covered under a more specific name.
 */
export const ARCHITECTURE_ERROR_CODES = {
  NOT_FOUND: 'not_found',
  CAS_CONFLICT: 'version_conflict',
  INVALID_TRANSITION: 'invalid_transition',
  LEASE_LOST: 'lease_lost',
  MISSING_CAPABILITY: 'missing_capability',
  BLOCKED_DEPENDENCY: 'dependency_not_ready',
  POLICY_DENIED: 'policy_denied',
  SOURCE_UNAVAILABLE: 'source_unavailable',
  BUDGET_EXCEEDED: 'budget_exceeded',
  RETRYABLE: 'retryable',
  STALE_APPROVAL: 'stale_approval',
  GATE_FAILED: 'gate_failed',
} as const satisfies Record<string, (typeof FACTORY_ERROR_CODES)[number]>;

export const factoryErrorCodeSchema = z.enum(FACTORY_ERROR_CODES);
export type FactoryErrorCode = z.infer<typeof factoryErrorCodeSchema>;

export const factoryErrorSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  code: factoryErrorCodeSchema,
  message: z.string().min(1).max(4000),
  retryable: z.boolean(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type FactoryErrorRecord = z.infer<typeof factoryErrorSchema>;

/** A typed error that serializes to {@link factoryErrorSchema}. */
export class FactoryError extends Error {
  constructor(
    readonly code: FactoryErrorCode,
    message: string,
    readonly retryable = false,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'FactoryError';
  }
  toRecord(): FactoryErrorRecord {
    return factoryErrorSchema.parse({
      schemaVersion: 1,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details ? { details: this.details } : {}),
    });
  }
}

/**
 * Parse a durable record, telling an unsupported schema version apart from any
 * other malformed payload.
 */
export function parseVersioned<T>(schema: z.ZodType<T>, input: unknown, what: string): T {
  if (typeof input === 'object' && input !== null && 'schemaVersion' in input) {
    const version = (input as { schemaVersion: unknown }).schemaVersion;
    if (version !== 1) {
      throw new FactoryError(
        'unsupported_schema_version',
        `${what}: schemaVersion ${String(version)} is not supported (expected 1)`,
        false,
        {
          schemaVersion: version,
        }
      );
    }
  }
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new FactoryError(
      'validation_failed',
      `${what}: ${result.error.issues.map(i => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ')}`,
      false,
      {
        issues: result.error.issues.map(i => ({ path: i.path.map(String), message: i.message })),
      }
    );
  }
  return result.data;
}
