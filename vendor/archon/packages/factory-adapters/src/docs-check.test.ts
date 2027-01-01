import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileAsync } from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import { type DocsPolicy, checkDocs, docsPolicySchema, headingAnchors } from './index';
import { failsWith } from './test/task-source-contract';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const IDENTITY = ['-c', 'user.name=owf-test', '-c', 'user.email=owf-test@example.invalid'];

const policy: DocsPolicy = docsPolicySchema.parse({
  id: 'web-docs',
  version: 1,
  docs: ['docs', 'README.md'],
  areas: [
    { name: 'export', sources: ['src/export'], docs: ['docs/guide.md'] },
    { name: 'billing', sources: ['src/billing/'], docs: ['docs/billing.md'] },
  ],
});

const EXPORT = `export function exportCsv(rows: string[][]): string {
  return rows.map(r => r.join(',')).join('\\n');
}
`;

const GUIDE = `# Guide

## Export invoices

Use [the API](api.md#endpoints) or the [billing notes](billing.md). See [the README](../README.md).
More at [the vendor site](https://example.invalid/csv).

\`\`\`ts owf-example=src/export.ts
export function exportCsv(rows: string[][]): string {
  return rows.map(r => r.join(',')).join('\\n');
}
\`\`\`

\`\`\`json
{ "rows": [["INV-1", "25.00"]] }
\`\`\`
`;

/** A repo at a base commit; `change` writes files and commits the head. */
async function repo() {
  const root = mkdtempSync(join(tmpdir(), 'owf-docs-'));
  roots.push(root);
  const git = async (...args: string[]) =>
    (await execFileAsync('git', ['-C', root, ...IDENTITY, ...args])).stdout.trim();
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  };
  await git('init', '-q', '-b', 'main');
  write({
    'README.md': '# Invoices\n',
    'src/export.ts': 'export const nothing = 0;\n',
    'src/billing/plan.ts': 'export const plan = 1;\n',
    'docs/guide.md': '# Guide\n',
    'docs/api.md': '# API\n\n## Endpoints\n\nGET /invoices\n',
    'docs/billing.md': '# Billing\n',
  });
  await git('add', '.');
  await git('commit', '-q', '-m', 'base');
  const base = await git('rev-parse', 'HEAD');
  const change = async (files: Record<string, string>) => {
    write(files);
    await git('add', '.');
    await git('commit', '-q', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  return { root, base, change, write };
}

describe('documentation gate (G6)', () => {
  test('docs that follow the change, with working links and examples, pass with a manifest', async () => {
    const r = await repo();
    const head = await r.change({ 'src/export.ts': EXPORT, 'docs/guide.md': GUIDE });
    const result = await checkDocs({ worktree: r.root, commit: head, baseSha: r.base, policy });
    expect(result.problems).toEqual([]);
    expect(result.status).toBe('PASS');
    expect(result.changedSources).toEqual(['src/export.ts']);
    expect(result.changedDocs).toEqual(['docs/guide.md']);
    expect(result.externalLinks).toEqual(['https://example.invalid/csv']);
    expect(result.manifest.map(m => m.path)).toEqual([
      'README.md',
      'docs/api.md',
      'docs/billing.md',
      'docs/guide.md',
    ]);
    expect(result.manifestHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('a changed area whose docs did not change is not aligned', async () => {
    const r = await repo();
    const head = await r.change({
      'src/export.ts': EXPORT,
      'src/billing/plan.ts': 'export const plan = 2;\n',
      'docs/guide.md': GUIDE,
    });
    const result = await checkDocs({ worktree: r.root, commit: head, baseSha: r.base, policy });
    expect(result.status).toBe('FAIL');
    expect(result.problems).toEqual([
      {
        kind: 'not_aligned',
        area: 'billing',
        sources: ['src/billing/plan.ts'],
        docs: ['docs/billing.md'],
      },
    ]);
  });

  test('broken links, missing anchors, examples the code does not have, and bad JSON fail', async () => {
    const r = await repo();
    const bad = GUIDE.replace('api.md#endpoints', 'api.md#webhooks')
      .replace('[billing notes](billing.md)', '[billing notes](billing-old.md)')
      .replace("join(',')", "join(';')")
      .replace('{ "rows"', '{ rows');
    const head = await r.change({ 'src/export.ts': EXPORT, 'docs/guide.md': bad });
    const result = await checkDocs({ worktree: r.root, commit: head, baseSha: r.base, policy });
    expect(result.status).toBe('FAIL');
    expect(result.problems.map(p => [p.kind, 'line' in p ? p.line : 0])).toEqual([
      ['missing_anchor', 5],
      ['broken_link', 5],
      ['example_not_in_source', 8],
      ['invalid_json_example', 14],
    ]);
  });

  test('a link out of the repository is broken, a link to a folder or a heading in the same doc is not', async () => {
    const r = await repo();
    const text =
      '# Guide\n\n## Setup\n\nSee [setup](#setup), [docs](./), [secret](../../etc/passwd).\n';
    const head = await r.change({ 'src/export.ts': EXPORT, 'docs/guide.md': text });
    const result = await checkDocs({ worktree: r.root, commit: head, baseSha: r.base, policy });
    expect(result.problems).toEqual([
      { kind: 'broken_link', doc: 'docs/guide.md', line: 5, target: '../../etc/passwd' },
    ]);
  });

  test('the evidence is about one head: a docs-only commit changes the manifest', async () => {
    const r = await repo();
    const h1 = await r.change({ 'src/export.ts': EXPORT, 'docs/guide.md': GUIDE });
    const first = await checkDocs({ worktree: r.root, commit: h1, baseSha: r.base, policy });
    const h2 = await r.change({ 'docs/guide.md': `${GUIDE}\nCSV files use commas.\n` });
    await failsWith(
      checkDocs({ worktree: r.root, commit: h1, baseSha: r.base, policy }),
      'gate_failed'
    );
    const second = await checkDocs({ worktree: r.root, commit: h2, baseSha: r.base, policy });
    expect(second.commit).toBe(h2);
    expect(second.manifestHash).not.toBe(first.manifestHash);
    expect(second.manifest.find(m => m.path === 'docs/guide.md')?.sha256).not.toBe(
      first.manifest.find(m => m.path === 'docs/guide.md')?.sha256
    );
  });

  test('a code-only commit keeps the docs but not the evidence: the hash is bound to the commit', async () => {
    const r = await repo();
    const h1 = await r.change({ 'src/export.ts': EXPORT, 'docs/guide.md': GUIDE });
    const first = await checkDocs({ worktree: r.root, commit: h1, baseSha: r.base, policy });
    const h2 = await r.change({ 'src/export.ts': `${EXPORT}// tidy\n` });
    const second = await checkDocs({ worktree: r.root, commit: h2, baseSha: r.base, policy });
    expect(second.manifest).toEqual(first.manifest);
    expect(second.manifestHash).not.toBe(first.manifestHash);
  });

  test('deleting the doc of an area does not align a change to it', async () => {
    const r = await repo();
    await execFileAsync('git', ['-C', r.root, 'rm', '-q', 'docs/billing.md']);
    const head = await r.change({ 'src/billing/plan.ts': 'export const plan = 2;\n' });
    const result = await checkDocs({ worktree: r.root, commit: head, baseSha: r.base, policy });
    expect(result.changedDocs).toEqual([]);
    expect(result.problems).toEqual([
      {
        kind: 'not_aligned',
        area: 'billing',
        sources: ['src/billing/plan.ts'],
        docs: ['docs/billing.md'],
      },
    ]);
  });

  test('an example is never read through a link out of the worktree', async () => {
    const r = await repo();
    const outside = mkdtempSync(join(tmpdir(), 'owf-docs-outside-'));
    roots.push(outside);
    writeFileSync(join(outside, 'secret.ts'), 'export const key = 1;\n');
    const text = '# Guide\n\n```ts owf-example=linked/secret.ts\nexport const key = 1;\n```\n';
    const head = await r.change({
      '.gitignore': 'linked\n',
      'src/export.ts': EXPORT,
      'docs/guide.md': text,
    });
    symlinkSync(outside, join(r.root, 'linked'), 'junction');
    const result = await checkDocs({ worktree: r.root, commit: head, baseSha: r.base, policy });
    expect(result.problems).toEqual([
      { kind: 'example_not_in_source', doc: 'docs/guide.md', line: 3, source: 'linked/secret.ts' },
    ]);
  });

  test('a guide nobody touched fails when the code its example quotes changes', async () => {
    const r = await repo();
    const h1 = await r.change({ 'src/export.ts': EXPORT, 'docs/guide.md': GUIDE });
    const h2 = await r.change({ 'src/export.ts': EXPORT.replace("join(',')", "join(';')") });
    const result = await checkDocs({ worktree: r.root, commit: h2, baseSha: h1, policy });
    expect(result.changedDocs).toEqual([]);
    expect(result.problems.map(p => p.kind)).toEqual(['not_aligned', 'example_not_in_source']);
  });

  test('a link in an unchanged doc breaks when its target is deleted', async () => {
    const r = await repo();
    const h1 = await r.change({ 'src/export.ts': EXPORT, 'docs/guide.md': GUIDE });
    await execFileAsync('git', ['-C', r.root, 'rm', '-q', 'docs/api.md']);
    const h2 = await r.change({});
    const result = await checkDocs({ worktree: r.root, commit: h2, baseSha: h1, policy });
    expect(result.problems).toEqual([
      { kind: 'broken_link', doc: 'docs/guide.md', line: 5, target: 'api.md#endpoints' },
    ]);
  });

  test('a worktree with changes outside the commit is refused', async () => {
    const r = await repo();
    const head = await r.change({ 'src/export.ts': EXPORT, 'docs/guide.md': GUIDE });
    r.write({ 'docs/guide.md': '# edited after the commit\n' });
    await failsWith(
      checkDocs({ worktree: r.root, commit: head, baseSha: r.base, policy }),
      'gate_failed'
    );
  });
});

describe('heading anchors', () => {
  test('lower case, punctuation dropped, duplicates numbered, fenced code ignored', () => {
    const anchors = headingAnchors(
      '# Export: CSV & JSON!\n## Setup\n## Setup\n```\n# not a heading\n```\n### `code` _here_\n'
    );
    expect([...anchors]).toEqual(['export-csv--json', 'setup', 'setup-1', 'code-here']);
  });
});
