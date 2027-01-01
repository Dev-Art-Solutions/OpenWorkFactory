import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FactoryError } from '@archon/factory-contracts';
import { execFileAsync } from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import { type ReviewSnapshot, reviewSnapshot } from './index';
import { failsWith } from './test/task-source-contract';

setDefaultTimeout(30_000);

const roots: string[] = [];
const snapshots: ReviewSnapshot[] = [];
afterEach(async () => {
  for (const s of snapshots.splice(0)) s.dispose();
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const IDENTITY = ['-c', 'user.name=owf-test', '-c', 'user.email=owf-test@example.invalid'];
const git = async (cwd: string, ...args: string[]) =>
  (await execFileAsync('git', ['-C', cwd, ...IDENTITY, ...args])).stdout.trim();

/** A repository whose head differs from its base, with CRLF text, a nested file and a secret outside. */
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-snapshot-'));
  roots.push(root);
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(root, 'secret.txt'), 'outside\n');
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const a = 1;\n');
  writeFileSync(join(repo, 'notes.txt'), 'line one\r\nline two\r\n');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-q', '-m', 'base');
  const base = await git(repo, 'rev-parse', 'HEAD');
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const a = 2;\n');
  await git(repo, 'commit', '-q', '-am', 'head');
  const head = await git(repo, 'rev-parse', 'HEAD');
  // The working tree moves on after the head: the snapshot must not see it.
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const a = 3; // uncommitted\n');
  /** `null` takes a snapshot with no base. */
  const take = async (sha = head, baseSha: string | null = base) => {
    const s = await reviewSnapshot({
      repoPath: repo,
      root: join(root, 'factory'),
      headSha: sha,
      ...(baseSha === null ? {} : { baseSha }),
    });
    snapshots.push(s);
    return s;
  };
  return { root, repo, base, head, take };
}

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    return error instanceof FactoryError ? error.code : `not a FactoryError: ${String(error)}`;
  }
  return undefined;
};

describe('review snapshot', () => {
  test('it holds exactly the head commit, byte for byte, and its diff from the base', async () => {
    const { take } = await setup();
    const s = await take();
    expect(s.list()).toEqual(['notes.txt', 'src/app.ts']);
    expect(s.read('src/app.ts').toString()).toBe('export const a = 2;\n');
    // No line-ending conversion: the bytes are the commit's.
    expect(s.read('notes.txt').toString()).toBe('line one\r\nline two\r\n');
    expect(s.read('./src//app.ts').toString()).toBe('export const a = 2;\n');
    const diff = await s.diff();
    expect(diff).toContain('-export const a = 1;');
    expect(diff).toContain('+export const a = 2;');
    expect(s.verify()).toEqual({ intact: true, modified: [], added: [], missing: [] });
  });

  test('a snapshot of the base differs from one of the head', async () => {
    const { take, base } = await setup();
    const s = await take(base, null);
    expect(s.read('src/app.ts').toString()).toBe('export const a = 1;\n');
    await failsWith(s.diff(), 'validation_failed');
  });

  test('paths outside the snapshot are refused', async () => {
    const { take, root } = await setup();
    const s = await take();
    expect(code(() => s.read('../../secret.txt'))).toBe('policy_denied');
    expect(code(() => s.read('src/../../secret.txt'))).toBe('policy_denied');
    expect(code(() => s.read(join(root, 'secret.txt')))).toBe('policy_denied');
    expect(code(() => s.read('C:\\Windows\\win.ini'))).toBe('policy_denied');
    expect(code(() => s.read('/etc/passwd'))).toBe('policy_denied');
    expect(code(() => s.read('src\\..\\..\\secret.txt'))).toBe('policy_denied');
    // Inside, but not a file of the commit.
    expect(code(() => s.read('src'))).toBe('not_found');
    expect(code(() => s.read('missing.ts'))).toBe('not_found');
    expect(code(() => s.read(''))).toBe('validation_failed');
  });

  test('a tracked symbolic link is listed but never written or followed', async () => {
    const { repo, root, take } = await setup();
    // A link committed as a link (mode 120000), pointing outside the repository.
    const blob = (
      await execFileAsync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], {
        input: join(root, 'secret.txt'),
      })
    ).stdout.trim();
    await git(repo, 'update-index', '--add', '--cacheinfo', `120000,${blob},leak`);
    await git(repo, 'commit', '-q', '-m', 'link');
    const linked = await git(repo, 'rev-parse', 'HEAD');
    const s = await take(linked, null);
    expect(s.list()).toContain('leak');
    expect(existsSync(join(s.path, 'leak'))).toBe(false);
    expect(code(() => s.read('leak'))).toBe('policy_denied');
    expect(s.verify().intact).toBe(true);
  });

  test('the reviewer cannot write: files refuse writes, and any write that gets through is caught', async () => {
    const { take } = await setup();
    const s = await take();
    expect('write' in s).toBe(false);
    const file = join(s.path, 'src', 'app.ts');
    // Root ignores file modes; there the write lands and verify must catch it instead.
    if (process.getuid?.() === 0) {
      writeFileSync(file, 'tampered\n');
      expect(s.verify().modified).toEqual(['src/app.ts']);
      return;
    }
    expect(() => writeFileSync(file, 'tampered\n')).toThrow();
    expect(s.read('src/app.ts').toString()).toBe('export const a = 2;\n');
    // Creating a new file in a read-only folder is refused on POSIX; Windows has no
    // read-only folders, so there it succeeds and verify must catch it.
    let created = true;
    try {
      writeFileSync(join(s.path, 'src', 'planted.ts'), 'x');
    } catch {
      created = false;
    }
    expect(s.verify()).toEqual(
      created
        ? { intact: false, modified: [], added: ['src/planted.ts'], missing: [] }
        : { intact: true, modified: [], added: [], missing: [] }
    );
  });

  test('a file changed on disk is reported and no longer readable as the commit', async () => {
    const { take } = await setup();
    const s = await take();
    const file = join(s.path, 'src', 'app.ts');
    const { chmodSync, rmSync } = await import('node:fs');
    chmodSync(file, 0o644);
    writeFileSync(file, 'export const a = 666;\n');
    chmodSync(join(s.path), 0o755);
    rmSync(join(s.path, 'notes.txt'), { force: true });
    expect(s.verify()).toEqual({
      intact: false,
      modified: ['src/app.ts'],
      added: [],
      missing: ['notes.txt'],
    });
    expect(code(() => s.read('src/app.ts'))).toBe('gate_failed');
  });

  test('a head that is not a full commit SHA of the repository is refused', async () => {
    const { repo, root, head } = await setup();
    const at = (headSha: string) => reviewSnapshot({ repoPath: repo, root, headSha });
    await failsWith(at(head.slice(0, 7)), 'validation_failed');
    await failsWith(at('0'.repeat(40)), 'not_found');
  });

  test('a repository larger than a default process buffer is snapshotted whole', async () => {
    // The pilot's first real repository held 60 MB of files; the git calls' 1 MB default
    // output buffer failed the snapshot. Several megabytes of files and a long diff.
    const root = mkdtempSync(join(tmpdir(), 'owf-snapshot-big-'));
    roots.push(root);
    const repo = join(root, 'repo');
    mkdirSync(join(repo, 'data'), { recursive: true });
    await git(repo, 'init', '-q', '-b', 'main');
    await git(repo, 'config', 'core.autocrlf', 'false');
    const block = 'x'.repeat(1023);
    for (let i = 0; i < 3; i += 1)
      writeFileSync(join(repo, 'data', `big-${i}.txt`), `${`${block}\n`.repeat(1024)}`);
    for (let i = 0; i < 20; i += 1)
      writeFileSync(
        join(repo, 'data', `file-with-a-rather-long-name-${String(i).padStart(5, '0')}.txt`),
        `${i}\n`
      );
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'base');
    const base = await git(repo, 'rev-parse', 'HEAD');
    writeFileSync(join(repo, 'data', 'big-0.txt'), `${`${'y'.repeat(1023)}\n`.repeat(1500)}`);
    await git(repo, 'commit', '-q', '-am', 'head');
    const head = await git(repo, 'rev-parse', 'HEAD');
    const s = await reviewSnapshot({
      repoPath: repo,
      root: join(root, 'factory'),
      headSha: head,
      baseSha: base,
    });
    snapshots.push(s);
    expect(s.list().length).toBe(23);
    expect(s.read('data/big-0.txt').length).toBe(1500 * 1024);
    expect((await s.diff()).length).toBeGreaterThan(2 * 1024 * 1024);
    expect(s.verify().intact).toBe(true);
  }, 180_000);
});
