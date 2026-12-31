import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  FactoryError,
  type KnowledgeCandidate,
  type KnowledgeCapabilities,
  type KnowledgeDocument,
  type KnowledgeFilters,
  type KnowledgeHit,
  type KnowledgeProvenance,
  type KnowledgeProvider,
  type Scope,
  type SourceRef,
  canonicalJson,
  knowledgeCandidateSchema,
  knowledgeFiltersSchema,
} from '@archon/factory-contracts';
import type { KnowledgeApprovalLedger, KnowledgeDecision } from '@archon/factory-store';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

/**
 * Knowledge read from a local folder of versioned Markdown and JSON files.
 *
 * Markdown: YAML front matter (`---` … `---`) with `id`, `scope`, `category`,
 * `version`, `status` and optional `title`, `author`, `expires`; the rest is the
 * body (title defaults to its first `# ` heading). JSON: one document object, a
 * list of them, or `{documents: [...]}`, each with the same fields plus `body`.
 *
 * Scope is `workspace` (the whole workspace this provider is bound to) or
 * `project:<id or name>`. A provider serves exactly one workspace: a scope of
 * another workspace sees nothing, and a project only sees its own documents
 * and the workspace's.
 *
 * Versions: several files may carry one id with different `version`s. `get`
 * without a version returns the newest approved version (or the newest, when
 * none is approved); `search` ranks only the newest version of each id that
 * passes the filters. A document past its `expires` date counts as `expired`.
 *
 * Retrieval is lexical (BM25 over Unicode word tokens, the title counted
 * twice), with no index to build and no network. `propose` writes the candidate
 * as a `proposed` Markdown file under `proposals/`, never as approved.
 *
 * Files that cannot be read are skipped and listed in `problems()`; they never
 * fail the whole folder.
 *
 * Approval (P02-03b): a document's effective status comes from, in order,
 *  1. a human decision recorded in the approval ledger for this exact content
 *     (`contentHash`, over scope, category, title, policy flags, expiry and
 *     body): an edit after approval drops back to the file's own status;
 *  2. the file's front matter, which is the owner's authoritative statement,
 *     except under `proposals/`, where everything is `proposed` until a human
 *     approves it (`approve`), so a proposal can never approve itself;
 *  3. expiry, which turns an approved document past `expires` into `expired`.
 * The author of a document cannot approve or reject it (`policy_denied`).
 *
 * Mandatory policies (`mandatory: true`, or any file under `policies/`) are
 * read in full by `mandatoryPolicies`. If a policy file cannot be read, or the
 * newest approved version of a policy has expired, it refuses with
 * `source_unavailable` instead of building a context without the policy.
 */

export interface LocalKnowledgeOptions {
  workspaceId: string;
  /** Projects of the workspace, so `project:<name>` scopes resolve. */
  projects?: { id: string; name: string }[];
  /** Human approve / reject decisions; without it, `approve` and `reject` are unavailable. */
  approvals?: KnowledgeApprovalLedger;
  clock?: () => Date;
}

interface Entry {
  doc: KnowledgeDocument;
  /** The project id, or undefined for workspace-wide knowledge. */
  projectId?: string;
  expires?: string;
  author?: string;
  mandatory: boolean;
}

const STATUSES = ['proposed', 'approved', 'rejected', 'expired'] as const;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function knowledgeTokens(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Compare versions numerically when both are numbers, else as text. */
function compareVersions(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return a.localeCompare(b, 'en', { numeric: true });
}

export class LocalKnowledgeProvider implements KnowledgeProvider {
  readonly source = 'local-knowledge';
  private readonly root: string;
  private issues: string[] = [];
  private policyIssues: string[] = [];

  constructor(
    root: string,
    private readonly options: LocalKnowledgeOptions
  ) {
    this.root = root;
  }

  async capabilities(): Promise<KnowledgeCapabilities> {
    return { search: true, versions: true, propose: true };
  }

  /** Files skipped at the last read, as `path: reason`. */
  problems(): string[] {
    return [...this.issues];
  }

  private now(): Date {
    return (this.options.clock ?? (() => new Date()))();
  }

  private resolveProject(key: string): string | undefined {
    const projects = this.options.projects ?? [];
    return projects.find(p => p.id === key)?.id ?? projects.find(p => p.name === key)?.id ?? key;
  }

  private files(): string[] {
    if (!existsSync(this.root)) return [];
    const realRoot = realpathSync(this.root);
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir).sort()) {
        if (name.startsWith('.')) continue;
        const full = join(dir, name);
        const real = realpathSync(full);
        if (real !== realRoot && !real.startsWith(realRoot + sep)) {
          this.issues.push(`${relative(this.root, full)}: points outside the knowledge folder`);
          continue;
        }
        const st = statSync(real);
        if (st.isDirectory()) walk(full);
        else if (/\.(md|markdown|json)$/i.test(name)) out.push(full);
      }
    };
    walk(this.root);
    return out;
  }

  private entry(raw: Record<string, unknown>, body: string, sourceRef: string, rel: string): Entry {
    const fail = (message: string): never => {
      throw new Error(message);
    };
    const id = String(raw.id ?? '');
    if (!ID.test(id)) fail(`id ${JSON.stringify(raw.id ?? '')} is missing or invalid`);
    const category =
      typeof raw.category === 'string' && raw.category.trim()
        ? raw.category.trim()
        : fail('category is required');
    const version =
      raw.version === undefined || raw.version === null
        ? fail('version is required')
        : String(raw.version);
    const declared = String(raw.status ?? 'approved');
    if (!(STATUSES as readonly string[]).includes(declared))
      fail(`status must be one of ${STATUSES.join(', ')}`);
    // A proposal cannot approve itself by its own front matter.
    const status = rel.startsWith('proposals/') ? 'proposed' : declared;
    if (raw.mandatory !== undefined && typeof raw.mandatory !== 'boolean')
      fail('mandatory must be true or false');
    const mandatory = raw.mandatory === true || rel.startsWith('policies/');
    const author =
      typeof raw.author === 'string' && raw.author.trim() ? raw.author.trim() : undefined;
    const scopeText = typeof raw.scope === 'string' ? raw.scope.trim() : fail('scope is required');
    let projectId: string | undefined;
    if (scopeText === 'workspace') projectId = undefined;
    else if (scopeText.startsWith('project:') && scopeText.length > 8)
      projectId = this.resolveProject(scopeText.slice(8));
    else fail(`scope must be workspace or project:<id|name>, not ${JSON.stringify(scopeText)}`);
    if (!body.trim()) fail('body is empty');
    const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
    const title =
      typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : (heading ?? id);
    const expires =
      raw.expires === undefined || raw.expires === null
        ? undefined
        : raw.expires instanceof Date
          ? raw.expires.toISOString()
          : Number.isNaN(Date.parse(String(raw.expires)))
            ? fail(`expires ${JSON.stringify(raw.expires)} is not a date`)
            : new Date(String(raw.expires)).toISOString();
    return {
      doc: {
        id,
        version,
        scope: projectId ? `project:${projectId}` : `workspace:${this.options.workspaceId}`,
        category,
        title,
        body: body.trim(),
        sourceRef,
        status: status as KnowledgeDocument['status'],
        // Everything an approval vouches for: scope, category, title, policy
        // flags and the body. Changing any of it needs a new approval.
        contentHash: createHash('sha256')
          .update(
            canonicalJson({
              scope: scopeText === 'workspace' ? 'workspace' : `project:${projectId}`,
              category,
              title,
              mandatory,
              expires: expires ?? null,
              body: body.trim(),
            })
          )
          .digest('hex'),
      },
      ...(projectId ? { projectId } : {}),
      ...(expires ? { expires } : {}),
      ...(author ? { author } : {}),
      mandatory,
    };
  }

  private load(): Entry[] {
    this.issues = [];
    this.policyIssues = [];
    const entries: Entry[] = [];
    const seen = new Map<string, string>();
    for (const file of this.files()) {
      const rel = relative(this.root, file).split(sep).join('/');
      let text = '';
      try {
        text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
        const found: Entry[] = [];
        if (/\.json$/i.test(file)) {
          const parsed = JSON.parse(text) as unknown;
          const list = Array.isArray(parsed)
            ? parsed
            : ((parsed as { documents?: unknown }).documents ?? [parsed]);
          if (!Array.isArray(list)) throw new Error('documents must be a list');
          list.forEach((item, i) => {
            if (!item || typeof item !== 'object')
              throw new Error(`document ${i} is not an object`);
            const raw = item as Record<string, unknown>;
            found.push(
              this.entry(raw, typeof raw.body === 'string' ? raw.body : '', `file:${rel}#${i}`, rel)
            );
          });
        } else {
          const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
          if (!match) throw new Error('no front matter (--- … ---)');
          const meta = parseYaml(match[1] as string, { schema: 'core' }) as unknown;
          if (!meta || typeof meta !== 'object' || Array.isArray(meta))
            throw new Error('front matter is not a mapping');
          found.push(
            this.entry(meta as Record<string, unknown>, match[2] as string, `file:${rel}`, rel)
          );
        }
        for (const e of found) {
          const key = `${e.doc.id}@${e.doc.version}`;
          const before = seen.get(key);
          if (before) {
            this.issues.push(`${rel}: ${key} already defined in ${before}; skipped`);
            continue;
          }
          seen.set(key, rel);
          entries.push(e);
        }
      } catch (error) {
        const problem = `${rel}: ${(error as Error).message.split('\n')[0]}`;
        this.issues.push(problem);
        if (rel.startsWith('policies/') || /^\s*"?mandatory"?\s*:\s*true/m.test(text))
          this.policyIssues.push(problem);
      }
    }
    return entries;
  }

  /** The entries `scope` may see, with approvals, expiry and provenance applied. */
  private async visible(scope: Scope): Promise<Entry[]> {
    if (scope.workspaceId !== this.options.workspaceId) return [];
    const entries = this.load().filter(
      e => e.projectId === undefined || e.projectId === scope.projectId
    );
    const decisions = new Map<string, KnowledgeDecision>();
    for (const d of (await this.options.approvals?.list()) ?? []) {
      decisions.set(`${d.knowledgeId}@${d.version}@${d.contentHash}`, d);
    }
    const now = this.now().getTime();
    for (const e of entries) {
      const decision = decisions.get(`${e.doc.id}@${e.doc.version}@${e.doc.contentHash}`);
      const provenance: KnowledgeProvenance = {
        ...(e.author ? { author: e.author } : {}),
        approval: decision ? 'recorded' : e.doc.status === 'approved' ? 'source' : 'none',
        ...(decision
          ? {
              decidedBy: decision.decidedBy,
              decidedAt: decision.decidedAt,
              ...(decision.reason ? { reason: decision.reason } : {}),
            }
          : {}),
        ...(e.expires ? { expires: e.expires } : {}),
        mandatory: e.mandatory,
      };
      if (decision) e.doc.status = decision.decision;
      if (e.expires && Date.parse(e.expires) <= now && e.doc.status === 'approved')
        e.doc.status = 'expired';
      e.doc.provenance = provenance;
    }
    return entries;
  }

  async search(
    scope: Scope,
    query: string,
    filters: KnowledgeFilters = {}
  ): Promise<KnowledgeHit[]> {
    const f = knowledgeFiltersSchema.parse(filters);
    const terms = [...new Set(knowledgeTokens(query))];
    if (terms.length === 0)
      throw new FactoryError('validation_failed', 'the query has no words to search for');
    const candidates = (await this.visible(scope))
      .filter(e => !f.approvedOnly || e.doc.status === 'approved')
      .filter(e => !f.categories || f.categories.includes(e.doc.category));
    // The newest version of each id among those that pass the filters.
    const newest = new Map<string, Entry>();
    for (const e of candidates) {
      const current = newest.get(e.doc.id);
      if (!current || compareVersions(e.doc.version, current.doc.version) > 0)
        newest.set(e.doc.id, e);
    }
    const docs = [...newest.values()].map(e => {
      const tokens = [
        ...knowledgeTokens(e.doc.title),
        ...knowledgeTokens(e.doc.title),
        ...knowledgeTokens(e.doc.body),
      ];
      const tf = new Map<string, number>();
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
      return { e, tf, length: tokens.length };
    });
    if (docs.length === 0) return [];
    const avg = docs.reduce((n, d) => n + d.length, 0) / docs.length;
    const k1 = 1.2;
    const b = 0.75;
    const hits: KnowledgeHit[] = [];
    for (const d of docs) {
      let score = 0;
      for (const term of terms) {
        const freq = d.tf.get(term) ?? 0;
        if (freq === 0) continue;
        const df = docs.filter(x => x.tf.has(term)).length;
        const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
        score += (idf * freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * d.length) / avg));
      }
      if (score > 0)
        hits.push({
          document: structuredClone(d.e.doc),
          score: Math.round(score * 10_000) / 10_000,
        });
    }
    return hits
      .sort((x, y) => y.score - x.score || x.document.id.localeCompare(y.document.id))
      .slice(0, f.limit);
  }

  async get(scope: Scope, id: string, version?: string): Promise<KnowledgeDocument> {
    const versions = (await this.visible(scope))
      .filter(e => e.doc.id === id)
      .sort((a, b) => compareVersions(b.doc.version, a.doc.version));
    const pick =
      version !== undefined
        ? versions.find(e => e.doc.version === version)
        : (versions.find(e => e.doc.status === 'approved') ?? versions[0]);
    if (!pick)
      throw new FactoryError(
        'not_found',
        `no knowledge ${id}${version ? `@${version}` : ''} in this scope`
      );
    return structuredClone(pick.doc);
  }

  /** All versions of a document visible in `scope`, newest first. */
  async versions(scope: Scope, id: string): Promise<KnowledgeDocument[]> {
    return (await this.visible(scope))
      .filter(e => e.doc.id === id)
      .sort((a, b) => compareVersions(b.doc.version, a.doc.version))
      .map(e => structuredClone(e.doc));
  }

  /** Record a human approval of exactly this version's current content. */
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
    const ledger = this.options.approvals;
    if (!ledger) {
      throw new FactoryError(
        'missing_capability',
        'knowledge approval needs the approval ledger (the OWF store)',
        false,
        { capability: 'approve', source: this.source }
      );
    }
    const entry = (await this.visible(scope)).find(
      e => e.doc.id === id && e.doc.version === version
    );
    if (!entry) throw new FactoryError('not_found', `no knowledge ${id}@${version} in this scope`);
    if (entry.author && entry.author.toLowerCase() === by.decidedBy.trim().toLowerCase()) {
      throw new FactoryError(
        'policy_denied',
        `${by.decidedBy} wrote ${id}@${version} and cannot ${decision === 'approved' ? 'approve' : 'reject'} it`
      );
    }
    if (entry.doc.status === 'expired') {
      throw new FactoryError(
        'invalid_transition',
        `${id}@${version} has expired; publish a new version instead`
      );
    }
    await ledger.record({
      knowledgeId: id,
      version,
      contentHash: entry.doc.contentHash,
      decision,
      decidedBy: by.decidedBy,
      ...(by.reason ? { reason: by.reason } : {}),
    });
    return this.get(scope, id, version);
  }

  /**
   * Every mandatory policy `scope` must follow: the newest approved version of
   * each, workspace policies first, then the project's, by id. Unapproved
   * policies are not policy yet and are left out. Refuses with
   * `source_unavailable` when a policy file cannot be read or a policy's newest
   * approved version has expired, so no context is built without it.
   */
  async mandatoryPolicies(scope: Scope): Promise<KnowledgeDocument[]> {
    const entries = (await this.visible(scope)).filter(e => e.mandatory);
    if (this.policyIssues.length > 0) {
      throw new FactoryError(
        'source_unavailable',
        `a mandatory policy cannot be read: ${this.policyIssues.join('; ')}`,
        false,
        { problems: [...this.policyIssues] }
      );
    }
    const byId = new Map<string, Entry[]>();
    for (const e of entries) byId.set(e.doc.id, [...(byId.get(e.doc.id) ?? []), e]);
    const out: Entry[] = [];
    for (const [id, versions] of byId) {
      versions.sort((a, b) => compareVersions(b.doc.version, a.doc.version));
      const current = versions.find(e => e.doc.status === 'approved' || e.doc.status === 'expired');
      if (!current) continue;
      if (current.doc.status === 'expired') {
        throw new FactoryError(
          'source_unavailable',
          `mandatory policy ${id}@${current.doc.version} expired on ${current.expires}; approve a current version`,
          false,
          { policy: id, version: current.doc.version }
        );
      }
      out.push(current);
    }
    return out
      .sort(
        (a, b) =>
          Number(a.projectId !== undefined) - Number(b.projectId !== undefined) ||
          a.doc.id.localeCompare(b.doc.id)
      )
      .map(e => structuredClone(e.doc));
  }

  async propose(scope: Scope, candidate: KnowledgeCandidate, idem: string): Promise<SourceRef> {
    if (scope.workspaceId !== this.options.workspaceId) {
      throw new FactoryError(
        'cross_scope_reference',
        'this knowledge folder belongs to another workspace'
      );
    }
    const parsed = knowledgeCandidateSchema.parse(candidate);
    // The id comes from the scope and key, so a retry finds its own file again.
    const id = `prop-${createHash('sha256').update(`${scope.workspaceId}\n${scope.projectId}\n${idem}`).digest('hex').slice(0, 16)}`;
    const fingerprint = createHash('sha256').update(canonicalJson(parsed)).digest('hex');
    const dir = join(this.root, 'proposals');
    const file = join(dir, `${id}.md`);
    const front = stringifyYaml({
      id,
      scope: `project:${scope.projectId}`,
      category: parsed.category,
      version: 1,
      status: 'proposed',
      title: parsed.title,
      author: parsed.author,
      source: parsed.sourceRef,
      fingerprint,
    });
    const text = `---\n${front}---\n${parsed.body.trim()}\n`;
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(file, text, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = readFileSync(file, 'utf8');
      if (!existing.includes(`fingerprint: ${fingerprint}`)) {
        throw new FactoryError(
          'conflict',
          `idempotency key ${idem} was used for a different proposal`,
          false,
          { idem }
        );
      }
    }
    return { source: this.source, externalId: id, version: '1' };
  }
}
