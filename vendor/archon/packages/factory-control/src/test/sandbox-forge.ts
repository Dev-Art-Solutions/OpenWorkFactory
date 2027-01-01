import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ForgeClient } from '@archon/factory-adapters';

type ForgeRequest = Parameters<ForgeClient['dispatch']>[0];
/** A forge account, as the upstream contract's `SourceActor`. */
export interface SourceActor {
  host: string;
  id: string;
  login: string | null;
  type?: 'user' | 'bot' | 'organization' | null;
}

/**
 * A sandbox forge over a real, temporary Git repository, for the P08 gate.
 *
 * `origin.git` is a bare repository whose `main` is protected by a `pre-receive` hook: a
 * push to `main` is refused unless it comes from this forge's own merge. A developer clone
 * (`work`) pushes task branches. Pull requests, reviews, comments and CI live in memory and
 * answer in the upstream forge contract's shapes; heads, bases, mergeability and merges are
 * the repository's own (`rev-parse`, `rev-list`, `merge-tree`, a squash merge pushed to
 * `main`). Nothing leaves the machine.
 */

const IDENTITY = ['-c', 'user.name=owf-sandbox', '-c', 'user.email=owf-sandbox@example.invalid'];
const MERGE_FLAG = 'OWF_SANDBOX_FORGE_MERGE';
const HOST = { host: 'github.com', path: 'acme/web' };

type Stand = 'pending' | 'green' | 'red';

export interface SandboxPr {
  number: number;
  head: string;
  base: string;
  title: string;
  body: string;
  is_draft: boolean;
  state: 'open' | 'closed' | 'merged';
  mergeCommit?: string;
  author: SourceActor;
}

export function sandboxForge(root: string, factoryAccount: SourceActor) {
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  const run = (cwd: string, args: string[], env: Record<string, string> = {}) =>
    execFileSync('git', ['-C', cwd, ...IDENTITY, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
    }).trim();
  const tryRun = (cwd: string, args: string[]) =>
    spawnSync('git', ['-C', cwd, ...IDENTITY, ...args], { encoding: 'utf8' });

  mkdirSync(origin);
  run(origin, ['init', '-q', '--bare', '-b', 'main']);
  mkdirSync(work);
  run(work, ['init', '-q', '-b', 'main']);
  writeFileSync(join(work, 'checkout.js'), "export const label = 'Pay';\n");
  run(work, ['add', '.']);
  run(work, ['commit', '-q', '-m', 'base']);
  run(work, ['remote', 'add', 'origin', origin]);
  run(work, ['push', '-q', 'origin', 'main']);
  // From here on, main changes only through a merge of this forge.
  writeFileSync(
    join(origin, 'hooks', 'pre-receive'),
    [
      '#!/bin/sh',
      'while read old new ref; do',
      `  if [ "$ref" = "refs/heads/main" ] && [ "$${MERGE_FLAG}" != "1" ]; then`,
      '    echo "main is protected: changes land through a pull request merge" >&2',
      '    exit 1',
      '  fi',
      'done',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );

  const rev = (ref: string) => run(origin, ['rev-parse', ref]);
  const prs: SandboxPr[] = [];
  const reviews = new Map<number, Record<string, unknown>[]>();
  const comments = new Map<
    number,
    { id: string; author: SourceActor; url: string; body: string }[]
  >();
  const ci = new Map<string, Stand>();
  const calls: { op: string; credential: string; request: ForgeRequest }[] = [];
  const modes = new Map<string, 'lose-after'>();
  const url = (n: number) => `https://github.com/acme/web/pull/${n}`;
  const headOf = (pr: SandboxPr) => rev(`refs/heads/${pr.head}`);
  const record = (pr: SandboxPr) => ({
    schemaVersion: 1,
    repo: HOST,
    number: pr.number,
    url: url(pr.number),
    head: pr.head,
    base: pr.base,
    is_draft: pr.is_draft,
    state: pr.state,
    head_repo: HOST,
    head_revision: headOf(pr),
    base_revision: rev(`refs/heads/${pr.base}`),
    maintainer_can_modify: false,
  });
  const ok = (operationId: string, op: string, value: unknown) => ({
    operationId,
    ok: true,
    result: { op, value },
  });
  const applied = (pr: SandboxPr, extra: Record<string, unknown> = {}) => ({
    target: { repo: HOST, number: pr.number },
    outcome: 'applied',
    changed: true,
    pr: record(pr),
    ...extra,
  });
  const refuse = (operationId: string, op: string, message: string) => ({
    operationId,
    ok: false,
    error: { kind: 'conflict', message },
    mutation: { outcome: 'refused', op, target: HOST },
  });
  const unit = (name: string, stand: Stand) => ({
    unit: { kind: 'check', id: name, name },
    nativeState: stand === 'pending' ? 'in_progress' : 'completed',
    phase: stand === 'pending' ? 'running' : 'completed',
    nativeResult: stand === 'pending' ? null : stand === 'red' ? 'failure' : 'success',
    result: stand === 'pending' ? null : stand === 'red' ? 'failure' : 'success',
    state: stand,
  });
  const summary = (stand: Stand) => ({
    state: stand,
    counts: {
      total: 1,
      green: stand === 'green' ? 1 : 0,
      red: stand === 'red' ? 1 : 0,
      pending: stand === 'pending' ? 1 : 0,
      gated: 0,
      unknown: 0,
    },
  });

  function answer(request: ForgeRequest): unknown {
    const id = request.operationId;
    const byNumber = (n: number) => {
      const pr = prs.find(p => p.number === n);
      if (!pr) throw new Error(`no pull request #${n}`);
      return pr;
    };
    switch (request.op) {
      case 'pr.view': {
        const sel = request.selector;
        const pr =
          sel.kind === 'number'
            ? prs.find(p => p.number === sel.ref.number)
            : prs.find(p => p.head === sel.head && p.base === sel.base && p.state === 'open');
        return ok(
          id,
          'pr.view',
          pr
            ? {
                pr: record(pr),
                title: pr.title,
                body: pr.body,
                author: pr.author,
                merge_commit: pr.state === 'merged' ? (pr.mergeCommit ?? null) : null,
              }
            : null
        );
      }
      case 'pr.create': {
        if (
          tryRun(origin, ['rev-parse', '--verify', `refs/heads/${request.head}`]).stdout.trim() !==
          request.headRevision
        )
          return refuse(id, 'pr.create', 'the head branch is not at the given revision');
        const pr: SandboxPr = {
          number: prs.length + 1,
          head: request.head,
          base: request.base,
          title: request.title,
          body: request.body,
          is_draft: request.draft,
          state: 'open',
          author: factoryAccount,
        };
        prs.push(pr);
        return ok(id, 'pr.create', applied(pr));
      }
      case 'pr.edit': {
        const pr = byNumber(request.ref.number);
        if (request.title !== undefined) pr.title = request.title;
        if (request.body !== undefined) pr.body = request.body;
        return ok(
          id,
          'pr.edit',
          applied(pr, { titleDigest: sha256(pr.title), bodyDigest: sha256(pr.body) })
        );
      }
      case 'pr.ready':
      case 'pr.draft': {
        const pr = byNumber(request.ref.number);
        pr.is_draft = request.op === 'pr.draft';
        return ok(id, request.op, applied(pr));
      }
      case 'pr.reviews':
        return ok(id, 'pr.reviews', {
          ref: request.ref,
          items: reviews.get(request.ref.number) ?? [],
        });
      case 'workitem.comments':
      case 'workitem.comment.upsert': {
        const ref = request.subject.ref;
        const workitem = { ref, kind: 'pr', url: url(ref.number), state: 'open' };
        const list = comments.get(ref.number) ?? [];
        comments.set(ref.number, list);
        if (request.op === 'workitem.comments')
          return ok(id, request.op, { workitem, comments: [...list] });
        let c = list.find(x => x.body.split('\n')[0] === request.marker);
        if (c) c.body = request.body;
        else {
          c = {
            id: `a${list.length + 1}`,
            author: factoryAccount,
            url: `${url(ref.number)}#a${list.length + 1}`,
            body: request.body,
          };
          list.push(c);
        }
        return ok(id, request.op, {
          target: ref,
          outcome: 'applied',
          changed: true,
          workitem,
          comment: { ref, id: c.id, url: c.url, bodyDigest: sha256(c.body) },
        });
      }
      case 'checks.state': {
        const pr = byNumber(request.ref.number);
        const revision = request.revision ?? headOf(pr);
        const stand = ci.get(revision) ?? 'pending';
        return ok(id, 'checks.state', {
          units: [unit('build', stand)],
          summary: summary(stand),
          ref: request.ref,
          revision,
          required: { units: [unit('build', stand)], summary: summary(stand) },
          runsPending: false,
        });
      }
      case 'pr.merge-state': {
        const pr = byNumber(request.ref.number);
        const head = headOf(pr);
        const base = rev(`refs/heads/${pr.base}`);
        const clean = tryRun(origin, ['merge-tree', '--write-tree', base, head]).status === 0;
        return ok(id, 'pr.merge-state', {
          ref: request.ref,
          head_revision: head,
          base_branch: pr.base,
          base_revision: base,
          behind: Number(run(origin, ['rev-list', '--count', `${head}..${base}`])),
          mergeable: clean ? 'clean' : 'conflict',
          merge_commit: pr.state === 'merged' ? (pr.mergeCommit ?? null) : null,
        });
      }
      case 'pr.merge': {
        const pr = byNumber(request.ref.number);
        const head = headOf(pr);
        const base = rev(`refs/heads/${pr.base}`);
        if (pr.state !== 'open' || request.conditions.head !== head)
          return refuse(id, 'pr.merge', 'the head is not the one the merge names');
        if (request.conditions.base !== undefined && request.conditions.base !== base)
          return refuse(id, 'pr.merge', 'the base moved');
        // The forge's own squash merge, the only push main accepts.
        const scratch = join(root, `merge-${pr.number}-${prs.length}-${Date.now()}`);
        execFileSync('git', ['clone', '-q', origin, scratch]);
        run(scratch, ['checkout', '-q', pr.base]);
        run(scratch, ['merge', '-q', '--squash', `origin/${pr.head}`]);
        run(scratch, ['commit', '-q', '-m', `${pr.title} (#${pr.number})`]);
        run(scratch, ['push', '-q', 'origin', pr.base], { [MERGE_FLAG]: '1' });
        const landed = rev(`refs/heads/${pr.base}`);
        pr.state = 'merged';
        pr.mergeCommit = landed;
        return ok(id, 'pr.merge', {
          ...applied(pr),
          method: request.method,
          conditions: request.conditions,
          enforcedConditions: ['head', 'base'],
          landed: { commit: landed, tree: null, parents: [base] },
        });
      }
      default:
        throw new Error(`the sandbox forge does not do ${request.op}`);
    }
  }

  return {
    origin,
    work,
    prs,
    ci,
    calls,
    modes,
    rev,
    /** Commit `files` on `branch` (from main when new) in the developer clone and push it. */
    commit(branch: string, files: Record<string, string>, message: string): string {
      const exists = tryRun(work, ['rev-parse', '--verify', `refs/heads/${branch}`]).status === 0;
      run(work, ['fetch', '-q', 'origin']);
      run(
        work,
        exists ? ['checkout', '-q', branch] : ['checkout', '-q', '-b', branch, 'origin/main']
      );
      for (const [path, text] of Object.entries(files)) writeFileSync(join(work, path), text);
      run(work, ['add', '.']);
      run(work, ['commit', '-q', '-m', message]);
      run(work, ['push', '-q', 'origin', branch]);
      return run(work, ['rev-parse', 'HEAD']);
    },
    /** A direct push to main from the developer clone: what the hook exists to refuse. */
    pushMain(): { status: number | null; stderr: string } {
      // From the current main, so the push is a fast-forward and only the hook can refuse it.
      run(work, ['fetch', '-q', 'origin']);
      run(work, ['checkout', '-q', '-B', 'bypass', 'origin/main']);
      writeFileSync(join(work, 'bypass.txt'), 'straight to main\n');
      run(work, ['add', '.']);
      run(work, ['commit', '-q', '-m', 'bypass']);
      const pushed = tryRun(work, ['push', 'origin', 'HEAD:main']);
      return { status: pushed.status, stderr: pushed.stderr };
    },
    /** The content of `path` on origin's main. */
    mainFile(path: string): string {
      return run(origin, ['show', `main:${path}`]);
    },
    review(number: number, item: Record<string, unknown>) {
      const list = reviews.get(number) ?? [];
      list.push({ createdAt: '2026-12-31T12:00:00Z', url: `${url(number)}#${item.id}`, ...item });
      reviews.set(number, list);
    },
    async dispatch(request: ForgeRequest, grant: { credential: string }): Promise<unknown> {
      calls.push({ op: request.op, credential: grant.credential, request });
      const response = answer(request);
      if (modes.get(request.op) === 'lose-after') {
        modes.delete(request.op);
        return {
          operationId: request.operationId,
          ok: false,
          error: { kind: 'timeout', message: 'the answer was lost' },
          mutation: { outcome: 'outcome_unknown', op: request.op, target: HOST },
        };
      }
      return response;
    },
  };
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
