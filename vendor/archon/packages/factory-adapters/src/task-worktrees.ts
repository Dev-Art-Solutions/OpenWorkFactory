import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { FactoryError, idSchema } from '@archon/factory-contracts';
import {
  execFileAsync,
  isSameWorktreePath,
  listWorktrees,
  localBranchExists,
  readWorktreeLock,
  removeWorktree,
  toBranchName,
  toRepoPath,
  toWorktreePath,
  worktreeRemovalBlocker,
} from '@archon/git';
import { runWorktreeCommand } from '@archon/git/worktree-command';

/**
 * One isolated checkout per task run (roles §6.2 step 3): its own branch
 * `owf/<task>/<run>` and worktree `<root>/worktrees/<task>/<run>`, made at a pinned base
 * commit and locked twice:
 *  - a task lock, `<root>/locks/<task>.json`, held by one owner for one run under a lease,
 *    so two runs of the same task never work at once;
 *  - Git's own worktree lock (`git worktree add --lock`, reason `owf:<task>/<run>`), so no
 *    `worktree prune` or other tool removes the checkout while the run may still use it.
 *
 * A lease that ran out means its owner crashed or stalled: `open` takes the task over, and
 * `recover` cleans what the dead run left. Cleanup never destroys work: a checkout with
 * uncommitted changes, or a branch with commits past its base, is kept and reported.
 */
export interface TaskWorktreeOptions {
  /** The repository the worktrees belong to. */
  repoPath: string;
  /** Where locks and worktrees live; outside the repository's own checkout. */
  root: string;
  /** Who holds the locks this instance takes, e.g. `<host>:<pid>:<uuid>`. */
  owner: string;
  clock?: () => Date;
  /** How long a lock holds without renewal. Default 30 minutes. */
  leaseMs?: number;
}

export interface TaskWorktree {
  taskId: string;
  runId: string;
  branch: string;
  path: string;
  baseSha: string;
  /** The checkout's HEAD when it was opened. */
  headSha: string;
  owner: string;
  leaseUntil: string;
  /**
   * How it came to be: `new` (made now at the base), `branch` (the run's branch survived a
   * crash and got a new checkout), `worktree` (the run's checkout survived and was adopted).
   */
  origin: 'new' | 'branch' | 'worktree';
  /** The run whose expired lock this open took over, if any. */
  tookOverFrom?: string;
}

interface LockRecord {
  taskId: string;
  runId: string;
  owner: string;
  leaseUntil: string;
  branch: string;
  path: string;
  baseSha: string;
}

export interface RecoveryReport {
  /** Checkouts removed: nothing in them or on their branch was lost. */
  removed: { taskId: string; runId: string; path: string; branchDeleted: boolean }[];
  /** Checkouts kept because they hold work; a human or a resumed run decides. */
  kept: { taskId: string; runId: string; path: string; reason: 'uncommitted' | 'commits' }[];
}

const SHA = /^[0-9a-f]{40}$/;
const LOCK_PREFIX = 'owf:';
const DEFAULT_LEASE_MS = 30 * 60 * 1000;

export function taskWorktrees(options: TaskWorktreeOptions) {
  const repo = toRepoPath(resolve(options.repoPath));
  const root = resolve(options.root);
  const locks = join(root, 'locks');
  const trees = join(root, 'worktrees');
  const clock = options.clock ?? (() => new Date());
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const owner = options.owner;
  if (owner.trim() === '') throw new FactoryError('validation_failed', 'owner is required');

  const git = (args: string[]) => execFileAsync('git', ['-C', repo, ...args]);
  const lockPath = (taskId: string) => join(locks, `${taskId}.json`);
  const leaseFrom = (now: Date) => new Date(now.getTime() + leaseMs).toISOString();
  const expired = (lock: LockRecord) => Date.parse(lock.leaseUntil) <= clock().getTime();

  function readLock(taskId: string): LockRecord | undefined {
    try {
      return JSON.parse(readFileSync(lockPath(taskId), 'utf8')) as LockRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  /** Create the lock file only if none exists: `wx` fails when another creator won. */
  function createLock(lock: LockRecord): boolean {
    mkdirSync(locks, { recursive: true });
    try {
      writeFileSync(lockPath(lock.taskId), JSON.stringify(lock), { flag: 'wx' });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  }

  /**
   * Move an expired lock aside. A rename succeeds for exactly one caller, so two owners
   * racing to take over the same stale lock cannot both win.
   */
  function retireLock(taskId: string): string | undefined {
    const retired = `${lockPath(taskId)}.retired-${randomUUID()}`;
    try {
      renameSync(lockPath(taskId), retired);
      return retired;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  function writeOwnLock(lock: LockRecord): void {
    const tmp = `${lockPath(lock.taskId)}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(lock));
    renameSync(tmp, lockPath(lock.taskId));
  }

  async function revParse(ref: string, cwd: string = repo): Promise<string> {
    const { stdout } = await execFileAsync('git', [
      '-C',
      cwd,
      'rev-parse',
      '--verify',
      `${ref}^{commit}`,
    ]);
    return stdout.trim();
  }

  async function isAncestor(ancestor: string, of: string): Promise<boolean> {
    try {
      await git(['merge-base', '--is-ancestor', ancestor, of]);
      return true;
    } catch {
      return false;
    }
  }

  async function dirty(path: string): Promise<boolean> {
    const { stdout } = await execFileAsync('git', ['-C', path, 'status', '--porcelain']);
    return stdout.trim() !== '';
  }

  /** Make or adopt the run's checkout; the task lock is already held. */
  async function checkout(
    lock: LockRecord
  ): Promise<{ origin: TaskWorktree['origin']; headSha: string }> {
    const branch = toBranchName(lock.branch);
    const reason = `${LOCK_PREFIX}${lock.taskId}/${lock.runId}`;
    const existing = (await listWorktrees(repo)).find(w => w.branch === branch);
    if (existing) {
      if (!isSameWorktreePath(existing.path, lock.path))
        throw new FactoryError(
          'conflict',
          `branch ${branch} is checked out at ${existing.path}, not at the run's worktree`
        );
      const held = await readWorktreeLock(toWorktreePath(lock.path));
      if (held && held.reason !== reason)
        throw new FactoryError(
          'conflict',
          `worktree ${lock.path} is locked by another owner (${held.reason})`
        );
      if (!held) await runWorktreeCommand(repo, { run: 'lock', path: lock.path, reason });
      const headSha = await revParse('HEAD', lock.path);
      if (!(await isAncestor(lock.baseSha, headSha)))
        throw new FactoryError(
          'conflict',
          `worktree ${lock.path} does not start at base ${lock.baseSha}`
        );
      return { origin: 'worktree', headSha };
    }
    if (existsSync(lock.path))
      throw new FactoryError(
        'conflict',
        `${lock.path} exists but is not the run's worktree; it is left as it is`
      );
    let origin: TaskWorktree['origin'] = 'new';
    if (await localBranchExists(repo, branch)) {
      const tip = await revParse(`refs/heads/${branch}`);
      if (!(await isAncestor(lock.baseSha, tip)))
        throw new FactoryError(
          'conflict',
          `branch ${branch} exists and does not start at base ${lock.baseSha}; it is left as it is`
        );
      origin = 'branch';
    } else {
      await git(['branch', '--no-track', branch, lock.baseSha]);
    }
    mkdirSync(join(trees, lock.taskId), { recursive: true });
    await runWorktreeCommand(repo, {
      run: 'add',
      path: lock.path,
      checkout: branch,
      lockReason: reason,
    });
    const headSha = await revParse('HEAD', lock.path);
    // Gate G1: a new checkout is exactly the base, with nothing modified.
    if (origin === 'new' && (headSha !== lock.baseSha || (await dirty(lock.path))))
      throw new FactoryError(
        'gate_failed',
        `new worktree ${lock.path} is not a clean checkout of ${lock.baseSha}`
      );
    return { origin, headSha };
  }

  /** Remove a run's checkout and its unchanged branch; keep and report anything with work. */
  async function clean(
    lock: LockRecord
  ): Promise<{ removed: boolean; branchDeleted: boolean; kept?: 'uncommitted' | 'commits' }> {
    const path = toWorktreePath(lock.path);
    const reason = `${LOCK_PREFIX}${lock.taskId}/${lock.runId}`;
    const registered = (await listWorktrees(repo)).some(w => isSameWorktreePath(w.path, path));
    if (registered) {
      const held = await readWorktreeLock(path);
      if (held && held.reason !== reason)
        throw new FactoryError(
          'conflict',
          `worktree ${path} is locked by another owner (${held.reason})`
        );
      if (await dirty(path)) return { removed: false, branchDeleted: false, kept: 'uncommitted' };
      if (held) await runWorktreeCommand(repo, { run: 'unlock', path });
      const blocker = await worktreeRemovalBlocker(repo, path);
      if (blocker) {
        await runWorktreeCommand(repo, { run: 'lock', path, reason });
        throw new FactoryError(
          'conflict',
          `worktree ${path} cannot be removed: ${blocker.message}`
        );
      }
      await removeWorktree(repo, path);
    }
    const branch = toBranchName(lock.branch);
    if (!(await localBranchExists(repo, branch)))
      return { removed: registered, branchDeleted: false };
    const tip = await revParse(`refs/heads/${branch}`);
    if (tip !== lock.baseSha) return { removed: registered, branchDeleted: false, kept: 'commits' };
    // The branch is exactly its base: deleting it loses nothing.
    await runWorktreeCommand(repo, { run: 'force-delete-branch', branch });
    return { removed: registered, branchDeleted: true };
  }

  function holding(wt: Pick<TaskWorktree, 'taskId' | 'runId'>): LockRecord {
    const lock = readLock(wt.taskId);
    if (!lock || lock.owner !== owner || lock.runId !== wt.runId || expired(lock))
      throw new FactoryError(
        'lease_lost',
        `the lock on task ${wt.taskId} for run ${wt.runId} is not held`
      );
    return lock;
  }

  return {
    /**
     * Open the run's checkout at `baseSha`, taking the task lock. Opening the same run again
     * by its owner returns its checkout; another run of a task under a live lease is a
     * `conflict`; an expired lease is taken over.
     */
    async open(input: { taskId: string; runId: string; baseSha: string }): Promise<TaskWorktree> {
      for (const field of ['taskId', 'runId'] as const) {
        if (!idSchema.safeParse(input[field]).success)
          throw new FactoryError('validation_failed', `${field} must be a UUID or ULID`);
      }
      if (!SHA.test(input.baseSha))
        throw new FactoryError(
          'validation_failed',
          'baseSha must be a full 40-character commit SHA'
        );
      try {
        if ((await revParse(input.baseSha)) !== input.baseSha) throw new Error('not that commit');
      } catch {
        throw new FactoryError(
          'not_found',
          `base ${input.baseSha} is not a commit of the repository`
        );
      }
      const now = clock();
      const lock: LockRecord = {
        taskId: input.taskId,
        runId: input.runId,
        owner,
        leaseUntil: leaseFrom(now),
        branch: `owf/${input.taskId}/${input.runId}`,
        path: join(trees, input.taskId, input.runId),
        baseSha: input.baseSha,
      };
      let tookOverFrom: string | undefined;
      let created = createLock(lock);
      if (!created) {
        const current = readLock(input.taskId);
        if (
          current &&
          current.owner === owner &&
          current.runId === input.runId &&
          !expired(current)
        ) {
          if (current.baseSha !== input.baseSha)
            throw new FactoryError(
              'conflict',
              `run ${input.runId} was opened at base ${current.baseSha}`
            );
          writeOwnLock(lock);
        } else if (current && !expired(current)) {
          throw new FactoryError(
            'conflict',
            `task ${input.taskId} is held by run ${current.runId} until ${current.leaseUntil}`
          );
        } else {
          if (current && current.runId === input.runId && current.baseSha !== input.baseSha)
            throw new FactoryError(
              'conflict',
              `run ${input.runId} was opened at base ${current.baseSha}`
            );
          const retired = retireLock(input.taskId);
          if (retired === undefined || !createLock(lock))
            throw new FactoryError(
              'conflict',
              `another owner took task ${input.taskId} over first`
            );
          rmSync(retired, { force: true });
          created = true;
          if (current && current.runId !== input.runId) tookOverFrom = current.runId;
        }
      }
      try {
        const { origin, headSha } = await checkout(lock);
        return { ...lock, headSha, origin, ...(tookOverFrom ? { tookOverFrom } : {}) };
      } catch (error) {
        if (created) rmSync(lockPath(input.taskId), { force: true });
        throw error;
      }
    },

    /** Extend the lease of a lock this owner holds. */
    renew(wt: TaskWorktree): TaskWorktree {
      const lock = holding(wt);
      const renewed = { ...lock, leaseUntil: leaseFrom(clock()) };
      writeOwnLock(renewed);
      return { ...wt, leaseUntil: renewed.leaseUntil };
    },

    /**
     * Remove the run's checkout and release the task. A checkout with uncommitted work is
     * refused (`conflict`) and kept locked; a branch with commits past the base is kept.
     */
    async release(wt: TaskWorktree): Promise<{ removed: boolean; branchDeleted: boolean }> {
      const lock = holding(wt);
      const result = await clean(lock);
      if (result.kept === 'uncommitted')
        throw new FactoryError(
          'conflict',
          `worktree ${lock.path} has uncommitted work; nothing was removed`
        );
      rmSync(lockPath(lock.taskId), { force: true });
      return { removed: result.removed, branchDeleted: result.branchDeleted };
    },

    /**
     * After a crash: every task lock whose lease ran out is retired, and the checkout of its
     * run cleaned. Work is never removed: checkouts with uncommitted changes and branches with
     * commits are kept and reported.
     */
    async recover(): Promise<RecoveryReport> {
      const report: RecoveryReport = { removed: [], kept: [] };
      if (!existsSync(locks)) return report;
      for (const file of readdirSync(locks)
        .filter(f => f.endsWith('.json'))
        .sort()) {
        const lock = readLock(file.slice(0, -'.json'.length));
        if (!lock || !expired(lock)) continue;
        const retired = retireLock(lock.taskId);
        if (retired === undefined) continue;
        const result = await clean(lock);
        rmSync(retired, { force: true });
        const entry = { taskId: lock.taskId, runId: lock.runId, path: lock.path };
        if (result.kept) report.kept.push({ ...entry, reason: result.kept });
        if (result.removed || result.branchDeleted)
          report.removed.push({ ...entry, branchDeleted: result.branchDeleted });
      }
      return report;
    },

    /** The task locks as they stand. */
    locks(): LockRecord[] {
      if (!existsSync(locks)) return [];
      return readdirSync(locks)
        .filter(f => f.endsWith('.json'))
        .sort()
        .flatMap(f => readLock(f.slice(0, -'.json'.length)) ?? []);
    },
  };
}
export type TaskWorktrees = ReturnType<typeof taskWorktrees>;
