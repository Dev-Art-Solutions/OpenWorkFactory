import { z } from 'zod';
import { definitionIdSchema } from './role';

/**
 * The content pack's typed outputs (roles §6.3: brief → audience/tone → writer → editor →
 * independent fact checker → final document → approval → optional publish adapter), and
 * the policy that restricts external publishing.
 *
 * A draft cites the research notes' claims inline as `[C1]`; the fact checker checks those
 * notes (research.ts), so a content draft states nothing a checked claim does not support.
 *
 * Publishing is never an agent tool. It is a factory adapter that runs only for a channel
 * and an exact target the workspace's publish policy allows, for content marked `public`,
 * after one of that channel's approvers approved that exact content for that target.
 */

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'a sha256 hex digest');

/** The brief the writer writes to: what, for whom, in which tone, how long, what must (not) be said. */
export const contentBriefSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    title: z.string().min(1).max(300),
    purpose: z.string().min(1).max(2000),
    audience: z.string().min(1).max(500),
    tone: z.string().min(1).max(200),
    minWords: z.number().int().min(1),
    maxWords: z.number().int().min(1),
    /** Phrases the text must contain (case is ignored). */
    mustInclude: z.array(z.string().min(1).max(200)).default([]),
    /** Phrases the text must not contain (case is ignored). */
    mustAvoid: z.array(z.string().min(1).max(200)).default([]),
    /** A factual piece states facts only through checked claims, and cites at least one. */
    factual: z.boolean().default(true),
  })
  .refine(b => b.minWords <= b.maxWords, {
    message: 'minWords must not exceed maxWords',
    path: ['maxWords'],
  });
export type ContentBrief = z.infer<typeof contentBriefSchema>;

/** The writer's draft (`draft`), and once the editor approved it the final document (`edited-draft`). */
export const contentDraftSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** The canonical sha256 of the brief written to. */
  briefSha256: sha256Schema,
  /** The research notes whose claims the body cites as `[C1]`; absent when it cites none. */
  notesSha256: sha256Schema.optional(),
  version: z.number().int().min(1),
  title: z.string().min(1).max(300),
  /** Markdown. */
  body: z.string().min(1).max(200_000),
});
export type ContentDraft = z.infer<typeof contentDraftSchema>;

/** Where content may be published: by default nowhere. */
export const publishPolicySchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    id: definitionIdSchema,
    version: z.number().int().min(1),
    channels: z.array(
      z.strictObject({
        id: definitionIdSchema,
        /** The exact targets allowed on this channel; anything else is refused. */
        targets: z.array(z.string().min(1).max(500)).min(1),
        /** Who may approve publishing on this channel. */
        approvers: z.array(z.string().min(1).max(200)).min(1),
      })
    ),
  })
  .refine(p => new Set(p.channels.map(c => c.id)).size === p.channels.length, {
    message: 'channel ids are unique',
    path: ['channels'],
  });
export type PublishPolicy = z.infer<typeof publishPolicySchema>;

export interface PublishInput {
  channel: string;
  target: string;
  name: string;
  mime: string;
  /** The sha256 of `bytes`: the exact content approved. */
  digest: string;
  bytes: Uint8Array;
}

export interface PublishReceipt {
  externalId: string;
  location: string;
}

/**
 * An external publishing channel (a blog, a CMS, a docs site). Implementations must be
 * idempotent on `idem`: a second call with the same key answers the first publication.
 */
export interface PublishPort {
  readonly type: string;
  publish(input: PublishInput, idem: string): Promise<PublishReceipt>;
}
