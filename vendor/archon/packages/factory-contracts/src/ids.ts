import { z } from 'zod';

/** The version every durable contract in this package carries. */
export const SCHEMA_VERSION = 1 as const;
export const schemaVersionSchema = z.literal(SCHEMA_VERSION);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** An opaque internal identifier: a UUID or a ULID. */
export const idSchema = z
  .string()
  .refine(value => UUID.test(value) || ULID.test(value), 'must be a UUID or ULID');
export type Id = z.infer<typeof idSchema>;

/** A new internal identifier (UUID v4). */
export function newId(): Id {
  return crypto.randomUUID();
}

/** An identifier owned by an external system: any non-empty string. */
export const externalIdSchema = z.string().min(1).max(512);

/** A UTC timestamp in ISO-8601 form ending in `Z`. */
export const timestampSchema = z.iso.datetime({ offset: false });
export type Timestamp = z.infer<typeof timestampSchema>;

export function nowTimestamp(): Timestamp {
  return new Date().toISOString();
}

/** A reference to configuration or content held elsewhere (never a secret value). */
export const refSchema = z.string().min(1).max(2048);
