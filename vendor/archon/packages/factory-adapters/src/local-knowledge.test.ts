import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { newId } from '@archon/factory-contracts';
import { removeTempTree } from '@archon/paths/test-utils';
import { LocalKnowledgeProvider, guardKnowledgeProvider, knowledgeTokens } from './index';
import { failsWith } from './test/task-source-contract';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const WS = newId();
const WEB = newId();
const SHOP = newId();
const projects = [
  { id: WEB, name: 'web' },
  { id: SHOP, name: 'shop' },
];
const web = { workspaceId: WS, projectId: WEB };
const shop = { workspaceId: WS, projectId: SHOP };

const FILES: Record<string, string> = {
  'company/constitution.md': `---
id: K-CONST
scope: workspace
category: decisions
version: 1
status: approved
---
# Engineering constitution

Every change ships with tests. Secrets never enter the repository.
`,
  'web/payments-v1.md': `---
id: K-PAY
scope: project:web
category: architecture
version: 1
status: approved
---
# Payments

Card payments go through the provider SDK.
`,
  'web/payments-v2.md': `---
id: K-PAY
scope: project:web
category: architecture
version: 2
status: approved
---
# Payments

Card payments go through the provider SDK. Failed payments are retried three times with backoff;
payment retries are idempotent by order id.
`,
  'web/payments-v3-draft.md': `---
id: K-PAY
scope: project:web
category: architecture
version: 3
status: proposed
---
# Payments (draft)

Payments move to a queue; retries become a worker job.
`,
  'web/testing.json': JSON.stringify({
    documents: [
      {
        id: 'K-TEST',
        scope: 'project:web',
        category: 'testing',
        version: 4,
        status: 'approved',
        title: 'Test strategy',
        body: 'Unit tests for every module; one end to end test of checkout and payment.',
      },
      {
        id: 'K-OLD',
        scope: 'project:web',
        category: 'testing',
        version: 1,
        status: 'approved',
        expires: '2026-01-01',
        title: 'Old payment test plan',
        body: 'Payment retries were tested by hand.',
      },
    ],
  }),
  'web/bg.md': `---
id: K-BG
scope: project:web
category: content
version: 1
status: approved
title: Плащания
---
Плащанията с карта минават през доставчика. Неуспешните плащания се повтарят.
`,
  'shop/secret.md': `---
id: K-SHOP
scope: project:shop
category: architecture
version: 1
status: approved
---
# Shop payments

The shop uses invoice payments and its own retries policy.
`,
  'broken/no-front.md': '# just text\n',
  'broken/bad-status.md':
    '---\nid: K-X\nscope: workspace\ncategory: c\nversion: 1\nstatus: maybe\n---\nbody\n',
  'broken/bad.json': '{ not json',
  'web/zz-dup.md': `---
id: K-PAY
scope: project:web
category: architecture
version: 2
status: approved
---
Duplicate of version 2.
`,
};

function folder(files: Record<string, string> = FILES): string {
  const root = mkdtempSync(join(tmpdir(), 'owf-knowledge-'));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
}

const clock = () => new Date('2026-12-31T12:00:00.000Z');
const provider = (root: string) =>
  new LocalKnowledgeProvider(root, { workspaceId: WS, projects, clock });

describe('local knowledge provider', () => {
  test('ranked lexical results: the newest approved version, best match first', async () => {
    const k = provider(folder());
    const hits = await k.search(web, 'payment retries');
    expect(hits.map(h => [h.document.id, h.document.version])).toEqual([
      ['K-PAY', '2'],
      ['K-TEST', '4'],
    ]);
    expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? 0);
    expect(hits[0]?.document).toMatchObject({
      scope: `project:${WEB}`,
      category: 'architecture',
      title: 'Payments',
      sourceRef: 'file:web/payments-v2.md',
      status: 'approved',
    });
    expect(hits[0]?.document.contentHash).toMatch(/^[0-9a-f]{64}$/);
    // Same query, same order and scores.
    expect(await k.search(web, 'payment retries')).toEqual(hits);
    // The title counts twice: "constitution" only appears there.
    expect((await k.search(web, 'constitution tests')).map(h => h.document.id)[0]).toBe('K-CONST');
  });

  test('filters: categories, limit, approvedOnly; expired knowledge is left out', async () => {
    const k = provider(folder());
    expect(
      (await k.search(web, 'payment', { categories: ['testing'] })).map(h => h.document.id)
    ).toEqual(['K-TEST']);
    expect((await k.search(web, 'payments', { limit: 1 })).length).toBe(1);
    const all = await k.search(web, 'retries', { approvedOnly: false });
    expect(all.map(h => [h.document.id, h.document.version, h.document.status])).toContainEqual([
      'K-PAY',
      '3',
      'proposed',
    ]);
    expect(all.map(h => h.document.id)).toContain('K-OLD');
    expect((await k.search(web, 'retries')).map(h => h.document.id)).not.toContain('K-OLD');
    expect((await k.get(web, 'K-OLD')).status).toBe('expired');
  });

  test('versions: get picks the newest approved, or the one asked for', async () => {
    const k = provider(folder());
    expect((await k.get(web, 'K-PAY')).version).toBe('2');
    expect((await k.get(web, 'K-PAY', '1')).body).toContain('provider SDK.');
    expect((await k.get(web, 'K-PAY', '3')).status).toBe('proposed');
    expect((await k.versions(web, 'K-PAY')).map(d => d.version)).toEqual(['3', '2', '1']);
    await failsWith(k.get(web, 'K-PAY', '9'), 'not_found');
  });

  test('isolation: projects see their own and the workspace knowledge; other workspaces see nothing', async () => {
    const k = provider(folder());
    expect((await k.search(shop, 'payments retries')).map(h => h.document.id)).toEqual(['K-SHOP']);
    expect((await k.search(web, 'invoice shop')).map(h => h.document.id)).toEqual([]);
    await failsWith(k.get(web, 'K-SHOP'), 'not_found');
    expect((await k.get(shop, 'K-CONST')).id).toBe('K-CONST');
    const stranger = { workspaceId: newId(), projectId: WEB };
    expect(await k.search(stranger, 'payments')).toEqual([]);
    await failsWith(k.get(stranger, 'K-CONST'), 'not_found');
    await failsWith(
      k.propose(
        stranger,
        { category: 'c', title: 't', body: 'b', sourceRef: 'run:1', author: 'x' },
        'p-0'
      ),
      'cross_scope_reference'
    );
  });

  test('Unicode words: Bulgarian text is searchable', async () => {
    const k = provider(folder());
    expect(knowledgeTokens('Плащанията с карта!')).toEqual(['плащанията', 'с', 'карта']);
    expect((await k.search(web, 'плащанията карта')).map(h => h.document.id)).toEqual(['K-BG']);
  });

  test('bad files are skipped and reported; the rest is still served', async () => {
    const k = provider(folder());
    await k.search(web, 'payments');
    const problems = k.problems().join('\n');
    expect(problems).toContain('broken/no-front.md: no front matter');
    expect(problems).toContain('broken/bad-status.md: status must be one of');
    expect(problems).toContain('broken/bad.json:');
    expect(problems).toContain(
      'web/zz-dup.md: K-PAY@2 already defined in web/payments-v2.md; skipped'
    );
    expect(k.problems().length).toBe(4);
    // Duplicates are resolved by path order: the first file read keeps the version.
    expect((await k.get(web, 'K-PAY', '2')).sourceRef).toBe('file:web/payments-v2.md');
    expect(await provider(join(folder({}), 'missing')).search(web, 'anything')).toEqual([]);
  });

  test('propose writes a proposed file, idempotently, and a restart reads it back', async () => {
    const root = folder();
    const k = guardKnowledgeProvider(provider(root));
    const candidate = {
      category: 'lessons',
      title: 'Retry payments by order id',
      body: 'Payment retries must reuse the order id as the idempotency key.',
      sourceRef: 'run:abc',
      author: 'developer',
    };
    const ref = await k.propose(web, candidate, 'lesson-1');
    expect(await k.propose(web, candidate, 'lesson-1')).toEqual(ref);
    await failsWith(
      k.propose(web, { ...candidate, body: 'Something else.' }, 'lesson-1'),
      'conflict'
    );
    expect(readdirSync(join(root, 'proposals'))).toEqual([`${ref.externalId}.md`]);

    const reopened = provider(root);
    const doc = await reopened.get(web, ref.externalId);
    expect(doc).toMatchObject({
      status: 'proposed',
      category: 'lessons',
      title: 'Retry payments by order id',
    });
    expect((await reopened.search(web, 'idempotency key')).map(h => h.document.id)).not.toContain(
      ref.externalId
    );
    await failsWith(reopened.get(shop, ref.externalId), 'not_found');
    await failsWith(k.search(web, '   '), 'validation_failed');
    await failsWith(reopened.search(web, '!!!'), 'validation_failed');
  });
});
