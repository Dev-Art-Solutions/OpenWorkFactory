import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { FactoryError, newId } from '@archon/factory-contracts';
import {
  createWorkspace,
  migrateFactoryStore,
  notificationRepository,
} from '@archon/factory-store';
import type { ForgePrRecord, ForgeRequest } from '@archon/forge';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  type FinalEvidenceRequirer,
  LocalNotificationAdapter,
  envSecretResolver,
  forgeAccess,
  prDelivery,
} from './index';

const roots: string[] = [];
const dbs: SqliteAdapter[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close();
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const REPO = { host: 'github.com', path: 'acme/web' };
const ENV = {
  OWF_GH_READ: 'read-token',
  OWF_GH_PUSH: 'push-token',
  OWF_GH_COMMENT: 'comment-token',
  OWF_GH_MERGE: 'merge-token',
};
const POLICY = {
  id: 'acme-forge',
  version: 1,
  repositories: [
    {
      ...REPO,
      credentials: {
        read: 'env:OWF_GH_READ',
        push: 'env:OWF_GH_PUSH',
        comment: 'env:OWF_GH_COMMENT',
        merge: 'env:OWF_GH_MERGE',
      },
      roles: { developer: ['read', 'push'], pr_reviewer: ['read', 'comment'] },
    },
  ],
};
const developer = { roleId: 'developer', runId: 'run-dev' };

type Mode =
  | 'lose-after'
  | 'unknown'
  | 'lose-before'
  | 'malformed'
  | 'other-op'
  | 'throw'
  | 'refuse'
  | 'wrong-op-id';

/** A forge in memory: pull requests, branch heads, and one-shot misbehaviour per operation. */
function fakeForge() {
  const prs: (ForgePrRecord & { title: string; body: string })[] = [];
  const branches = new Map<string, string>();
  const calls: { op: string; credential: string }[] = [];
  const modes = new Map<string, Mode>();
  const record = (pr: (typeof prs)[number]): ForgePrRecord => {
    const { title: _t, body: _b, ...rest } = pr;
    return { ...rest, head_revision: branches.get(pr.head) ?? null };
  };
  const applied = (operationId: string, op: string, pr: (typeof prs)[number]) => ({
    operationId,
    ok: true,
    result: {
      op,
      value: {
        target: { repo: REPO, number: pr.number },
        outcome: 'applied',
        changed: true,
        pr: record(pr),
        ...(op === 'pr.edit-body' ? { bodyDigest: 'd'.repeat(64) } : {}),
      },
    },
  });
  return {
    prs,
    branches,
    calls,
    modes,
    async dispatch(request: ForgeRequest, grant: { credential: string }): Promise<unknown> {
      calls.push({ op: request.op, credential: grant.credential });
      const mode = modes.get(request.op);
      modes.delete(request.op);
      const id = request.operationId;
      if (mode === 'throw') throw new Error('connection reset');
      if (mode === 'lose-before')
        return { operationId: id, ok: false, error: { kind: 'timeout', message: 'timed out' } };
      if (mode === 'refuse')
        return {
          operationId: id,
          ok: false,
          error: { kind: 'conflict', message: 'a pull request already exists' },
          mutation: { outcome: 'refused', op: request.op, target: REPO },
        };
      let answer: unknown;
      if (request.op === 'pr.view') {
        const sel = request.selector;
        const pr =
          sel.kind === 'number'
            ? prs.find(p => p.number === sel.ref.number)
            : prs.find(p => p.head === sel.head && p.base === sel.base && p.state === 'open');
        answer = {
          operationId: id,
          ok: true,
          result: {
            op: 'pr.view',
            value: pr ? { pr: record(pr), title: pr.title, body: pr.body } : null,
          },
        };
      } else if (request.op === 'pr.create') {
        const pr = {
          schemaVersion: 1 as const,
          repo: REPO,
          number: prs.length + 1,
          url: `https://github.com/acme/web/pull/${prs.length + 1}`,
          head: request.head,
          base: request.base,
          is_draft: request.draft,
          state: 'open' as const,
          head_repo: REPO,
          head_revision: request.headRevision,
          base_revision: BASE_SHA,
          maintainer_can_modify: true,
          title: request.title,
          body: request.body,
        };
        prs.push(pr);
        answer = applied(id, 'pr.create', pr);
      } else if (
        request.op === 'pr.edit-body' ||
        request.op === 'pr.ready' ||
        request.op === 'pr.draft'
      ) {
        const pr = prs.find(p => p.number === request.ref.number);
        if (!pr) throw new Error('no such pull request');
        if (request.op === 'pr.edit-body') pr.body = request.body;
        else pr.is_draft = request.op === 'pr.draft';
        answer = applied(id, request.op, pr);
      } else throw new Error(`unexpected ${request.op}`);
      if (mode === 'lose-after')
        return {
          operationId: id,
          ok: false,
          error: { kind: 'process_failed', message: 'the plugin died' },
          mutation: { outcome: 'outcome_unknown', op: request.op, target: REPO },
        };
      if (mode === 'unknown')
        return {
          operationId: id,
          ok: false,
          error: { kind: 'forge_error', message: 'the forge answered 502' },
          mutation: { outcome: 'outcome_unknown', op: request.op, target: REPO },
        };
      if (mode === 'malformed') return { operationId: id, ok: true, result: { op: request.op } };
      if (mode === 'other-op')
        return { operationId: id, ok: true, result: { op: 'pr.view', value: null } };
      if (mode === 'wrong-op-id') return { ...(answer as object), operationId: 'someone-else' };
      return answer;
    },
  };
}

/** The final evidence gate, as `require` answers it: passing evidence about one head. */
function fakeEvidence() {
  const state = {
    head: H1 as string | null,
    hash: 'a'.repeat(64),
    restricted: [] as string[],
    asks: 0,
  };
  const requirer: FinalEvidenceRequirer = {
    async require(input) {
      state.asks++;
      if (state.head === null)
        throw new FactoryError('gate_failed', 'there is no passing final evidence for this run');
      if (state.head !== input.headSha)
        throw new FactoryError('gate_failed', `the final evidence is about ${state.head}`);
      return {
        manifest: {
          headSha: state.head,
          policy: 'engineering-final@1',
          gates: [
            { gateId: 'G2:build', status: 'PASS', executor: 'owf-build@1' },
            { gateId: 'G4:qa', status: 'PASS', executor: 'owf-qa@1' },
          ],
          knownGaps: ['no network isolation for QA runs'],
          privacy: { highestSensitivity: 'internal', restrictedArtifacts: state.restricted },
        },
        manifestArtifactId: 'artifact-final-1',
        manifestHash: state.hash,
      };
    },
  };
  return { state, requirer };
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-pr-delivery-'));
  roots.push(root);
  const db = new SqliteAdapter(join(root, 'archon.db'));
  dbs.push(db);
  await migrateFactoryStore(db);
  const at = '2026-12-31T12:00:00.000Z';
  const seed = async () => {
    const ws = newId();
    await createWorkspace(db, {
      schemaVersion: 1,
      id: ws,
      name: `w-${ws.slice(0, 6)}`,
      integrationConfigRefs: [],
      policies: {},
      createdAt: at,
    });
    const projectId = newId();
    await db.query(
      `INSERT INTO owf_projects (id, workspace_id, name, source_ref, workflow_profile, privacy_policy)
       VALUES ($1, $2, 'web', 'github:acme/web', 'engineering', 'approved_providers')`,
      [projectId, ws]
    );
    const taskId = newId();
    await db.query(
      `INSERT INTO owf_tasks (id, workspace_id, project_id, source_type, external_id, external_version, title, type,
        priority, risk, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'github', 'acme/web#12', '1', 'Checkout button', 'feature', 'p1', 'low', 'READY_FOR_USER', $4, $4)`,
      [taskId, ws, projectId, at]
    );
    return { ws, projectId, taskId };
  };
  const { ws, projectId, taskId } = await seed();
  const forge = fakeForge();
  forge.branches.set('owf/acme-web-12', H1);
  const evidence = fakeEvidence();
  const clock = () => new Date(at);
  const delivery = prDelivery(db, ws, {
    forge,
    access: forgeAccess(POLICY, { secrets: envSecretResolver(ENV) }),
    evidence: evidence.requirer,
    notifier: new LocalNotificationAdapter(db, ws, { clock }),
    clock,
  });
  const input = {
    actor: developer,
    projectId,
    taskId,
    runId: 'run-1',
    repo: REPO,
    head: 'owf/acme-web-12',
    base: 'main',
    headSha: H1,
    title: 'Checkout button',
    draft: true,
  };
  const status = async () =>
    (
      await db.query<{ status: string }>(
        'SELECT status FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
        [ws, taskId]
      )
    ).rows[0]?.status;
  const setStatus = (s: string) =>
    db.query('UPDATE owf_tasks SET status = $1 WHERE workspace_id = $2 AND id = $3', [
      s,
      ws,
      taskId,
    ]);
  const notes = () => notificationRepository(db, ws).list();
  const row = async () =>
    (
      await db.query<Record<string, unknown>>(
        'SELECT * FROM owf_pr_deliveries WHERE workspace_id = $1 AND task_id = $2',
        [ws, taskId]
      )
    ).rows[0];
  return { db, ws, forge, evidence, delivery, input, status, setStatus, notes, row, seed };
}

const writes = (calls: { op: string }[]) => calls.filter(c => c.op !== 'pr.view').map(c => c.op);

describe('pull request delivery', () => {
  test('opens a draft at the evidence head, waits for review and notifies once', async () => {
    const t = await setup();
    const opened = await t.delivery.open(t.input);
    expect(opened).toMatchObject({
      number: 1,
      url: 'https://github.com/acme/web/pull/1',
      headSha: H1,
      draft: true,
      source: 'created',
      status: 'WAITING_USER_REVIEW',
    });
    expect(await t.status()).toBe('WAITING_USER_REVIEW');
    // Looked first, then created; reads with the read token, writes with the push token.
    expect(t.forge.calls).toEqual([
      { op: 'pr.view', credential: 'read-token' },
      { op: 'pr.create', credential: 'push-token' },
    ]);
    const pr = t.forge.prs[0];
    expect(pr?.is_draft).toBe(true);
    expect(pr?.head_revision).toBe(H1);
    expect(pr?.body).toContain('<!-- owf:evidence -->');
    expect(pr?.body).toContain(`Head: \`${H1}\``);
    expect(pr?.body).toContain('| G4:qa | PASS | owf-qa@1 |');
    expect(pr?.body).toContain('- no network isolation for QA runs');
    expect(pr?.body).toContain(`sha256 \`${'a'.repeat(64)}\``);
    const notes = await t.notes();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      recipient: 'owner',
      subject: 'Review acme/web#12: pull request #1 (draft)',
      links: [{ label: 'Pull request #1', url: 'https://github.com/acme/web/pull/1' }],
    });
    expect(await t.row()).toMatchObject({ status: 'open', number: 1, head_sha: H1, draft: 1 });

    // The same delivery again changes nothing and tells nobody twice.
    t.forge.calls.length = 0;
    expect(await t.delivery.open(t.input)).toMatchObject({ number: 1, source: 'recorded' });
    expect(writes(t.forge.calls)).toEqual([]);
    expect(t.forge.prs).toHaveLength(1);
    expect(await t.notes()).toHaveLength(1);
  });

  test('marks it ready, and back to draft, once each', async () => {
    const t = await setup();
    await t.delivery.open(t.input);
    t.forge.calls.length = 0;
    expect(await t.delivery.open({ ...t.input, draft: false })).toMatchObject({
      draft: false,
      source: 'recorded',
    });
    expect(writes(t.forge.calls)).toEqual(['pr.ready']);
    expect(t.forge.calls.find(c => c.op === 'pr.ready')?.credential).toBe('push-token');
    expect(t.forge.prs[0]?.is_draft).toBe(false);
    t.forge.calls.length = 0;
    await t.delivery.open({ ...t.input, draft: false });
    expect(writes(t.forge.calls)).toEqual([]);
    await t.delivery.open(t.input);
    expect(writes(t.forge.calls)).toEqual(['pr.draft']);
    expect(t.forge.prs[0]?.is_draft).toBe(true);
    // One notice per state; going back to draft is the first draft notice, not a new one.
    expect((await t.notes()).map(n => n.subject).sort()).toEqual([
      'Review acme/web#12: pull request #1 (draft)',
      'Review acme/web#12: pull request #1 (ready)',
    ]);
    expect(await t.status()).toBe('WAITING_USER_REVIEW');
  });

  test('a create whose answer is lost is found, not created again', async () => {
    for (const mode of ['lose-after', 'unknown', 'malformed', 'other-op', 'wrong-op-id'] as const) {
      const t = await setup();
      t.forge.modes.set('pr.create', mode);
      expect(await t.delivery.open(t.input)).toMatchObject({ number: 1, source: 'recovered' });
      expect(t.forge.prs).toHaveLength(1);
      expect(writes(t.forge.calls)).toEqual(['pr.create']);
      expect(await t.status()).toBe('WAITING_USER_REVIEW');
      expect(await t.notes()).toHaveLength(1);
    }
  });

  test('a create applied while every answer was lost is adopted on the retry', async () => {
    const t = await setup();
    t.forge.modes.set('pr.create', 'lose-after');
    // The read after the lost create is lost too: it is not known whether it was created.
    const view = t.forge.dispatch.bind(t.forge);
    let views = 0;
    t.forge.dispatch = async (request, grant) => {
      if (request.op === 'pr.view' && ++views === 2)
        return {
          operationId: request.operationId,
          ok: false,
          error: { kind: 'unavailable', message: '503' },
        };
      return view(request, grant);
    };
    await expect(t.delivery.open(t.input)).rejects.toMatchObject({ code: 'retryable' });
    expect(t.forge.prs).toHaveLength(1);
    expect(await t.row()).toMatchObject({ status: 'creating' });
    expect(await t.status()).toBe('READY_FOR_USER');
    t.forge.calls.length = 0;
    expect(await t.delivery.open(t.input)).toMatchObject({ number: 1, source: 'recovered' });
    expect(writes(t.forge.calls)).toEqual([]);
    expect(t.forge.prs).toHaveLength(1);
    expect(await t.status()).toBe('WAITING_USER_REVIEW');
  });

  test('a create lost before it reached the forge is retried, once', async () => {
    for (const mode of ['lose-before', 'throw'] as const) {
      const t = await setup();
      t.forge.modes.set('pr.create', mode);
      await expect(t.delivery.open(t.input)).rejects.toMatchObject({
        code: 'retryable',
        retryable: true,
      });
      // Recorded as in flight; nothing on the forge, the task untouched, nobody told.
      expect(await t.row()).toMatchObject({ status: 'creating', number: null });
      expect(t.forge.prs).toHaveLength(0);
      expect(await t.status()).toBe('READY_FOR_USER');
      expect(await t.notes()).toHaveLength(0);
      expect(await t.delivery.open(t.input)).toMatchObject({ number: 1, source: 'created' });
      expect(t.forge.prs).toHaveLength(1);
      expect(await t.row()).toMatchObject({ status: 'open', number: 1 });
    }
  });

  test('a lost read, ready or body edit is retryable and safe to repeat', async () => {
    const t = await setup();
    t.forge.modes.set('pr.view', 'lose-before');
    await expect(t.delivery.open(t.input)).rejects.toMatchObject({ code: 'retryable' });
    expect(t.forge.prs).toHaveLength(0);
    await t.delivery.open(t.input);

    t.forge.modes.set('pr.ready', 'lose-after');
    await expect(t.delivery.open({ ...t.input, draft: false })).rejects.toMatchObject({
      code: 'retryable',
    });
    // It was applied; the retry sees that and asks nothing more of the forge.
    t.forge.calls.length = 0;
    expect(await t.delivery.open({ ...t.input, draft: false })).toMatchObject({ draft: false });
    expect(writes(t.forge.calls)).toEqual([]);

    const pr = t.forge.prs[0];
    if (pr) pr.body = 'edited by hand';
    for (const mode of ['throw', 'other-op'] as const) {
      if (pr) pr.body = 'edited by hand';
      t.forge.modes.set('pr.edit-body', mode);
      await expect(t.delivery.open({ ...t.input, draft: false })).rejects.toMatchObject({
        code: 'retryable',
      });
    }
    await t.delivery.open({ ...t.input, draft: false });
    expect(t.forge.prs[0]?.body).toContain('<!-- owf:evidence -->');
    expect(t.forge.prs).toHaveLength(1);
  });

  test('stale or missing evidence stops everything before the forge', async () => {
    const t = await setup();
    t.evidence.state.head = null;
    await expect(t.delivery.open(t.input)).rejects.toMatchObject({ code: 'gate_failed' });
    t.evidence.state.head = H2; // evidence about another head than the branch
    await expect(t.delivery.open(t.input)).rejects.toMatchObject({
      code: 'gate_failed',
      message: expect.stringContaining(H2),
    });
    expect(t.forge.calls).toEqual([]);
    expect(await t.row()).toBeUndefined();
    expect(await t.status()).toBe('READY_FOR_USER');
    expect(await t.notes()).toHaveLength(0);

    // Evidence about H1 while the branch already moved to H2: never marked ready.
    t.evidence.state.head = H1;
    await t.delivery.open(t.input);
    t.forge.branches.set('owf/acme-web-12', H2);
    t.forge.calls.length = 0;
    await expect(t.delivery.open({ ...t.input, draft: false })).rejects.toMatchObject({
      code: 'gate_failed',
      details: { forge: H2, evidence: H1 },
    });
    expect(writes(t.forge.calls)).toEqual([]);
    expect(t.forge.prs[0]?.is_draft).toBe(true);
  });

  test('an evidence answer about another head than asked is refused', async () => {
    const t = await setup();
    const lying: FinalEvidenceRequirer = {
      async require(input) {
        const real = await t.evidence.requirer.require(input);
        return { ...real, manifest: { ...real.manifest, headSha: H2 } };
      },
    };
    const delivery = prDelivery(t.db, t.ws, {
      forge: t.forge,
      access: forgeAccess(POLICY, { secrets: envSecretResolver(ENV) }),
      evidence: lying,
      notifier: new LocalNotificationAdapter(t.db, t.ws),
    });
    await expect(delivery.open(t.input)).rejects.toMatchObject({ code: 'gate_failed' });
    expect(t.forge.calls).toEqual([]);
  });

  test('a new head after rework updates the same pull request', async () => {
    const t = await setup();
    await t.delivery.open(t.input);
    // Changes were asked for, made and verified: the branch is at H2, the evidence too.
    await t.setStatus('READY_FOR_USER');
    t.forge.branches.set('owf/acme-web-12', H2);
    t.evidence.state.head = H2;
    t.evidence.state.hash = 'c'.repeat(64);
    t.forge.calls.length = 0;
    expect(await t.delivery.open({ ...t.input, headSha: H2 })).toMatchObject({
      number: 1,
      headSha: H2,
      source: 'recorded',
      status: 'WAITING_USER_REVIEW',
    });
    expect(writes(t.forge.calls)).toEqual(['pr.edit-body']);
    expect(t.forge.prs).toHaveLength(1);
    expect(t.forge.prs[0]?.body).toContain(`Head: \`${H2}\``);
    expect(await t.row()).toMatchObject({ head_sha: H2, manifest_hash: 'c'.repeat(64) });
    expect(await t.notes()).toHaveLength(2);
    expect(await t.status()).toBe('WAITING_USER_REVIEW');
  });

  test('restricted artifacts are counted, never named', async () => {
    const t = await setup();
    t.evidence.state.restricted = ['customer-export.csv'];
    await t.delivery.open(t.input);
    const body = t.forge.prs[0]?.body ?? '';
    expect(body).not.toContain('customer-export');
    expect(body).toContain('1 restricted artifact(s) kept out of this pull request');
  });

  test('refusals', async () => {
    const t = await setup();
    // Not ready for its user.
    await t.setStatus('EXECUTING');
    await expect(t.delivery.open(t.input)).rejects.toMatchObject({ code: 'invalid_transition' });
    await t.setStatus('READY_FOR_USER');
    expect(t.evidence.state.asks).toBe(0);
    // A role that may not push opens nothing, and the forge is not asked.
    await expect(
      t.delivery.open({ ...t.input, actor: { roleId: 'pr_reviewer', runId: 'run-r' } })
    ).rejects.toMatchObject({ code: 'policy_denied' });
    await expect(
      t.delivery.open({ ...t.input, repo: { host: 'github.com', path: 'acme/other' } })
    ).rejects.toMatchObject({ code: 'policy_denied' });
    expect(t.forge.calls).toEqual([]);
    // Malformed input.
    for (const bad of [{ headSha: 'abc' }, { title: '  ' }, { head: '' }, { base: '' }])
      await expect(t.delivery.open({ ...t.input, ...bad })).rejects.toMatchObject({
        code: 'validation_failed',
      });
    // The forge refuses the create outright: not retried as if lost.
    t.forge.modes.set('pr.create', 'refuse');
    await expect(t.delivery.open(t.input)).rejects.toMatchObject({
      code: 'conflict',
      retryable: false,
    });
    expect(t.forge.prs).toHaveLength(0);
    expect(await t.status()).toBe('READY_FOR_USER');

    await t.delivery.open(t.input);
    // Another branch for the same task: refused before the forge is asked.
    t.forge.calls.length = 0;
    await expect(t.delivery.open({ ...t.input, head: 'owf/other' })).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(t.forge.calls).toEqual([]);
    // Retargeted on the forge to another base.
    const retargeted = t.forge.prs[0];
    if (retargeted) retargeted.base = 'release';
    await expect(t.delivery.open(t.input)).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringContaining('release'),
    });
    if (retargeted) retargeted.base = 'main';
    // Closed on the forge.
    const pr = t.forge.prs[0];
    if (pr) pr.state = 'closed';
    await expect(t.delivery.open(t.input)).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringContaining('closed'),
    });
  });

  test('a pull request on the head under other branches is not adopted', async () => {
    const t = await setup();
    // Someone opened one on the task branch into another base.
    t.forge.prs.push({
      schemaVersion: 1,
      repo: REPO,
      number: 1,
      url: 'https://github.com/acme/web/pull/1',
      head: 'owf/acme-web-12',
      base: 'release',
      is_draft: false,
      state: 'open',
      head_repo: REPO,
      head_revision: H1,
      base_revision: BASE_SHA,
      maintainer_can_modify: true,
      title: 'x',
      body: 'x',
    });
    expect(await t.delivery.open(t.input)).toMatchObject({ number: 2, source: 'created' });
  });

  test('another workspace sees neither the task nor its pull request', async () => {
    const t = await setup();
    await t.delivery.open(t.input);
    const other = await t.seed();
    const theirs = prDelivery(t.db, other.ws, {
      forge: t.forge,
      access: forgeAccess(POLICY, { secrets: envSecretResolver(ENV) }),
      evidence: t.evidence.requirer,
      notifier: new LocalNotificationAdapter(t.db, other.ws),
    });
    await expect(theirs.open(t.input)).rejects.toMatchObject({ code: 'not_found' });
    expect(
      (await t.db.query('SELECT * FROM owf_pr_deliveries WHERE workspace_id = $1', [other.ws])).rows
    ).toHaveLength(0);
    expect(await notificationRepository(t.db, other.ws).list()).toHaveLength(0);
  });
});
