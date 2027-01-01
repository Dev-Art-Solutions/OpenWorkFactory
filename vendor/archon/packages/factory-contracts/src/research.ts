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

const paragraphIdSchema = z.string().regex(/^P[0-9]{1,4}$/, 'P1, P2, …');
const correctionIdSchema = z.string().regex(/^E[0-9]{1,4}$/, 'E1, E2, …');

/** The analyst's output (`analysis`): findings drawn from the checked claims of one version of the notes. */
export const researchAnalysisSchema = z.strictObject({
  schemaVersion: z.literal(1),
  notesSha256: sha256Schema,
  findings: z
    .array(
      z.strictObject({
        id: z.string().regex(/^A[0-9]{1,4}$/, 'A1, A2, …'),
        text: z.string().min(1).max(2000),
        claimIds: z.array(claimIdSchema).min(1),
      })
    )
    .min(1),
});
export type ResearchAnalysis = z.infer<typeof researchAnalysisSchema>;

/** The writer's report (`draft`, and once approved by the editor `edited-draft`). */
export const researchReportSchema = z.strictObject({
  schemaVersion: z.literal(1),
  title: z.string().min(1).max(300),
  /** The notes the report is written on. */
  notesSha256: sha256Schema,
  /** 1 for the first draft; each revision after an editorial review adds one. */
  version: z.number().int().min(1),
  sections: z
    .array(
      z.strictObject({
        heading: z.string().min(1).max(300),
        paragraphs: z
          .array(
            z.strictObject({
              id: paragraphIdSchema,
              /** A finding states facts and must cite claims; context frames them. */
              kind: z.enum(['finding', 'context']),
              text: z.string().min(1).max(5000),
              cites: z.array(claimIdSchema),
            })
          )
          .min(1),
      })
    )
    .min(1),
  /** The editorial corrections this version resolves. */
  resolves: z.array(correctionIdSchema).default([]),
});
export type ResearchReport = z.infer<typeof researchReportSchema>;

/** The editor's review of one exact version of the report (`editorial-review`). */
export const editorialReviewSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    reportSha256: sha256Schema,
    verdict: z.enum(['approve', 'changes']),
    corrections: z.array(
      z.strictObject({
        id: correctionIdSchema,
        paragraphId: paragraphIdSchema,
        kind: z.enum(['factual', 'citation', 'clarity', 'style']),
        issue: z.string().min(1).max(2000),
      })
    ),
  })
  .refine(r => (r.verdict === 'approve') === (r.corrections.length === 0), {
    message: 'an approval has no corrections; asking for changes names at least one',
    path: ['corrections'],
  });
export type EditorialReview = z.infer<typeof editorialReviewSchema>;
