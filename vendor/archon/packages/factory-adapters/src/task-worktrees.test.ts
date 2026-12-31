import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newId } from '@archon/factory-contracts';
import { execFileAsync } from '@archon/git';
import { removeTempTree } from '@archon/paths/test-utils';
import { taskWorktrees } from './index';
import { failsWith } from './test/task-source-contract';

// Every test runs real git: several worktrees take longer than bun's 5 s default on Windows.
setDefaultTimeout(30_000);

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTempTree(root);
});

const IDENTITY = [
  '-c',
  'user.name=owf-test',
  '-c',
  'user.email=owf-test@example.invalid',
  '-c',
  'commit.gpgsign=false',
];
const git = async (cwd: string, ...args: string[]) =>
  (await execFileAsync('git', ['-C', cwd, ...IDENTITY, ...args])).stdout.trim();

async function commit(cwd: string, file: string, text: string): Promise<string> {
  writeFileSync(join(cwd, file), text);
  await git(cwd, 'add', file);
  await git(cwd, 'commit', '-q', '-m', `edit ${file}`);
  return git(cwd, 'rev-parse', 'HEAD');
}

/** A repository with two commits, and a clock that moves only when told. */
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-worktrees-'));
  roots.push(root);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  await git(repo, 'init', '-q', '-b', 'main');
  const base = await commit(repo, 'a.txt', 'one\n');
  const later = await commit(repo, 'a.txt', 'two\n');
  let now = Date.parse('2026-12-31T12:00:00.000Z');
  const clock = () => new Date(now);
  const advance = (ms: number) => {
    now += ms;
  };
  const make = (owner: string) =>
    taskWorktrees({ repoPath: repo, root: join(root, 'factory'), owner, clock, leaseMs: 60_000 });
  return { root, repo, base, later, clock, advance, make };
}

const branchTip = (repo: string, branch: string) =>
  git(repo, 'rev-parse', '--verify', `refs/heads/${branch}`).catch(() => undefined);

describe('task worktrees', () => {
  test('two tasks get their own branch and locked worktree at the pinned base', async () => {
    const { repo, base, make } = await setup();
    const wt = make('worker-1');
    const [t1, t2, r1, r2] = [newId(), newId(), newId(), newId()];
    const a = await wt.open({ taskId: t1, runId: r1, baseSha: base });
    const b = await wt.open({ taskId: t2, runId: r2, baseSha: base });
    expect(a.branch).toBe(`owf/${t1}/${r1}`);
    expect(a.branch).not.toBe(b.branch);
    expect(a.path).not.toBe(b.path);
    for (const w of [a, b]) {
      expect(w.origin).toBe('new');
      expect(w.headSha).toBe(base);
      // Pinned base, not the repository's newer HEAD.
      expect(await git(w.path, 'rev-parse', 'HEAD')).toBe(base);
      expect(readFileSync(join(w.path, 'a.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('one\n');
    }
    const list = await git(repo, 'worktree', 'list', '--porcelain');
    expect(list).toContain(`locked owf:${t1}/${r1}`);
    expect(list).toContain(`locked owf:${t2}/${r2}`);
    // Work in one does not reach the other.
    const moved = await commit(a.path, 'b.txt', 'task one\n');
    expect(await git(b.path, 'rev-parse', 'HEAD')).toBe(base);
    expect(await branchTip(repo, a.branch)).toBe(moved);
    expect(existsSync(join(b.path, 'b.txt'))).toBe(false);
    expect(
      wt
        .locks()
        .map(l => l.taskId)
        .sort()
    ).toEqual([t1, t2].sort());
  });

  test('a second run of a task under a live lease is refused; its owner reopens the same run', async () => {
    const { base, make } = await setup();
    const [taskId, run1, run2] = [newId(), newId(), newId()];
    const first = await make('worker-1').open({ taskId, runId: run1, baseSha: base });
    await failsWith(make('worker-2').open({ taskId, runId: run2, baseSha: base }), 'conflict');
    await failsWith(make('worker-1').open({ taskId, runId: run2, baseSha: base }), 'conflict');
    await failsWith(make('worker-2').open({ taskId, runId: run1, baseSha: base }), 'conflict');
    const again = await make('worker-1').open({ taskId, runId: run1, baseSha: base });
    expect(again.path).toBe(first.path);
    expect(again.origin).toBe('worktree');
  });

  test('a base that is not a full commit SHA of the repository, or a bad id, is refused', async () => {
    const { base, make } = await setup();
    const wt = make('worker-1');
    await failsWith(
      wt.open({ taskId: newId(), runId: newId(), baseSha: base.slice(0, 12) }),
      'validation_failed'
    );
    await failsWith(
      wt.open({ taskId: newId(), runId: newId(), baseSha: 'f'.repeat(40) }),
      'not_found'
    );
    await failsWith(
      wt.open({ taskId: '../escape', runId: newId(), baseSha: base }),
      'validation_failed'
    );
    expect(wt.locks()).toEqual([]);
  });

  test('release removes a clean checkout and its unchanged branch, and frees the task', async () => {
    const { repo, base, make } = await setup();
    const wt = make('worker-1');
    const [taskId, runId] = [newId(), newId()];
    const w = await wt.open({ taskId, runId, baseSha: base });
    expect(await wt.release(w)).toEqual({ removed: true, branchDeleted: true });
    expect(existsSync(w.path)).toBe(false);
    expect(await branchTip(repo, w.branch)).toBeUndefined();
    expect(wt.locks()).toEqual([]);
    await failsWith(wt.release(w), 'lease_lost');
    // The task can run again.
    expect((await make('worker-2').open({ taskId, runId: newId(), baseSha: base })).origin).toBe(
      'new'
    );
  });

  test('release never destroys work: uncommitted changes refuse, commits keep the branch', async () => {
    const { repo, base, make } = await setup();
    const wt = make('worker-1');
    const w = await wt.open({ taskId: newId(), runId: newId(), baseSha: base });
    writeFileSync(join(w.path, 'a.txt'), 'unsaved\n');
    await failsWith(wt.release(w), 'conflict');
    expect(readFileSync(join(w.path, 'a.txt'), 'utf8')).toBe('unsaved\n');
    expect(await git(repo, 'worktree', 'list', '--porcelain')).toContain(
      `locked owf:${w.taskId}/${w.runId}`
    );
    await git(w.path, 'add', 'a.txt');
    await git(w.path, 'commit', '-q', '-m', 'work');
    const tip = await git(w.path, 'rev-parse', 'HEAD');
    expect(await wt.release(w)).toEqual({ removed: true, branchDeleted: false });
    expect(existsSync(w.path)).toBe(false);
    expect(await branchTip(repo, w.branch)).toBe(tip);
  });

  test('a lease that ran out is taken over by the next run; the live owner loses it', async () => {
    const { base, advance, make } = await setup();
    const [taskId, run1, run2] = [newId(), newId(), newId()];
    const crashed = make('worker-1');
    const old = await crashed.open({ taskId, runId: run1, baseSha: base });
    advance(30_000);
    const renewed = crashed.renew(old);
    advance(45_000); // still inside the renewed lease
    await failsWith(make('worker-2').open({ taskId, runId: run2, baseSha: base }), 'conflict');
    advance(60_000);
    const next = await make('worker-2').open({ taskId, runId: run2, baseSha: base });
    expect(next.tookOverFrom).toBe(run1);
    expect(next.origin).toBe('new');
    expect(() => crashed.renew(renewed)).toThrow('is not held');
    await failsWith(crashed.release(renewed), 'lease_lost');
  });

  test('an owner whose lease ran out can neither renew nor release, even if nobody took over', async () => {
    const { base, advance, make } = await setup();
    const wt = make('worker-1');
    const w = await wt.open({ taskId: newId(), runId: newId(), baseSha: base });
    advance(60_000);
    expect(() => wt.renew(w)).toThrow('is not held');
    await failsWith(wt.release(w), 'lease_lost');
    expect(existsSync(w.path)).toBe(true);
  });

  test('crash recovery cleans what a dead run left and keeps every piece of work', async () => {
    const { repo, base, advance, make } = await setup();
    const dead = make('worker-1');
    const empty = await dead.open({ taskId: newId(), runId: newId(), baseSha: base });
    const dirty = await dead.open({ taskId: newId(), runId: newId(), baseSha: base });
    const committed = await dead.open({ taskId: newId(), runId: newId(), baseSha: base });
    const alive = make('worker-2');
    const live = await alive.open({ taskId: newId(), runId: newId(), baseSha: base });
    writeFileSync(join(dirty.path, 'a.txt'), 'unsaved\n');
    const tip = await commit(committed.path, 'c.txt', 'work\n');
    advance(50_000);
    alive.renew(live);
    advance(11_000); // worker-1's leases have run out; worker-2's renewed one has not

    const report = await make('worker-3').recover();
    const byTask = <T extends { taskId: string }>(list: T[]): T[] =>
      [...list].sort((x, y) => x.taskId.localeCompare(y.taskId));
    expect(byTask(report.removed)).toEqual(
      byTask([
        { taskId: empty.taskId, runId: empty.runId, path: empty.path, branchDeleted: true },
        {
          taskId: committed.taskId,
          runId: committed.runId,
          path: committed.path,
          branchDeleted: false,
        },
      ])
    );
    expect(byTask(report.kept)).toEqual(
      byTask([
        { taskId: dirty.taskId, runId: dirty.runId, path: dirty.path, reason: 'uncommitted' },
        {
          taskId: committed.taskId,
          runId: committed.runId,
          path: committed.path,
          reason: 'commits',
        },
      ])
    );
    expect(existsSync(empty.path)).toBe(false);
    expect(await branchTip(repo, empty.branch)).toBeUndefined();
    expect(await branchTip(repo, committed.branch)).toBe(tip);
    expect(readFileSync(join(dirty.path, 'a.txt'), 'utf8')).toBe('unsaved\n');
    expect(await git(repo, 'worktree', 'list', '--porcelain')).toContain(
      `locked owf:${dirty.taskId}/${dirty.runId}`
    );
    // The live run is untouched and its owner still holds it.
    expect(existsSync(live.path)).toBe(true);
    expect(
      make('worker-3')
        .locks()
        .map(l => l.taskId)
    ).toEqual([live.taskId]);
    // A second recovery finds nothing more to do.
    expect(await make('worker-3').recover()).toEqual({ removed: [], kept: [] });
  });

  test("a crashed run's surviving worktree is adopted when the same run reopens", async () => {
    const { repo, base, advance, make } = await setup();
    const [taskId, runId] = [newId(), newId()];
    const before = await make('worker-1').open({ taskId, runId, baseSha: base });
    const tip = await commit(before.path, 'b.txt', 'half done\n');
    advance(61_000);
    const after = await make('worker-2').open({ taskId, runId, baseSha: base });
    expect(after.origin).toBe('worktree');
    expect(after.path).toBe(before.path);
    expect(after.headSha).toBe(tip);
    expect(after.owner).toBe('worker-2');
    expect(await git(repo, 'worktree', 'list', '--porcelain')).toContain(
      `locked owf:${taskId}/${runId}`
    );
  });

  test('a surviving worktree another tool has locked is not adopted', async () => {
    const { repo, base, advance, make } = await setup();
    const [taskId, runId] = [newId(), newId()];
    const before = await make('worker-1').open({ taskId, runId, baseSha: base });
    advance(61_000);
    await git(repo, 'worktree', 'unlock', before.path);
    await git(repo, 'worktree', 'lock', '--reason', 'other-tool', before.path);
    await failsWith(make('worker-2').open({ taskId, runId, baseSha: base }), 'conflict');
    expect(await git(repo, 'worktree', 'list', '--porcelain')).toContain('locked other-tool');
    expect(make('worker-2').locks()).toEqual([]);
  });

  test('an existing run branch is recovered only when it starts at the base', async () => {
    const { repo, base, later, make } = await setup();
    const wt = make('worker-1');
    // The branch survived, its checkout did not: a new checkout continues it.
    const [t1, r1] = [newId(), newId()];
    await git(repo, 'branch', `owf/${t1}/${r1}`, later);
    const resumed = await wt.open({ taskId: t1, runId: r1, baseSha: base });
    expect(resumed.origin).toBe('branch');
    expect(resumed.headSha).toBe(later);
    // A branch of that name that does not descend from the base is someone else's: refused, untouched.
    const [t2, r2] = [newId(), newId()];
    await git(repo, 'branch', `owf/${t2}/${r2}`, base);
    await failsWith(wt.open({ taskId: t2, runId: r2, baseSha: later }), 'conflict');
    expect(await branchTip(repo, `owf/${t2}/${r2}`)).toBe(base);
    expect(wt.locks().map(l => l.taskId)).toEqual([t1]);
  });

  test('a directory already at the run path that is not its worktree is left alone', async () => {
    const { root, base, make } = await setup();
    const [taskId, runId] = [newId(), newId()];
    const stray = join(root, 'factory', 'worktrees', taskId, runId);
    mkdirSync(stray, { recursive: true });
    writeFileSync(join(stray, 'keep.txt'), 'mine\n');
    const wt = make('worker-1');
    await failsWith(wt.open({ taskId, runId, baseSha: base }), 'conflict');
    expect(readFileSync(join(stray, 'keep.txt'), 'utf8')).toBe('mine\n');
    expect(wt.locks()).toEqual([]);
  });
});
