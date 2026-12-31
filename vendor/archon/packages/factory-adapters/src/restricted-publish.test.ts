import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import {
  type FactoryDb,
  LocalArtifactStore,
  artifactRepository,
  claimService,
  createWorkspace,
  migrateFactoryStore,
  projectRepository,
} from '@archon/factory-store';
import { type PublishInput, type PublishPort, newId } from '@archon/factory-contracts';
import { removeTempTree } from '@archon/paths/test-utils';
import { LocalTaskSource } from './index';
import { restrictedPublisher } from './restricted-publish';
import { crashing, failsWith } from './test/deploy-fixture';

const dbs: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close().catch(() => undefined);
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const clock = () => new Date('2026-12-31T12:00:00.000Z');
const POLICY = {
  schemaVersion: 1,
  id: 'publishing',
  version: 1,
  channels: [{ id: 'blog', targets: ['blog:company/news'], approvers: ['owner'] }],
};

/** An outside channel in memory: idempotent on its key, it records every real publication. */
function memoryChannel() {
  const published: { input: PublishInput; idem: string }[] = [];
  const calls: string[] = [];
  const port: PublishPort = {
    type: 'memory',
    async publish(input, idem) {
      calls.push(idem);
      const known = published.findIndex(p => p.idem === idem);
      if (known >= 0)
        return { externalId: `post-${known + 1}`, location: `https://blog.example/${known + 1}` };
      published.push({ input, idem });
      return {
        externalId: `post-${published.length}`,
        location: `https://blog.example/${published.length}`,
      };
    },
  };
  return { port, published, calls };
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-publish-'));
  roots.push(root);
  const db = new SqliteAdapter(join(root, 'archon.db'));
  dbs.push(db);
  await migrateFactoryStore(db);
  const ws = newId();
  await createWorkspace(db, {
    schemaVersion: 1,
    id: ws,
    name: 'p',
    integrationConfigRefs: [],
    policies: {},
    createdAt: '2026-12-31T00:00:00.000Z',
  });
  const projectId = newId();
  await projectRepository(db, ws).create({
    schemaVersion: 1,
    id: projectId,
    workspaceId: ws,
    name: 'newsletter',
    sourceRef: 'local:newsletter',
    repositoryRefs: [],
    knowledgeRefs: [],
    workflowProfile: 'custom',
    priorityWeight: 0,
    maxActiveTasks: 2,
    enabled: true,
    privacyPolicy: 'local_only',
  });
  const source = new LocalTaskSource(db, ws);
  const newTask = async (externalId: string) => {
    const ref = await source.createTask(
      projectId,
      {
        externalId,
        title: 'Newsletter',
        type: 'content',
        priority: 'p2',
        risk: 'low',
        status: 'READY',
      },
      `seed-${externalId}`
    );
    const task = await source.getTask(ref);
    const claim = await claimService(db, ws).claim({
      taskId: task.id,
      owner: 'editor#1',
      expectedVersion: Number(ref.version),
      leaseMs: 60_000,
      workflowVersion: 'content@1',
      contextSnapshotId: newId(),
    });
    return { taskId: task.id, runId: claim.runId };
  };
  const store = await LocalArtifactStore.open(join(root, 'artifacts'), { maxBytes: 1_000_000 });
  const artifacts = artifactRepository(db, store, ws, { clock });
  const save = (
    t: { taskId: string; runId: string },
    text: string,
    sensitivity: 'public' | 'internal' = 'public'
  ) =>
    artifacts.save({
      projectId,
      taskId: t.taskId,
      runId: t.runId,
      type: 'output',
      name: 'newsletter.md',
      mime: 'text/markdown',
      sensitivity,
      createdBy: 'editor#1',
      retentionPolicy: 'forever',
      bytes: new TextEncoder().encode(text),
    });
  const channel = memoryChannel();
  const publisher = (
    over: { db?: FactoryDb; policy?: unknown; channels?: Record<string, PublishPort> } = {}
  ) =>
    restrictedPublisher(over.db ?? db, ws, {
      policy: over.policy ?? POLICY,
      channels: over.channels ?? { blog: channel.port },
      store,
      clock,
    });
  const rows = async () =>
    (
      await db.query<{ status: string; idempotency_key: string }>(
        'SELECT status, idempotency_key FROM owf_publications WHERE workspace_id = $1 ORDER BY created_at, id',
        [ws]
      )
    ).rows;
  return { db, ws, newTask, save, channel, publisher, rows };
}

const at = (
  taskId: string,
  artifactId: string,
  target = 'blog:company/news',
  channel = 'blog'
) => ({
  taskId,
  channel,
  target,
  artifactId,
});

describe('restricted external publishing', () => {
  test('nothing is published without policy, adapter, public content and an exact approval', async () => {
    const s = await setup();
    const t = await s.newTask('NEWS-1');
    const doc = await s.save(t, '# News\n');
    const p = s.publisher();

    // Default deny: no policy channel, a target off the allowlist.
    await failsWith(
      s.publisher({ policy: { ...POLICY, channels: [] } }).publish(at(t.taskId, doc.id), 'k1'),
      'policy_denied'
    );
    await failsWith(
      p.publish(at(t.taskId, doc.id, 'blog:company/news', 'social'), 'k1'),
      'policy_denied',
      'not allowed'
    );
    await failsWith(
      p.publish(at(t.taskId, doc.id, 'blog:someone-else'), 'k1'),
      'policy_denied',
      'not an allowed target'
    );
    // An allowed place with no adapter configured.
    await failsWith(
      s.publisher({ channels: {} }).publish(at(t.taskId, doc.id), 'k1'),
      'validation_failed',
      'no adapter'
    );
    // Not approved yet.
    await failsWith(
      p.publish(at(t.taskId, doc.id), 'k1'),
      'policy_denied',
      'needs an approval by owner'
    );
    // Only the channel's approvers approve, only allowed places, only public content of this task.
    await failsWith(
      p.approve({ ...at(t.taskId, doc.id), approver: 'writer#1' }),
      'policy_denied',
      'may not approve'
    );
    await failsWith(
      p.approve({ ...at(t.taskId, doc.id, 'blog:someone-else'), approver: 'owner' }),
      'policy_denied'
    );
    const secret = await s.save(t, '# Internal plan\n', 'internal');
    await failsWith(
      p.approve({ ...at(t.taskId, secret.id), approver: 'owner' }),
      'policy_denied',
      'only public'
    );
    await failsWith(p.publish(at(t.taskId, secret.id), 'k1'), 'policy_denied', 'only public');
    const other = await s.newTask('NEWS-2');
    await failsWith(p.approve({ ...at(other.taskId, doc.id), approver: 'owner' }), 'not_found');
    await failsWith(p.publish(at(other.taskId, doc.id), 'k1'), 'not_found');
    expect(s.channel.calls).toEqual([]);
    expect(await s.rows()).toEqual([]);

    // Approved: published once, recorded; a repeat answers without calling the channel.
    const approval = await p.approve({ ...at(t.taskId, doc.id), approver: 'owner' });
    expect(approval.digest).toBe(doc.sha256);
    expect(await p.approve({ ...at(t.taskId, doc.id), approver: 'owner' })).toEqual(approval);
    const receipt = await p.publish(at(t.taskId, doc.id), 'k1');
    expect(receipt).toMatchObject({
      digest: doc.sha256,
      externalId: 'post-1',
      location: 'https://blog.example/1',
    });
    expect(s.channel.published).toHaveLength(1);
    expect(new TextDecoder().decode(s.channel.published[0]?.input.bytes)).toBe('# News\n');
    expect(s.channel.published[0]?.input).toMatchObject({
      channel: 'blog',
      target: 'blog:company/news',
      digest: doc.sha256,
    });
    expect(await p.publish(at(t.taskId, doc.id), 'k1')).toEqual(receipt);
    expect(s.channel.calls).toEqual(['owf-publish:k1']);
    await failsWith(p.publish(at(t.taskId, secret.id), 'k1'), 'conflict');
    await failsWith(p.publish(at(other.taskId, doc.id), 'k1'), 'conflict');
    expect(await p.publications(t.taskId)).toEqual([
      {
        publicationId: receipt.publicationId,
        channel: 'blog',
        target: 'blog:company/news',
        digest: doc.sha256,
        status: 'published',
        location: 'https://blog.example/1',
      },
    ]);
  });

  test('approval binds exact content, policy version and a current approver', async () => {
    const s = await setup();
    const t = await s.newTask('NEWS-1');
    const v1 = await s.save(t, '# News v1\n');
    await s.publisher().approve({ ...at(t.taskId, v1.id), approver: 'owner' });
    // Edited after approval: the new content was not approved.
    const v2 = await s.save(t, '# News v2\n');
    await failsWith(
      s.publisher().publish(at(t.taskId, v2.id), 'k2'),
      'stale_approval',
      'other content'
    );
    // A new policy version, or the approver removed from it, voids the approval.
    await failsWith(
      s.publisher({ policy: { ...POLICY, version: 2 } }).publish(at(t.taskId, v1.id), 'k3'),
      'policy_denied'
    );
    const removed = {
      ...POLICY,
      channels: [{ ...POLICY.channels[0], approvers: ['editor-in-chief'] }],
    };
    await failsWith(
      s.publisher({ policy: removed }).publish(at(t.taskId, v1.id), 'k3'),
      'policy_denied'
    );
    expect(s.channel.calls).toEqual([]);
    // The approved version still publishes under the policy it was approved under.
    expect((await s.publisher().publish(at(t.taskId, v1.id), 'k3')).digest).toBe(v1.sha256);
    // An invalid policy is refused at construction.
    expect(() =>
      s.publisher({ policy: { ...POLICY, channels: [POLICY.channels[0], POLICY.channels[0]] } })
    ).toThrow(/channel ids are unique/);
  });

  test('a lost answer is retried under the same key and published once', async () => {
    const s = await setup();
    const t = await s.newTask('NEWS-1');
    const doc = await s.save(t, '# News\n');
    await s.publisher().approve({ ...at(t.taskId, doc.id), approver: 'owner' });
    // The channel publishes, then the process dies before recording it.
    const killed = s.publisher({ db: crashing(s.db, /UPDATE owf_publications/) });
    await expect(killed.publish(at(t.taskId, doc.id), 'k1')).rejects.toThrow('process killed');
    expect((await s.rows()).map(r => r.status)).toEqual(['starting']);
    expect(s.channel.published).toHaveLength(1);
    // The retry calls the channel again under the same key; the channel answers the same post.
    const receipt = await s.publisher().publish(at(t.taskId, doc.id), 'k1');
    expect(receipt.externalId).toBe('post-1');
    expect(s.channel.calls).toEqual(['owf-publish:k1', 'owf-publish:k1']);
    expect(s.channel.published).toHaveLength(1);
    expect((await s.rows()).map(r => r.status)).toEqual(['published']);
    // A revoked policy stops even the retry of a started publication.
    const t2 = await s.newTask('NEWS-2');
    const doc2 = await s.save(t2, '# More\n');
    await s.publisher().approve({ ...at(t2.taskId, doc2.id), approver: 'owner' });
    await expect(
      s
        .publisher({ db: crashing(s.db, /UPDATE owf_publications/) })
        .publish(at(t2.taskId, doc2.id), 'k2')
    ).rejects.toThrow('process killed');
    await failsWith(
      s.publisher({ policy: { ...POLICY, channels: [] } }).publish(at(t2.taskId, doc2.id), 'k2'),
      'policy_denied'
    );
    // So does an approver no longer on the list; the channel is not called again.
    const without = {
      ...POLICY,
      channels: [{ ...POLICY.channels[0], approvers: ['editor-in-chief'] }],
    };
    const before = s.channel.calls.length;
    await failsWith(
      s.publisher({ policy: without }).publish(at(t2.taskId, doc2.id), 'k2'),
      'policy_denied'
    );
    expect(s.channel.calls).toHaveLength(before);
    expect((await s.rows()).map(r => r.status).sort()).toEqual(['published', 'starting']);
  });
});
