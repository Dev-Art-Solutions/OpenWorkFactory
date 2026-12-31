import { z } from 'zod';
import { idSchema, refSchema, schemaVersionSchema, timestampSchema } from './ids';

export const dispatchStateSchema = z.enum(['pending', 'dispatched', 'failed', 'dead']);

/** A durable domain event; its outbox row is written in the same transaction as the change. */
export const eventSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  aggregateId: idSchema,
  /** The aggregate's version after the change this event records. */
  aggregateVersion: z.number().int().min(1),
  correlationId: idSchema,
  causationId: idSchema.optional(),
  kind: z
    .string()
    .regex(
      /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/,
      'must be dotted lower_snake, e.g. task.claimed'
    ),
  timestamp: timestampSchema,
  /** Inline JSON payload or a reference to one stored elsewhere. */
  payload: z.record(z.string(), z.unknown()).optional(),
  payloadRef: refSchema.optional(),
  idempotencyKey: z.string().min(1).max(256),
});
export type DomainEvent = z.infer<typeof eventSchema>;

export const outboxRecordSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  eventId: idSchema,
  destination: z.string().min(1),
  dispatchState: dispatchStateSchema,
  attempts: z.number().int().min(0),
  nextAttemptAt: timestampSchema.optional(),
  lastError: z.string().max(4000).optional(),
  idempotencyKey: z.string().min(1).max(256),
});
export type OutboxRecord = z.infer<typeof outboxRecordSchema>;
