import { createHash, randomUUID } from 'node:crypto';
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  unlink,
} from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { FactoryError } from '@archon/factory-contracts';

/**
 * Artifact bytes on local disk. A write streams into a temporary file beside its
 * target, hashing and counting as it goes, flushes it, and only then links it in
 * under its final name; a reader sees the whole file or none. An existing
 * artifact is never replaced. References are relative paths inside the store
 * root; a reference that would leave the root, or a path through a symbolic link,
 * is refused.
 */

export interface StoredArtifact {
  storageRef: string;
  sha256: string;
  size: number;
}

export interface PutOptions {
  /** Refuse the write unless the bytes hash to this (lowercase hex). */
  expectedSha256?: string;
}

const TEMP_PREFIX = '.owf-tmp-';
const SEGMENT = /^[A-Za-z0-9._-]+$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * Check a storage reference: `/`-separated segments of `[A-Za-z0-9._-]`, no
 * empty, `.` or `..` segment, no leading `.owf-tmp-`, no Windows device name.
 */
export function parseStorageRef(ref: string): string[] {
  const refuse = (why: string): never => {
    throw new FactoryError(
      'validation_failed',
      `unsafe storage reference ${JSON.stringify(ref)}: ${why}`,
      false,
      {
        storageRef: ref,
      }
    );
  };
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 1024) refuse('empty or too long');
  const segments = ref.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') refuse('empty, "." or ".." segment');
    if (!SEGMENT.test(segment))
      refuse('only letters, digits, ".", "_" and "-" are allowed in a segment');
    if (segment.startsWith(TEMP_PREFIX)) refuse('reserved name');
    if (WINDOWS_RESERVED.test(segment) || segment.endsWith('.')) refuse('reserved name');
  }
  return segments;
}

/** Windows may hold a just-closed file briefly (antivirus, indexer); retry those codes. */
async function retryBusy<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        process.platform !== 'win32' ||
        attempt >= 20 ||
        (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')
      )
        throw error;
      await new Promise(r => setTimeout(r, 25 * (attempt + 1)));
    }
  }
}

export class LocalArtifactStore {
  private constructor(
    readonly root: string,
    readonly maxBytes: number
  ) {}

  /** Open (creating) the store at `root`; `root` itself may not be reached through a symlink. */
  static async open(root: string, { maxBytes }: { maxBytes: number }): Promise<LocalArtifactStore> {
    if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
      throw new FactoryError('validation_failed', 'maxBytes must be a positive integer');
    }
    await mkdir(root, { recursive: true });
    const real = await realpath(root);
    const store = new LocalArtifactStore(real, maxBytes);
    await store.removeTemporaryFiles();
    return store;
  }

  /**
   * Resolve a reference to its path, refusing one whose existing directories
   * include a symbolic link (or junction) or that resolves outside the root.
   */
  private async pathFor(ref: string): Promise<string> {
    const segments = parseStorageRef(ref);
    let current = this.root;
    for (const segment of segments) {
      current = join(current, segment);
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw error;
      }
      if (info.isSymbolicLink()) {
        throw new FactoryError(
          'validation_failed',
          `storage reference ${ref} passes through a symbolic link`,
          false,
          {
            storageRef: ref,
          }
        );
      }
    }
    const target = resolve(this.root, ...segments);
    const rel = relative(this.root, target);
    if (rel.startsWith('..') || rel.includes(`..${sep}`) || resolve(this.root, rel) !== target) {
      throw new FactoryError('validation_failed', `storage reference ${ref} leaves the store`);
    }
    return target;
  }

  /** Make the target's directories, then check again that none of them is a link. */
  private async prepareDirectory(ref: string, target: string): Promise<void> {
    await mkdir(dirname(target), { recursive: true });
    const realDir = await realpath(dirname(target));
    const rel = relative(this.root, realDir);
    if (rel.startsWith('..') || (rel !== '' && resolve(this.root, rel) !== realDir)) {
      throw new FactoryError('validation_failed', `storage reference ${ref} leaves the store`);
    }
    await this.pathFor(ref);
  }

  /**
   * Store `data` under `ref`. Refuses with `validation_failed` when the reference
   * is unsafe, the data exceeds `maxBytes` or does not match `expectedSha256`, and
   * with `conflict` when `ref` already holds different bytes (same bytes: returns
   * the existing artifact). A failed write leaves no file behind.
   */
  async put(
    ref: string,
    data: Uint8Array | AsyncIterable<Uint8Array>,
    options: PutOptions = {}
  ): Promise<StoredArtifact> {
    const target = await this.pathFor(ref);
    await this.prepareDirectory(ref, target);
    const temp = join(dirname(target), `${TEMP_PREFIX}${randomUUID()}`);
    const hash = createHash('sha256');
    let size = 0;
    const handle = await open(temp, 'wx');
    try {
      try {
        const chunks = data instanceof Uint8Array ? [data] : data;
        for await (const chunk of chunks) {
          size += chunk.byteLength;
          if (size > this.maxBytes) {
            throw new FactoryError(
              'validation_failed',
              `artifact ${ref} exceeds ${this.maxBytes} bytes`,
              false,
              {
                maxBytes: this.maxBytes,
              }
            );
          }
          hash.update(chunk);
          await handle.write(chunk);
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
      const sha256 = hash.digest('hex');
      if (options.expectedSha256 !== undefined && options.expectedSha256 !== sha256) {
        throw new FactoryError(
          'validation_failed',
          `artifact ${ref} does not match its expected digest`,
          false,
          {
            expected: options.expectedSha256,
            actual: sha256,
          }
        );
      }
      try {
        // link() never replaces an existing name, so two writers cannot clobber each other.
        await retryBusy(() => link(temp, target));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const existing = await this.stat(ref);
        if (existing.sha256 === sha256) return existing;
        throw new FactoryError(
          'conflict',
          `storage reference ${ref} already holds a different artifact`,
          false,
          {
            storageRef: ref,
          }
        );
      }
      return { storageRef: ref, sha256, size };
    } finally {
      // Linked or not, the temporary name goes; the target (if linked) keeps the bytes.
      await retryBusy(() => rm(temp, { force: true }));
    }
  }

  /** Read an artifact whole, verifying its digest when `expectedSha256` is given. */
  async read(ref: string, expectedSha256?: string): Promise<Uint8Array> {
    const target = await this.pathFor(ref);
    let bytes: Uint8Array;
    try {
      bytes = await readFile(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new FactoryError('not_found', `no artifact at ${ref}`);
      }
      throw error;
    }
    if (expectedSha256 !== undefined) {
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (actual !== expectedSha256) {
        throw new FactoryError(
          'validation_failed',
          `artifact ${ref} does not match its recorded digest`,
          false,
          {
            expected: expectedSha256,
            actual,
          }
        );
      }
    }
    return bytes;
  }

  async stat(ref: string): Promise<StoredArtifact> {
    const bytes = await this.read(ref);
    return {
      storageRef: ref,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.byteLength,
    };
  }

  /** Remove an artifact; returns false when there was none. */
  async remove(ref: string): Promise<boolean> {
    const target = await this.pathFor(ref);
    try {
      await retryBusy(() => unlink(target));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  /** Delete temporary files a crashed write left (run at open). Returns how many. */
  async removeTemporaryFiles(): Promise<number> {
    let removed = 0;
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) await walk(path);
        else if (entry.name.startsWith(TEMP_PREFIX)) {
          await retryBusy(() => rm(path, { force: true }));
          removed++;
        }
      }
    };
    await walk(this.root);
    return removed;
  }

  /** Every stored reference, sorted (temporary files and links excluded). */
  async list(): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string, prefix: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || entry.name.startsWith(TEMP_PREFIX)) continue;
        const ref = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(join(dir, entry.name), ref);
        else out.push(ref);
      }
    };
    await walk(this.root, '');
    return out.sort();
  }
}
