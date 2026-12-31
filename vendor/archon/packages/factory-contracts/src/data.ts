import { z } from 'zod';
import { definitionIdSchema } from './role';

/**
 * The data pack's typed contracts (roles §6.3: task → authorized acquisition → validation →
 * analysis → independent data quality/reproducibility checks → report/dataset → approval →
 * delivery).
 *
 *  - A data source policy lists the sources a project may read: exact locators, or a folder
 *    or URL prefix ending in `/`. Nothing else is acquired.
 *  - An acquisition records what was read: the source, the exact locator, when, and the
 *    sha256 of the bytes, so every later step works on exactly that dataset.
 *  - A dataset schema says which columns must exist and what their values must be.
 *  - An analysis recipe is declarative (filter, group, aggregate, sort), so anyone can run it
 *    again on the same bytes and must get the same result, byte for byte.
 */

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'a sha256 hex digest');
const columnNameSchema = z.string().min(1).max(100);

export const dataSourcePolicySchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    id: definitionIdSchema,
    version: z.number().int().min(1),
    sources: z.array(
      z.strictObject({
        id: definitionIdSchema,
        kind: z.enum(['file', 'url']),
        /** An exact locator, or a prefix ending in `/` that covers what is under it. */
        locator: z.string().min(1).max(1000),
        /** The terms the data may be used under, carried into the report. */
        license: z.string().min(1).max(500),
      })
    ),
  })
  .refine(p => new Set(p.sources.map(s => s.id)).size === p.sources.length, {
    message: 'source ids are unique',
    path: ['sources'],
  });
export type DataSourcePolicy = z.infer<typeof dataSourcePolicySchema>;

/** What was acquired, from where, when: the dataset every later step names by digest. */
export const dataAcquisitionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  sourceId: definitionIdSchema,
  locator: z.string().min(1).max(1000),
  policy: z.strictObject({ id: definitionIdSchema, version: z.number().int().min(1) }),
  retrievedAt: z.iso.datetime(),
  sha256: sha256Schema,
  size: z.number().int().min(0),
});
export type DataAcquisition = z.infer<typeof dataAcquisitionSchema>;

export const datasetSchemaSchema = z.strictObject({
  schemaVersion: z.literal(1),
  columns: z
    .array(
      z.strictObject({
        name: columnNameSchema,
        type: z.enum(['number', 'string', 'date']),
        required: z.boolean().default(true),
      })
    )
    .min(1),
});
export type DatasetSchema = z.infer<typeof datasetSchemaSchema>;

const filterSchema = z.strictObject({
  column: columnNameSchema,
  op: z.enum(['eq', 'ne', 'gt', 'gte', 'lt', 'lte']),
  value: z.union([z.string(), z.number()]),
});

/** A declarative, deterministic analysis: what to keep, how to group, what to compute. */
export const analysisRecipeSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** The dataset it runs on. */
  datasetSha256: sha256Schema,
  filters: z.array(filterSchema).default([]),
  groupBy: z.array(columnNameSchema).default([]),
  aggregates: z
    .array(
      z.strictObject({
        op: z.enum(['count', 'sum', 'mean', 'min', 'max']),
        /** Not used by `count`. */
        column: columnNameSchema.optional(),
        as: columnNameSchema,
      })
    )
    .min(1),
  sort: z
    .array(z.strictObject({ column: columnNameSchema, desc: z.boolean().default(false) }))
    .default([]),
});
export type AnalysisRecipe = z.infer<typeof analysisRecipeSchema>;

/** The analyst's claim about one run: the recipe, and the digest of the result it produced. */
export const dataAnalysisSchema = z.strictObject({
  schemaVersion: z.literal(1),
  recipe: analysisRecipeSchema,
  resultSha256: sha256Schema,
  /** Findings in words, each naming the result rows it rests on (0-based). */
  findings: z
    .array(
      z.strictObject({
        text: z.string().min(1).max(2000),
        rows: z.array(z.number().int().min(0)).min(1),
      })
    )
    .min(1),
});
export type DataAnalysis = z.infer<typeof dataAnalysisSchema>;
