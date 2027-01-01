import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { type Artifact, newId } from '@archon/factory-contracts';
import {
  LocalArtifactStore,
  artifactRepository,
  claimService,
  createWorkspace,
  deliveryRepository,
  migrateFactoryStore,
  notificationRepository,
  projectRepository,
} from '@archon/factory-store';
import { execFileAsync } from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  LocalDeliveryAdapter,
  LocalNotificationAdapter,
  LocalTaskSource,
  deliveryManifest,
} from './index';
import { failsWith } from './test/task-source-contract';

const dbs: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close().catch(() => undefined);
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const WS = newId();
const PJ = newId();
const clock = () => new Date('2026-12-31T12:00:00.000Z');
const PATCH = `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1 +1 @@
-hello
+hello world
`;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-deliver-'));
  roots.push(root);
  const path = join(root, 'archon.db');
  const db = new SqliteAdapter(path);
  dbs.push(db);
  await migrateFactoryStore(db);
  await createWorkspace(db, {
    schemaVersion: 1,
    id: WS,
    name: 'd',
    integrationConfigRefs: [],
    policies: {},
    createdAt: '2026-12-31T00:00:00.000Z',
  });
  await projectRepository(db, WS).create({
    schemaVersion: 1,
    id: PJ,
    workspaceId: WS,
    name: 'web',
    sourceRef: 'local:web',
    repositoryRefs: [],
    knowledgeRefs: [],
    workflowProfile: 'engineering',
    priorityWeight: 0,
    maxActiveTasks: 1,
    enabled: true,
    privacyPolicy: 'local_only',
  });
  const source = new LocalTaskSource(db, WS);
  const ref = await source.createTask(
    PJ,
    {
      externalId: 'WEB-1',
      title: 'Greeting',
      type: 'feature',
      priority: 'p1',
      risk: 'low',
      status: 'READY',
    },
    'seed'
  );
  const task = await source.getTask(ref);
  const claim = await claimService(db, WS).claim({
    taskId: task.id,
    owner: 'dev',
    expectedVersion: Number(ref.version),
    leaseMs: 60_000,
    workflowVersion: 'engineering@1',
    contextSnapshotId: newId(),
  });
  const store = await LocalArtifactStore.open(join(root, 'artifacts'), { maxBytes: 1_000_000 });
  const artifacts = artifactRepository(db, store, WS, { clock });
  const save = (name: string, text: string, mime = 'text/markdown'): Promise<Artifact> =>
    artifacts.save({
      projectId: PJ,
      taskId: task.id,
      runId: claim.runId,
      type: 'output',
      name,
      mime,
      sensitivity: 'internal',
      createdBy: 'dev',
      retentionPolicy: 'forever',
      bytes: new TextEncoder().encode(text),
    });
  const delivery = new LocalDeliveryAdapter(db, WS, {
    store,
    notifier: new LocalNotificationAdapter(db, WS, { clock }),
    clock,
  });
  return {
    db,
    root,
    task,
    save,
    artifacts,
    delivery,
    approvals: deliveryRepository(db, WS, { clock }),
  };
}

const attach = (a: Artifact) => ({
  artifactId: a.id,
  name: a.name,
  mime: a.mime,
  sha256: a.sha256,
  size: a.size,
});

describe('local delivery to a folder', () => {
  test('an artifact name that is a path is refused when saved, and nothing is stored', async () => {
    const { save, artifacts, task, root } = await setup();
    for (const name of [
      '../escape.md',
      '..\\escape.md',
      'sub/../../escape.md',
      'a//b.md',
      'a/./b.md',
      '/abs.md',
      'C:evil.md',
      'reports/C:x',
      '..',
      'nul.txt',
      'a\u0000b',
    ]) {
      await failsWith(save(name, 'pwned\n'), 'validation_failed');
    }
    expect((await save('fine.md', 'ok\n')).name).toBe('fine.md');
    expect((await save('reports/junit.xml', '<x/>')).name).toBe('reports/junit.xml');
    expect((await artifacts.listByTask(task.id)).map(x => x.name).sort()).toEqual([
      'fine.md',
      'reports/junit.xml',
    ]);
    // Refused before the store was touched: only the two accepted artifacts' bytes are on disk.
    const blobs = (
      await LocalArtifactStore.open(join(root, 'artifacts'), { maxBytes: 1_000_000 })
    ).list();
    expect(await blobs).toHaveLength(2);
  });

  test('an artifact with folders in its name is delivered into those folders, inside the delivery', async () => {
    const { root, task, save, delivery, approvals } = await setup();
    const report = await save('reports/junit.xml', '<testsuite/>');
    const spec = await save('spec.md', '# spec\n');
    const { digest } = await delivery.manifest(task.id);
    await approvals.approve(task.id, digest, 'owner');
    const out = join(root, 'out');
    await delivery.deliver(
      { taskId: task.id, target: `folder:${out}`, artifacts: [report, spec].map(attach), digest },
      'nested-1'
    );
    const dest = join(out, `WEB-1-${digest.slice(0, 12)}`);
    expect(readFileSync(join(dest, 'reports', 'junit.xml'), 'utf8')).toBe('<testsuite/>');
    expect(readdirSync(dest).sort()).toEqual(['manifest.json', 'reports', 'spec.md']);
  });

  test('a stored artifact whose name is a path, a duplicate or manifest.json is refused at delivery; nothing is written', async () => {
    const { db, root, task, save, delivery, approvals } = await setup();
    const out = join(root, 'out');
    const evil = await save('placeholder.md', 'pwned\n');
    const cases: [string, string[]][] = [
      ['../escape.md', []],
      ['manifest.json', []],
      ['Spec.md', ['spec.md']],
      ['docs', ['docs/x.md']],
    ];
    for (const [name, others] of cases) {
      await db.query('UPDATE owf_artifacts SET name = $1 WHERE id = $2', [name, evil.id]);
      for (const other of others) await save(other, 'other\n');
      const { manifest, digest } = await delivery.manifest(task.id);
      await approvals.approve(task.id, digest, 'owner');
      await failsWith(
        delivery.deliver(
          {
            taskId: task.id,
            target: `folder:${out}`,
            artifacts: manifest.artifacts.map(a => ({
              artifactId: a.artifactId,
              name: a.name,
              mime: a.mime,
              sha256: a.sha256,
              size: a.size,
            })),
            digest,
          },
          `evil-${name}`
        ),
        'validation_failed'
      );
    }
    expect(existsSync(join(root, 'escape.md'))).toBe(false);
    expect(existsSync(join(out, 'escape.md'))).toBe(false);
    expect(existsSync(out) ? readdirSync(out) : []).toEqual([]);
  });

  test('approved digest: files and manifest delivered, recorded, notified; repeat is idempotent', async () => {
    const { db, root, task, save, delivery, approvals } = await setup();
    const spec = await save('spec.md', '# Spec\n');
    const notes = await save('notes.md', 'notes\n');
    const { manifest, digest } = await delivery.manifest(task.id);
    expect(manifest.artifacts.map(a => a.name)).toEqual(['notes.md', 'spec.md']);
    expect(digest).toBe(deliveryManifest(task, [spec, notes]).digest);
    const approval = await approvals.approve(task.id, digest, 'owner');
    expect(await approvals.approve(task.id, digest, 'owner')).toEqual(approval);

    const out = join(root, 'out');
    const input = {
      taskId: task.id,
      target: `folder:${out}`,
      artifacts: [spec, notes].map(attach),
      digest,
    };
    const receipt = await delivery.deliver(input, 'deliver-1');
    const dest = join(out, `WEB-1-${digest.slice(0, 12)}`);
    expect(receipt).toMatchObject({ location: `folder:${dest}`, digest });
    expect(readdirSync(dest).sort()).toEqual(['manifest.json', 'notes.md', 'spec.md']);
    expect(readFileSync(join(dest, 'spec.md'), 'utf8')).toBe('# Spec\n');
    expect(JSON.parse(readFileSync(join(dest, 'manifest.json'), 'utf8')).digest).toBe(digest);
    expect(await delivery.deliver(input, 'deliver-1')).toEqual(receipt);
    // Another key to the same place finds the same content there.
    expect((await delivery.deliver(input, 'deliver-2')).location).toBe(receipt.location);
    expect(await delivery.status(receipt.deliveryId)).toBe('delivered');

    const notes2 = await notificationRepository(db, WS).list();
    expect(notes2.map(n => [n.recipient, n.subject])).toEqual([
      ['owner', 'Delivered WEB-1: Greeting'],
      ['owner', 'Delivered WEB-1: Greeting'],
    ]);
    expect(notes2[0]?.body).toContain(`Digest ${digest}`);
    const kinds = await db.query<{ kind: string }>(
      "SELECT kind FROM owf_events WHERE workspace_id = $1 AND kind LIKE 'delivery.%' ORDER BY timestamp, id",
      [WS]
    );
    expect(kinds.rows.map(r => r.kind).sort()).toEqual([
      'delivery.approved',
      'delivery.delivered',
      'delivery.delivered',
    ]);
  });

  test('invalid and stale digests are refused before anything is written', async () => {
    const { root, task, save, artifacts, delivery, approvals } = await setup();
    const spec = await save('spec.md', '# Spec\n');
    const { digest } = await delivery.manifest(task.id);
    const out = join(root, 'out');
    const input = { taskId: task.id, target: `folder:${out}`, artifacts: [attach(spec)], digest };

    await failsWith(delivery.deliver({ ...input, digest: 'abc' }, 'k1'), 'validation_failed');
    await failsWith(approvals.approve(task.id, 'abc', 'owner'), 'validation_failed');
    // Well-formed, matching the content, but nobody approved it.
    await failsWith(delivery.deliver(input, 'k2'), 'policy_denied');
    await approvals.approve(task.id, digest, 'owner');
    // A digest that is not the content's (e.g. approved for other content).
    const other = 'f'.repeat(64);
    await approvals.approve(task.id, other, 'owner');
    const stale = await failsWith(
      delivery.deliver({ ...input, digest: other }, 'k3'),
      'stale_approval'
    );
    expect(stale.details).toMatchObject({ approved: other, current: digest });
    // The content changed after approval: a new artifact joins the delivery.
    const extra = await save('extra.md', 'extra\n');
    await failsWith(
      delivery.deliver({ ...input, artifacts: [attach(spec), attach(extra)] }, 'k4'),
      'stale_approval'
    );
    // A listed artifact whose metadata no longer matches what is stored.
    await failsWith(
      delivery.deliver({ ...input, artifacts: [{ ...attach(spec), size: 99 }] }, 'k5'),
      'stale_approval'
    );
    await failsWith(
      delivery.deliver({ ...input, artifacts: [{ ...attach(spec), artifactId: newId() }] }, 'k6'),
      'not_found'
    );
    await failsWith(
      delivery.deliver({ ...input, target: 'ftp:somewhere' }, 'k7'),
      'validation_failed'
    );
    expect(existsSync(out)).toBe(false);
    expect(await artifacts.listByTask(task.id)).toHaveLength(2);
    // The approved delivery still goes through.
    expect((await delivery.deliver(input, 'k8')).digest).toBe(digest);
  });

  test('a folder holding other content is a conflict; a reused key with other content too', async () => {
    const { root, task, save, delivery, approvals } = await setup();
    const spec = await save('spec.md', '# Spec\n');
    const { digest } = await delivery.manifest(task.id);
    await approvals.approve(task.id, digest, 'owner');
    const out = join(root, 'out');
    mkdirSync(join(out, `WEB-1-${digest.slice(0, 12)}`), { recursive: true });
    writeFileSync(join(out, `WEB-1-${digest.slice(0, 12)}`, 'manifest.json'), '{}');
    const input = { taskId: task.id, target: `folder:${out}`, artifacts: [attach(spec)], digest };
    await failsWith(delivery.deliver(input, 'k1'), 'conflict');
    await delivery.deliver({ ...input, target: `folder:${join(root, 'out2')}` }, 'k2');
    await failsWith(
      delivery.deliver({ ...input, target: `folder:${join(root, 'out3')}` }, 'k2'),
      'conflict'
    );
  });
});

describe('local delivery of a patch', () => {
  async function repo(root: string, withRemote = false) {
    const dir = join(root, 'repo');
    mkdirSync(dir);
    const git = (...args: string[]) => execFileAsync('git', args, { cwd: dir });
    await git('init', '-q');
    await git('config', 'core.autocrlf', 'false');
    await git('config', 'user.name', 'Test');
    await git('config', 'user.email', 'test@example.invalid');
    writeFileSync(join(dir, 'a.txt'), 'hello\n');
    await git('add', 'a.txt');
    await git('commit', '-q', '-m', 'init');
    if (withRemote) await git('remote', 'add', 'origin', 'https://example.invalid/repo.git');
    return { dir, git };
  }

  test('to a patch file, and to a local branch in a repo with no Git remote', async () => {
    const { root, task, save, delivery, approvals } = await setup();
    const patch = await save('change.patch', PATCH, 'text/x-diff');
    const { digest } = await delivery.manifest(task.id);
    await approvals.approve(task.id, digest, 'owner');
    const base = { taskId: task.id, artifacts: [attach(patch)], digest };

    const file = join(root, 'deliver', 'WEB-1.patch');
    expect((await delivery.deliver({ ...base, target: `patch:${file}` }, 'p1')).location).toBe(
      `patch:${file}`
    );
    expect(readFileSync(file, 'utf8')).toBe(PATCH);

    const { dir, git } = await repo(root);
    expect((await git('remote')).stdout.trim()).toBe('');
    const headBefore = (await git('rev-parse', 'HEAD')).stdout.trim();
    const receipt = await delivery.deliver({ ...base, target: `branch:${dir}#owf/web-1` }, 'b1');
    expect(receipt.location).toMatch(/^branch:owf\/web-1@[0-9a-f]{40}$/);
    const commit = receipt.location.split('@')[1] as string;
    expect((await git('show', `${commit}:a.txt`)).stdout).toBe('hello world\n');
    expect((await git('rev-parse', `${commit}^`)).stdout.trim()).toBe(headBefore);
    expect((await git('log', '-1', '--format=%an <%ae>%n%B', commit)).stdout).toContain(
      `OpenWorkFactory <owf@localhost>\nDeliver WEB-1\n\nOWF-Delivery-Digest: ${digest}`
    );
    // HEAD, the checked-out branch and the working tree are untouched.
    expect((await git('rev-parse', 'HEAD')).stdout.trim()).toBe(headBefore);
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('hello\n');
    expect((await git('status', '--porcelain')).stdout.trim()).toBe('');
    // Same digest again: the existing branch is recognised, nothing new is made.
    expect(
      (await delivery.deliver({ ...base, target: `branch:${dir}#owf/web-1` }, 'b2')).location
    ).toBe(receipt.location);
  });

  test('refusals: not a repo, bad branch name, a patch that does not apply, a branch with other content', async () => {
    const { root, task, save, delivery, approvals } = await setup();
    const patch = await save('change.patch', PATCH.replace('-hello', '-goodbye'), 'text/x-diff');
    const { digest } = await delivery.manifest(task.id);
    await approvals.approve(task.id, digest, 'owner');
    const base = { taskId: task.id, artifacts: [attach(patch)], digest };
    const notRepo = join(root, 'plain');
    mkdirSync(notRepo);
    await failsWith(
      delivery.deliver({ ...base, target: `branch:${notRepo}#x` }, 'r1'),
      'validation_failed'
    );
    const { dir, git } = await repo(root, true);
    await failsWith(
      delivery.deliver({ ...base, target: `branch:${dir}#bad..name` }, 'r2'),
      'validation_failed'
    );
    const error = await failsWith(
      delivery.deliver({ ...base, target: `branch:${dir}#owf/x` }, 'r3'),
      'validation_failed'
    );
    expect(error.message).toContain('does not apply');
    expect((await git('branch', '--list', 'owf/x')).stdout.trim()).toBe('');
    await git('branch', 'taken');
    await failsWith(delivery.deliver({ ...base, target: `branch:${dir}#taken` }, 'r4'), 'conflict');
    await failsWith(delivery.deliver({ ...base, target: 'branch:#x' }, 'r5'), 'validation_failed');
  });

  test('patch delivery needs exactly one patch artifact', async () => {
    const { root, task, save, delivery, approvals } = await setup();
    const spec = await save('spec.md', '# Spec\n');
    const { digest } = await delivery.manifest(task.id);
    await approvals.approve(task.id, digest, 'owner');
    await failsWith(
      delivery.deliver(
        {
          taskId: task.id,
          artifacts: [attach(spec)],
          digest,
          target: `patch:${join(root, 'x.patch')}`,
        },
        'q1'
      ),
      'validation_failed'
    );
  });

  test('a branch delivery in a repo with a remote never pushes and says which remote exists', async () => {
    const { root, task, save, delivery, approvals, db } = await setup();
    const patch = await save('change.patch', PATCH, 'text/x-diff');
    const { digest } = await delivery.manifest(task.id);
    await approvals.approve(task.id, digest, 'owner');
    const { dir } = await repo(root, true);
    // The remote host does not resolve (.invalid): a push attempt would fail the delivery.
    const receipt = await delivery.deliver(
      { taskId: task.id, artifacts: [attach(patch)], digest, target: `branch:${dir}#owf/remote` },
      'rm1'
    );
    const record = await deliveryRepository(db, WS).get(receipt.deliveryId);
    expect(record?.detail).toMatchObject({ remote: 'origin', pushed: false });
  });
});
