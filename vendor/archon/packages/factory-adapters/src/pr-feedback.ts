import { createHash } from 'node:crypto';
import { FactoryError, type TaskStatus, newId } from '@archon/factory-contracts';
import { type FactoryDb, transitionTask } from '@archon/factory-store';
import type { ForgeRequest, SourceActor } from '@archon/forge';
import { z } from 'zod';
import type { ForgeActor, ForgeGrant, forgeAccess } from './forge-access';
import { type ForgeClient, forgeCall, lostForgeAnswer } from './forge-call';
import type { FinalEvidenceRequirer } from './pr-delivery';

/**
 * Pull request feedback: what humans said on a task's pull request, read from the forge,
 * classified once per item, and acted on.
 *
 * Classification, by the forge's authenticated account (its stable id, never its login):
 *  - `approval`: an `APPROVED` review by an approver of the review policy, on the exact
 *    head the pull request is at now. On an older head it is `stale_approval`. By anyone
 *    else, or by the pull request's own author, it is `unauthorized_approval`;
 *  - `change_request`: a `CHANGES_REQUESTED` review by an approver or a reviewer;
 *  - `question`: a comment or review body with a question in it, by an approver or a
 *    reviewer; `comment` otherwise. Words never approve: "LGTM, approved" is a comment;
 *  - `ignored`: no author, a bot, one of the factory's own accounts, or an empty body.
 *
 * `sync` then, in order:
 *  1. when the pull request's head is no longer the one delivered, invalidates every
 *     approval the task carries and sends a task in review back to `CHANGES_REQUIRED`,
 *     so the new commit is verified again, and stops;
 *  2. answers each open question with an answer from the answerer that cites the final
 *     evidence of this head (`gate:<id>` or `artifact:<manifest id>`), posted once per
 *     question under its own marker. No answer, or one that cites anything else, is never
 *     posted: the question waits for a human (`needs_human`);
 *  3. on any change request, invalidates the task's approvals and sends a task in review
 *     back to `CHANGES_REQUIRED`, returning what was asked, for the run that reworks it;
 *  4. otherwise, with an approval of this head and no question left unanswered, moves the
 *     task to `APPROVED`, bound to that head, the review policy version and the task's
 *     generation, and records the approval.
 * A lost forge answer is `retryable`: nothing read is lost, and the next sync carries on.
 */

const account = z.strictObject({ host: z.string().min(1), id: z.string().min(1) });
export const prReviewPolicySchema = z.strictObject({
  id: z.string().min(1),
  version: z.number().int().positive(),
  /** Who may approve: their approval of the exact head lets the task merge. */
  approvers: z.array(account).min(1),
  /** Who may also request changes and ask questions the factory answers. */
  reviewers: z.array(account).default([]),
  /** The factory's own forge accounts: what they write is never feedback. */
  factoryAccounts: z.array(account).default([]),
});
export type PrReviewPolicy = z.infer<typeof prReviewPolicySchema>;

type Evidence = Awaited<ReturnType<FinalEvidenceRequirer['require']>>;

/** Who answers questions within the task's scope (the discussion agent or the developer). */
export interface QuestionAnswerer {
  answer(input: {
    question: { id: string; body: string; url: string; author: string | null };
    evidence: {
      headSha: string;
      manifestArtifactId: string;
      manifestHash: string;
      gates: { gateId: string; status: string; executor: string }[];
      knownGaps: string[];
    };
  }): Promise<{ body: string; citations: string[] } | null>;
}

export type FeedbackClass =
  | 'approval'
  | 'stale_approval'
  | 'unauthorized_approval'
  | 'change_request'
  | 'question'
  | 'comment'
  | 'ignored';

export interface FeedbackItem {
  id: string;
  kind: 'review' | 'review_comment' | 'comment';
  classification: FeedbackClass;
  status: 'recorded' | 'applied' | 'answered' | 'needs_human' | 'stale' | 'noted';
  author: string | null;
  commit: string | null;
  body: string;
  url: string;
  answerUrl: string | null;
}

export interface FeedbackResult {
  outcome: 'approved' | 'changes_requested' | 'head_moved' | 'waiting';
  status: TaskStatus;
  headSha: string;
  /** Every item read so far, by when it was first read, then by id. */
  items: FeedbackItem[];
  /** On `changes_requested`: what was asked, for the run that reworks the task. */
  changes: { id: string; author: string | null; body: string; url: string }[];
  /** On `approved`: the approval the task now carries. */
  approval?: { reviewId: string; approver: string; headSha: string; policyVersion: string };
}

interface FeedbackRow {
  item_id: string;
  kind: FeedbackItem['kind'];
  author_login: string | null;
  commit_sha: string | null;
  classification: FeedbackClass;
  status: FeedbackItem['status'];
  body: string;
  url: string;
  policy_version: string;
  answer_url: string | null;
  author_host: string | null;
  author_id: string | null;
}

interface Observed {
  id: string;
  kind: FeedbackItem['kind'];
  author: SourceActor | null;
  commit: string | null;
  state: string | null;
  body: string;
  url: string;
}

type Access = ReturnType<typeof forgeAccess>;

const ANSWER_MARKER = (id: string) => `<!-- owf:answer:${id} -->`;
const isAnswer = (body: string) => body.startsWith('<!-- owf:answer:');

const fromRow = (r: FeedbackRow): FeedbackItem => ({
  id: r.item_id,
  kind: r.kind,
  classification: r.classification,
  status: r.status,
  author: r.author_login,
  commit: r.commit_sha,
  body: r.body,
  url: r.url,
  answerUrl: r.answer_url,
});

export function prFeedback(
  db: FactoryDb,
  workspaceId: string,
  options: {
    forge: ForgeClient;
    access: Access;
    evidence: FinalEvidenceRequirer;
    answerer: QuestionAnswerer;
    policy: unknown;
    clock?: () => Date;
  }
) {
  const policy = prReviewPolicySchema.parse(options.policy);
  const policyVersion = `${policy.id}@${policy.version}`;
  const now = () => (options.clock ?? (() => new Date()))().toISOString();
  const call = (request: ForgeRequest, grant: ForgeGrant) =>
    forgeCall(options.forge, request, grant);
  const has = (list: readonly { host: string; id: string }[], who: SourceActor) =>
    list.some(a => a.host.toLowerCase() === who.host.toLowerCase() && a.id === who.id);

  function classify(item: Observed, prAuthor: SourceActor | null, head: string): FeedbackClass {
    const who = item.author;
    if (!who || who.type === 'bot' || has(policy.factoryAccounts, who) || isAnswer(item.body))
      return 'ignored';
    const trusted = has(policy.approvers, who) || has(policy.reviewers, who);
    const state = item.kind === 'review' ? (item.state ?? '').toUpperCase() : '';
    if (state === 'APPROVED') {
      const self = prAuthor !== null && prAuthor.host === who.host && prAuthor.id === who.id;
      if (!has(policy.approvers, who) || self) return 'unauthorized_approval';
      return item.commit === head ? 'approval' : 'stale_approval';
    }
    if (state === 'CHANGES_REQUESTED' && trusted) return 'change_request';
    if (!item.body.trim()) return 'ignored';
    return trusted && item.body.includes('?') ? 'question' : 'comment';
  }

  return {
    policyVersion,

    async sync(input: {
      actor: ForgeActor;
      projectId: string;
      taskId: string;
      runId: string;
    }): Promise<FeedbackResult> {
      // The task and the pull request delivered for it, in this workspace and project.
      const tasks = await db.query<{ status: TaskStatus; version: number; generation: number }>(
        `SELECT status, version, generation FROM owf_tasks
          WHERE workspace_id = $1 AND project_id = $2 AND id = $3`,
        [workspaceId, input.projectId, input.taskId]
      );
      const task = tasks.rows[0];
      if (!task)
        throw new FactoryError('not_found', `task ${input.taskId} not found in this project`);
      const deliveries = await db.query<{
        repo: string;
        number: number | null;
        head_sha: string;
        status: string;
      }>(
        `SELECT repo, number, head_sha, status FROM owf_pr_deliveries
          WHERE workspace_id = $1 AND project_id = $2 AND task_id = $3`,
        [workspaceId, input.projectId, input.taskId]
      );
      const delivery = deliveries.rows[0];
      if (!delivery || delivery.status !== 'open' || !delivery.number)
        throw new FactoryError('not_found', `task ${input.taskId} has no open pull request`);
      const slash = delivery.repo.indexOf('/');
      const repo = { host: delivery.repo.slice(0, slash), path: delivery.repo.slice(slash + 1) };
      const ref = { repo, number: delivery.number };

      // Reading and answering are separate permissions, both checked before anything is read.
      const grant = (op: string) => options.access.authorize({ actor: input.actor, repo, op });
      const viewGrant = await grant('pr.view');
      const reviewsGrant = await grant('pr.reviews');
      const commentsGrant = await grant('workitem.comments');
      const answerGrant = await grant('workitem.comment.upsert');

      const opId = (op: string, extra = '') =>
        `owf-${op}-${createHash('sha256')
          .update(`${workspaceId}:${input.taskId}:${now()}:${op}:${extra}`)
          .digest('hex')
          .slice(0, 32)}`;

      const viewed = await call(
        { operationId: opId('view'), op: 'pr.view', selector: { kind: 'number', ref } },
        viewGrant
      );
      if (viewed === null || viewed.op !== 'pr.view') throw lostForgeAnswer('pr.view');
      if (!viewed.value)
        throw new FactoryError('conflict', `pull request #${ref.number} is gone from the forge`);
      const pr = viewed.value.pr;
      if (pr.state !== 'open')
        throw new FactoryError('conflict', `pull request #${pr.number} is ${pr.state}`);
      const head = pr.head_revision;
      if (!head) throw lostForgeAnswer('pr.view');

      /** Void every approval the task still carries. */
      const invalidate = (reason: string) =>
        db.query(
          `UPDATE owf_pr_approvals SET invalidated_at = $3, invalidated_reason = $4
            WHERE workspace_id = $1 AND task_id = $2 AND invalidated_at IS NULL`,
          [workspaceId, input.taskId, now(), reason]
        );
      const items = async () =>
        (
          await db.query<FeedbackRow>(
            `SELECT * FROM owf_pr_feedback WHERE workspace_id = $1 AND task_id = $2
              ORDER BY recorded_at, item_id`,
            [workspaceId, input.taskId]
          )
        ).rows;
      const setStatus = (itemId: string, status: FeedbackItem['status'], answerUrl?: string) =>
        db.query(
          `UPDATE owf_pr_feedback SET status = $4, answer_url = COALESCE($5, answer_url), updated_at = $6
            WHERE workspace_id = $1 AND task_id = $2 AND item_id = $3`,
          [workspaceId, input.taskId, itemId, status, answerUrl ?? null, now()]
        );
      let status = task.status;
      const reopen = async (reason: string) => {
        if (status !== 'WAITING_USER_REVIEW') return;
        await transitionTask(
          db,
          workspaceId,
          {
            taskId: input.taskId,
            expectedVersion: task.version,
            to: 'CHANGES_REQUIRED',
            context: { reason },
          },
          { clock: options.clock }
        );
        status = 'CHANGES_REQUIRED';
      };

      // 1. A new head: approvals of any other head no longer count, and it is verified again.
      if (head !== delivery.head_sha) {
        await invalidate('new_head');
        await reopen('head_moved');
        return {
          outcome: 'head_moved',
          status,
          headSha: head,
          items: (await items()).map(fromRow),
          changes: [],
        };
      }

      // What humans said, read in full.
      const reviews = await call(
        { operationId: opId('reviews'), op: 'pr.reviews', ref },
        reviewsGrant
      );
      if (reviews === null || reviews.op !== 'pr.reviews') throw lostForgeAnswer('pr.reviews');
      const comments = await call(
        {
          operationId: opId('comments'),
          op: 'workitem.comments',
          subject: { kind: 'pr', ref },
        },
        commentsGrant
      );
      if (comments === null || comments.op !== 'workitem.comments')
        throw lostForgeAnswer('workitem.comments');
      const observed: Observed[] = [
        ...reviews.value.items.map(i => ({
          id: `${i.kind}:${i.id}`,
          kind: i.kind,
          author: i.author,
          commit: i.commit,
          state: i.state,
          body: i.body,
          url: i.url,
        })),
        ...comments.value.comments.map(c => ({
          id: `comment:${c.id}`,
          kind: 'comment' as const,
          author: c.author,
          commit: null,
          state: null,
          body: c.body,
          url: c.url,
        })),
      ];

      // Each item recorded once, classified as of the head it was read at.
      const at = now();
      for (const item of observed) {
        const classification = classify(item, viewed.value.author ?? null, head);
        const initial: FeedbackItem['status'] =
          classification === 'comment' ||
          classification === 'ignored' ||
          classification === 'unauthorized_approval'
            ? 'noted'
            : classification === 'stale_approval'
              ? 'stale'
              : 'recorded';
        await db.query(
          `INSERT INTO owf_pr_feedback (workspace_id, project_id, task_id, item_id, kind, author_host,
             author_id, author_login, commit_sha, classification, status, body, url, policy_version,
             recorded_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15)
           ON CONFLICT (workspace_id, task_id, item_id) DO NOTHING`,
          [
            workspaceId,
            input.projectId,
            input.taskId,
            item.id,
            item.kind,
            item.author?.host ?? null,
            item.author?.id ?? null,
            item.author?.login ?? null,
            item.commit,
            classification,
            initial,
            item.body,
            item.url,
            policyVersion,
            at,
          ]
        );
      }

      // An approval recorded for another head, or under another policy, no longer applies.
      for (const row of await items())
        if (
          row.classification === 'approval' &&
          row.status === 'recorded' &&
          (row.commit_sha !== head || row.policy_version !== policyVersion)
        )
          await setStatus(row.item_id, 'stale');

      // 2. Open questions: answered with this head's evidence, or left for a human.
      let evidence: Evidence | null | undefined;
      for (const row of await items()) {
        if (row.classification !== 'question' || row.status !== 'recorded') continue;
        if (evidence === undefined) {
          try {
            evidence = await options.evidence.require({
              projectId: input.projectId,
              taskId: input.taskId,
              runId: input.runId,
              headSha: head,
            });
          } catch (error) {
            if (!(error instanceof FactoryError) || error.code !== 'gate_failed') throw error;
            evidence = null;
          }
        }
        if (!evidence || evidence.manifest.headSha !== head) {
          await setStatus(row.item_id, 'needs_human');
          continue;
        }
        const allowed = new Map<string, string>([
          [
            `artifact:${evidence.manifestArtifactId}`,
            `final manifest \`${evidence.manifestArtifactId}\` (sha256 \`${evidence.manifestHash}\`)`,
          ],
          ...evidence.manifest.gates.map(
            g => [`gate:${g.gateId}`, `gate ${g.gateId}: ${g.status} (${g.executor})`] as const
          ),
        ]);
        const answer = await options.answerer.answer({
          question: { id: row.item_id, body: row.body, url: row.url, author: row.author_login },
          evidence: {
            headSha: head,
            manifestArtifactId: evidence.manifestArtifactId,
            manifestHash: evidence.manifestHash,
            gates: evidence.manifest.gates,
            knownGaps: evidence.manifest.knownGaps,
          },
        });
        const citations = answer ? [...new Set(answer.citations)] : [];
        if (
          !answer ||
          !answer.body.trim() ||
          citations.length === 0 ||
          citations.some(c => !allowed.has(c))
        ) {
          await setStatus(row.item_id, 'needs_human');
          continue;
        }
        const marker = ANSWER_MARKER(row.item_id);
        const body = [
          marker,
          answer.body.trim(),
          '',
          `Evidence at \`${head}\`:`,
          ...citations.map(c => `- ${allowed.get(c)}`),
          '',
        ].join('\n');
        const posted = await call(
          {
            operationId: opId('answer', row.item_id),
            op: 'workitem.comment.upsert',
            subject: { kind: 'pr', ref },
            marker,
            body,
          },
          answerGrant
        );
        if (posted === null || posted.op !== 'workitem.comment.upsert')
          throw lostForgeAnswer('workitem.comment.upsert');
        await setStatus(row.item_id, 'answered', posted.value.comment.url);
      }

      // 3. Changes requested: approvals are void and the task goes back for rework.
      const all = await items();
      const changes = all.filter(
        r => r.classification === 'change_request' && r.status === 'recorded'
      );
      if (changes.length > 0) {
        await invalidate('changes_requested');
        await reopen('changes_requested');
        for (const r of changes) await setStatus(r.item_id, 'applied');
        return {
          outcome: 'changes_requested',
          status,
          headSha: head,
          items: (await items()).map(fromRow),
          changes: changes.map(r => ({
            id: r.item_id,
            author: r.author_login,
            body: r.body,
            url: r.url,
          })),
        };
      }

      // 4. An approval of this head, with nothing left unanswered.
      const unanswered = all.some(
        r =>
          r.classification === 'question' && (r.status === 'recorded' || r.status === 'needs_human')
      );
      // Any approval of another head or policy was marked stale above.
      const approval = all.find(r => r.classification === 'approval' && r.status === 'recorded');
      if (approval && !unanswered && status === 'WAITING_USER_REVIEW') {
        const bound = { sha: head, policyVersion, generation: task.generation };
        await transitionTask(
          db,
          workspaceId,
          {
            taskId: input.taskId,
            expectedVersion: task.version,
            to: 'APPROVED',
            context: {
              approval: {
                sha: approval.commit_sha ?? '',
                policyVersion: approval.policy_version,
                generation: task.generation,
              },
              current: bound,
            },
          },
          { clock: options.clock }
        );
        status = 'APPROVED';
        await db.query(
          `INSERT INTO owf_pr_approvals (id, workspace_id, project_id, task_id, number, head_sha, review_id,
             approver_host, approver_id, approver_login, policy_version, generation, approved_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
            newId(),
            workspaceId,
            input.projectId,
            input.taskId,
            ref.number,
            head,
            approval.item_id,
            approval.author_host,
            approval.author_id,
            approval.author_login,
            policyVersion,
            task.generation,
            now(),
          ]
        );
        await setStatus(approval.item_id, 'applied');
        return {
          outcome: 'approved',
          status,
          headSha: head,
          items: (await items()).map(fromRow),
          changes: [],
          approval: {
            reviewId: approval.item_id,
            approver: approval.author_login ?? approval.author_id ?? '',
            headSha: head,
            policyVersion,
          },
        };
      }
      return {
        outcome: 'waiting',
        status,
        headSha: head,
        items: (await items()).map(fromRow),
        changes: [],
      };
    },

    /** The approval a merge may rely on: of this exact head, under this policy, still valid. */
    async validApproval(taskId: string, headSha: string) {
      const { rows } = await db.query<{
        review_id: string;
        approver_id: string;
        approver_login: string | null;
        head_sha: string;
        policy_version: string;
        generation: number;
        approved_at: string;
      }>(
        `SELECT review_id, approver_id, approver_login, head_sha, policy_version, generation, approved_at
           FROM owf_pr_approvals
          WHERE workspace_id = $1 AND task_id = $2 AND head_sha = $3 AND policy_version = $4
            AND invalidated_at IS NULL
          ORDER BY approved_at DESC LIMIT 1`,
        [workspaceId, taskId, headSha, policyVersion]
      );
      return rows[0];
    },
  };
}
