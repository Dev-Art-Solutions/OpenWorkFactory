import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { newId } from '@archon/factory-contracts';
import { createWorkspace, migrateFactoryStore } from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { type PullRequestObservation, githubEvents, verifyGitHubSignature } from './index';

const roots: string[] = [];
const dbs: SqliteAdapter[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close();
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const SECRET = 'hook-secret-for-tests';
const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);
const H3 = '3'.repeat(40);

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-gh-events-'));
  roots.push(root);
  const db = new SqliteAdapter(join(root, 'archon.db'));
  dbs.push(db);
  await migrateFactoryStore(db);
  const ws = newId();
  await createWorkspace(db, {
    schemaVersion: 1,
    id: ws,
    name: 'w',
    integrationConfigRefs: [],
    policies: {},
    createdAt: '2026-12-31T00:00:00.000Z',
  });
  /** What the forge says now; a poll reads it. */
  const forge = new Map<string, PullRequestObservation>();
  const polls: string[] = [];
  const events = githubEvents(db, ws, {
    secret: SECRET,
    repositories: ['Acme/Web'],
    poller: {
      async pull(repo, number) {
        polls.push(`${repo}#${number}`);
        const pr = forge.get(`${repo}#${number}`);
        if (!pr) throw new Error('no such pull request');
        return pr;
      },
    },
    clock: () => new Date('2026-12-31T12:00:00.000Z'),
  });
  return { db, ws, events, forge, polls };
}

const prEvent = (
  action: string,
  head: string,
  updatedAt: string,
  extra: Record<string, unknown> = {}
) =>
  JSON.stringify({
    action,
    repository: { full_name: 'acme/web' },
    pull_request: {
      number: 7,
      state: 'open',
      merged: false,
      head: { sha: head },
      updated_at: updatedAt,
      ...extra,
    },
  });

const sign = (body: string, secret = SECRET) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
const delivery = (body: string, id = newId(), event = 'pull_request', signature = sign(body)) => ({
  headers: { 'X-GitHub-Delivery': id, 'X-GitHub-Event': event, 'X-Hub-Signature-256': signature },
  body,
});

describe('GitHub events', () => {
  test("the signature is GitHub's HMAC-SHA256 of the raw body", () => {
    // The example in GitHub's "Validating webhook deliveries" documentation.
    const doc = 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';
    expect(verifyGitHubSignature('Hello, World!', doc, "It's a Secret to Everybody")).toBe(true);
    expect(verifyGitHubSignature('Hello, World?', doc, "It's a Secret to Everybody")).toBe(false);
    expect(verifyGitHubSignature('Hello, World!', doc, 'another secret')).toBe(false);
    expect(
      verifyGitHubSignature('Hello, World!', doc.slice(0, -1), "It's a Secret to Everybody")
    ).toBe(false);
  });

  test('a signed event is applied once; tampered and unsigned deliveries are refused and leave no trace', async () => {
    const { db, ws, events } = await setup();
    const body = prEvent('opened', H1, '2026-12-31T10:00:00Z');
    const first = await events.receive(delivery(body));
    expect(first).toMatchObject({ outcome: 'applied', event: 'pull_request' });
    expect(await events.current('acme/web', 7)).toEqual({
      repo: 'acme/web',
      number: 7,
      headSha: H1,
      state: 'open',
      updatedAt: '2026-12-31T10:00:00.000Z',
    });
    // The body changed after it was signed: a newer head pushed in by someone without the secret.
    const tampered = prEvent('synchronize', H2, '2026-12-31T11:00:00Z');
    await expect(
      events.receive(delivery(tampered, newId(), 'pull_request', sign(body)))
    ).rejects.toMatchObject({
      code: 'policy_denied',
      message: 'the delivery signature does not match its body',
    });
    await expect(
      events.receive(delivery(tampered, newId(), 'pull_request', sign(tampered, 'guessed')))
    ).rejects.toMatchObject({
      code: 'policy_denied',
    });
    const unsigned = delivery(tampered);
    unsigned.headers['X-Hub-Signature-256'] = '';
    await expect(events.receive(unsigned)).rejects.toMatchObject({
      message: 'the delivery is not signed',
    });
    expect((await events.current('acme/web', 7))?.headSha).toBe(H1);
    const { rows } = await db.query(
      'SELECT delivery_id FROM owf_forge_deliveries WHERE workspace_id = $1',
      [ws]
    );
    expect(rows).toHaveLength(1);
  });

  test('a replay changes nothing: the same delivery again, or the same body under a new id', async () => {
    const { events } = await setup();
    const body = prEvent('opened', H1, '2026-12-31T10:00:00Z');
    const id = newId();
    expect((await events.receive(delivery(body, id))).outcome).toBe('applied');
    // GitHub redelivers with the same id.
    expect((await events.receive(delivery(body, id))).outcome).toBe('duplicate');
    // A captured delivery sent again with a fresh id: the signature still holds, the body does not pass.
    expect((await events.receive(delivery(body))).outcome).toBe('replayed');
    const later = prEvent('synchronize', H2, '2026-12-31T11:00:00Z');
    expect((await events.receive(delivery(later))).outcome).toBe('applied');
    // Replaying the old "opened" now must not take the head back.
    expect((await events.receive(delivery(body))).outcome).toBe('replayed');
    expect((await events.current('acme/web', 7))?.headSha).toBe(H2);
  });

  test('out-of-order delivery: an older event arriving late is stale and moves nothing back', async () => {
    const { events } = await setup();
    const newer = prEvent('synchronize', H3, '2026-12-31T11:30:00Z');
    const older = prEvent('synchronize', H2, '2026-12-31T11:00:00Z');
    expect((await events.receive(delivery(newer))).outcome).toBe('applied');
    const late = await events.receive(delivery(older));
    expect(late.outcome).toBe('stale');
    expect((await events.current('acme/web', 7))?.headSha).toBe(H3);
    // Closing comes after; a merge is read from `merged`, not the bare state.
    const merged = prEvent('closed', H3, '2026-12-31T12:00:00Z', { state: 'closed', merged: true });
    expect((await events.receive(delivery(merged))).outcome).toBe('applied');
    expect((await events.current('acme/web', 7))?.state).toBe('merged');
    // An event of the same moment is not newer: it does not overwrite.
    const same = prEvent('edited', H1, '2026-12-31T12:00:00Z', { state: 'open' });
    expect((await events.receive(delivery(same))).outcome).toBe('stale');
    expect((await events.current('acme/web', 7))?.state).toBe('merged');
  });

  test('polling catches a webhook that never came, and wins a tie; open pull requests are polled', async () => {
    const { events, forge, polls } = await setup();
    expect(
      (await events.receive(delivery(prEvent('opened', H1, '2026-12-31T10:00:00Z')))).outcome
    ).toBe('applied');
    // The "synchronize" to H2 was lost; the forge has it.
    forge.set('acme/web#7', {
      repo: 'acme/web',
      number: 7,
      headSha: H2,
      state: 'open',
      updatedAt: '2026-12-31T11:00:00Z',
    });
    const caught = await events.reconcileOpen();
    expect(caught.map(c => [c.changed, c.pullRequest.headSha])).toEqual([[true, H2]]);
    expect(polls).toEqual(['acme/web#7']);
    // A poll of the same moment wins over the event that said otherwise.
    forge.set('acme/web#7', {
      repo: 'acme/web',
      number: 7,
      headSha: H3,
      state: 'open',
      updatedAt: '2026-12-31T11:00:00.000Z',
    });
    expect((await events.reconcile('acme/web', 7)).pullRequest.headSha).toBe(H3);
    // An older poll answer does not move it back either.
    forge.set('acme/web#7', {
      repo: 'acme/web',
      number: 7,
      headSha: H1,
      state: 'open',
      updatedAt: '2026-12-31T09:00:00Z',
    });
    expect(await events.reconcile('acme/web', 7)).toMatchObject({
      changed: false,
      pullRequest: { headSha: H3 },
    });
    // Closed pull requests are no longer polled.
    forge.set('acme/web#7', {
      repo: 'acme/web',
      number: 7,
      headSha: H3,
      state: 'closed',
      updatedAt: '2026-12-31T13:00:00Z',
    });
    await events.reconcile('acme/web', 7);
    expect(await events.reconcileOpen()).toEqual([]);
    // A forge that answers about another pull request is not believed.
    forge.set('acme/web#7', {
      repo: 'acme/web',
      number: 8,
      headSha: H1,
      state: 'open',
      updatedAt: '2026-12-31T14:00:00Z',
    });
    await expect(events.reconcile('acme/web', 7)).rejects.toMatchObject({
      code: 'validation_failed',
    });
    await expect(events.reconcile('acme/other', 1)).rejects.toMatchObject({
      code: 'policy_denied',
    });
  });

  test('other events and other repositories are recorded and ignored; bad deliveries are refused', async () => {
    const { events } = await setup();
    const ping = JSON.stringify({ zen: 'Keep it logically awesome.', hook_id: 1 });
    expect((await events.receive(delivery(ping, newId(), 'ping'))).outcome).toBe('ignored');
    const elsewhere = prEvent('opened', H1, '2026-12-31T10:00:00Z').replace(
      'acme/web',
      'acme/other'
    );
    expect((await events.receive(delivery(elsewhere))).outcome).toBe('ignored');
    expect(await events.current('acme/other', 7)).toBeUndefined();
    const notJson = 'not json';
    await expect(events.receive(delivery(notJson))).rejects.toMatchObject({
      code: 'validation_failed',
    });
    const body = prEvent('opened', H1, '2026-12-31T10:00:00Z');
    await expect(events.receive(delivery(body, 'bad id!'))).rejects.toMatchObject({
      code: 'validation_failed',
    });
    await expect(events.receive(delivery(body, newId(), 'Pull-Request'))).rejects.toMatchObject({
      code: 'validation_failed',
    });
    // A pull request payload without a valid head or time is not a state to keep.
    const noHead = prEvent('opened', 'main', '2026-12-31T10:00:00Z');
    expect((await events.receive(delivery(noHead))).outcome).toBe('ignored');
  });

  test('another workspace on the same database sees none of it', async () => {
    const { db, events } = await setup();
    await events.receive(delivery(prEvent('opened', H1, '2026-12-31T10:00:00Z')));
    const other = newId();
    await createWorkspace(db, {
      schemaVersion: 1,
      id: other,
      name: 'other',
      integrationConfigRefs: [],
      policies: {},
      createdAt: '2026-12-31T00:00:00.000Z',
    });
    const theirs = githubEvents(db, other, {
      secret: SECRET,
      repositories: ['acme/web'],
      poller: { pull: async () => Promise.reject(new Error('unused')) },
    });
    expect(await theirs.current('acme/web', 7)).toBeUndefined();
    // The same delivery in their workspace is theirs to apply, not a replay of ours.
    const body = prEvent('opened', H2, '2026-12-31T10:00:00Z');
    expect((await theirs.receive(delivery(body))).outcome).toBe('applied');
    expect((await events.current('acme/web', 7))?.headSha).toBe(H1);
    expect(() =>
      githubEvents(db, other, {
        secret: '',
        repositories: [],
        poller: { pull: async () => Promise.reject(new Error('x')) },
      })
    ).toThrow('a webhook secret is required');
  });
});
