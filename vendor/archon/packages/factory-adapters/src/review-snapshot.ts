import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { FactoryError } from '@archon/factory-contracts';
import { execFileAsync } from '@archon/git';
import { execFileBytes } from '@archon/git/exec';

const LISTING_BUFFER = 256 * 1024 * 1024;

/**
 * A read-only copy of a repository at one exact commit, for an independent reviewer
 * (roles §6.1: "read-only for code"). It is written from the commit's blobs byte for byte
 * (no checkout filters, no line-ending conversion), every file and folder is made
 * read-only, and the object it returns has no way to write. Reads are confined to the
 * commit's tracked files: an absolute path, a `..` step, a symbolic link or a path that
 * resolves outside the snapshot is refused. `verify` compares what is on disk with the
 * commit, so a write that got through anyway is caught before the review counts.
 */
export interface ReviewSnapshot {
  readonly headSha: string;
  readonly baseSha: string | undefined;
  /** The snapshot's folder; for display, never handed to a writer. */
  readonly path: string;
  /** The commit's tracked paths, sorted; symbolic links included. */
  list(): string[];
  /** A tracked file's bytes, checked against the commit. */
  read(path: string): Buffer;
  /** `git diff base..head`, when the snapshot has a base. */
  diff(): Promise<string>;
  /** What on disk differs from the commit; all empty when intact. */
  verify(): SnapshotDrift;
  /** Remove the snapshot. */
  dispose(): void;
}

export interface SnapshotDrift {
  intact: boolean;
  modified: string[];
  added: string[];
  missing: string[];
}

interface Entry {
  mode: string;
  oid: string;
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Git's object id of a blob with these bytes. */
function blobId(format: 'sha1' | 'sha256', content: Buffer): string {
  return createHash(format).update(`blob ${content.length}\0`).update(content).digest('hex');
}

/** Refuse a path that is not a plain relative path inside the snapshot. */
function relativePath(path: string): string {
  if (typeof path !== 'string' || path === '' || path.includes('\0'))
    throw new FactoryError('validation_failed', 'a snapshot path is a non-empty relative path');
  const parts = path.replace(/\\/g, '/').split('/');
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path) || parts.some(p => p === '..'))
    throw new FactoryError('policy_denied', `${path} is outside the review snapshot`);
  return parts.filter(p => p !== '' && p !== '.').join('/');
}

function setTreeWritable(root: string, writable: boolean): void {
  const walk = (dir: string) => {
    if (writable) chmodSync(dir, 0o755);
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const stat = lstatSync(full);
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) chmodSync(full, writable ? 0o644 : stat.mode & 0o111 ? 0o555 : 0o444);
    }
    if (!writable) chmodSync(dir, 0o555);
  };
  walk(root);
}

export async function reviewSnapshot(input: {
  repoPath: string;
  /** Where snapshots are written; outside the repository's checkout. */
  root: string;
  headSha: string;
  baseSha?: string;
}): Promise<ReviewSnapshot> {
  const repo = resolve(input.repoPath);
  for (const [name, sha] of [
    ['headSha', input.headSha],
    ['baseSha', input.baseSha],
  ] as const) {
    if (sha !== undefined && !SHA.test(sha))
      throw new FactoryError('validation_failed', `${name} must be a full commit SHA`);
  }
  // Listings and diffs of a real repository outgrow a process's 1 MB default output buffer.
  const git = (args: string[]) =>
    execFileAsync('git', ['-C', repo, ...args], { maxBuffer: LISTING_BUFFER });
  for (const sha of [input.headSha, input.baseSha]) {
    if (sha === undefined) continue;
    const found = await git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]).catch(
      () => undefined
    );
    if (found?.stdout.trim() !== sha)
      throw new FactoryError('not_found', `${sha} is not a commit of the repository`);
  }
  const format = (await git(['rev-parse', '--show-object-format'])).stdout.trim() as
    | 'sha1'
    | 'sha256';

  const entries = new Map<string, Entry>();
  const listing = (await git(['ls-tree', '-r', '-l', '-z', '--full-tree', input.headSha])).stdout;
  let blobBytes = 0;
  for (const record of listing.split('\0')) {
    if (record === '') continue;
    const tab = record.indexOf('\t');
    const [mode, type, oid, size] = record.slice(0, tab).split(/ +/);
    // Submodules are commits of other repositories: nothing of theirs is in this one.
    if (type !== 'blob' || mode === undefined || oid === undefined) continue;
    entries.set(record.slice(tab + 1), { mode, oid });
    blobBytes += Number(size) || 0;
  }

  const dir = join(resolve(input.root), 'snapshots', `${input.headSha}-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  const real = realpathSync(dir);
  const contents = (
    await execFileBytes('git', ['-C', repo, 'cat-file', '--batch'], {
      input: `${[...entries.values()].map(e => e.oid).join('\n')}\n`,
      // Every blob plus its `<oid> blob <size>` header line.
      maxBuffer: blobBytes + entries.size * 128 + 1024 * 1024,
    })
  ).stdout;
  let at = 0;
  const blobs = new Map<string, Buffer>();
  while (at < contents.length) {
    const eol = contents.indexOf(10, at);
    const [oid, , size] = contents.subarray(at, eol).toString('utf8').split(' ');
    const length = Number(size);
    blobs.set(oid as string, contents.subarray(eol + 1, eol + 1 + length));
    at = eol + 1 + length + 1;
  }
  for (const [path, entry] of entries) {
    // Symbolic links are listed, not written: a link could point anywhere.
    if (entry.mode === '120000') continue;
    const target = join(dir, ...path.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, blobs.get(entry.oid) as Buffer);
    if (entry.mode === '100755') chmodSync(target, 0o755);
  }
  setTreeWritable(dir, false);

  const files = [...entries.keys()].sort();
  return {
    headSha: input.headSha,
    baseSha: input.baseSha,
    path: dir,
    list: () => [...files],
    read(path) {
      const rel = relativePath(path);
      const entry = entries.get(rel);
      if (!entry) throw new FactoryError('not_found', `${rel} is not a file of ${input.headSha}`);
      if (entry.mode === '120000')
        throw new FactoryError('policy_denied', `${rel} is a symbolic link; it is not followed`);
      const full = join(dir, ...rel.split('/'));
      const resolved = realpathSync(full);
      if (!resolved.startsWith(real + sep))
        throw new FactoryError('policy_denied', `${rel} resolves outside the review snapshot`);
      const content = readFileSync(resolved);
      if (blobId(format, content) !== entry.oid)
        throw new FactoryError('gate_failed', `${rel} no longer matches ${input.headSha}`);
      return content;
    },
    async diff() {
      if (input.baseSha === undefined)
        throw new FactoryError('validation_failed', 'this snapshot has no base to diff against');
      return (await git(['diff', '--no-ext-diff', '--no-textconv', input.baseSha, input.headSha]))
        .stdout;
    },
    verify() {
      const seen = new Set<string>();
      const drift: SnapshotDrift = { intact: true, modified: [], added: [], missing: [] };
      const walk = (folder: string, prefix: string) => {
        for (const name of readdirSync(folder).sort()) {
          const full = join(folder, name);
          const rel = prefix === '' ? name : `${prefix}/${name}`;
          const stat = lstatSync(full);
          if (stat.isDirectory()) {
            walk(full, rel);
            continue;
          }
          seen.add(rel);
          const entry = entries.get(rel);
          if (!entry || entry.mode === '120000' || !stat.isFile()) drift.added.push(rel);
          else if (blobId(format, readFileSync(full)) !== entry.oid) drift.modified.push(rel);
        }
      };
      walk(dir, '');
      for (const [path, entry] of entries) {
        if (entry.mode !== '120000' && !seen.has(path)) drift.missing.push(path);
      }
      drift.intact = drift.modified.length + drift.added.length + drift.missing.length === 0;
      return drift;
    },
    dispose() {
      setTreeWritable(dir, true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
