import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { FactoryError, newId } from '@archon/factory-contracts';
import {
  createWorkspace,
  knowledgeApprovalRepository,
  migrateFactoryStore,
} from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  FAKE_ATELIER_STATUSES,
  type FakeAtelier,
  type FakeAtelierDocument,
  fakeAtelierId,
  fakeAtelierWorld,
  startFakeAtelier,
} from './atelier-fake';
import { connectAtelier } from './atelier-identity';
import { AtelierKnowledgeProvider, atelierHtmlToText } from './atelier-knowledge';
import { AtelierMcpClient } from './atelier-mcp';

const TOKEN = 'atp_knowledge_secret_0123456789';
const ORG = fakeAtelierId(0xa0);
const OWNER = fakeAtelierId(0xc0);
const P1 = fakeAtelierId(0x100);
const P2 = fakeAtelierId(0x101);
const WEB = newId();
const OPS = newId();
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();

function doc(n: number, extra: Partial<FakeAtelierDocument> = {}): FakeAtelierDocument {
  return {
    _id: fakeAtelierId(n),
    title: `Doc ${n}`,
    type: 'richtext',
    ownerId: OWNER,
    visibility: 'team',
    projectId: P1,
    version: 1,
    content: { json: { type: 'doc', content: [] }, html: `<p>Body ${n}</p>` },
    createdAt: at(n),
    updatedAt: at(n),
    ...extra,
  };
}

let fake: FakeAtelier | undefined;
const dbs: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  await fake?.stop();
  fake = undefined;
  for (const db of dbs.splice(0)) await db.close().catch(() => undefined);
  for (const root of roots.splice(0)) await removeTempTree(root);
});

async function setup(
  documents: FakeAtelierDocument[],
  options: { write?: boolean; maxDocuments?: number; ledger?: boolean } = {}
) {
  const root = mkdtempSync(join(tmpdir(), 'owf-atelier-knowledge-'));
  roots.push(root);
  const db = new SqliteAdapter(join(root, 'archon.db'));
  dbs.push(db);
  await migrateFactoryStore(db);
  const ws = newId();
  await createWorkspace(db, {
    schemaVersion: 1,
    id: ws,
    name: 'atelier',
    integrationConfigRefs: [],
    policies: {},
    createdAt: '2026-12-31T00:00:00.000Z',
  });
  const world = fakeAtelierWorld(
    [{ _id: P1, name: 'Web', orgId: ORG, taskStatuses: FAKE_ATELIER_STATUSES }],
    [],
    documents
  );
  fake = startFakeAtelier({
    token: TOKEN,
    identity: {
      userId: fakeAtelierId(0xb0),
      organizationId: ORG,
      roleSlug: 'member',
      clientId: 'owf',
      scopes: options.write === false ? ['mcp:read'] : ['mcp:read', 'mcp:write'],
    },
    handlers: world.handlers,
  });
  const client = new AtelierMcpClient({ endpoint: fake.url, token: TOKEN });
  const session = await connectAtelier(client, {
    organizationId: ORG,
    write: options.write ?? true,
  });
  fake.calls.length = 0;
  const approvals = knowledgeApprovalRepository(db, ws);
  const make = () =>
    new AtelierKnowledgeProvider({
      client,
      session,
      workspaceId: ws,
      projects: [
        { projectId: WEB, atelierProjectId: P1, category: 'architecture' },
        { projectId: OPS, atelierProjectId: P2 },
      ],
      ...(options.ledger === false ? {} : { approvals }),
      ...(options.maxDocuments ? { maxDocuments: options.maxDocuments } : {}),
    });
  return { provider: make(), make, world, ws, scope: { workspaceId: ws, projectId: WEB } };
}

async function failure(promise: Promise<unknown>): Promise<FactoryError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FactoryError);
    return error as FactoryError;
  }
  throw new Error('expected a FactoryError');
}

const calls = (name: string) => fake?.calls.filter(c => c.name === name).length ?? 0;

describe('AtelierKnowledgeProvider — reading scoped, revisioned knowledge', () => {
  test('a document of the bound project maps to knowledge, proposed until someone approves it', async () => {
    const { provider, scope } = await setup([
      doc(1, { content: { html: '<h1>Checkout</h1><p>Uses <b>Stripe</b> &amp; retries.</p>' } }),
    ]);
    const knowledge = await provider.get(scope, fakeAtelierId(1));
    expect(knowledge).toMatchObject({
      id: fakeAtelierId(1),
      version: '1',
      scope: `project:${WEB}`,
      category: 'architecture',
      title: 'Doc 1',
      body: 'Checkout\nUses Stripe & retries.',
      sourceRef: `atelier:document:${fakeAtelierId(1)}`,
      status: 'proposed',
      provenance: { author: OWNER, approval: 'none', mandatory: false },
    });
    expect(knowledge.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('cross-scope denial: another project’s document, or an unbound scope, is refused', async () => {
    const { provider, scope, ws } = await setup([
      doc(1),
      doc(2, { projectId: P2 }),
      doc(3, { projectId: null }),
    ]);
    for (const n of [2, 3]) {
      const error = await failure(provider.get(scope, fakeAtelierId(n)));
      expect(error.code).toBe('cross_scope_reference');
    }
    fake?.calls.splice(0);
    for (const other of [
      { workspaceId: ws, projectId: newId() },
      { workspaceId: newId(), projectId: WEB },
    ]) {
      expect((await failure(provider.get(other, fakeAtelierId(1)))).code).toBe(
        'cross_scope_reference'
      );
      expect((await failure(provider.search(other, 'body'))).code).toBe('cross_scope_reference');
    }
    expect(fake?.calls).toEqual([]);
  });

  test('unapproved exclusion: search returns nothing until a person approves, then only approved documents', async () => {
    const { provider, scope } = await setup([
      doc(1, { title: 'Checkout flow', content: { html: '<p>Stripe checkout retries</p>' } }),
      doc(2, { title: 'Deploy', content: { html: '<p>checkout is deployed on Fridays</p>' } }),
      doc(3, { projectId: P2, content: { html: '<p>checkout in another project</p>' } }),
      doc(4, { type: 'sheet', content: { cells: {} } }),
    ]);
    expect(await provider.search(scope, 'checkout')).toEqual([]);
    const all = await provider.search(scope, 'checkout', { approvedOnly: false });
    expect(all.map(h => h.document.id)).toEqual([fakeAtelierId(1), fakeAtelierId(2)]);
    await provider.approve(scope, fakeAtelierId(2), '1', { decidedBy: 'reviewer' });
    const approved = await provider.search(scope, 'checkout');
    expect(approved.map(h => h.document.id)).toEqual([fakeAtelierId(2)]);
    expect(approved[0]?.document).toMatchObject({
      status: 'approved',
      provenance: { approval: 'recorded', decidedBy: 'reviewer' },
    });
  });

  test('an edit after approval drops the approval; content is re-read only when updatedAt changes', async () => {
    const { provider, scope, world } = await setup([
      doc(1, { content: { html: '<p>retry policy</p>' } }),
    ]);
    await provider.approve(scope, fakeAtelierId(1), '1', { decidedBy: 'reviewer' });
    const reads = calls('atelier_documents_get');
    expect((await provider.search(scope, 'retry')).length).toBe(1);
    expect((await provider.search(scope, 'retry')).length).toBe(1);
    expect(calls('atelier_documents_get')).toBe(reads); // cached
    // a person edits the content: Atelier bumps version and updatedAt
    const stored = world.documents[0] as FakeAtelierDocument;
    stored.content = { html: '<p>retry policy, now three attempts</p>' };
    stored.version = 2;
    stored.updatedAt = at(50);
    expect(await provider.search(scope, 'retry')).toEqual([]);
    expect(calls('atelier_documents_get')).toBe(reads + 1);
    expect((await provider.get(scope, fakeAtelierId(1))).status).toBe('proposed');
    // a title edit keeps the revision number but still changes the content hash
    await provider.approve(scope, fakeAtelierId(1), '2', { decidedBy: 'reviewer' });
    stored.title = 'Retry policy (renamed)';
    stored.updatedAt = at(51);
    expect((await provider.get(scope, fakeAtelierId(1))).status).toBe('proposed');
  });

  test('only the current revision is readable', async () => {
    const { provider, scope } = await setup([doc(1, { version: 3 })]);
    expect((await provider.get(scope, fakeAtelierId(1), '3')).version).toBe('3');
    const old = await failure(provider.get(scope, fakeAtelierId(1), '2'));
    expect(old.code).toBe('version_conflict');
    expect(old.details).toMatchObject({ requested: '2', current: '3' });
    expect((await provider.capabilities()).versions).toBe(false);
  });

  test('the owner cannot approve their own document; a rejection needs a reason; no ledger, no approval', async () => {
    const { provider, scope } = await setup([doc(1)]);
    const own = await failure(provider.approve(scope, fakeAtelierId(1), '1', { decidedBy: OWNER }));
    expect(own.code).toBe('policy_denied');
    const noReason = await failure(
      provider.reject(scope, fakeAtelierId(1), '1', { decidedBy: 'reviewer', reason: ' ' })
    );
    expect(noReason.code).toBe('validation_failed');
    await fake?.stop();
    const bare = await setup([doc(1)], { ledger: false });
    const missing = await failure(
      bare.provider.approve(bare.scope, fakeAtelierId(1), '1', { decidedBy: 'x' })
    );
    expect(missing.code).toBe('missing_capability');
  });

  test('search reads at most maxDocuments documents', async () => {
    const docs = [1, 2, 3, 4].map(n => doc(n, { content: { html: '<p>shared term</p>' } }));
    const { provider, scope } = await setup(docs, { maxDocuments: 2 });
    const hits = await provider.search(scope, 'term', { approvedOnly: false });
    expect(hits.map(h => h.document.id)).toEqual([fakeAtelierId(3), fakeAtelierId(4)]); // newest two
  });
});

describe('AtelierKnowledgeProvider — proposing', () => {
  test('a proposal is a private richtext document of the project, never approved by proposing', async () => {
    const { provider, scope, world } = await setup([]);
    const ref = await provider.propose(
      scope,
      {
        category: 'architecture',
        title: 'Use idempotency keys',
        body: 'Every write carries a key.\n\nA <retry> reuses it.',
        sourceRef: 'run:42',
        author: 'agent-7',
      },
      'prop-1'
    );
    expect(ref).toMatchObject({ source: 'atelier', version: '1' });
    const created = world.documents.find(d => d._id === ref.externalId);
    expect(created).toMatchObject({ type: 'richtext', visibility: 'private', projectId: P1 });
    expect((created?.content as { html: string }).html).toBe(
      '<p>Every write carries a key.</p><p>A &lt;retry&gt; reuses it.</p><p>Proposed by agent-7 from run:42; not approved.</p>'
    );
    const read = await provider.get(scope, ref.externalId);
    expect(read.status).toBe('proposed');
    expect(await provider.search(scope, 'idempotency')).toEqual([]);
  });

  test('the same proposal key creates one document, even from a fresh provider', async () => {
    const { provider, make, scope, world } = await setup([]);
    const candidate = {
      category: 'architecture',
      title: 'Once',
      body: 'Body',
      sourceRef: 'run:1',
      author: 'agent',
    };
    const first = await provider.propose(scope, candidate, 'prop-dup');
    expect(await provider.propose(scope, candidate, 'prop-dup')).toEqual(first);
    // a restarted provider has an empty ledger; Atelier's own idempotency key dedupes
    expect(await make().propose(scope, candidate, 'prop-dup')).toEqual(first);
    expect(world.documents).toHaveLength(1);
    expect(calls('atelier_documents_create')).toBe(2);
  });

  test('a read-only session cannot propose', async () => {
    const { provider } = await setup([], { write: false });
    expect(await provider.capabilities()).toEqual({
      search: true,
      versions: false,
      propose: false,
    });
  });
});

describe('atelierHtmlToText', () => {
  test('keeps block breaks, drops tags and scripts, decodes entities', () => {
    expect(
      atelierHtmlToText(
        '<h2>T</h2><p>a&nbsp;&lt;b&gt;<br>c</p><script>x()</script><ul><li>one</li><li>two</li></ul>'
      )
    ).toBe('T\na <b>\nc\none\ntwo');
  });
});
