import { z } from 'zod';
import { timestampSchema } from './ids';

/**
 * Research outputs (roles §6, research workflow): what the researcher hands over, and what
 * the independent fact checker answers.
 *
 * Every source carries its provenance: where it is, when it was retrieved, when it was
 * published (or that it is undated, said out loud), and the sha256 of the snapshot captured
 * at retrieval, so a claim can be checked later and offline against exactly what the
 * researcher read. Every claim cites the passages it rests on, quoted, each marked as
 * supporting or contradicting it; a claim with contradicting evidence carries its
 * uncertainty and appears among the disagreements.
 */

const sourceIdSchema = z.string().regex(/^S[0-9]{1,4}$/, 'S1, S2, …');
const claimIdSchema = z.string().regex(/^C[0-9]{1,4}$/, 'C1, C2, …');
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'a sha256 hex digest');

export const researchSourceSchema = z
  .strictObject({
    id: sourceIdSchema,
    kind: z.enum(['web', 'document', 'dataset', 'knowledge']),
    title: z.string().min(1).max(500),
    /** A URL, or a reference to a document, dataset or knowledge entry. */
    locator: z.string().min(1).max(2048),
    retrievedAt: timestampSchema,
    /** The publication date, `YYYY-MM-DD`; absent only when `undated` says so. */
    publishedAt: z.iso.date().optional(),
    undated: z.boolean().default(false),
    /** The sha256 of the snapshot captured when the source was read. */
    snapshotSha256: sha256Schema,
  })
  .refine(s => s.undated !== (s.publishedAt !== undefined), {
    message: 'a source has a publication date, or says it is undated',
    path: ['publishedAt'],
  });
export type ResearchSource = z.infer<typeof researchSourceSchema>;

export const researchClaimSchema = z.strictObject({
  id: claimIdSchema,
  text: z.string().min(1).max(2000),
  evidence: z.array(
    z.strictObject({
      sourceId: sourceIdSchema,
      /** The passage, quoted exactly as it is in the snapshot. */
      quote: z.string().min(1).max(2000),
      stance: z.enum(['supports', 'contradicts']),
    })
  ),
  confidence: z.enum(['high', 'medium', 'low']),
  /** What is uncertain about the claim; required where the evidence disagrees. */
  uncertainty: z.string().min(1).max(2000).optional(),
});
export type ResearchClaim = z.infer<typeof researchClaimSchema>;

/** The researcher's output (`research-notes`). */
export const researchNotesSchema = z.strictObject({
  schemaVersion: z.literal(1),
  question: z.string().min(1).max(2000),
  sources: z.array(researchSourceSchema).min(1),
  claims: z.array(researchClaimSchema).min(1),
  disagreements: z.array(
    z.strictObject({
      claimIds: z.array(claimIdSchema).min(1),
      note: z.string().min(1).max(2000),
    })
  ),
});
export type ResearchNotes = z.infer<typeof researchNotesSchema>;

/** The independent fact checker's output (`fact-check`), about one exact version of the notes. */
export const factCheckSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** The canonical sha256 of the notes checked. */
  notesSha256: sha256Schema,
  verdicts: z.array(
    z.strictObject({
      claimId: claimIdSchema,
      status: z.enum(['supported', 'unsupported', 'contradicted', 'unverifiable']),
      /** The sources the checker read for this claim. */
      checkedSources: z.array(sourceIdSchema),
      note: z.string().max(2000).default(''),
    })
  ),
});
export type FactCheck = z.infer<typeof factCheckSchema>;
