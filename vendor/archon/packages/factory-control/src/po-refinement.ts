import { createHash } from 'node:crypto';
import {
  FactoryError,
  type RefinementResult,
  type RefinementSpec,
  type Risk,
  canonicalJson,
  newId,
  parseVersioned,
  readyGaps,
  refinementResultSchema,
} from '@archon/factory-contracts';
import {
  type FactoryDb,
  type FactoryQuery,
  getContextSnapshot,
  transactionDb,
  transitionTask,
} from '@archon/factory-store';
import { approvedAnswers } from './answers';
import { decisionDedupKey, decisionInbox } from './inbox';
import type { ResolvedRole } from './roles';

/**
 * PO refinement (P06-03). A REFINING task gets a refinement run, bound to the
 * role that refines it and to the context snapshot it reads (P06-02a). The PO's
 * typed result is applied once:
 *
 * - `ready`: the factory's own checks decide, not the agent's claim. The spec
 *   must meet every ready criterion (`readyGaps`: a missing acceptance list is
 *   refused), may not lower the task's risk, may depend only on tasks of the
 *   same project, and may cite only decisions of this project that a human
 *   answered. Then the task is READY.
 * - `questions`: duplicates within the result are asked once. A question the
 *   project already answered (same type, options and wording, as the inbox
 *   groups them) is not asked again: its approved answer is reused. When the
 *   answer was kept as an approved answer (P06-05), that record decides: an
 *   expired one is asked again. The rest go
 *   to the decision inbox, grouped with the same open question of other tasks,
 *   and the task waits (WAITING_CLARIFICATION). If every question was answered
 *   before, nothing is asked and the round continues with those answers.
 * - `blocked`: the task is BLOCKED with the reason.
 *
 * Each round's result is stored once with its hash, run and context snapshot.
 * When every question of a waiting round is answered, `resumeAnswered` sends the
 * task back to refinement. Nothing here answers a question.
 */

export const REFINEMENT_WORKFLOW = 'owf-refinement/v1';
const RISK_ORDER: readonly Risk[] = ['low', 'medium', 'high', 'critical'];

export interface ReusedAnswer {
  question: string;
  criterion: string;
  /** The answered decision whose answer is reused. */
  decisionId: string;
  answer: string;
  resolvedBy: string;
  /** Set when the answer was kept as an approved answer (P06-05). */
  answerId?: string;
  kind?: 'fact' | 'assumption';
  version?: number;
}

export interface AskedQuestion {
  decisionId: string;
  groupId: string;
  /** It joined the same open question of another task. */
  deduplicated: boolean;
}

export type RefinementOutcome =
  | { outcome: 'ready'; refinementId: string; spec: RefinementSpec }
  | {
      outcome: 'questions';
      refinementId: string;
      asked: AskedQuestion[];
      reused: ReusedAnswer[];
    }
  /** Every question had an approved answer: none asked, the round goes on with them. */
  | { outcome: 'answered_from_history'; refinementId: string; reused: ReusedAnswer[] }
  | { outcome: 'blocked'; refinementId: string; reason: string };

export interface StoredRefinement {
  id: string;
  taskId: string;
  runId: string;
  contextSnapshotId: string;
  result: RefinementResult;
  sha256: string;
  createdAt: string;
}

export interface PoRefinement {
  /** Opens the refinement run of a REFINING task, bound to the role and its context snapshot. */
  start(
    taskId: string,
    input: { role: ResolvedRole; contextSnapshotId: string }
  ): Promise<{ runId: string }>;
  /** Applies the PO's result for the run: validated, checked, stored and acted on once. */
  apply(runId: string, result: unknown, input: { requestedBy: string }): Promise<RefinementOutcome>;
  /** The task's latest refinement, its hash verified. */
  latest(taskId: string): Promise<StoredRefinement | undefined>;
  /** Waiting tasks whose questions are all answered go back to refinement; returns their ids. */
  resumeAnswered(): Promise<string[]>;
}

interface RunRow {
  id: string;
  task_id: string;
  project_id: string;
  status: string;
  workflow_version: string;
  context_snapshot_id: string;
}

interface TaskRow {
  status: string;
  version: number;
  project_id: string;
  risk: Risk;
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

export function poRefinement(
  db: FactoryDb,
  workspaceId: string,
  options: { clock?: () => Date; eventDestinations?: readonly string[] } = {}
): PoRefinement {
  const clock = options.clock ?? (() => new Date());
  const destinations = options.eventDestinations ?? ['audit'];
  const ws = workspaceId;

  const taskRow = async (query: FactoryQuery, taskId: string) => {
    const task = (
      await query<TaskRow>(
        'SELECT status, version, project_id, risk FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
        [ws, taskId]
      )
    ).rows[0];
    if (!task) throw new FactoryError('not_found', `task ${taskId} not found in this workspace`);
    return task;
  };

  /** The factory's checks on a ready spec; the agent's word is not enough. */
  async function checkReady(
    query: FactoryQuery,
    taskId: string,
    task: TaskRow,
    spec: RefinementSpec
  ) {
    const gaps = readyGaps(spec);
    if (gaps.length > 0)
      throw new FactoryError(
        'validation_failed',
        `the spec is not ready: it has no ${gaps.join(', ')}`,
        false,
        { missing: gaps }
      );
    if (RISK_ORDER.indexOf(spec.risk) < RISK_ORDER.indexOf(task.risk))
      throw new FactoryError(
        'validation_failed',
        `the spec says ${spec.risk} risk, below the task's own ${task.risk}`,
        false,
        { risk: spec.risk, taskRisk: task.risk }
      );
    for (const dependency of new Set(spec.dependencies)) {
      const other = (
        await query<{ project_id: string }>(
          'SELECT project_id FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
          [ws, dependency]
        )
      ).rows[0];
      if (dependency === taskId || other?.project_id !== task.project_id)
        throw new FactoryError(
          'cross_scope_reference',
          `dependency ${dependency} is not another task of this project`
        );
    }
    for (const decisionId of new Set(spec.decisionRefs)) {
      const decision = (
        await query<{ status: string; project_id: string }>(
          'SELECT status, project_id FROM owf_decisions WHERE workspace_id = $1 AND id = $2',
          [ws, decisionId]
        )
      ).rows[0];
      if (decision?.project_id !== task.project_id || decision.status !== 'answered')
        throw new FactoryError(
          'validation_failed',
          `decision ${decisionId} is not an answered decision of this project`,
          false,
          { decisionId }
        );
    }
  }

  async function finishRun(query: FactoryQuery, runId: string, status: 'succeeded' | 'paused') {
    await query(
      `UPDATE owf_task_runs SET status = $3, finished_at = $4 WHERE workspace_id = $1 AND id = $2`,
      [ws, runId, status, status === 'paused' ? null : clock().toISOString()]
    );
  }

  return {
    async start(taskId, input) {
      if (!input.role.skills.some(s => s.id === 'refinement'))
        throw new FactoryError(
          'policy_denied',
          `role ${input.role.role.id} has no refinement skill`,
          false,
          { roleId: input.role.role.id }
        );
      const snapshot = await getContextSnapshot(db, ws, input.contextSnapshotId);
      if (!snapshot)
        throw new FactoryError(
          'not_found',
          `context snapshot ${input.contextSnapshotId} not found`
        );
      if (snapshot.snapshot.taskId !== taskId)
        throw new FactoryError(
          'cross_scope_reference',
          `context snapshot ${input.contextSnapshotId} was built for another task`
        );
      return db.withTransaction(async query => {
        const task = await taskRow(query, taskId);
        if (task.status !== 'REFINING')
          throw new FactoryError(
            'invalid_transition',
            `task ${taskId} is ${task.status}; only a REFINING task is refined`
          );
        const open = (
          await query<{ id: string }>(
            `SELECT id FROM owf_task_runs WHERE workspace_id = $1 AND task_id = $2
             AND workflow_version = $3 AND status IN ('running', 'paused')`,
            [ws, taskId, REFINEMENT_WORKFLOW]
          )
        ).rows[0];
        if (open)
          throw new FactoryError(
            'conflict',
            `task ${taskId} already has refinement run ${open.id}`,
            false,
            { runId: open.id }
          );
        const generation = (
          await query<{ generation: number }>(
            'SELECT generation FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
            [ws, taskId]
          )
        ).rows[0]?.generation as number;
        const attempt = (
          await query<{ next: number }>(
            `SELECT COALESCE(MAX(attempt), 0) + 1 AS next FROM owf_task_runs
             WHERE workspace_id = $1 AND task_id = $2 AND generation = $3`,
            [ws, taskId, generation]
          )
        ).rows[0]?.next as number;
        const runId = newId();
        await query(
          `INSERT INTO owf_task_runs (id, workspace_id, project_id, task_id, generation, workflow_version,
            role_assignment, status, attempt, started_at, context_snapshot_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'running', $8, $9, $10)`,
          [
            runId,
            ws,
            task.project_id,
            taskId,
            generation,
            REFINEMENT_WORKFLOW,
            canonicalJson(input.role.binding),
            Number(attempt),
            clock().toISOString(),
            input.contextSnapshotId,
          ]
        );
        return { runId };
      });
    },

    async apply(runId, raw, input) {
      const result = parseVersioned(refinementResultSchema, raw, 'refinement result');
      return db.withTransaction(async query => {
        const tx = transactionDb(query, db.dialect);
        const run = (
          await query<RunRow>(
            `SELECT id, task_id, project_id, status, workflow_version, context_snapshot_id
             FROM owf_task_runs WHERE workspace_id = $1 AND id = $2`,
            [ws, runId]
          )
        ).rows[0];
        if (!run || run.workflow_version !== REFINEMENT_WORKFLOW)
          throw new FactoryError('not_found', `refinement run ${runId} not found`);
        if (run.status !== 'running')
          throw new FactoryError(
            'invalid_transition',
            `refinement run ${runId} is ${run.status}; its result was already applied`
          );
        const task = await taskRow(query, run.task_id);
        if (task.status !== 'REFINING')
          throw new FactoryError(
            'invalid_transition',
            `task ${run.task_id} is ${task.status}, no longer REFINING`
          );
        if (result.outcome === 'ready') await checkReady(query, run.task_id, task, result.spec);

        const refinementId = newId();
        const body = canonicalJson(result);
        await query(
          `INSERT INTO owf_refinements (id, workspace_id, project_id, task_id, run_id, outcome, result, sha256,
            context_snapshot_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            refinementId,
            ws,
            run.project_id,
            run.task_id,
            runId,
            result.outcome,
            body,
            sha(body),
            run.context_snapshot_id,
            clock().toISOString(),
          ]
        );
        const move = (to: 'READY' | 'BLOCKED' | 'WAITING_CLARIFICATION', reason: string) =>
          transitionTask(
            tx,
            ws,
            { taskId: run.task_id, expectedVersion: task.version, to, context: { reason } },
            { clock, eventDestinations: destinations }
          );

        if (result.outcome === 'ready') {
          await finishRun(query, runId, 'succeeded');
          await move('READY', 'refined');
          return { outcome: 'ready', refinementId, spec: result.spec };
        }
        if (result.outcome === 'blocked') {
          await finishRun(query, runId, 'succeeded');
          await move('BLOCKED', `refinement:${result.reason}`);
          return { outcome: 'blocked', refinementId, reason: result.reason };
        }

        // Questions: once each, an approved answer before a new question.
        const reused: ReusedAnswer[] = [];
        const asked: AskedQuestion[] = [];
        const seen = new Set<string>();
        const inbox = decisionInbox(tx, ws, { clock, eventDestinations: destinations });
        const keptAnswers = approvedAnswers(tx, ws, { clock });
        for (const q of result.questions) {
          const decision = { type: q.type, question: q.question, options: q.options };
          const key = decisionDedupKey(decision);
          if (seen.has(key)) continue;
          seen.add(key);
          // A kept answer decides: current, it is reused; expired, the question is asked again.
          const kept = await keptAnswers.latest(run.project_id, key);
          if (kept?.state === 'current') {
            reused.push({
              question: q.question,
              criterion: q.criterion,
              decisionId: kept.decisionId,
              answer: kept.answer,
              resolvedBy: kept.approvedBy,
              answerId: kept.id,
              kind: kept.kind,
              version: kept.version,
            });
            continue;
          }
          const answered = kept
            ? undefined
            : (
                await query<{ id: string; answer: string; resolved_by: string }>(
                  `SELECT d.id, d.answer, d.resolved_by
               FROM owf_decision_groups g
               JOIN owf_decision_members m ON m.group_id = g.id AND m.workspace_id = g.workspace_id
               JOIN owf_decisions d ON d.id = m.decision_id AND d.workspace_id = g.workspace_id
               WHERE g.workspace_id = $1 AND g.project_id = $2 AND g.dedup_key = $3
                 AND g.status = 'answered' AND d.status = 'answered'
               ORDER BY d.resolved_at DESC, d.id LIMIT 1`,
                  [ws, run.project_id, key]
                )
              ).rows[0];
          if (answered) {
            reused.push({
              question: q.question,
              criterion: q.criterion,
              decisionId: answered.id,
              answer: answered.answer,
              resolvedBy: answered.resolved_by,
            });
            continue;
          }
          const {
            groupId,
            decision: stored,
            deduplicated,
          } = await inbox.ask({
            ...decision,
            recommendation: q.recommendation,
            consequence: q.impact,
            taskId: run.task_id,
            runId,
            requestedBy: input.requestedBy,
            evidenceRefs: [`refinement:${refinementId}`, ...result.evidence].slice(0, 100),
          });
          await query(
            'UPDATE owf_decisions SET context_snapshot_id = $3 WHERE workspace_id = $1 AND id = $2',
            [ws, stored.id, run.context_snapshot_id]
          );
          asked.push({ decisionId: stored.id, groupId, deduplicated });
        }
        if (asked.length === 0) return { outcome: 'answered_from_history', refinementId, reused };
        await finishRun(query, runId, 'paused');
        await move('WAITING_CLARIFICATION', 'questions');
        return { outcome: 'questions', refinementId, asked, reused };
      });
    },

    async latest(taskId) {
      const row = (
        await db.query<{
          id: string;
          run_id: string;
          result: string;
          sha256: string;
          context_snapshot_id: string;
          created_at: string;
        }>(
          `SELECT id, run_id, result, sha256, context_snapshot_id, created_at FROM owf_refinements
           WHERE workspace_id = $1 AND task_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
          [ws, taskId]
        )
      ).rows[0];
      if (!row) return undefined;
      if (sha(row.result) !== row.sha256)
        throw new FactoryError('internal', `refinement ${row.id} was changed in storage`);
      return {
        id: row.id,
        taskId,
        runId: row.run_id,
        contextSnapshotId: row.context_snapshot_id,
        result: parseVersioned(refinementResultSchema, JSON.parse(row.result), 'refinement result'),
        sha256: row.sha256,
        createdAt: row.created_at,
      };
    },

    async resumeAnswered() {
      const { rows } = await db.query<{ run_id: string; task_id: string; version: number }>(
        `SELECT r.id AS run_id, t.id AS task_id, t.version
         FROM owf_task_runs r JOIN owf_tasks t ON t.workspace_id = r.workspace_id AND t.id = r.task_id
         WHERE r.workspace_id = $1 AND r.workflow_version = $2 AND r.status = 'paused'
           AND t.status = 'WAITING_CLARIFICATION'
         ORDER BY r.started_at, r.id`,
        [ws, REFINEMENT_WORKFLOW]
      );
      const resumed: string[] = [];
      for (const row of rows) {
        const counts = (
          await db.query<{ total: number; open: number }>(
            `SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'answered' THEN 0 ELSE 1 END) AS open
             FROM owf_decisions WHERE workspace_id = $1 AND run_id = $2`,
            [ws, row.run_id]
          )
        ).rows[0];
        if (!counts || Number(counts.total) === 0 || Number(counts.open) > 0) continue;
        const moved = await db
          .withTransaction(async query => {
            await finishRun(query, row.run_id, 'succeeded');
            await transitionTask(
              transactionDb(query, db.dialect),
              ws,
              {
                taskId: row.task_id,
                expectedVersion: row.version,
                to: 'NEEDS_REFINEMENT',
                context: { reason: 'resolved' },
              },
              { clock, eventDestinations: destinations }
            );
            return true;
          })
          .catch((error: unknown) => {
            // Another sweep moved it first: nothing to do.
            if (error instanceof FactoryError && error.code === 'version_conflict') return false;
            throw error;
          });
        if (moved) resumed.push(row.task_id);
      }
      return resumed;
    },
  };
}
