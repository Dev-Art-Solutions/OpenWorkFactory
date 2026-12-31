import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, posix, sep } from 'node:path';
import { FactoryError, type GateVerdict } from '@archon/factory-contracts';
import { execFileAsync } from '@archon/git';
import { z } from 'zod';

/**
 * The documentation gate (roles §6.1 Documentation, gates §8 G6): the docs of a change are
 * checked against the change itself, at its exact head.
 *
 * - **Alignment.** The project's docs policy maps source areas to the docs that describe them.
 *   A change that touches an area without touching one of its docs is not aligned: the
 *   behaviour changed and the guide did not.
 * - **Links.** Every relative Markdown link in a doc must resolve to a file of the head,
 *   and a `#fragment` to a heading of that file. External links are listed, not fetched.
 * - **Examples.** A fenced block marked `owf-example=<path>` must appear verbatim in that file
 *   at the head, so a guide cannot show code the change does not have; a `json` block must
 *   parse.
 * - **Evidence.** The result is a manifest of the docs at the head (path and sha256), bound to
 *   the commit. A later commit, docs-only included, makes it about another head.
 */

export const docsPolicySchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  version: z.number().int().min(1),
  /** Markdown files and folders that are documentation, relative to the repository. */
  docs: z.array(z.string().min(1)).min(1),
  areas: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(100),
        /** Path prefixes of the source area. */
        sources: z.array(z.string().min(1)).min(1),
        /** Docs that describe it; a change to the area must touch at least one. */
        docs: z.array(z.string().min(1)).min(1),
      })
    )
    .max(200),
});
export type DocsPolicy = z.infer<typeof docsPolicySchema>;

export type DocsProblem =
  | { kind: 'not_aligned'; area: string; sources: string[]; docs: string[] }
  | { kind: 'broken_link'; doc: string; line: number; target: string }
  | { kind: 'missing_anchor'; doc: string; line: number; target: string }
  | { kind: 'example_not_in_source'; doc: string; line: number; source: string }
  | { kind: 'invalid_json_example'; doc: string; line: number; error: string };

export interface DocsCheckResult {
  /** G6: PASS when aligned with no problem; FAIL otherwise. */
  status: GateVerdict;
  commit: string;
  baseSha: string;
  changedSources: string[];
  changedDocs: string[];
  problems: DocsProblem[];
  externalLinks: string[];
  /** Every doc at the head, with its sha256: the evidence the gate is about. */
  manifest: { path: string; sha256: string }[];
  /** sha256 of the canonical manifest and commit. */
  manifestHash: string;
}

/** GitHub-style heading anchors: lower case, punctuation dropped, spaces to dashes. */
export function headingAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const counts = new Map<string, number>();
  let fenced = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    const m = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
    if (!m) continue;
    const base = m[1]
      .toLowerCase()
      .replace(/[`*_~]/g, '')
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      .replace(/\s/g, '-');
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    anchors.add(n === 0 ? base : `${base}-${n}`);
  }
  return anchors;
}

const isDoc = (policy: DocsPolicy, path: string) =>
  path.toLowerCase().endsWith('.md') &&
  policy.docs.some(d => path === d || path.startsWith(d.endsWith('/') ? d : `${d}/`));

export async function checkDocs(input: {
  worktree: string;
  commit: string;
  baseSha: string;
  policy: unknown;
}): Promise<DocsCheckResult> {
  const policy = docsPolicySchema.parse(input.policy);
  const git = async (...args: string[]) =>
    (await execFileAsync('git', ['-C', input.worktree, ...args])).stdout.trim();
  if ((await git('rev-parse', 'HEAD')) !== input.commit)
    throw new FactoryError('gate_failed', `worktree is not at ${input.commit}`);
  if ((await git('status', '--porcelain')) !== '')
    throw new FactoryError('gate_failed', `worktree has changes not in ${input.commit}`);

  const lines = (text: string) => (text === '' ? [] : text.split('\n'));
  const changed = lines(
    await git('diff', '--name-only', '--no-renames', `${input.baseSha}..${input.commit}`)
  );
  const tracked = new Set(lines(await git('ls-files')));
  const changedDocs = changed.filter(p => isDoc(policy, p) && tracked.has(p)).sort();
  const changedSources = changed.filter(p => !isDoc(policy, p)).sort();

  const read = (path: string): string | undefined => {
    const full = join(input.worktree, ...path.split('/'));
    try {
      if (!lstatSync(full).isFile()) return undefined;
      if (!realpathSync(full).startsWith(realpathSync(input.worktree) + sep)) return undefined;
      return readFileSync(full, 'utf8');
    } catch {
      return undefined;
    }
  };

  const problems: DocsProblem[] = [];
  for (const area of policy.areas) {
    const touched = changedSources.filter(p => area.sources.some(s => p === s || p.startsWith(s)));
    if (touched.length > 0 && !area.docs.some(d => changedDocs.includes(d)))
      problems.push({ kind: 'not_aligned', area: area.name, sources: touched, docs: area.docs });
  }

  // Every doc at the head is checked, not only the changed ones: a guide nobody touched still
  // goes stale when the code its example quotes, or the file it links to, changes.
  const allDocs = [...tracked].filter(p => isDoc(policy, p)).sort();
  const external = new Set<string>();
  for (const doc of allDocs) {
    const text = read(doc) ?? '';
    let fence: { line: number; info: string; body: string[] } | null = null;
    text.split(/\r?\n/).forEach((line, i) => {
      const n = i + 1;
      const open = line.match(/^\s*```(.*)$/);
      if (open) {
        if (fence === null) {
          fence = { line: n, info: open[1].trim(), body: [] };
          return;
        }
        const block = fence;
        fence = null;
        const body = block.body.join('\n').trim();
        const source = block.info.match(/owf-example=(\S+)/)?.[1];
        if (source) {
          const code = read(source);
          if (code === undefined || !code.replace(/\r\n/g, '\n').includes(body))
            problems.push({ kind: 'example_not_in_source', doc, line: block.line, source });
        } else if (block.info.split(/\s+/)[0] === 'json') {
          try {
            JSON.parse(body);
          } catch (error) {
            problems.push({
              kind: 'invalid_json_example',
              doc,
              line: block.line,
              error: String(error),
            });
          }
        }
        return;
      }
      if (fence) {
        (fence as { body: string[] }).body.push(line);
        return;
      }
      for (const m of line.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        const target = m[1];
        if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
          if (/^https?:/i.test(target)) external.add(target);
          continue;
        }
        const [pathPart, fragment] = target.split('#', 2);
        const resolved =
          pathPart === ''
            ? doc
            : posix.normalize(posix.join(dirname(doc).replace(/\\/g, '/'), decodeURI(pathPart)));
        const folder = resolved.replace(/\/$/, '');
        const isFolder = [...tracked].some(t => t.startsWith(`${folder}/`));
        // A path out of the repository (`../..`) is never tracked, so it is broken here too.
        if (!(tracked.has(folder) || isFolder)) {
          problems.push({ kind: 'broken_link', doc, line: n, target });
          continue;
        }
        if (fragment && resolved.toLowerCase().endsWith('.md')) {
          const anchors = headingAnchors(read(resolved) ?? '');
          if (!anchors.has(decodeURIComponent(fragment).toLowerCase()))
            problems.push({ kind: 'missing_anchor', doc, line: n, target });
        }
      }
    });
  }

  const manifest = allDocs.map(path => ({
    path,
    sha256: createHash('sha256')
      .update(read(path) ?? '')
      .digest('hex'),
  }));
  const manifestHash = createHash('sha256')
    .update(JSON.stringify({ commit: input.commit, manifest }))
    .digest('hex');
  return {
    status: problems.length === 0 ? 'PASS' : 'FAIL',
    commit: input.commit,
    baseSha: input.baseSha,
    changedSources,
    changedDocs,
    problems,
    externalLinks: [...external].sort(),
    manifest,
    manifestHash,
  };
}
