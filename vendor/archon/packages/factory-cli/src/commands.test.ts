import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { migrateFactoryStore } from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { runFactoryCli } from './index';

const dbs: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close().catch(() => undefined);
  for (const r of roots.splice(0)) await removeTempTree(r);
});

async function home() {
  const dir = mkdtempSync(join(tmpdir(), 'owf-cli-'));
  roots.push(dir);
  return dir;
}

/** Run one command against `dir` the way main.ts does: open, migrate, run, close. */
async function owf(dir: string, ...argv: string[]) {
  const db = new SqliteAdapter(join(dir, 'archon.db'));
  dbs.push(db);
  await migrateFactoryStore(db);
  const out: string[] = [];
  const err: string[] = [];
  const code = await runFactoryCli(argv, {
    db,
    home: dir,
    out: l => out.push(l),
    err: l => err.push(l),
  });
  await db.close();
  return { code, out, err, json: () => JSON.parse(out.join('\n')) };
}

describe('owf factory commands on a temporary SQLite home', () => {
  test('init, projects, tasks, epics: create, list, get', async () => {
    const dir = await home();
    expect((await owf(dir, 'task', 'list', '--project', 'web')).code).toBe(2);
    const init = await owf(dir, 'init', '--name', 'acme', '--json');
    expect(init.json()).toMatchObject({ name: 'acme', created: true });
    expect((await owf(dir, 'init', '--json')).json()).toMatchObject({
      name: 'acme',
      created: false,
    });

    expect((await owf(dir, 'project', 'create', '--name', 'web')).out).toEqual([
      'project web (engineering) created',
    ]);
    expect(
      (await owf(dir, 'project', 'create', '--name', 'handbook', '--kind', 'content')).code
    ).toBe(0);
    expect((await owf(dir, 'project', 'list')).out).toEqual([
      'handbook\tcontent\tlocal:handbook',
      'web\tengineering\tlocal:web',
    ]);
    const dup = await owf(dir, 'project', 'create', '--name', 'web');
    expect([dup.code, dup.err[0]]).toEqual([
      1,
      'owf: conflict: a project named web already exists',
    ]);

    const login = (
      await owf(
        dir,
        'task',
        'create',
        '--project',
        'web',
        '--title',
        'Login form',
        '--priority',
        'p1',
        '--criterion',
        'email + password',
        '--ready',
        '--json'
      )
    ).json();
    expect(login).toMatchObject({
      title: 'Login form',
      status: 'READY',
      priority: 'p1',
      sourceType: 'local',
      version: 1,
    });
    const blocked = (
      await owf(
        dir,
        'task',
        'create',
        '--project',
        'web',
        '--title',
        'Remember me',
        '--depends-on',
        login.externalId,
        '--json'
      )
    ).json();
    expect(blocked.dependencies).toEqual([login.id]);
    const epic = (
      await owf(dir, 'epic', 'create', '--project', 'web', '--title', 'Accounts', '--json')
    ).json();
    expect(epic.type).toBe('epic');
    const child = (
      await owf(dir, 'epic', 'add', epic.externalId, '--title', 'Password reset', '--json')
    ).json();
    expect(child.parentEpicId).toBe(epic.id);
    expect(
      (await owf(dir, 'epic', 'children', epic.externalId, '--json'))
        .json()
        .map((t: { title: string }) => t.title)
    ).toEqual(['Password reset']);

    const list = await owf(dir, 'task', 'list', '--project', 'web');
    expect(list.out.length).toBe(4);
    expect(
      (await owf(dir, 'task', 'list', '--project', 'web', '--status', 'READY', '--json'))
        .json()
        .map((t: { title: string }) => t.title)
    ).toEqual(['Login form']);
    const got = await owf(dir, 'task', 'get', login.externalId);
    expect(got.out).toEqual([
      `${login.externalId}\tREADY\tp1\tfeature\tLogin form\tv1`,
      '  - email + password',
    ]);
    expect((await owf(dir, 'task', 'list', '--project', 'handbook', '--json')).json()).toEqual([]);
  });

  test('claim and update; stale versions and invalid moves are refused; state persists between runs', async () => {
    const dir = await home();
    await owf(dir, 'init');
    await owf(dir, 'project', 'create', '--name', 'web');
    const t = (
      await owf(dir, 'task', 'create', '--project', 'web', '--title', 'Header', '--ready', '--json')
    ).json();
    const claim = (await owf(dir, 'task', 'claim', t.externalId, '--owner', 'me', '--json')).json();
    expect(claim).toMatchObject({ fencingToken: 1, taskVersion: 2 });
    const again = await owf(dir, 'task', 'claim', t.externalId, '--owner', 'you');
    expect([again.code, again.err[0]]).toEqual([
      1,
      `owf: invalid_transition: task ${t.id} is CLAIMED, not READY`,
    ]);
    expect((await owf(dir, 'task', 'get', t.externalId, '--json')).json()).toMatchObject({
      status: 'CLAIMED',
      version: 2,
    });

    const stale = await owf(
      dir,
      'task',
      'update',
      t.externalId,
      '--version',
      '1',
      '--title',
      'Header v2'
    );
    expect([stale.code, stale.err[0]?.startsWith('owf: version_conflict')]).toEqual([1, true]);
    const retitled = (
      await owf(
        dir,
        'task',
        'update',
        t.externalId,
        '--version',
        '2',
        '--title',
        'Header v2',
        '--json'
      )
    ).json();
    expect(retitled).toMatchObject({ title: 'Header v2', version: 3 });
    // A claimed task moves on only with its claim (lease), which the CLI update does not hold.
    const move = await owf(
      dir,
      'task',
      'update',
      t.externalId,
      '--version',
      '3',
      '--status',
      'EXECUTING',
      '--json'
    );
    expect([move.code, JSON.parse(move.err[0] ?? '{}').code]).toEqual([1, 'lease_lost']);
  });

  test('import twice, decisions and attachments through the CLI', async () => {
    const dir = await home();
    await owf(dir, 'init');
    await owf(dir, 'project', 'create', '--name', 'web');
    const file = join(dir, 'backlog.yaml');
    writeFileSync(
      file,
      'tasks:\n  - id: PAY-1\n    title: Provider account\n    status: ready\n  - id: PAY-2\n    title: Checkout\n    depends_on: [PAY-1]\n'
    );
    const first = await owf(dir, 'import', file, '--project', 'web');
    expect([
      first.code,
      first.out[0]?.endsWith('2 created, 0 updated, 0 unchanged, 0 skipped'),
    ]).toEqual([0, true]);
    expect((await owf(dir, 'import', file, '--project', 'web', '--json')).json()).toEqual({
      created: [],
      updated: [],
      unchanged: ['PAY-1', 'PAY-2'],
      skipped: [],
    });
    expect((await owf(dir, 'task', 'list', '--project', 'web')).out.length).toBe(2);

    const early = await owf(dir, 'decision', 'request', 'PAY-1', '--question', 'Which PSP?');
    expect([early.code, early.err[0]?.startsWith('owf: invalid_transition')]).toEqual([1, true]);
    expect((await owf(dir, 'task', 'claim', 'PAY-1', '--owner', 'me')).code).toBe(0);
    const asked = (
      await owf(
        dir,
        'decision',
        'request',
        'PAY-1',
        '--question',
        'Which PSP?',
        '--option',
        'stripe=Stripe',
        '--json'
      )
    ).json();
    expect(asked).toMatchObject({
      status: 'open',
      decisionVersion: 1,
      options: [{ id: 'stripe', label: 'Stripe' }],
    });
    expect((await owf(dir, 'decision', 'list', '--status', 'open')).out).toEqual([
      `${asked.id}\topen\tv1\tclarification\tWhich PSP?`,
    ]);
    const wrong = await owf(
      dir,
      'decision',
      'answer',
      asked.id,
      '--answer',
      'paypal',
      '--version',
      '1'
    );
    expect([wrong.code, wrong.err[0]?.startsWith('owf: validation_failed')]).toEqual([1, true]);
    expect(
      (
        await owf(
          dir,
          'decision',
          'answer',
          asked.id,
          '--answer',
          'stripe',
          '--version',
          '1',
          '--json'
        )
      ).json()
    ).toMatchObject({
      status: 'answered',
      answer: 'stripe',
      resolvedBy: 'local-user',
      decisionVersion: 2,
    });

    const spec = join(dir, 'spec.md');
    writeFileSync(spec, '# spec\n');
    const attached = (await owf(dir, 'task', 'attach', 'PAY-1', spec, '--json')).json();
    expect(attached).toMatchObject({ name: 'spec.md', mime: 'text/markdown', size: 7 });
    expect(attached.ref.externalId).toBe(`PAY-1#artifact-${attached.id}`);
    expect((await owf(dir, 'task', 'artifacts', 'PAY-1')).out).toEqual([
      `${attached.id}\tattachment\tspec.md\t7\t${attached.sha256}`,
    ]);
    const noRun = await owf(dir, 'task', 'attach', 'PAY-2', spec);
    expect([noRun.code, noRun.err[0]?.startsWith('owf: invalid_transition')]).toEqual([1, true]);
  });

  test('knowledge search, get and versions over the OWF home folder', async () => {
    const dir = await home();
    await owf(dir, 'init');
    await owf(dir, 'project', 'create', '--name', 'web');
    await owf(dir, 'project', 'create', '--name', 'shop');
    mkdirSync(join(dir, 'knowledge'), { recursive: true });
    const doc = (id: string, scope: string, version: number, status: string, body: string) =>
      `---\nid: ${id}\nscope: ${scope}\ncategory: architecture\nversion: ${version}\nstatus: ${status}\n---\n${body}\n`;
    writeFileSync(
      join(dir, 'knowledge', 'pay1.md'),
      doc('K-PAY', 'project:web', 1, 'approved', '# Payments\nCards only.')
    );
    writeFileSync(
      join(dir, 'knowledge', 'pay2.md'),
      doc('K-PAY', 'project:web', 2, 'approved', '# Payments\nCards and payment retries.')
    );
    writeFileSync(
      join(dir, 'knowledge', 'pay3.md'),
      doc('K-PAY', 'project:web', 3, 'proposed', '# Payments\nQueue payment retries.')
    );
    writeFileSync(
      join(dir, 'knowledge', 'shop.md'),
      doc('K-SHOP', 'project:shop', 1, 'approved', '# Shop\nInvoice payment retries.')
    );
    writeFileSync(join(dir, 'knowledge', 'bad.md'), 'no front matter\n');

    const search = await owf(
      dir,
      'knowledge',
      'search',
      'payment retries',
      '--project',
      'web',
      '--json'
    );
    expect(
      search
        .json()
        .map(
          (h: { document: { id: string; version: string } }) =>
            `${h.document.id}@${h.document.version}`
        )
    ).toEqual(['K-PAY@2']);
    expect(search.err).toEqual(['owf: skipped bad.md: no front matter (--- … ---)']);
    const all = await owf(
      dir,
      'knowledge',
      'search',
      'payment retries',
      '--project',
      'web',
      '--all'
    );
    expect(all.out.map(l => l.split('\t')[1])).toEqual(['K-PAY@3']);
    expect((await owf(dir, 'knowledge', 'get', 'K-PAY', '--project', 'web')).out[0]).toContain(
      'K-PAY@2\tapproved'
    );
    expect(
      (await owf(dir, 'knowledge', 'get', 'K-PAY', '--project', 'web', '--version', '1')).out.join(
        '\n'
      )
    ).toContain('Cards only.');
    expect(
      (await owf(dir, 'knowledge', 'versions', 'K-PAY', '--project', 'web')).out.map(
        l => l.split('\t')[0]
      )
    ).toEqual(['K-PAY@3', 'K-PAY@2', 'K-PAY@1']);
    const hidden = await owf(dir, 'knowledge', 'get', 'K-SHOP', '--project', 'web');
    expect([hidden.code, hidden.err.at(-1)]).toEqual([
      1,
      'owf: not_found: no knowledge K-SHOP in this scope',
    ]);
    expect((await owf(dir, 'knowledge', 'search', 'invoice', '--project', 'shop')).out.length).toBe(
      1
    );
    expect(
      (await owf(dir, 'knowledge', 'search', 'x', '--project', 'web', '--limit', '0')).code
    ).toBe(2);
  });

  test('knowledge propose, approve, reject and mandatory policies', async () => {
    const dir = await home();
    await owf(dir, 'init');
    await owf(dir, 'project', 'create', '--name', 'web');
    mkdirSync(join(dir, 'knowledge', 'policies'), { recursive: true });
    writeFileSync(
      join(dir, 'knowledge', 'policies', 'security.md'),
      '---\nid: P-SEC\nscope: workspace\ncategory: policy\nversion: 1\nstatus: approved\n---\n# Security\nNo secrets in git.\n'
    );
    const propose = [
      'knowledge',
      'propose',
      '--project',
      'web',
      '--category',
      'lessons',
      '--title',
      'Retry by order id',
      '--body',
      'Payment retries reuse the order id.',
      '--author',
      'developer',
      '--json',
    ];
    const proposed = (await owf(dir, ...propose)).json();
    expect(proposed).toMatchObject({
      status: 'proposed',
      provenance: { author: 'developer', approval: 'none' },
    });
    expect((await owf(dir, ...propose)).json().id).toBe(proposed.id);
    expect((await owf(dir, 'knowledge', 'search', 'retries', '--project', 'web')).out).toEqual([]);

    const self = await owf(
      dir,
      'knowledge',
      'approve',
      proposed.id,
      '--version',
      '1',
      '--by',
      'developer',
      '--project',
      'web'
    );
    expect([self.code, self.err.at(-1)?.startsWith('owf: policy_denied')]).toEqual([1, true]);
    const approved = await owf(
      dir,
      'knowledge',
      'approve',
      proposed.id,
      '--version',
      '1',
      '--by',
      'owner',
      '--project',
      'web'
    );
    expect(approved.out[0]).toStartWith(`approved ${proposed.id}@1\tapproved\tlessons`);
    expect((await owf(dir, 'knowledge', 'search', 'retries', '--project', 'web')).out.length).toBe(
      1
    );
    const flip = await owf(
      dir,
      'knowledge',
      'reject',
      proposed.id,
      '--version',
      '1',
      '--by',
      'lead',
      '--reason',
      'no',
      '--project',
      'web'
    );
    expect([flip.code, flip.err.at(-1)?.startsWith('owf: conflict')]).toEqual([1, true]);
    expect(
      (
        await owf(
          dir,
          'knowledge',
          'reject',
          proposed.id,
          '--version',
          '1',
          '--by',
          'lead',
          '--project',
          'web'
        )
      ).code
    ).toBe(2);

    expect((await owf(dir, 'knowledge', 'policies', '--project', 'web')).out).toEqual([
      '== P-SEC@1 Security (file:policies/security.md)',
      '# Security\nNo secrets in git.',
      '',
    ]);
    writeFileSync(join(dir, 'knowledge', 'policies', 'broken.md'), 'oops\n');
    const blocked = await owf(dir, 'knowledge', 'policies', '--project', 'web');
    expect([blocked.code, blocked.err.at(-1)?.startsWith('owf: source_unavailable')]).toEqual([
      1,
      true,
    ]);
  });

  test('delivery: manifest, approve, deliver to a folder; stale and unapproved digests refused', async () => {
    const dir = await home();
    await owf(dir, 'init');
    await owf(dir, 'project', 'create', '--name', 'web');
    await owf(
      dir,
      'task',
      'create',
      '--project',
      'web',
      '--title',
      'Docs',
      '--ready',
      '--idem',
      'docs'
    );
    const id = (await owf(dir, 'task', 'list', '--project', 'web', '--json')).json()[0]
      .externalId as string;
    await owf(dir, 'task', 'claim', id, '--owner', 'me');
    const spec = join(dir, 'spec.md');
    writeFileSync(spec, '# spec\n');
    await owf(dir, 'task', 'attach', id, spec);
    const { digest } = (await owf(dir, 'delivery', 'manifest', id, '--json')).json();
    const out = join(dir, 'out');
    const early = await owf(
      dir,
      'delivery',
      'deliver',
      id,
      '--digest',
      digest,
      '--target',
      `folder:${out}`
    );
    expect([early.code, early.err.at(-1)?.startsWith('owf: policy_denied')]).toEqual([1, true]);
    expect(
      (await owf(dir, 'delivery', 'approve', id, '--digest', digest, '--by', 'owner')).code
    ).toBe(0);
    const done = await owf(
      dir,
      'delivery',
      'deliver',
      id,
      '--digest',
      digest,
      '--target',
      `folder:${out}`,
      '--json'
    );
    expect(done.json()).toMatchObject({ digest });
    expect((await owf(dir, 'delivery', 'list', id)).out).toHaveLength(1);
    expect((await owf(dir, 'notifications')).out[0]).toContain(`owner\tDelivered ${id}: Docs`);

    writeFileSync(spec, '# spec v2\n');
    await owf(dir, 'task', 'attach', id, spec);
    const stale = await owf(
      dir,
      'delivery',
      'deliver',
      id,
      '--digest',
      digest,
      '--target',
      `folder:${out}`
    );
    expect([stale.code, stale.err.at(-1)?.startsWith('owf: stale_approval')]).toEqual([1, true]);
    const bad = await owf(
      dir,
      'delivery',
      'deliver',
      id,
      '--digest',
      'xyz',
      '--target',
      `folder:${out}`
    );
    expect([bad.code, bad.err.at(-1)?.startsWith('owf: validation_failed')]).toEqual([1, true]);
    expect((await owf(dir, 'delivery', 'deliver', id, '--digest', digest)).code).toBe(2);
  });

  test('board evidence: current approval enables deliver, a changed artifact disables it; width wraps', async () => {
    const dir = await home();
    await owf(dir, 'init');
    await owf(dir, 'project', 'create', '--name', 'web');
    await owf(dir, 'task', 'create', '--project', 'web', '--title', 'Docs', '--ready');
    const id = (await owf(dir, 'task', 'list', '--project', 'web', '--json')).json()[0]
      .externalId as string;
    const none = await owf(dir, 'board', 'evidence', id);
    expect(none.out).toContain('  deliver: disabled; no approval yet');
    expect(none.out).toContain(
      'Inference: 0 steps; 0 input tokens; 0 output tokens; cost not reported'
    );

    await owf(dir, 'task', 'claim', id, '--owner', 'me');
    const spec = join(dir, 'spec.md');
    writeFileSync(spec, '# spec\n');
    await owf(dir, 'task', 'attach', id, spec);
    const { digest } = (await owf(dir, 'delivery', 'manifest', id, '--json')).json();
    await owf(dir, 'delivery', 'approve', id, '--digest', digest, '--by', 'owner');
    const current = await owf(dir, 'board', 'evidence', id, '--width', '200');
    expect(current.code).toBe(0);
    expect(
      current.out.some(l => l.startsWith(`  Approval (delivery): current; revision ${digest}`))
    ).toBe(true);
    expect(current.out).toContain(
      `  deliver: enabled; approved on ${digest.slice(0, 12)} by owner`
    );

    writeFileSync(spec, '# spec v2\n');
    await owf(dir, 'task', 'attach', id, spec);
    const stale = await owf(dir, 'board', 'evidence', id, '--json');
    const deliver = stale.json().actions.find((a: { action: string }) => a.action === 'deliver');
    expect(deliver.enabled).toBe(false);
    expect(deliver.reason).toStartWith('disabled: the approval is stale');
    const narrow = await owf(dir, 'board', 'evidence', id, '--width', '40');
    expect(narrow.out.every(l => l.length <= 40)).toBe(true);
    expect(narrow.out.some(l => l.startsWith('    '))).toBe(true);
    expect((await owf(dir, 'board', 'evidence', id, '--width', '0')).code).toBe(2);
    expect((await owf(dir, 'board', 'evidence', 'nope')).code).toBe(1);
  });

  test('speckit: discover, import twice, draft refused, CLI status without the CLI', async () => {
    const dir = await home();
    await owf(dir, 'init');
    await owf(dir, 'project', 'create', '--name', 'albums');
    const wt = join(dir, 'wt');
    const feature = join(wt, 'specs', '001-albums');
    mkdirSync(feature, { recursive: true });
    const spec = (status: string) => `# Feature Specification: Albums\n\n**Status**: ${status}\n`;
    writeFileSync(join(feature, 'spec.md'), spec('Draft'));
    writeFileSync(
      join(feature, 'tasks.md'),
      '## Phase 1\n\n- [ ] T001 Album model\n- [x] T002 Lint\n'
    );
    const found = await owf(
      dir,
      'speckit',
      'discover',
      '--worktree',
      wt,
      '--feature',
      'specs/001-albums'
    );
    expect(found.out[0]).toBe('specs/001-albums\tAlbums\tstatus Draft');
    const draft = await owf(
      dir,
      'speckit',
      'import',
      '--worktree',
      wt,
      '--feature',
      'specs/001-albums',
      '--project',
      'albums'
    );
    expect([draft.code, draft.err.at(-1)?.startsWith('owf: policy_denied')]).toEqual([1, true]);
    writeFileSync(join(feature, 'spec.md'), spec('Approved'));
    const args = [
      'speckit',
      'import',
      '--worktree',
      wt,
      '--feature',
      'specs/001-albums',
      '--project',
      'albums',
    ];
    expect((await owf(dir, ...args)).out[0]).toBe(
      'imported specs/001-albums: 1 created, 0 updated, 0 unchanged, 1 skipped'
    );
    expect((await owf(dir, ...args)).out[0]).toBe(
      'imported specs/001-albums: 0 created, 0 updated, 1 unchanged, 1 skipped'
    );
    expect((await owf(dir, 'task', 'list', '--project', 'albums')).out).toHaveLength(1);
    expect(
      (await owf(dir, 'speckit', 'import', '--worktree', wt, '--project', 'albums')).code
    ).toBe(2);

    const lock = join(dir, 'lock.json');
    writeFileSync(
      lock,
      JSON.stringify({
        version: '1.5.1',
        executable: 'specify',
        installCommand: 'uv tool install x',
      })
    );
    const db = new SqliteAdapter(join(dir, 'archon.db'));
    dbs.push(db);
    const out: string[] = [];
    const code = await runFactoryCli(['speckit', 'status', '--bin', join(dir, 'no-specify-here')], {
      db,
      home: dir,
      out: l => out.push(l),
      err: () => undefined,
      specKitLock: lock,
    });
    expect([code, out[0]]).toEqual([3, 'MISSING spec-kit: pinned 1.5.1']);
    expect(out[1]).toBe('install: uv tool install x');
  });

  test('speckit: init without overwriting, check against the revision, manual edit conflict', async () => {
    const dir = await home();
    await owf(dir, 'init');
    const wt = join(dir, 'wt');
    mkdirSync(join(wt, '.specify', 'memory'), { recursive: true });
    writeFileSync(join(wt, '.specify', 'memory', 'constitution.md'), '# Mine\n');
    const init = [
      'speckit',
      'init',
      '--worktree',
      wt,
      '--feature',
      'specs/001-albums',
      '--title',
      'Albums',
      '--summary',
      'Group photos',
    ];
    expect((await owf(dir, ...init)).out).toEqual([
      'created specs/001-albums/spec.md',
      'created specs/001-albums/checklists/requirements.md',
      'kept .specify/memory/constitution.md (already there, not touched)',
    ]);
    expect((await owf(dir, ...init)).out.every(l => l.startsWith('kept '))).toBe(true);
    writeFileSync(
      join(wt, 'specs', '001-albums', 'tasks.md'),
      '## Phase 1\n\n- [ ] T001 Model\n- [ ] T002 API\n'
    );
    const disc = await owf(
      dir,
      'speckit',
      'discover',
      '--worktree',
      wt,
      '--feature',
      'specs/001-albums',
      '--json'
    );
    const rev = disc.json().tasks.sha256 as string;
    const checked = await owf(
      dir,
      'speckit',
      'check',
      'T001',
      '--worktree',
      wt,
      '--feature',
      'specs/001-albums',
      '--revision',
      rev
    );
    expect(checked.out[0]).toStartWith('checked T001; revision ');
    const again = await owf(
      dir,
      'speckit',
      'check',
      'T002',
      '--worktree',
      wt,
      '--feature',
      'specs/001-albums',
      '--revision',
      rev
    );
    expect([again.code, again.err.at(-1)?.startsWith('owf: version_conflict')]).toEqual([1, true]);
    expect(
      (
        await owf(
          dir,
          'speckit',
          'check',
          'X1',
          '--worktree',
          wt,
          '--feature',
          'specs/001-albums',
          '--revision',
          rev
        )
      ).code
    ).toBe(2);
  });

  test('usage errors exit 2 with the usage text', async () => {
    const dir = await home();
    await owf(dir, 'init');
    for (const argv of [
      ['task', 'create', '--project', 'web'],
      ['task', 'create', '--bogus'],
      ['frobnicate'],
      ['task', 'create', '--project', 'web', '--title', 'x', '--priority', 'urgent'],
      ['import'],
      ['decision', 'answer', 'd1', '--answer', 'x', '--version', 'zero'],
      ['decision', 'request', 'T-1', '--question', 'q', '--option', 'no-label'],
    ]) {
      const r = await owf(dir, ...argv);
      expect([argv.join(' '), r.code]).toEqual([argv.join(' '), 2]);
      expect(r.err.join('\n')).toContain('Usage: owf');
    }
    const missing = await owf(dir, 'project', 'get', 'nope');
    expect([missing.code, missing.err[0]]).toEqual([1, 'owf: not_found: no project named nope']);
  });

  test('scheduler controls: map, dispatch, drain, stop, resume, limits, cancel, inbox', async () => {
    const dir = await home();
    await owf(dir, 'init');
    await owf(dir, 'project', 'create', '--name', 'web');
    for (const t of ['A', 'B', 'C'])
      await owf(dir, 'task', 'create', '--project', 'web', '--title', t, '--ready');
    // Without a workflow for the profile nothing can start, and the command says why.
    const unmapped = await owf(dir, 'scheduler', 'dispatch');
    expect(unmapped.out.filter(l => l.endsWith(' missing_capability')).length).toBe(3);
    expect(unmapped.out.at(-1)).toBe(
      'no workflow for profile engineering: owf scheduler map --profile engineering --workflow <name@version>'
    );
    expect(
      (await owf(dir, 'scheduler', 'map', '--profile', 'engineering', '--workflow', 'build@1')).code
    ).toBe(0);
    expect(
      (await owf(dir, 'project', 'limits', 'web', '--max-active', '2', '--weight', '3')).out
    ).toEqual(['project web: max active 2, weight 3']);
    const first = (await owf(dir, 'scheduler', 'dispatch', '--json')).json();
    expect(first.started.length).toBe(2);
    expect(first.waiting).toEqual([
      { taskId: expect.any(String), code: 'conflict', slotKey: expect.stringMatching(/^project:/) },
    ]);

    expect(
      (await owf(dir, 'scheduler', 'drain', '--project', 'web', '--reason', 'freeze')).out
    ).toEqual(['web draining (in-flight 2)']);
    expect((await owf(dir, 'scheduler', 'dispatch')).out).toEqual(['nothing to start']);
    expect((await owf(dir, 'scheduler', 'status')).out).toEqual([
      'web\tdraining\tin-flight 2\tready 1\twaiting 0\tfreeze',
    ]);
    // Both runs are only CLAIMED here: stopping releases their claims.
    expect((await owf(dir, 'scheduler', 'stop', '--project', 'web')).out).toEqual([
      'web stopped: 0 run(s) parked at their checkpoint, 2 claim(s) released',
    ]);
    expect((await owf(dir, 'scheduler', 'resume', '--project', 'web')).out).toEqual([
      'web active: 0 parked run(s) woken',
    ]);
    const tasks = (await owf(dir, 'task', 'list', '--project', 'web', '--json')).json() as {
      externalId: string;
      status: string;
    }[];
    expect(tasks.map(t => t.status).sort()).toEqual(['READY', 'RETRY_WAIT', 'RETRY_WAIT']);
    const retryWait = tasks.find(t => t.status === 'RETRY_WAIT')?.externalId as string;
    expect((await owf(dir, 'task', 'retry', retryWait)).code).toBe(0);
    expect((await owf(dir, 'task', 'priority', retryWait, '--priority', 'p0')).code).toBe(0);
    const cancelled = await owf(
      dir,
      'task',
      'cancel',
      retryWait,
      '--reason',
      'obsolete',
      '--policy',
      'policy://cancel/v1'
    );
    expect(cancelled.out[0]).toStartWith(`cancelled ${retryWait} (was READY`);
    const noPolicy = await owf(
      dir,
      'task',
      'cancel',
      tasks[0]?.externalId as string,
      '--reason',
      'x'
    );
    expect(noPolicy.code).toBe(2);
    expect((await owf(dir, 'scheduler', 'reconcile')).code).toBe(0);
    expect((await owf(dir, 'inbox', 'list')).out).toEqual(['inbox empty']);
    const bad = await owf(dir, 'inbox', 'answer', 'nope', '--answer', 'x', '--revision', '1');
    expect([bad.code, bad.err[0]]).toEqual([1, 'owf: not_found: decision group nope not found']);
  });

  test('board: stage board, task detail with blockers and controls; pause and cancel reflected', async () => {
    const dir = await home();
    await owf(dir, 'init');
    await owf(dir, 'project', 'create', '--name', 'web');
    await owf(dir, 'task', 'create', '--project', 'web', '--title', 'Schema', '--ready');
    const created = (await owf(dir, 'task', 'list', '--project', 'web', '--json')).json() as {
      externalId: string;
    }[];
    const first = created[0]?.externalId as string;
    await owf(
      dir,
      'task',
      'create',
      '--project',
      'web',
      '--title',
      'API',
      '--ready',
      '--depends-on',
      first
    );
    const board = await owf(dir, 'board');
    expect(board.code).toBe(0);
    expect(board.out[0]).toBe('Project web: active; in flight 0, ready 2, waiting 0');
    expect(board.out).toContain('Stage ready: 2 tasks');
    expect(
      board.out
        .filter(l => l.startsWith('  Task '))
        .map(l => l.replace(/^  Task \S+ /, ''))
        .sort()
    ).toEqual([
      'in web: API; status READY; priority p2; blockers 1',
      'in web: Schema; status READY; priority p2; blockers 0',
    ]);
    const api = (await owf(dir, 'task', 'list', '--project', 'web', '--json'))
      .json()
      .find((t: { title: string }) => t.title === 'API').externalId;
    const detail = await owf(dir, 'board', 'task', api);
    expect(detail.out).toContain(`  Blocker (dependency): depends on ${first}, which is READY`);
    expect(detail.out).toContain(`  cancel: owf task cancel ${api} --reason <why> --policy <id>`);

    await owf(dir, 'scheduler', 'pause', '--project', 'web', '--reason', 'freeze');
    expect((await owf(dir, 'board')).out[0]).toBe(
      'Project web: paused (freeze); in flight 0, ready 2, waiting 0'
    );
    expect((await owf(dir, 'board', 'task', api)).out).toContain(
      '  resume project: owf scheduler resume --project web'
    );
    await owf(
      dir,
      'task',
      'cancel',
      first,
      '--reason',
      'obsolete',
      '--policy',
      'policy://cancel/v1'
    );
    const all = await owf(dir, 'board', '--all', '--json');
    expect(all.json().columns.done.map((c: { externalId: string }) => c.externalId)).toEqual([
      first,
    ]);
    expect((await owf(dir, 'board', 'nope')).code).toBe(2);
    expect((await owf(dir, 'board', '--project', 'missing')).code).toBe(1);
  });

  test('pack templates, import (JSON and YAML), export, list, scoped tools; forbidden tool and invalid graph', async () => {
    const dir = await home();
    await owf(dir, 'init', '--name', 'acme');
    expect((await owf(dir, 'workpack', 'templates')).out.map(l => l.split('\t')[0])).toEqual([
      'research-report',
      'content',
      'data',
      'custom',
    ]);
    const custom = join(dir, 'custom.json');
    expect((await owf(dir, 'workpack', 'template', 'custom', '--out', custom)).code).toBe(0);
    // The file is not overwritten by a second write.
    expect((await owf(dir, 'workpack', 'template', 'custom', '--out', custom)).code).toBe(1);
    expect((await owf(dir, 'workpack', 'template', 'nope')).code).toBe(2);

    const imported = await owf(dir, 'workpack', 'import', custom);
    expect(imported.out).toEqual([
      'imported pack custom-summaries v1 (1 roles, 1 workflows, 1 MCP tools)',
    ]);
    expect((await owf(dir, 'workpack', 'import', custom)).out[0]).toStartWith('already imported');
    expect((await owf(dir, 'workpack', 'tools', '--role', 'summarizer')).out).toEqual([
      'mcp.docs.search\tread\tSearch the documentation server.',
    ]);
    expect((await owf(dir, 'workpack', 'tools', '--role', 'writer')).out).toEqual([]);
    const exported = (await owf(dir, 'workpack', 'export', 'custom-summaries')).json();
    expect(exported).toEqual(JSON.parse(readFileSync(custom, 'utf8')));

    // The research pack needs web: refused by default, imported when the capability is given.
    const research = join(dir, 'research.json');
    await owf(dir, 'workpack', 'template', 'research-report', '--out', research);
    const noWeb = await owf(dir, 'workpack', 'import', research);
    expect([noWeb.code, noWeb.err[0]]).toEqual([
      1,
      'owf: validation_failed: pack research-report v1 has 1 problem(s): workflow_invalid',
    ]);
    expect((await owf(dir, 'workpack', 'import', research, '--capability', 'web')).code).toBe(0);

    // YAML: a custom pack whose step uses a tool its role may not (forbidden tool) is refused.
    const yaml = join(dir, 'bad.yaml');
    const pack = JSON.parse(readFileSync(custom, 'utf8'));
    pack.id = 'bad';
    pack.workflows[0].steps[0].tools.push('shell.exec');
    writeFileSync(yaml, `# a YAML pack (JSON is YAML)\n${JSON.stringify(pack, null, 2)}\n`);
    const forbidden = await owf(dir, 'workpack', 'import', yaml, '--json');
    expect(forbidden.code).toBe(1);
    expect(forbidden.err[0]).toContain('workflow_invalid');
    // An invalid graph: a step routes to a step that does not exist.
    pack.id = 'bad2';
    pack.workflows[0].steps[0].tools = ['knowledge.search'];
    pack.workflows[0].steps[0].outcomes.done = 'nowhere';
    writeFileSync(yaml, `# a YAML pack (JSON is YAML)\n${JSON.stringify(pack, null, 2)}\n`);
    expect((await owf(dir, 'workpack', 'import', yaml)).err[0]).toContain('workflow_invalid');
    writeFileSync(join(dir, 'pack.txt'), '{}');
    expect((await owf(dir, 'workpack', 'import', join(dir, 'pack.txt'))).err[0]).toContain(
      'a pack is a .json, .yaml or .yml file'
    );

    expect(
      (await owf(dir, 'workpack', 'list')).out.map(l => l.split('\t').slice(0, 2).join(' '))
    ).toEqual(['custom-summaries v1', 'research-report v1']);
  });
});
