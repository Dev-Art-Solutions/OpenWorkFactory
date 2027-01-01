import { describe, expect, test } from 'bun:test';
import {
  type Task,
  TASK_SOURCE_CAPABILITIES,
  canonicalJson,
  newId,
} from '@archon/factory-contracts';
import {
  FakeKnowledgeProvider,
  FakeTaskSource,
  InMemoryIdempotencyLedger,
  guardKnowledgeProvider,
  guardTaskSource,
} from './index';
import { describeTaskSourceContract, failsWith, fixture } from './test/task-source-contract';

function fixtureTask(t: (typeof fixture.tasks)[number]): Task {
  return {
    schemaVersion: 1,
    id: newId(),
    workspaceId: fixture.workspaceId,
    projectId: fixture.projectId,
    sourceType: 'manual',
    externalId: t.externalId,
    externalVersion: '1',
    title: t.title,
    description: '',
    type: t.type as Task['type'],
    priority: t.priority as Task['priority'],
    risk: t.risk as Task['risk'],
    acceptanceCriteria: [],
    dependencies: [],
    status: t.status as Task['status'],
    generation: 0,
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  };
}

function seeded(options: ConstructorParameters<typeof FakeTaskSource>[0] = {}) {
  const adapter = new FakeTaskSource(options);
  const refs = Object.fromEntries(
    fixture.tasks.map(t => [t.externalId, adapter.addTask(fixtureTask(t))])
  );
  return {
    adapter,
    refs,
    scope: { workspaceId: fixture.workspaceId, projectId: fixture.projectId },
  };
}

describeTaskSourceContract('fake, all capabilities', async () => seeded());
describeTaskSourceContract('fake, paged by 1', async () => seeded({ pageSize: 1 }));
describeTaskSourceContract('fake, read-only', async () =>
  seeded({
    capabilities: {
      atomicClaim: false,
      events: false,
      decisions: false,
      attachments: false,
      epics: false,
      writeBack: false,
    },
  })
);

describe('capability guard', () => {
  test('each capability switched off alone blocks exactly its methods', async () => {
    for (const off of TASK_SOURCE_CAPABILITIES) {
      const { adapter, refs } = seeded({ capabilities: { [off]: false } });
      const guarded = guardTaskSource(adapter);
      const ref = refs['WEB-3'];
      if (!ref) throw new Error('fixture');
      const attempt = async (fn: () => Promise<unknown>) =>
        fn().then(
          () => 'ok',
          e => (e as { code?: string }).code ?? String(e)
        );
      const results = {
        epics: await attempt(() =>
          guarded.createChildTask(
            ref,
            { title: 'c', type: 'chore', priority: 'p3', risk: 'low' },
            'k1'
          )
        ),
        decisions: await attempt(() => guarded.listDecisions(ref)),
        attachments: await attempt(() =>
          guarded.attachArtifact(
            ref,
            { artifactId: 'a', name: 'n', mime: 'text/plain', sha256: 'b'.repeat(64), size: 0 },
            'k2'
          )
        ),
        atomicClaim: await attempt(() =>
          guarded.claimTask(
            ref,
            { runId: 'r', fence: 1, expiresAt: '2999-01-01T00:00:00.000Z' },
            'k3'
          )
        ),
        writeBack: await attempt(() => guarded.updateTask(ref, { title: 't' }, '1', 'k4')),
      } as Record<string, string>;
      for (const [cap, result] of Object.entries(results)) {
        expect([off, cap, result === 'missing_capability']).toEqual([off, cap, cap === off]);
      }
    }
  });

  test('refs of another source, bad keys and malformed input are refused before the adapter', async () => {
    const { adapter, refs } = seeded();
    const guarded = guardTaskSource(adapter);
    const ref = refs['WEB-1'];
    if (!ref) throw new Error('fixture');
    await failsWith(
      guarded.getTask({ source: 'github', externalId: 'WEB-1' }),
      'validation_failed'
    );
    await failsWith(guarded.updateTask(ref, { title: 't' }, '1', 'has space'), 'validation_failed');
    await failsWith(guarded.updateTask(ref, {}, '1', 'k'), 'validation_failed');
    await failsWith(
      guarded.updateTask(ref, { status: 'DOING' as never }, '1', 'k'),
      'validation_failed'
    );
    await failsWith(
      guarded.requestDecision(ref, { type: 'vote' as never, question: 'q', options: [] }, 'k'),
      'validation_failed'
    );
    expect(adapter.writes).toEqual([]);
  });

  test('a capability set that is not a complete boolean record is refused', async () => {
    const { adapter, refs } = seeded();
    const broken = Object.assign(Object.create(adapter), {
      source: adapter.source,
      capabilities: async () => ({ atomicClaim: 'yes' }),
    });
    await failsWith(
      guardTaskSource(broken).listDecisions(refs['WEB-1'] as never),
      'validation_failed'
    );
  });
});

describe('idempotency semantics', () => {
  test('same key and input replays, different input conflicts, failures can be retried', async () => {
    const ledger = new InMemoryIdempotencyLedger();
    let calls = 0;
    const write = async () => ({ n: ++calls });
    expect(await ledger.run('s', 'k', { a: 1, b: [1, 2] }, write)).toEqual({ n: 1 });
    expect(await ledger.run('s', 'k', { b: [1, 2], a: 1 }, write)).toEqual({ n: 1 });
    await failsWith(ledger.run('s', 'k', { a: 2 }, write), 'conflict');
    expect(await ledger.run('other-scope', 'k', { a: 2 }, write)).toEqual({ n: 2 });
    await expect(
      ledger.run('s', 'k2', {}, async () => Promise.reject(new Error('flaky')))
    ).rejects.toThrow('flaky');
    expect(await ledger.run('s', 'k2', {}, write)).toEqual({ n: 3 });
    await failsWith(ledger.run('s', '', {}, write), 'validation_failed');
    expect(calls).toBe(3);
  });

  test('concurrent retries of one key run the write once', async () => {
    const ledger = new InMemoryIdempotencyLedger();
    let calls = 0;
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        ledger.run('s', 'same', { x: 1 }, async () => ({ n: ++calls }))
      )
    );
    expect(calls).toBe(1);
    expect(new Set(results.map(r => r.n))).toEqual(new Set([1]));
  });

  test('a replay through the fake does not write twice', async () => {
    const { adapter, refs } = seeded();
    const ref = refs['WEB-1'];
    if (!ref) throw new Error('fixture');
    const att = {
      artifactId: 'a1',
      name: 'r.md',
      mime: 'text/markdown',
      sha256: 'c'.repeat(64),
      size: 3,
    };
    const one = await adapter.attachArtifact(ref, att, 'att-1');
    const two = await adapter.attachArtifact(ref, att, 'att-1');
    expect(two).toEqual(one);
    expect(adapter.attachmentsOf('WEB-1').length).toBe(1);
    expect(adapter.writes.filter(w => w.startsWith('attach'))).toEqual(['attach WEB-1']);
  });

  test('canonical JSON ignores key order and undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: undefined, c: [2, { y: 1, x: 0 }] } })).toBe(
      '{"a":{"c":[2,{"x":0,"y":1}]},"b":1}'
    );
  });
});

describe('knowledge provider port', () => {
  const scope = { workspaceId: fixture.workspaceId, projectId: fixture.projectId };
  const doc = (
    id: string,
    body: string,
    status: 'approved' | 'proposed' = 'approved',
    project = scope.projectId
  ) => ({
    id,
    version: '1',
    scope: `project:${project}`,
    category: 'policy',
    title: id,
    body,
    sourceRef: `kb://${id}`,
    status,
    contentHash: 'd'.repeat(64),
  });

  test('search ranks approved, in-scope documents; get and propose follow the port', async () => {
    const kb = new FakeKnowledgeProvider();
    kb.add(doc('style', 'use tabs not spaces in go code'));
    kb.add(doc('deploy', 'deploy only on tuesdays, go through staging'));
    kb.add(doc('draft', 'go go go', 'proposed'));
    kb.add(doc('other', 'go elsewhere', 'approved', '0193f5a0-0000-7000-8000-0000000000aa'));
    const guarded = guardKnowledgeProvider(kb);
    const hits = await guarded.search(scope, 'go code tabs');
    expect(hits.map(h => h.document.id)).toEqual(['style', 'deploy']);
    expect(
      (await guarded.search(scope, 'go', { approvedOnly: false })).map(h => h.document.id)
    ).toContain('draft');
    await failsWith(guarded.get(scope, 'other'), 'not_found');
    const ref = await guarded.propose(
      scope,
      { category: 'policy', title: 't', body: 'b', sourceRef: 'run:1', author: 'agent' },
      'p-1'
    );
    expect(
      await guarded.propose(
        scope,
        { category: 'policy', title: 't', body: 'b', sourceRef: 'run:1', author: 'agent' },
        'p-1'
      )
    ).toEqual(ref);
    expect((await guarded.get(scope, ref.externalId)).status).toBe('proposed');
    await failsWith(guarded.search(scope, '   '), 'validation_failed');
  });

  test('a provider without propose or search capability refuses them', async () => {
    const guarded = guardKnowledgeProvider(
      new FakeKnowledgeProvider({ capabilities: { propose: false, search: false } })
    );
    await failsWith(guarded.search(scope, 'x'), 'missing_capability');
    await failsWith(
      guarded.propose(
        scope,
        { category: 'c', title: 't', body: 'b', sourceRef: 's', author: 'a' },
        'k'
      ),
      'missing_capability'
    );
  });
});
