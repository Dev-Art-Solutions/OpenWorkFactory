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
  type KnowledgeProvider,
  type Scope,
  type SourceRef,
  canonicalJson,
  knowledgeCandidateSchema,
  knowledgeFiltersSchema,
} from '@archon/factory-contracts';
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
 */

export interface LocalKnowledgeOptions {
  workspaceId: string;
  /** Projects of the workspace, so `project:<name>` scopes resolve. */
  projects?: { id: string; name: string }[];
  clock?: () => Date;
}

interface Entry {
  doc: KnowledgeDocument;
  /** The project id, or undefined for workspace-wide knowledge. */
  projectId?: string;
  expires?: string;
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

  private entry(raw: Record<string, unknown>, body: string, sourceRef: string): Entry {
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
    const status = String(raw.status ?? 'approved');
    if (!(STATUSES as readonly string[]).includes(status))
      fail(`status must be one of ${STATUSES.join(', ')}`);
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
        contentHash: createHash('sha256').update(body.trim()).digest('hex'),
      },
      ...(projectId ? { projectId } : {}),
      ...(expires ? { expires } : {}),
    };
  }

  private load(): Entry[] {
    this.issues = [];
    const entries: Entry[] = [];
    const seen = new Map<string, string>();
    for (const file of this.files()) {
      const rel = relative(this.root, file).split(sep).join('/');
      try {
        const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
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
              this.entry(raw, typeof raw.body === 'string' ? raw.body : '', `file:${rel}#${i}`)
            );
          });
        } else {
          const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
          if (!match) throw new Error('no front matter (--- … ---)');
          const meta = parseYaml(match[1] as string, { schema: 'core' }) as unknown;
          if (!meta || typeof meta !== 'object' || Array.isArray(meta))
            throw new Error('front matter is not a mapping');
          found.push(
            this.entry(meta as Record<string, unknown>, match[2] as string, `file:${rel}`)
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
        this.issues.push(`${rel}: ${(error as Error).message.split('\n')[0]}`);
      }
    }
    const now = this.now().getTime();
    for (const e of entries) {
      if (e.expires && Date.parse(e.expires) <= now && e.doc.status === 'approved')
        e.doc.status = 'expired';
    }
    return entries;
  }

  private visible(scope: Scope): Entry[] {
    if (scope.workspaceId !== this.options.workspaceId) return [];
    return this.load().filter(e => e.projectId === undefined || e.projectId === scope.projectId);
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
    const candidates = this.visible(scope)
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
    const versions = this.visible(scope)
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
    return this.visible(scope)
      .filter(e => e.doc.id === id)
      .sort((a, b) => compareVersions(b.doc.version, a.doc.version))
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
