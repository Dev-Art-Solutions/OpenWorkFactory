import { createHash } from 'node:crypto';
import {
  FactoryError,
  type KnowledgeCandidate,
  type KnowledgeCapabilities,
  type KnowledgeDocument,
  type KnowledgeFilters,
  type KnowledgeHit,
  type KnowledgeProvider,
  type Scope,
  type SourceRef,
  canonicalJson,
  knowledgeCandidateSchema,
  knowledgeFiltersSchema,
} from '@archon/factory-contracts';
import type { KnowledgeApprovalLedger, KnowledgeDecision } from '@archon/factory-store';
import { z } from 'zod';
import { ATELIER_ID_PATTERN, ATELIER_SOURCE } from './atelier-capabilities';
import type { AtelierSession } from './atelier-identity';
import type { AtelierMcpClient } from './atelier-mcp';
import { type IdempotencyLedger, InMemoryIdempotencyLedger } from './idempotency';

/**
 * Atelier documents as OWF knowledge (P05-04).
 *
 * What Atelier offers (contract fixture, commit dd2d321): `documents_list` pages
 * newest first with `limit` and `cursor` only (no search, no project filter) and
 * no content; `documents_get` returns one document with its content; a document's
 * `version` counts content revisions; `document_versions_list` lists snapshots
 * without their content, and no MCP tool reads an old snapshot. Documents carry
 * no approval status.
 *
 * Mapping:
 * - Scope: a document belongs to an OWF project when its `projectId` is that
 *   project's bound Atelier project. Another project's document is a
 *   `cross_scope_reference`; an unbound scope too.
 * - Only `richtext` documents are knowledge; the body is the HTML as plain text.
 * - version: Atelier's content revision. Only the current revision is readable,
 *   so asking for another one is a `version_conflict` (`versions` is off).
 * - Approval: Atelier has none, so a document is `proposed` until a person records
 *   a decision in OWF's approval ledger for its exact content (`contentHash` over
 *   scope, category, title and body). An edit after approval needs a new one.
 *   `approvedOnly` (the default) therefore excludes everything nobody approved.
 * - Cache: content is read again only when a document's `updatedAt` changes.
 * - Search is lexical and runs here, over at most `maxDocuments` documents of the
 *   project, because Atelier cannot search documents.
 * - propose: a private richtext document in the bound project, never approved by
 *   proposing. Atelier's own idempotency key is derived from OWF's.
 */

export interface AtelierKnowledgeBinding {
  projectId: string;
  atelierProjectId: string;
  /** Category of this project's documents; defaults to `reference`. */
  category?: string;
}

export interface AtelierKnowledgeOptions {
  client: AtelierMcpClient;
  session: AtelierSession;
  workspaceId: string;
  projects: readonly AtelierKnowledgeBinding[];
  /** Human decisions; without it, nothing is ever approved and `approve` is unavailable. */
  approvals?: KnowledgeApprovalLedger;
  /** Documents read per search at most; defaults to 500. */
  maxDocuments?: number;
  ledger?: IdempotencyLedger;
}

const listedSchema = z.looseObject({
  id: z.string(),
  type: z.string(),
  projectId: z.string().nullable().optional(),
  updatedAt: z.string(),
});
const listSchema = z.object({
  documents: z.array(listedSchema),
  nextCursor: z.string().nullable().optional(),
});
const documentSchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  type: z.string(),
  ownerId: z.string().optional(),
  projectId: z.string().nullable().optional(),
  version: z.number().int().min(0),
  updatedAt: z.string(),
  content: z.looseObject({ html: z.string().optional() }).optional(),
});
type AtelierDocument = z.infer<typeof documentSchema>;

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new FactoryError('source_unavailable', `Atelier ${what} has an unexpected shape`, false, {
      source: ATELIER_SOURCE,
      issues: result.error.issues.slice(0, 5).map(i => i.path.join('.')),
    });
  }
  return result.data;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
  nbsp: ' ',
};

/** Rich-text HTML as plain text: block ends become line breaks, tags go, entities decode. */
export function atelierHtmlToText(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|blockquote|pre|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name: string) => ENTITIES[name] ?? '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    c => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": '#39' }[c]};`
  );
}

function tokens(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

interface Cached {
  updatedAt: string;
  doc: AtelierDocument;
}

export class AtelierKnowledgeProvider implements KnowledgeProvider {
  readonly source = ATELIER_SOURCE;
  private readonly client: AtelierMcpClient;
  private readonly session: AtelierSession;
  private readonly workspaceId: string;
  private readonly bindings = new Map<string, AtelierKnowledgeBinding>();
  private readonly approvals: KnowledgeApprovalLedger | undefined;
  private readonly maxDocuments: number;
  private readonly ledger: IdempotencyLedger;
  private readonly cache = new Map<string, Cached>();

  constructor(options: AtelierKnowledgeOptions) {
    this.client = options.client;
    this.session = options.session;
    this.workspaceId = options.workspaceId;
    this.approvals = options.approvals;
    this.maxDocuments = Math.max(1, options.maxDocuments ?? 500);
    this.ledger = options.ledger ?? new InMemoryIdempotencyLedger();
    for (const binding of options.projects) {
      if (!ATELIER_ID_PATTERN.test(binding.atelierProjectId)) {
        throw new FactoryError(
          'validation_failed',
          `Atelier project id ${binding.atelierProjectId} is not a 24-hex id`,
          false
        );
      }
      if (this.bindings.has(binding.projectId)) {
        throw new FactoryError(
          'duplicate_external_identity',
          `OWF project ${binding.projectId} is bound twice`,
          false
        );
      }
      this.bindings.set(binding.projectId, binding);
    }
  }

  async capabilities(): Promise<KnowledgeCapabilities> {
    return {
      search:
        this.session.knowledge.search && this.session.tools.includes('atelier_documents_list'),
      versions: false,
      propose: this.session.knowledge.propose,
    };
  }

  async search(scope: Scope, query: string, filters?: KnowledgeFilters): Promise<KnowledgeHit[]> {
    const binding = this.binding(scope);
    const options = knowledgeFiltersSchema.parse(filters ?? {});
    const terms = [...new Set(tokens(query))];
    if (terms.length === 0) return [];
    const docs = await this.projectDocuments(binding);
    const decisions = await this.decisions();
    const hits: KnowledgeHit[] = [];
    for (const raw of docs) {
      const doc = this.toKnowledge(binding, raw, decisions);
      if (options.approvedOnly && doc.status !== 'approved') continue;
      if (options.categories && !options.categories.includes(doc.category)) continue;
      const title = tokens(doc.title);
      const body = tokens(doc.body);
      let score = 0;
      for (const term of terms) {
        score += 2 * title.filter(t => t === term).length + body.filter(t => t === term).length;
      }
      if (score > 0) hits.push({ document: doc, score: score / Math.sqrt(1 + body.length) });
    }
    return hits
      .sort((a, b) => b.score - a.score || a.document.id.localeCompare(b.document.id))
      .slice(0, options.limit);
  }

  async get(scope: Scope, id: string, version?: string): Promise<KnowledgeDocument> {
    const binding = this.binding(scope);
    if (!ATELIER_ID_PATTERN.test(id))
      throw new FactoryError('not_found', `no Atelier document ${id}`);
    const doc = await this.fetch(id);
    if (doc.projectId !== binding.atelierProjectId) {
      throw new FactoryError(
        'cross_scope_reference',
        `Atelier document ${id} belongs to another project`,
        false,
        { source: ATELIER_SOURCE, id }
      );
    }
    if (doc.type !== 'richtext') {
      throw new FactoryError('not_found', `Atelier document ${id} is a ${doc.type}, not knowledge`);
    }
    if (version !== undefined && version !== String(doc.version)) {
      throw new FactoryError(
        'version_conflict',
        `Atelier serves only the current revision of ${id} (${doc.version}), not ${version}`,
        false,
        { source: ATELIER_SOURCE, id, requested: version, current: String(doc.version) }
      );
    }
    return this.toKnowledge(binding, doc, await this.decisions());
  }

  async propose(scope: Scope, candidate: KnowledgeCandidate, idem: string): Promise<SourceRef> {
    const binding = this.binding(scope);
    const input = knowledgeCandidateSchema.parse(candidate);
    return this.ledger.run(`atelier:propose:${scope.projectId}`, idem, input, async () => {
      const paragraphs = input.body
        .split(/\n{2,}/)
        .map(p => p.trim())
        .filter(Boolean);
      paragraphs.push(`Proposed by ${input.author} from ${input.sourceRef}; not approved.`);
      const created = parse(
        documentSchema,
        await this.client.callTool('atelier_documents_create', {
          title: input.title.slice(0, 200),
          type: 'richtext',
          visibility: 'private',
          projectId: binding.atelierProjectId,
          content: {
            json: {
              type: 'doc',
              content: paragraphs.map(text => ({
                type: 'paragraph',
                content: [{ type: 'text', text }],
              })),
            },
            html: paragraphs.map(text => `<p>${escapeHtml(text)}</p>`).join(''),
          },
          idempotencyKey: `owf-${createHash('sha256')
            .update(`${this.workspaceId}\u0000${scope.projectId}\u0000${idem}`)
            .digest('hex')}`,
        }),
        'created document'
      );
      return { source: ATELIER_SOURCE, externalId: created.id, version: String(created.version) };
    });
  }

  /** Record a human approval of exactly this revision's current content. */
  approve(
    scope: Scope,
    id: string,
    version: string,
    by: { decidedBy: string; reason?: string }
  ): Promise<KnowledgeDocument> {
    return this.decide(scope, id, version, 'approved', by);
  }

  /** Record a human rejection (a reason is required). */
  reject(
    scope: Scope,
    id: string,
    version: string,
    by: { decidedBy: string; reason: string }
  ): Promise<KnowledgeDocument> {
    return this.decide(scope, id, version, 'rejected', by);
  }

  private async decide(
    scope: Scope,
    id: string,
    version: string,
    decision: 'approved' | 'rejected',
    by: { decidedBy: string; reason?: string }
  ): Promise<KnowledgeDocument> {
    if (!this.approvals) {
      throw new FactoryError(
        'missing_capability',
        'knowledge approval needs the approval ledger (the OWF store)',
        false,
        { capability: 'approve', source: ATELIER_SOURCE }
      );
    }
    const doc = await this.get(scope, id, version);
    if (doc.provenance?.author && doc.provenance.author === by.decidedBy.trim()) {
      throw new FactoryError('policy_denied', `${by.decidedBy} owns ${id} and cannot decide on it`);
    }
    await this.approvals.record({
      knowledgeId: doc.id,
      version: doc.version,
      contentHash: doc.contentHash,
      decision,
      decidedBy: by.decidedBy,
      ...(by.reason ? { reason: by.reason } : {}),
    });
    return this.get(scope, id, version);
  }

  private binding(scope: Scope): AtelierKnowledgeBinding {
    const binding = this.bindings.get(scope.projectId);
    if (scope.workspaceId !== this.workspaceId || !binding) {
      throw new FactoryError(
        'cross_scope_reference',
        'that workspace or project is not bound to this Atelier knowledge source',
        false,
        { source: ATELIER_SOURCE, ...scope }
      );
    }
    return binding;
  }

  private async fetch(id: string, knownUpdatedAt?: string): Promise<AtelierDocument> {
    const cached = this.cache.get(id);
    if (cached && knownUpdatedAt !== undefined && cached.updatedAt === knownUpdatedAt)
      return cached.doc;
    const doc = parse(
      documentSchema,
      await this.client.callTool('atelier_documents_get', { id }),
      'document'
    );
    this.cache.set(id, { updatedAt: doc.updatedAt, doc });
    return doc;
  }

  /** The project's richtext documents, newest first, at most `maxDocuments`; content cached by `updatedAt`. */
  private async projectDocuments(binding: AtelierKnowledgeBinding): Promise<AtelierDocument[]> {
    const out: AtelierDocument[] = [];
    let cursor: string | undefined;
    let scanned = 0;
    do {
      const page = parse(
        listSchema,
        await this.client.callTool('atelier_documents_list', {
          limit: 100,
          ...(cursor ? { cursor } : {}),
        }),
        'document page'
      );
      for (const listed of page.documents) {
        if (scanned >= this.maxDocuments) break;
        scanned++;
        if (listed.projectId !== binding.atelierProjectId || listed.type !== 'richtext') continue;
        out.push(await this.fetch(listed.id, listed.updatedAt));
      }
      cursor = scanned < this.maxDocuments ? (page.nextCursor ?? undefined) : undefined;
    } while (cursor);
    return out;
  }

  private async decisions(): Promise<Map<string, KnowledgeDecision>> {
    const map = new Map<string, KnowledgeDecision>();
    for (const d of (await this.approvals?.list()) ?? []) {
      map.set(`${d.knowledgeId}@${d.version}@${d.contentHash}`, d);
    }
    return map;
  }

  private toKnowledge(
    binding: AtelierKnowledgeBinding,
    doc: AtelierDocument,
    decisions: Map<string, KnowledgeDecision>
  ): KnowledgeDocument {
    const scope = `project:${binding.projectId}`;
    const category = binding.category ?? 'reference';
    const title = doc.title.slice(0, 500);
    const body = atelierHtmlToText(doc.content?.html ?? '');
    const version = String(doc.version);
    const contentHash = createHash('sha256')
      .update(canonicalJson({ scope, category, title, body }))
      .digest('hex');
    const decision = decisions.get(`${doc.id}@${version}@${contentHash}`);
    return {
      id: doc.id,
      version,
      scope,
      category,
      title,
      body,
      sourceRef: `atelier:document:${doc.id}`,
      status: decision ? decision.decision : 'proposed',
      contentHash,
      provenance: {
        ...(doc.ownerId ? { author: doc.ownerId } : {}),
        approval: decision ? 'recorded' : 'none',
        ...(decision
          ? {
              decidedBy: decision.decidedBy,
              decidedAt: decision.decidedAt,
              ...(decision.reason ? { reason: decision.reason } : {}),
            }
          : {}),
        mandatory: false,
      },
    };
  }
}
