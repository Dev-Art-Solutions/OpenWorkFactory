import { createHash } from 'node:crypto';
import { FactoryError, type TaskStatus } from '@archon/factory-contracts';
import { type FactoryDb, transitionTask } from '@archon/factory-store';
import { type ForgeRequest, settledChecks } from '@archon/forge';
import { z } from 'zod';
import type { ForgeActor, ForgeGrant, forgeAccess } from './forge-access';
import { type ForgeClient, forgeCall, lostForgeAnswer } from './forge-call';
import { MERGE_INTENT, recordForgeIntent, settleForgeIntents } from './forge-intents';
import type { FinalEvidenceRequirer } from './pr-delivery';

/**
 * The merge queue: approved pull requests merge one at a time per repository and base
 * branch, in the order they were queued, only through the forge, and only as approved.
 *
 * `enqueue` takes a task that is `APPROVED`, with an open pull request and a valid approval
 * of its exact head (`prFeedback().validApproval`), and remembers who wrote it.
 *
 * `process` takes the first item of a repository and base and, stopping at the first
 * reason not to merge:
 *  - authorizes the merge for an actor who is not the author (`forgeAccess`: no self-merge);
 *  - moves the task to `MERGE_PENDING`;
 *  - checks that the pull request is still open at the queued head, that the approval of
 *    that head still holds, and that the final evidence is about it;
 *  - reads the checks at that head: while any, the required ones included, has not settled
 *    the item waits, and the queue behind it too; red, gated or unknown removes it;
 *  - reads the merge state: a conflict removes it, so does a base it is behind when the
 *    policy wants it up to date; an unknown mergeability waits;
 *  - merges with `pr.merge` under the conditions `head` (the approved SHA) and `base` (the
 *    base revision it was checked against), so the forge refuses anything else. The
 *    factory never pushes, and there is no force or bypass in the request.
 * A lost merge answer is read back: a merged pull request is recorded as merged, an open
 * one is `retryable`, and the retry checks everything again under the same conditions.
 * An item removed for a reason the author can fix (a new head, a stale approval, stale
 * evidence, red checks, a conflict, a base it is behind, a refused merge) sends the task to
 * `CHANGES_REQUIRED`; one that needs a human (gated checks, a closed or foreign merge) to
 * `BLOCKED`.
 */

export const mergePolicySchema = z.strictObject({
  id: z.string().min(1),
  version: z.number().int().positive(),
  method: z.enum(['merge', 'squash']).default('squash'),
  /** Refuse a pull request whose head lacks commits of its base. */
  requireUpToDate: z.boolean().default(true),
});

/** Where valid approvals are read: `prFeedback(...)`, or anything that keeps its contract. */
export interface ApprovalLookup {
  validApproval(taskId: string, headSha: string): Promise<unknown | undefined>;
}

export type MergeRemoval =
  | 'task_not_approved'
  | 'closed'
  | 'merged_elsewhere'
  | 'head_moved'
  | 'stale_approval'
  | 'stale_evidence'
  | 'ci_failed'
  | 'ci_gated'
  | 'conflict'
  | 'behind_base'
  | 'merge_refused';

const REWORK = new Set<MergeRemoval>([
  'head_moved',
  'stale_approval',
  'stale_evidence',
  'ci_failed',
  'conflict',
  'behind_base',
  'merge_refused',
]);

export type MergeOutcome =
  | { outcome: 'empty' }
  | { outcome: 'waiting'; taskId: string; reason: 'ci_pending' | 'mergeability_unknown' }
  | { outcome: 'removed'; taskId: string; reason: MergeRemoval; status: TaskStatus }
  | { outcome: 'merged'; taskId: string; mergeCommit: string; status: TaskStatus };

interface QueueRow {
  project_id: string;
  task_id: string;
  run_id: string;
  seq: number;
  repo: string;
  base_branch: string;
  number: number;
  head_sha: string;
  author: string;
  status: 'queued' | 'merging' | 'merged' | 'removed';
}

type Access = ReturnType<typeof forgeAccess>;

export function mergeQueue(
  db: FactoryDb,
  workspaceId: string,
  options: {
    forge: ForgeClient;
    access: Access;
    approvals: ApprovalLookup;
    evidence: FinalEvidenceRequirer;
    policy: unknown;
    clock?: () => Date;
  }
) {
  const policy = mergePolicySchema.parse(options.policy);
  const now = () => (options.clock ?? (() => new Date()))().toISOString();
  const call = (request: ForgeRequest, grant: ForgeGrant) =>
    forgeCall(options.forge, request, grant);

  const taskRow = async (taskId: string) =>
    (
      await db.query<{ status: TaskStatus; version: number }>(
        'SELECT status, version FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
        [workspaceId, taskId]
      )
    ).rows[0];
  const move = async (taskId: string, to: TaskStatus, reason: string) => {
    const task = await taskRow(taskId);
    if (!task) throw new FactoryError('not_found', `task ${taskId} not found`);
    await transitionTask(
      db,
      workspaceId,
      { taskId, expectedVersion: task.version, to, context: { reason } },
      { clock: options.clock }
    );
    return to;
  };
  const setRow = (
    row: QueueRow,
    status: QueueRow['status'],
    extra: { reason?: string; operationId?: string; mergeCommit?: string } = {}
  ) =>
    db.query(
      `UPDATE owf_merge_queue SET status = $4, reason = COALESCE($5, reason),
         operation_id = COALESCE($6, operation_id), merge_commit = COALESCE($7, merge_commit),
         updated_at = $8
        WHERE workspace_id = $1 AND task_id = $2 AND seq = $3`,
      [
        workspaceId,
        row.task_id,
        row.seq,
        status,
        extra.reason ?? null,
        extra.operationId ?? null,
        extra.mergeCommit ?? null,
        now(),
      ]
    );

  return {
    async enqueue(input: {
      projectId: string;
      taskId: string;
      runId: string;
      /** Who wrote the pull request: they may not merge it. */
      author: ForgeActor;
    }): Promise<{ seq: number; status: 'queued' | 'merging' }> {
      const tasks = await db.query<{ status: TaskStatus }>(
        'SELECT status FROM owf_tasks WHERE workspace_id = $1 AND project_id = $2 AND id = $3',
        [workspaceId, input.projectId, input.taskId]
      );
      const task = tasks.rows[0];
      if (!task)
        throw new FactoryError('not_found', `task ${input.taskId} not found in this project`);
      const queued = await db.query<{ seq: number; status: 'queued' | 'merging' }>(
        `SELECT seq, status FROM owf_merge_queue
          WHERE workspace_id = $1 AND task_id = $2 AND status IN ('queued', 'merging')`,
        [workspaceId, input.taskId]
      );
      if (queued.rows[0]) return queued.rows[0];
      if (task.status !== 'APPROVED')
        throw new FactoryError(
          'invalid_transition',
          `a task in ${task.status} is not approved to merge`,
          false,
          { status: task.status }
        );
      const deliveries = await db.query<{
        repo: string;
        base_branch: string;
        number: number | null;
        head_sha: string;
        status: string;
      }>(
        `SELECT repo, base_branch, number, head_sha, status FROM owf_pr_deliveries
          WHERE workspace_id = $1 AND project_id = $2 AND task_id = $3`,
        [workspaceId, input.projectId, input.taskId]
      );
      const delivery = deliveries.rows[0];
      if (!delivery || delivery.status !== 'open' || !delivery.number)
        throw new FactoryError('not_found', `task ${input.taskId} has no open pull request`);
      if (!(await options.approvals.validApproval(input.taskId, delivery.head_sha)))
        throw new FactoryError(
          'stale_approval',
          `there is no valid approval of ${delivery.head_sha}`,
          false,
          { head: delivery.head_sha }
        );
      return db.withTransaction(async query => {
        const max = await query<{ seq: number | null }>(
          'SELECT MAX(seq) AS seq FROM owf_merge_queue WHERE workspace_id = $1',
          [workspaceId]
        );
        const seq = (max.rows[0]?.seq ?? 0) + 1;
        const at = now();
        await query(
          `INSERT INTO owf_merge_queue (workspace_id, project_id, task_id, run_id, seq, repo, base_branch,
             number, head_sha, author, status, enqueued_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued', $11, $11)`,
          [
            workspaceId,
            input.projectId,
            input.taskId,
            input.runId,
            seq,
            delivery.repo,
            delivery.base_branch,
            delivery.number,
            delivery.head_sha,
            JSON.stringify(input.author),
            at,
          ]
        );
        return { seq, status: 'queued' as const };
      });
    },

    /** The queue of one repository and base, in order. */
    async list(repo: { host: string; path: string }, base: string) {
      const { rows } = await db.query<QueueRow & { reason: string | null }>(
        `SELECT * FROM owf_merge_queue WHERE workspace_id = $1 AND repo = $2 AND base_branch = $3
          ORDER BY seq`,
        [workspaceId, `${repo.host}/${repo.path}`, base]
      );
      return rows.map(r => ({ taskId: r.task_id, seq: r.seq, status: r.status, reason: r.reason }));
    },

    async process(input: {
      actor: ForgeActor;
      repo: { host: string; path: string };
      base: string;
    }): Promise<MergeOutcome> {
      const name = `${input.repo.host}/${input.repo.path}`;
      const first = await db.query<QueueRow>(
        `SELECT * FROM owf_merge_queue
          WHERE workspace_id = $1 AND repo = $2 AND base_branch = $3 AND status IN ('queued', 'merging')
          ORDER BY seq LIMIT 1`,
        [workspaceId, name, input.base]
      );
      const row = first.rows[0];
      if (!row) return { outcome: 'empty' };
      const author = JSON.parse(row.author) as ForgeActor;
      const repo = { host: input.repo.host, path: input.repo.path };
      const ref = { repo, number: row.number };

      // The merger is never the author, and holds the merge permission; reads are reads.
      const mergeGrant = await options.access.authorize({
        actor: input.actor,
        repo,
        op: 'pr.merge',
        author,
      });
      const readGrant = (op: string) => options.access.authorize({ actor: input.actor, repo, op });
      const viewGrant = await readGrant('pr.view');
      const checksGrant = await readGrant('checks.state');
      const stateGrant = await readGrant('pr.merge-state');

      const remove = async (reason: MergeRemoval): Promise<MergeOutcome> => {
        await setRow(row, 'removed', { reason });
        const task = await taskRow(row.task_id);
        let status = task?.status ?? 'BLOCKED';
        if (status === 'MERGE_PENDING')
          status = await move(
            row.task_id,
            REWORK.has(reason) ? 'CHANGES_REQUIRED' : 'BLOCKED',
            reason
          );
        await settleForgeIntents(db, workspaceId, row.task_id, MERGE_INTENT);
        return { outcome: 'removed', taskId: row.task_id, reason, status };
      };
      const merged = async (mergeCommit: string): Promise<MergeOutcome> => {
        await setRow(row, 'merged', { mergeCommit });
        const status = await move(row.task_id, 'MERGED', 'merged');
        await settleForgeIntents(db, workspaceId, row.task_id, MERGE_INTENT);
        return { outcome: 'merged', taskId: row.task_id, mergeCommit, status };
      };

      const task = await taskRow(row.task_id);
      if (task?.status === 'APPROVED') await move(row.task_id, 'MERGE_PENDING', 'merge_queue');
      else if (task?.status !== 'MERGE_PENDING') return remove('task_not_approved');

      const opId = (op: string) =>
        `owf-${op}-${createHash('sha256')
          .update(`${workspaceId}:${row.task_id}:${row.seq}:${row.head_sha}:${op}:${now()}`)
          .digest('hex')
          .slice(0, 32)}`;
      const view = async () => {
        const viewed = await call(
          { operationId: opId('view'), op: 'pr.view', selector: { kind: 'number', ref } },
          viewGrant
        );
        if (viewed === null || viewed.op !== 'pr.view') throw lostForgeAnswer('pr.view');
        if (!viewed.value)
          throw new FactoryError('conflict', `pull request #${row.number} is gone from the forge`);
        return viewed.value;
      };

      // Still the pull request that was approved.
      const current = await view();
      if (current.pr.state === 'merged') {
        if (current.pr.head_revision === row.head_sha && current.merge_commit)
          return merged(current.merge_commit);
        return remove('merged_elsewhere');
      }
      if (current.pr.state !== 'open') return remove('closed');
      if (current.pr.head_revision !== row.head_sha) return remove('head_moved');
      if (!(await options.approvals.validApproval(row.task_id, row.head_sha)))
        return remove('stale_approval');
      try {
        await options.evidence.require({
          projectId: row.project_id,
          taskId: row.task_id,
          runId: row.run_id,
          headSha: row.head_sha,
        });
      } catch (error) {
        if (error instanceof FactoryError && error.code === 'gate_failed')
          return remove('stale_evidence');
        throw error;
      }

      // The checks at the approved head, the base's required ones included, have settled green.
      const checks = await call(
        { operationId: opId('checks'), op: 'checks.state', ref, revision: row.head_sha },
        checksGrant
      );
      if (checks === null || checks.op !== 'checks.state') throw lostForgeAnswer('checks.state');
      if (checks.value.revision !== row.head_sha) throw lostForgeAnswer('checks.state');
      const settled = settledChecks(checks.value);
      if (settled === null)
        return { outcome: 'waiting', taskId: row.task_id, reason: 'ci_pending' };
      if (settled === 'red') return remove('ci_failed');
      if (settled !== 'green') return remove('ci_gated');

      // It merges into the base as it is now.
      const state = await call(
        { operationId: opId('merge-state'), op: 'pr.merge-state', ref },
        stateGrant
      );
      if (state === null || state.op !== 'pr.merge-state') throw lostForgeAnswer('pr.merge-state');
      if (state.value.head_revision !== row.head_sha) return remove('head_moved');
      if (state.value.mergeable === 'conflict') return remove('conflict');
      if (state.value.behind > 0 && policy.requireUpToDate) return remove('behind_base');
      if (state.value.mergeable !== 'clean')
        return { outcome: 'waiting', taskId: row.task_id, reason: 'mergeability_unknown' };

      // Merged only at the approved head onto the base it was checked against.
      const operationId = opId('merge');
      // The row in flight and the intent in the outbox, together: a crash leaves both.
      const at = now();
      const taskVersion = (await taskRow(row.task_id))?.version ?? 1;
      await db.withTransaction(async query => {
        await query(
          `UPDATE owf_merge_queue SET status = 'merging', operation_id = $4, updated_at = $5
            WHERE workspace_id = $1 AND task_id = $2 AND seq = $3`,
          [workspaceId, row.task_id, row.seq, operationId, at]
        );
        await recordForgeIntent(query, workspaceId, {
          kind: MERGE_INTENT,
          taskId: row.task_id,
          taskVersion,
          operationId,
          at,
          payload: { actor: input.actor, repo, base: input.base, seq: row.seq },
        });
      });
      let result: Awaited<ReturnType<typeof call>>;
      try {
        result = await call(
          {
            operationId,
            op: 'pr.merge',
            ref,
            method: policy.method,
            conditions: { head: row.head_sha, base: state.value.base_revision },
          },
          mergeGrant
        );
      } catch (error) {
        if (error instanceof FactoryError && error.code === 'conflict')
          return remove('merge_refused');
        throw error;
      }
      if (result !== null && result.op === 'pr.merge' && result.value.landed.commit)
        return merged(result.value.landed.commit);
      // The answer was lost: the forge says whether it merged.
      const after = await view();
      // The contract gives a merge commit only to a merged pull request.
      if (after.merge_commit && after.pr.head_revision === row.head_sha)
        return merged(after.merge_commit);
      throw lostForgeAnswer('pr.merge');
    },
  };
}
