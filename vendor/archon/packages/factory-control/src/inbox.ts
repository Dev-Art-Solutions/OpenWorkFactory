import { createHash } from 'node:crypto';
import {
  type DecisionInput,
  type DecisionRequest,
  FactoryError,
  canonicalJson,
  decisionInputSchema,
  newId,
} from '@archon/factory-contracts';
import {
  type FactoryDb,
  type FactoryQuery,
  appendEvent,
  decisionRepository,
  transactionDb,
} from '@archon/factory-store';
import { type WaitKind, type WakeReport, waitService } from './waits';

/**
 * The decision inbox. A run asks through `ask`; the question is stored as the
 * task's own decision and joins the open group of its project with the same
 * normalized question, options and type, so one answer settles it for every task
 * that asked. Groups never cross projects or workspaces.
 *
 * Answering needs an authenticated principal that is not one of the askers (no
 * self-approval), names the group revision it answers, and in one transaction
 * answers every member decision, closes the group and wakes exactly the waits
 * keyed by those decisions, so only the affected runs resume.
 */

export interface Principal {
  id: string;
  /** Set only by an authenticating boundary (CLI session, verified API token); never by the caller's claim. */
  authenticated: boolean;
}

export interface AskInput extends DecisionInput {
  taskId: string;
  /** The run that asks; defaults to the task's latest run. */
  runId?: string;
  /** Who asks (the run's worker or agent). It may not answer this decision. */
  requestedBy: string;
  evidenceRefs?: string[];
  blockingScope?: DecisionRequest['blockingScope'];
}

export interface InboxMember {
  decisionId: string;
  taskId: string;
  taskTitle: string;
  taskStatus: string;
  runId: string;
  requestedBy: string;
  evidenceRefs: string[];
}

export interface InboxItem {
  groupId: string;
  projectId: string;
  revision: number;
  type: DecisionRequest['type'];
  question: string;
  options: DecisionRequest['options'];
  recommendation: string;
  consequence: string;
  /** The tasks this answer unblocks: the decision's impact. */
  impact: InboxMember[];
  createdAt: string;
}

export interface InboxGroupByProject {
  projectId: string;
  items: InboxItem[];
}

export interface AnswerResult {
  groupId: string;
  answer: string;
  answered: string[];
  resumed: WakeReport;
}

/** The wait kind a decision type wakes. */
export function waitKindFor(type: DecisionRequest['type']): WaitKind {
  return type === 'approval' || type === 'risk_acceptance' ? 'approval' : 'clarification';
}

/** Same type, same options, same question up to case and whitespace: the same decision. */
export function decisionDedupKey(
  input: Pick<DecisionInput, 'type' | 'question' | 'options'>
): string {
  const question = input.question.trim().replace(/\s+/g, ' ').toLowerCase();
  const options = [...input.options]
    .map(o => ({ id: o.id, label: o.label.trim() }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return createHash('sha256')
    .update(canonicalJson({ type: input.type, question, options }))
    .digest('hex');
}

interface GroupRow {
  id: string;
  project_id: string;
  dedup_key: string;
  revision: number;
  status: 'open' | 'answered';
  created_at: string;
}

export interface DecisionInbox {
  ask(
    input: AskInput
  ): Promise<{ groupId: string; decision: DecisionRequest; deduplicated: boolean }>;
  /** Open groups, grouped by project, oldest first. */
  list(filter?: { projectId?: string }): Promise<InboxGroupByProject[]>;
  get(groupId: string): Promise<InboxItem | undefined>;
  revise(
    groupId: string,
    expectedRevision: number,
    change: Partial<Pick<DecisionInput, 'question' | 'options' | 'recommendation' | 'consequence'>>
  ): Promise<InboxItem>;
  answer(
    groupId: string,
    input: { answer: string; expectedRevision: number; principal: Principal }
  ): Promise<AnswerResult>;
}

export function decisionInbox(
  db: FactoryDb,
  workspaceId: string,
  options: { clock?: () => Date; eventDestinations?: readonly string[] } = {}
): DecisionInbox {
  const clock = options.clock ?? (() => new Date());
  const destinations = options.eventDestinations ?? ['audit'];

  const load = async (query: FactoryQuery, groupId: string): Promise<InboxItem | undefined> => {
    const group = (
      await query<GroupRow>(
        'SELECT * FROM owf_decision_groups WHERE workspace_id = $1 AND id = $2',
        [workspaceId, groupId]
      )
    ).rows[0];
    if (!group) return undefined;
    const { rows } = await query<{
      decision_id: string;
      task_id: string;
      run_id: string;
      requested_by: string;
      title: string;
      status: string;
      type: DecisionRequest['type'];
      question: string;
      options: string;
      recommendation: string;
      consequence: string;
      evidence_refs: string;
    }>(
      `SELECT m.decision_id, m.task_id, m.run_id, m.requested_by, t.title, t.status,
         d.type, d.question, d.options, d.recommendation, d.consequence, d.evidence_refs
       FROM owf_decision_members m
       JOIN owf_decisions d ON d.workspace_id = m.workspace_id AND d.id = m.decision_id
       JOIN owf_tasks t ON t.workspace_id = m.workspace_id AND t.id = m.task_id
       WHERE m.workspace_id = $1 AND m.group_id = $2
       ORDER BY m.created_at, m.decision_id`,
      [workspaceId, groupId]
    );
    const first = rows[0];
    if (!first) throw new FactoryError('internal', `decision group ${groupId} has no members`);
    return {
      groupId: group.id,
      projectId: group.project_id,
      revision: group.revision,
      type: first.type,
      question: first.question,
      options: JSON.parse(first.options),
      recommendation: first.recommendation,
      consequence: first.consequence,
      impact: rows.map(r => ({
        decisionId: r.decision_id,
        taskId: r.task_id,
        taskTitle: r.title,
        taskStatus: r.status,
        runId: r.run_id,
        requestedBy: r.requested_by,
        evidenceRefs: JSON.parse(r.evidence_refs),
      })),
      createdAt: group.created_at,
    };
  };

  const groupEvent = async (
    query: FactoryQuery,
    kind: 'decision.grouped' | 'decision.revised' | 'decision.group_answered',
    groupId: string,
    revision: number,
    now: string,
    payload: Record<string, unknown>
  ) =>
    appendEvent(query, workspaceId, {
      destinations,
      event: {
        schemaVersion: 1,
        id: newId(),
        aggregateId: groupId,
        aggregateVersion: revision,
        correlationId: groupId,
        kind,
        timestamp: now,
        payload,
        idempotencyKey: `${kind}:${groupId}:${revision}:${String(payload.decisionId ?? '')}`,
      },
    });

  return {
    async ask(input) {
      const parsed = decisionInputSchema.parse({
        type: input.type,
        question: input.question,
        options: input.options,
        recommendation: input.recommendation,
        consequence: input.consequence,
      });
      if (input.requestedBy.trim() === '') {
        throw new FactoryError('validation_failed', 'a decision needs who asked it');
      }
      const dedupKey = decisionDedupKey(parsed);
      return db.withTransaction(async query => {
        const now = clock().toISOString();
        const tx = transactionDb(query, db.dialect);
        const decision = await decisionRepository(tx, workspaceId, {
          clock,
          eventDestinations: destinations,
        }).request(input.taskId, parsed, {
          ...(input.runId ? { runId: input.runId } : {}),
          ...(input.blockingScope ? { blockingScope: input.blockingScope } : {}),
        });
        if (input.evidenceRefs?.length) {
          await query(
            'UPDATE owf_decisions SET evidence_refs = $3 WHERE workspace_id = $1 AND id = $2',
            [workspaceId, decision.id, JSON.stringify(input.evidenceRefs)]
          );
        }
        const projectId = (
          await query<{ project_id: string }>(
            'SELECT project_id FROM owf_tasks WHERE workspace_id = $1 AND id = $2',
            [workspaceId, input.taskId]
          )
        ).rows[0]?.project_id as string;
        // The project is part of the key: the same question in another project is
        // another decision, whatever it says.
        const open = (
          await query<GroupRow>(
            `SELECT * FROM owf_decision_groups
             WHERE workspace_id = $1 AND project_id = $2 AND dedup_key = $3 AND status = 'open'`,
            [workspaceId, projectId, dedupKey]
          )
        ).rows[0];
        let groupId: string;
        let revision: number;
        if (open) {
          groupId = open.id;
          revision = open.revision;
          // Every member of a group carries the group's current wording.
          await query(
            'UPDATE owf_decisions SET decision_version = $3 WHERE workspace_id = $1 AND id = $2',
            [workspaceId, decision.id, revision]
          );
        } else {
          groupId = newId();
          revision = 1;
          await query(
            `INSERT INTO owf_decision_groups (id, workspace_id, project_id, dedup_key, revision, status, created_at)
             VALUES ($1, $2, $3, $4, 1, 'open', $5)`,
            [groupId, workspaceId, projectId, dedupKey, now]
          );
        }
        await query(
          `INSERT INTO owf_decision_members (decision_id, group_id, workspace_id, task_id, run_id, requested_by,
            created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [decision.id, groupId, workspaceId, input.taskId, decision.runId, input.requestedBy, now]
        );
        await groupEvent(query, 'decision.grouped', groupId, revision, now, {
          decisionId: decision.id,
          taskId: input.taskId,
          deduplicated: Boolean(open),
        });
        const stored = await decisionRepository(tx, workspaceId).get(decision.id);
        return { groupId, decision: stored ?? decision, deduplicated: Boolean(open) };
      });
    },

    async list(filter = {}) {
      const params: unknown[] = [workspaceId];
      let sql = `SELECT id FROM owf_decision_groups WHERE workspace_id = $1 AND status = 'open'`;
      if (filter.projectId) {
        params.push(filter.projectId);
        sql += ' AND project_id = $2';
      }
      const { rows } = await db.query<{ id: string }>(
        `${sql} ORDER BY project_id, created_at, id`,
        params
      );
      const byProject = new Map<string, InboxItem[]>();
      const read: FactoryQuery = (s, p) => db.query(s, p);
      for (const row of rows) {
        const item = await load(read, row.id);
        if (!item) continue;
        const list = byProject.get(item.projectId) ?? [];
        list.push(item);
        byProject.set(item.projectId, list);
      }
      return [...byProject].map(([projectId, items]) => ({ projectId, items }));
    },

    async get(groupId) {
      return load((s, p) => db.query(s, p), groupId);
    },

    async revise(groupId, expectedRevision, change) {
      return db.withTransaction(async query => {
        const now = clock().toISOString();
        const current = await load(query, groupId);
        if (!current) throw new FactoryError('not_found', `decision group ${groupId} not found`);
        const group = (
          await query<GroupRow>(
            'SELECT * FROM owf_decision_groups WHERE workspace_id = $1 AND id = $2',
            [workspaceId, groupId]
          )
        ).rows[0] as GroupRow;
        if (group.status !== 'open') {
          throw new FactoryError(
            'invalid_transition',
            `decision group ${groupId} is ${group.status}`
          );
        }
        if (group.revision !== expectedRevision) {
          throw new FactoryError(
            'version_conflict',
            `decision group ${groupId} is at revision ${group.revision}, not ${expectedRevision}`,
            true,
            { currentRevision: group.revision, expectedRevision }
          );
        }
        const next = decisionInputSchema.parse({
          type: current.type,
          question: change.question ?? current.question,
          options: change.options ?? current.options,
          recommendation: change.recommendation ?? current.recommendation,
          consequence: change.consequence ?? current.consequence,
        });
        const ids = next.options.map(o => o.id);
        if (new Set(ids).size !== ids.length) {
          throw new FactoryError('validation_failed', 'option ids must be unique');
        }
        const revision = group.revision + 1;
        const dedupKey = decisionDedupKey(next);
        if (dedupKey !== group.dedup_key) {
          const clash = await query(
            `SELECT 1 FROM owf_decision_groups WHERE workspace_id = $1 AND project_id = $2 AND dedup_key = $3
               AND status = 'open' AND id <> $4`,
            [workspaceId, group.project_id, dedupKey, groupId]
          );
          if (clash.rows.length > 0) {
            throw new FactoryError(
              'conflict',
              'another open decision of this project already asks that'
            );
          }
        }
        await query(
          `UPDATE owf_decision_groups SET revision = $3, dedup_key = $4 WHERE workspace_id = $1 AND id = $2`,
          [workspaceId, groupId, revision, dedupKey]
        );
        for (const member of current.impact) {
          await query(
            `UPDATE owf_decisions SET question = $3, options = $4, recommendation = $5, consequence = $6,
               decision_version = $7
             WHERE workspace_id = $1 AND id = $2 AND status = 'open'`,
            [
              workspaceId,
              member.decisionId,
              next.question,
              JSON.stringify(next.options),
              next.recommendation,
              next.consequence,
              revision,
            ]
          );
        }
        await groupEvent(query, 'decision.revised', groupId, revision, now, {
          question: next.question,
        });
        return (await load(query, groupId)) as InboxItem;
      });
    },

    async answer(groupId, input) {
      if (!input.principal.authenticated || input.principal.id.trim() === '') {
        throw new FactoryError(
          'forbidden',
          'only an authenticated principal can answer a decision'
        );
      }
      return db.withTransaction(async query => {
        const now = clock().toISOString();
        const tx = transactionDb(query, db.dialect);
        const current = await load(query, groupId);
        if (!current) throw new FactoryError('not_found', `decision group ${groupId} not found`);
        const group = (
          await query<GroupRow>(
            'SELECT * FROM owf_decision_groups WHERE workspace_id = $1 AND id = $2',
            [workspaceId, groupId]
          )
        ).rows[0] as GroupRow;
        if (group.status !== 'open') {
          throw new FactoryError(
            'invalid_transition',
            `decision group ${groupId} is ${group.status}`
          );
        }
        if (group.revision !== input.expectedRevision) {
          throw new FactoryError(
            'version_conflict',
            `decision group ${groupId} is at revision ${group.revision}, not ${input.expectedRevision}`,
            true,
            { currentRevision: group.revision, expectedRevision: input.expectedRevision }
          );
        }
        const askers = new Set(current.impact.map(m => m.requestedBy));
        if (askers.has(input.principal.id)) {
          throw new FactoryError(
            'policy_denied',
            `${input.principal.id} asked this decision and cannot answer it`
          );
        }
        const repo = decisionRepository(tx, workspaceId, {
          clock,
          eventDestinations: destinations,
        });
        const answered: string[] = [];
        for (const member of current.impact) {
          const decision = await repo.get(member.decisionId);
          if (!decision || decision.status !== 'open') continue;
          await repo.answer(member.decisionId, {
            answer: input.answer,
            resolvedBy: input.principal.id,
            expectedVersion: decision.decisionVersion,
          });
          answered.push(member.decisionId);
        }
        await query(
          `UPDATE owf_decision_groups SET status = 'answered', answer = $3, answered_by = $4, answered_at = $5
           WHERE workspace_id = $1 AND id = $2 AND status = 'open'`,
          [workspaceId, groupId, input.answer, input.principal.id, now]
        );
        await groupEvent(query, 'decision.group_answered', groupId, group.revision, now, {
          answeredBy: input.principal.id,
          decisions: answered,
        });
        // Only the waits keyed by these decisions wake: exactly the affected runs.
        const waits = waitService(tx, workspaceId, { clock, eventDestinations: destinations });
        const resumed: WakeReport = { woken: [], duplicates: 0, notDue: [] };
        const kind = waitKindFor(current.type);
        for (const decisionId of answered) {
          const report = await waits.wake({ kind, wakeKey: decisionId }, input.principal.id);
          resumed.woken.push(...report.woken);
          resumed.duplicates += report.duplicates;
          resumed.notDue.push(...report.notDue);
        }
        return { groupId, answer: input.answer, answered, resumed };
      });
    },
  };
}
