import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FactoryError, type FactoryErrorCode } from '@archon/factory-contracts';
import { LocalArtifactStore, parseStorageRef } from './index';

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'owf-artifacts-'));
  dirs.push(d);
  return d;
}
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const text = (s: string) => new TextEncoder().encode(s);

async function failsWith(promise: Promise<unknown>, code: FactoryErrorCode): Promise<FactoryError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).code).toBe(code);
    return error as FactoryError;
  }
  throw new Error(`expected ${code}, but it succeeded`);
}

/** Every file under `dir`, relative, including temporary ones. */
function allFiles(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? allFiles(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`]
  );
}

/** A directory link that needs no privilege: a junction on Windows, a symlink elsewhere. */
function linkDir(target: string, path: string): void {
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
}

describe('local artifact store', () => {
  test('writes, reads back with its digest, is idempotent and never replaces', async () => {
    const root = join(tempDir(), 'store');
    const store = await LocalArtifactStore.open(root, { maxBytes: 1024 });
    const stored = await store.put('runs/r1/patch.diff', text('diff --git a b'));
    expect(stored).toEqual({
      storageRef: 'runs/r1/patch.diff',
      sha256: sha('diff --git a b'),
      size: 14,
    });
    expect(new TextDecoder().decode(await store.read('runs/r1/patch.diff', stored.sha256))).toBe(
      'diff --git a b'
    );
    expect(await store.put('runs/r1/patch.diff', text('diff --git a b'))).toEqual(stored);
    await failsWith(store.put('runs/r1/patch.diff', text('other bytes')), 'conflict');
    expect(new TextDecoder().decode(await store.read('runs/r1/patch.diff'))).toBe('diff --git a b');
    expect(await store.list()).toEqual(['runs/r1/patch.diff']);
    expect(allFiles(root)).toEqual(['runs/r1/patch.diff']);
    expect(await store.remove('runs/r1/patch.diff')).toBe(true);
    expect(await store.remove('runs/r1/patch.diff')).toBe(false);
    await failsWith(store.read('runs/r1/patch.diff'), 'not_found');
  });

  test('streams in chunks and enforces the maximum size, leaving nothing behind', async () => {
    const root = tempDir();
    const store = await LocalArtifactStore.open(root, { maxBytes: 10 });
    async function* chunks(...parts: string[]) {
      for (const p of parts) yield text(p);
    }
    expect((await store.put('a/ok.txt', chunks('12345', '67890'))).size).toBe(10);
    const big = await failsWith(
      store.put('a/big.txt', chunks('12345', '678901')),
      'validation_failed'
    );
    expect(big.details).toEqual({ maxBytes: 10 });
    expect(allFiles(root)).toEqual(['a/ok.txt']);
  });

  const unsafe = [
    '',
    '../escape.txt',
    'a/../../escape.txt',
    'a/./b.txt',
    '/etc/passwd',
    'C:/Windows/win.ini',
    'C:escape',
    'a\\..\\..\\escape.txt',
    'a//b.txt',
    'a/b.txt/',
    'nul',
    'a/CON.txt',
    'trailing.',
    'with space.txt',
    'semi;colon',
    'a/.owf-tmp-123',
    'nul\u0000byte',
    `${'x/'.repeat(600)}y`,
  ];
  test.each(unsafe)('refuses the traversal or unsafe reference %p', async ref => {
    const root = join(tempDir(), 'store');
    const store = await LocalArtifactStore.open(root, { maxBytes: 100 });
    await failsWith(store.put(ref, text('x')), 'validation_failed');
    await failsWith(store.read(ref), 'validation_failed');
    expect(allFiles(root)).toEqual([]);
  });

  test('accepts ordinary nested references', () => {
    expect(parseStorageRef('ws/project/run-1/logs/step_2.v1.log')).toEqual([
      'ws',
      'project',
      'run-1',
      'logs',
      'step_2.v1.log',
    ]);
  });

  test('refuses to write or read through a linked directory pointing outside', async () => {
    const base = tempDir();
    const root = join(base, 'store');
    const outside = join(base, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.txt'), 'top secret');
    const store = await LocalArtifactStore.open(root, { maxBytes: 100 });
    linkDir(outside, join(root, 'evil'));
    await failsWith(store.put('evil/planted.txt', text('x')), 'validation_failed');
    await failsWith(store.read('evil/secret.txt'), 'validation_failed');
    await failsWith(store.remove('evil/secret.txt'), 'validation_failed');
    expect(readdirSync(outside)).toEqual(['secret.txt']);
    expect(await store.list()).toEqual([]);
  });

  test('refuses a linked file in place of an artifact', async () => {
    const base = tempDir();
    const root = join(base, 'store');
    const store = await LocalArtifactStore.open(root, { maxBytes: 100 });
    writeFileSync(join(base, 'outside.txt'), 'outside');
    try {
      symlinkSync(join(base, 'outside.txt'), join(root, 'link.txt'), 'file');
    } catch (error) {
      // Windows without symlink privilege: a file link cannot exist here at all.
      expect(process.platform).toBe('win32');
      expect((error as NodeJS.ErrnoException).code).toBe('EPERM');
      return;
    }
    await failsWith(store.read('link.txt'), 'validation_failed');
    await failsWith(store.put('link.txt', text('x')), 'validation_failed');
  });

  test('a failing source stream leaves no temporary file and no artifact', async () => {
    const root = tempDir();
    const store = await LocalArtifactStore.open(root, { maxBytes: 1000 });
    async function* broken() {
      yield text('half of it');
      throw new Error('upstream connection reset');
    }
    await expect(store.put('runs/r/log.txt', broken())).rejects.toThrow(
      'upstream connection reset'
    );
    expect(allFiles(root)).toEqual([]);
    expect(existsSync(join(root, 'runs', 'r', 'log.txt'))).toBe(false);
  });

  test('a crash leftover temporary file is removed when the store opens', async () => {
    const root = tempDir();
    mkdirSync(join(root, 'runs'), { recursive: true });
    writeFileSync(join(root, 'runs', '.owf-tmp-crashed'), 'partial');
    writeFileSync(join(root, 'runs', 'kept.txt'), 'kept');
    const store = await LocalArtifactStore.open(root, { maxBytes: 100 });
    expect(allFiles(root)).toEqual(['runs/kept.txt']);
    expect(await store.list()).toEqual(['runs/kept.txt']);
  });

  test('digest mismatch: refused on write, detected on read of a corrupted file', async () => {
    const root = tempDir();
    const store = await LocalArtifactStore.open(root, { maxBytes: 100 });
    const wrong = await failsWith(
      store.put('a/report.json', text('{"ok":true}'), { expectedSha256: sha('something else') }),
      'validation_failed'
    );
    expect(wrong.details).toEqual({ expected: sha('something else'), actual: sha('{"ok":true}') });
    expect(allFiles(root)).toEqual([]);
    const stored = await store.put('a/report.json', text('{"ok":true}'), {
      expectedSha256: sha('{"ok":true}'),
    });
    writeFileSync(join(root, 'a', 'report.json'), '{"ok":false}');
    const corrupt = await failsWith(
      store.read('a/report.json', stored.sha256),
      'validation_failed'
    );
    expect(corrupt.details).toEqual({ expected: stored.sha256, actual: sha('{"ok":false}') });
  });

  test('concurrent writers of one reference: one artifact, the loser gets conflict', async () => {
    const root = tempDir();
    const store = await LocalArtifactStore.open(root, { maxBytes: 1000 });
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => store.put('race/out.txt', text(`writer ${i}`)))
    );
    const won = results.filter(r => r.status === 'fulfilled');
    expect(won.length).toBe(1);
    for (const r of results) {
      if (r.status === 'rejected') expect((r.reason as FactoryError).code).toBe('conflict');
    }
    expect(allFiles(root)).toEqual(['race/out.txt']);
  });

  test('maxBytes must be positive', async () => {
    await failsWith(LocalArtifactStore.open(tempDir(), { maxBytes: 0 }), 'validation_failed');
  });
});
