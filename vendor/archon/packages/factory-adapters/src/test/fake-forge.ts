import { createHash } from 'node:crypto';
import { FactoryError } from '@archon/factory-contracts';
import type { ForgePrRecord, ForgeRequest, SourceActor } from '@archon/forge';
import type { FinalEvidenceRequirer } from '../pr-delivery';

/** Shared by the pull request tests: a forge in memory and a final evidence gate. */

export const H1 = '1'.repeat(40);
export const H2 = '2'.repeat(40);
export const BASE_SHA = 'b'.repeat(40);
export const REPO = { host: 'github.com', path: 'acme/web' };
export const ENV = {
  OWF_GH_READ: 'read-token',
  OWF_GH_PUSH: 'push-token',
  OWF_GH_COMMENT: 'comment-token',
  OWF_GH_MERGE: 'merge-token',
};
export const POLICY = {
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
      roles: {
        developer: ['read', 'push'],
        pr_reviewer: ['read', 'comment'],
        discussion: ['read', 'comment'],
      },
    },
  ],
};
export const developer = { roleId: 'developer', runId: 'run-dev' };
export const discussion = { roleId: 'discussion', runId: 'run-discussion' };

/** Forge accounts: an approver, a reviewer, a stranger, a bot and the factory itself. */
const user = (id: string, login: string, type: SourceActor['type'] = 'user'): SourceActor => ({
  host: 'github.com',
  id,
  login,
  type,
});
export const OWNER = user('1001', 'owner');
export const MATE = user('1002', 'mate');
export const STRANGER = user('1003', 'stranger');
export const BOT = user('2000', 'ci-bot', 'bot');
export const FACTORY = user('9000', 'owf-factory');

export interface FakeReview {
  kind: 'review' | 'review_comment';
  id: string;
  author: SourceActor | null;
  commit: string | null;
  state: string | null;
  createdAt: string | null;
  url: string;
  body: string;
}
export interface FakeComment {
  id: string;
  author: SourceActor | null;
  url: string;
  body: string;
}

export type Mode =
  | 'lose-after'
  | 'unknown'
  | 'lose-before'
  | 'malformed'
  | 'other-op'
  | 'throw'
  | 'refuse'
  | 'wrong-op-id';

/** A forge in memory: pull requests, branch heads, and one-shot misbehaviour per operation. */
export function fakeForge() {
  const prs: (ForgePrRecord & { title: string; body: string })[] = [];
  const branches = new Map<string, string>();
  const calls: { op: string; credential: string }[] = [];
  const modes = new Map<string, Mode>();
  /** Per pull request number: its reviews, its conversation comments and its author. */
  const reviews = new Map<number, FakeReview[]>();
  const comments = new Map<number, FakeComment[]>();
  const authors = new Map<number, SourceActor>();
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
    reviews,
    comments,
    authors,
    review(number: number, item: Omit<FakeReview, 'url' | 'createdAt'> & { createdAt?: string }) {
      const list = reviews.get(number) ?? [];
      list.push({
        createdAt: '2026-12-31T12:00:00Z',
        url: `https://github.com/acme/web/pull/${number}#${item.id}`,
        ...item,
      });
      reviews.set(number, list);
    },
    comment(number: number, id: string, author: SourceActor | null, body: string) {
      const list = comments.get(number) ?? [];
      list.push({ id, author, body, url: `https://github.com/acme/web/pull/${number}#c${id}` });
      comments.set(number, list);
    },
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
            value: pr
              ? {
                  pr: record(pr),
                  title: pr.title,
                  body: pr.body,
                  author: authors.get(pr.number) ?? FACTORY,
                }
              : null,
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
      } else if (request.op === 'pr.reviews') {
        answer = {
          operationId: id,
          ok: true,
          result: {
            op: 'pr.reviews',
            value: { ref: request.ref, items: reviews.get(request.ref.number) ?? [] },
          },
        };
      } else if (request.op === 'workitem.comments' || request.op === 'workitem.comment.upsert') {
        const ref = request.subject.ref;
        const workitem = {
          ref,
          kind: 'pr',
          url: `https://github.com/acme/web/pull/${ref.number}`,
          state: 'open',
        };
        const list = comments.get(ref.number) ?? [];
        if (request.op === 'workitem.comments')
          answer = {
            operationId: id,
            ok: true,
            result: { op: request.op, value: { workitem, comments: [...list] } },
          };
        else {
          let comment = list.find(c => c.body.split('\n')[0] === request.marker);
          if (comment) comment.body = request.body;
          else {
            comment = {
              id: `a${list.length + 1}`,
              author: FACTORY,
              body: request.body,
              url: `https://github.com/acme/web/pull/${ref.number}#ca${list.length + 1}`,
            };
            list.push(comment);
            comments.set(ref.number, list);
          }
          answer = {
            operationId: id,
            ok: true,
            result: {
              op: request.op,
              value: {
                target: ref,
                outcome: 'applied',
                changed: true,
                workitem,
                comment: {
                  ref,
                  id: comment.id,
                  url: comment.url,
                  bodyDigest: createHash('sha256').update(comment.body).digest('hex'),
                },
              },
            },
          };
        }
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
export function fakeEvidence() {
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
