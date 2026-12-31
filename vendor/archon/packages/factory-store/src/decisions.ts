import {
  type DecisionInput,
  type DecisionRequest,
  FactoryError,
  decisionInputSchema,
  decisionRequestSchema,
  newId,
  parseVersioned,
} from '@archon/factory-contracts';
import type { FactoryDb } from './db';
import { appendEvent } from './events';

/**
 * Decisions a run asks a human for, in `owf_decisions`, bound to one workspace.
 * A decision belongs to a task and the run that asked it. Answering is a
 * compare-and-set on `decision_version`: an answer names the version it
 * answers, so an answer to a question that changed since is refused. Requests
 * and answers append `decision.requested` / `decision.answered` events in the
 * same transaction.
 */

export interface DecisionQuery {
  taskId?: string;
  status?: DecisionRequest['status'];
}

export interface AnswerInput {
  answer: string;
  resolvedBy: string;
  /** The decision version the answer was given against. */
  expectedVersion: number;
}

interface DecisionRow {
  id: string;
  workspace_id: string;
  project_id: string;
  task_id: string;
  run_id: string;
  type: string;
  question: string;
  options: string;
  recommendation: string;
  consequence: string;
  blocking_scope: string;
  status: string;
  decision_version: number;
  resolved_by: string | null;
  resolved_at: string | null;
  answer: string | null;
  evidence_refs: string;
  created_at: string;
}

function fromRow(row: DecisionRow): DecisionRequest {
  return parseVersioned(
    decisionRequestSchema,
    {
      schemaVersion: 1,
      id: row.id,
      taskId: row.task_id,
      runId: row.run_id,
      type: row.type,
      question: row.question,
      options: JSON.parse(row.options),
      recommendation: row.recommendation,
      consequence: row.consequence,
      blockingScope: row.blocking_scope,
      status: row.status,
      decisionVersion: row.decision_version,
      ...(row.resolved_by ? { resolvedBy: row.resolved_by } : {}),
      ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
      ...(row.answer !== null ? { answer: row.answer } : {}),
      evidenceRefs: JSON.parse(row.evidence_refs),
    },
    'stored decision'
  );
}

/** The id of a task's most recent run in this workspace, if it ever ran. */
export async function latestRunId(
  db: FactoryDb,
  workspaceId: string,
  taskId: string
): Promise<string | undefined> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM owf_task_runs WHERE workspace_id = $1 AND task_id = $2
     ORDER BY started_at DESC, attempt DESC LIMIT 1`,
    [workspaceId, taskId]
  );
  return rows[0]?.id;
}

export function decisionRepository(
  db: FactoryDb,
  workspaceId: string,
  options: { clock?: () => Date; eventDestinations?: readonly string[] } = {}
) {
  const now = () => (options.clock ?? (() => new Date()))().toISOString();
  const destinations = options.eventDestinations ?? ['audit'];
  const select = async (id: string) =>
    (
      await db.query<DecisionRow>(
        'SELECT * FROM owf_decisions WHERE workspace_id = $1 AND id = $2',
        [workspaceId, id]
      )
    ).rows[0];

  return {
    /** Ask a question on the task's latest run (`blockingScope` defaults to `task`). */
    async request(
      taskId: string,
      input: DecisionInput,
      extra: { blockingScope?: DecisionRequest['blockingScope']; runId?: string } = {}
    ): Promise<DecisionRequest> {
      const parsed = decisionInputSchema.parse(input);
      const ids = parsed.options.map(o => o.id);
      if (new Set(ids).size !== ids.length)
        throw new FactoryError('validation_failed', 'option ids must be unique');
      return db.withTransaction(async query => {
        const task = (
          await query<{ project_id: string }>(
            'SELECT project_id FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
            [workspaceId, taskId]
          )
        ).rows[0];
        if (!task)
          throw new FactoryError('not_found', `task ${taskId} not found in this workspace`);
        const run = (
          await query<{ id: string }>(
            `SELECT id FROM owf_task_runs WHERE workspace_id = $1 AND task_id = $2 AND ($3 = '' OR id = $3)
             ORDER BY started_at DESC, attempt DESC LIMIT 1`,
            [workspaceId, taskId, extra.runId ?? '']
          )
        ).rows[0]?.id;
        if (!run && extra.runId) {
          throw new FactoryError(
            'cross_scope_reference',
            `run ${extra.runId} is not a run of task ${taskId}`
          );
        }
        if (!run) {
          throw new FactoryError(
            'invalid_transition',
            `task ${taskId} has no run to ask from; claim it first`
          );
        }
        const id = newId();
        const at = now();
        await query(
          `INSERT INTO owf_decisions (id, workspace_id, project_id, task_id, run_id, type, question, options,
            recommendation, consequence, blocking_scope, status, decision_version, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'open', 1, $12)`,
          [
            id,
            workspaceId,
            task.project_id,
            taskId,
            run,
            parsed.type,
            parsed.question,
            JSON.stringify(parsed.options),
            parsed.recommendation,
            parsed.consequence,
            extra.blockingScope ?? 'task',
            at,
          ]
        );
        await appendEvent(query, workspaceId, {
          destinations,
          event: {
            schemaVersion: 1,
            id: newId(),
            aggregateId: id,
            aggregateVersion: 1,
            correlationId: run,
            kind: 'decision.requested',
            timestamp: at,
            payload: { taskId, question: parsed.question },
            idempotencyKey: `decision.requested:${id}`,
          },
        });
        const row = (await query<DecisionRow>('SELECT * FROM owf_decisions WHERE id = $1', [id]))
          .rows[0] as DecisionRow;
        return fromRow(row);
      });
    },

    async get(id: string): Promise<DecisionRequest | undefined> {
      const row = await select(id);
      return row ? fromRow(row) : undefined;
    },

    async list(filter: DecisionQuery = {}): Promise<DecisionRequest[]> {
      const params: unknown[] = [workspaceId];
      let sql = 'SELECT * FROM owf_decisions WHERE workspace_id = $1';
      if (filter.taskId) {
        params.push(filter.taskId);
        sql += ` AND task_id = $${params.length}`;
      }
      if (filter.status) {
        params.push(filter.status);
        sql += ` AND status = $${params.length}`;
      }
      const { rows } = await db.query<DecisionRow>(`${sql} ORDER BY created_at, id`, params);
      return rows.map(fromRow);
    },

    /**
     * Answer an open decision. A choice-type decision with options takes one of
     * the option ids. Refused: unknown (`not_found`), not open
     * (`invalid_transition`), changed since `expectedVersion` (`version_conflict`).
     */
    async answer(id: string, input: AnswerInput): Promise<DecisionRequest> {
      if (input.answer.trim().length === 0 || input.resolvedBy.trim().length === 0) {
        throw new FactoryError('validation_failed', 'an answer and who gave it are required');
      }
      return db.withTransaction(async query => {
        const row = (
          await query<DecisionRow>(
            'SELECT * FROM owf_decisions WHERE workspace_id = $1 AND id = $2',
            [workspaceId, id]
          )
        ).rows[0];
        if (!row) throw new FactoryError('not_found', `decision ${id} not found in this workspace`);
        if (row.status !== 'open') {
          throw new FactoryError(
            'invalid_transition',
            `decision ${id} is ${row.status}, not open`,
            false,
            {
              status: row.status,
            }
          );
        }
        if (row.decision_version !== input.expectedVersion) {
          throw new FactoryError(
            'version_conflict',
            `decision ${id} is at version ${row.decision_version}, not ${input.expectedVersion}`,
            true,
            { currentVersion: row.decision_version, expectedVersion: input.expectedVersion }
          );
        }
        const options = JSON.parse(row.options) as { id: string }[];
        if (options.length > 0 && !options.some(o => o.id === input.answer)) {
          throw new FactoryError(
            'validation_failed',
            `answer must be one of: ${options.map(o => o.id).join(', ')}`
          );
        }
        const at = now();
        const version = row.decision_version + 1;
        const updated = await query(
          `UPDATE owf_decisions SET status = 'answered', answer = $3, resolved_by = $4, resolved_at = $5,
             decision_version = $6
           WHERE workspace_id = $1 AND id = $2 AND decision_version = $7 AND status = 'open'`,
          [workspaceId, id, input.answer, input.resolvedBy, at, version, row.decision_version]
        );
        if (updated.rowCount !== 1)
          throw new FactoryError('version_conflict', `decision ${id} changed meanwhile`, true);
        await appendEvent(query, workspaceId, {
          destinations,
          event: {
            schemaVersion: 1,
            id: newId(),
            aggregateId: id,
            aggregateVersion: version,
            correlationId: row.run_id,
            kind: 'decision.answered',
            timestamp: at,
            payload: { taskId: row.task_id, answer: input.answer, resolvedBy: input.resolvedBy },
            idempotencyKey: `decision.answered:${id}:${version}`,
          },
        });
        return fromRow(
          (await query<DecisionRow>('SELECT * FROM owf_decisions WHERE id = $1', [id]))
            .rows[0] as DecisionRow
        );
      });
    },
  };
}

export type DecisionRepository = ReturnType<typeof decisionRepository>;
