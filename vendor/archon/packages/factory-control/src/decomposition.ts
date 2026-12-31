import { createHash } from 'node:crypto';
import {
  type DecompositionChild,
  type DecompositionProposal,
  FactoryError,
  type Priority,
  type SourceRef,
  type TaskSourceAdapter,
  canonicalJson,
  decompositionProposalSchema,
  parseVersioned,
} from '@archon/factory-contracts';
import {
  type FactoryDb,
  type FactoryQuery,
  transactionDb,
  transitionTask,
} from '@archon/factory-store';
import { decisionInbox } from './inbox';
import { REFINEMENT_WORKFLOW } from './po-refinement';

/**
 * Epic decomposition (P06-04), in the epic's refinement run (P06-03).
 *
 * The PO's proposal is untrusted. Before anything is created the factory checks
 * it (`planDecomposition`): unique keys, dependencies only on siblings, no self
 * dependency, no cycle, no two children delivering the same thing, every child
 * with acceptance criteria and a test impact, and no child more urgent than a
 * child it waits for. Anything the PO declares beyond the epic as written is a
 * scope change: one decision asks a human to confirm it, the epic waits, and no
 * child exists until the answer is `approve`.
 *
 * Children are created in dependency order through the epic's own task source,
 * each with the idempotency key `<epic id>:<child key>`, and recorded one by
 * one, so a retry after a failure creates only what is missing and the source
 * returns the same child for a key it already made. Once a child exists the
 * proposal is fixed: a different one is a conflict, not a silent replacement.
 * When all children exist their dependencies are recorded and the epic is
 * BLOCKED on them (`decomposed`).
 */

const PRIORITY_RANK: Record<Priority, number> = { p0: 0, p1: 1, p2: 2, p3: 3 };

const norm = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

const invalid = (message: string, details: Record<string, unknown>) =>
  new FactoryError('validation_failed', message, false, details);

/** Checks a proposal and returns its children in creation order (dependencies first). */
export function planDecomposition(proposal: DecompositionProposal): { order: string[] } {
  const byKey = new Map<string, DecompositionChild>();
  for (const child of proposal.children) {
    if (byKey.has(child.key))
      throw invalid(`child key ${child.key} is used twice`, {
        reason: 'duplicate_key',
        key: child.key,
      });
    byKey.set(child.key, child);
  }
  for (const child of proposal.children) {
    for (const dep of child.dependsOn) {
      if (dep === child.key)
        throw invalid(`${child.key} depends on itself`, {
          reason: 'self_dependency',
          key: child.key,
        });
      const other = byKey.get(dep);
      if (!other)
        throw invalid(`${child.key} depends on ${dep}, which is not a child of this epic`, {
          reason: 'unknown_dependency',
          key: child.key,
          dependsOn: dep,
        });
      if (PRIORITY_RANK[other.priority] > PRIORITY_RANK[child.priority])
        throw invalid(
          `${child.key} (${child.priority}) waits for ${dep} (${other.priority}), which is less urgent`,
          { reason: 'priority_inversion', key: child.key, dependsOn: dep }
        );
    }
  }
  // No cycle: depth-first, reporting the first cycle found as a path.
  const state = new Map<string, 'visiting' | 'done'>();
  const order: string[] = [];
  const stack: string[] = [];
  const visit = (key: string) => {
    const seen = state.get(key);
    if (seen === 'done') return;
    if (seen === 'visiting') {
      const cycle = [...stack.slice(stack.indexOf(key)), key];
      throw invalid(`the children depend on each other in a cycle: ${cycle.join(' -> ')}`, {
        reason: 'cycle',
        cycle,
      });
    }
    state.set(key, 'visiting');
    stack.push(key);
    for (const dep of (byKey.get(key) as DecompositionChild).dependsOn) visit(dep);
    stack.pop();
    state.set(key, 'done');
    order.push(key);
  };
  for (const child of proposal.children) visit(child.key);
  // No overlap: one title, and one deliverable, per child.
  const titles = new Map<string, string>();
  const delivers = new Map<string, string>();
  for (const child of proposal.children) {
    const title = norm(child.title);
    const twin = titles.get(title);
    if (twin)
      throw invalid(`${twin} and ${child.key} have the same title`, {
        reason: 'overlap',
        keys: [twin, child.key],
        on: child.title,
      });
    titles.set(title, child.key);
    for (const item of child.inScope) {
      const owner = delivers.get(norm(item));
      if (owner && owner !== child.key)
        throw invalid(`${owner} and ${child.key} both deliver "${item}"`, {
          reason: 'overlap',
          keys: [owner, child.key],
          on: item,
        });
      delivers.set(norm(item), child.key);
    }
  }
  return { order };
}

export interface DecomposedChild {
  key: string;
  ref: SourceRef;
  /** The OWF task, once the child is in the factory (at once for the local source). */
  taskId?: string;
}

export type DecompositionOutcome =
  | { outcome: 'awaiting_scope'; decisionId: string; groupId: string }
  | { outcome: 'created'; children: DecomposedChild[]; created: number };

export interface EpicDecomposition {
  decompose(
    runId: string,
    proposal: unknown,
    input: { source: TaskSourceAdapter; requestedBy: string; scopeDecisionId?: string }
  ): Promise<DecompositionOutcome>;
  children(epicTaskId: string): Promise<DecomposedChild[]>;
}

interface EpicRow {
  id: string;
  project_id: string;
  type: string;
  status: string;
  version: number;
  source_type: string;
  external_id: string;
}

interface RecordRow {
  proposal_sha256: string;
  status: 'awaiting_scope' | 'creating' | 'created';
  scope_decision_id: string | null;
}

export function epicDecomposition(
  db: FactoryDb,
  workspaceId: string,
  options: { clock?: () => Date; eventDestinations?: readonly string[] } = {}
): EpicDecomposition {
  const clock = options.clock ?? (() => new Date());
  const destinations = options.eventDestinations ?? ['audit'];
  const ws = workspaceId;
  const now = () => clock().toISOString();

  const childRows = async (query: FactoryQuery, epicId: string) =>
    (
      await query<{
        child_key: string;
        source: string;
        external_id: string;
        task_id: string | null;
      }>(
        `SELECT child_key, source, external_id, task_id FROM owf_epic_children
         WHERE workspace_id = $1 AND epic_task_id = $2 ORDER BY created_at, child_key`,
        [ws, epicId]
      )
    ).rows;

  /** The run, its epic, and the checks that hold before and after a source call. */
  async function load(query: FactoryQuery, runId: string, sourceName: string) {
    const run = (
      await query<{ task_id: string; status: string; workflow_version: string }>(
        'SELECT task_id, status, workflow_version FROM owf_task_runs WHERE workspace_id = $1 AND id = $2',
        [ws, runId]
      )
    ).rows[0];
    if (!run || run.workflow_version !== REFINEMENT_WORKFLOW)
      throw new FactoryError('not_found', `refinement run ${runId} not found`);
    if (run.status !== 'running')
      throw new FactoryError('invalid_transition', `refinement run ${runId} is ${run.status}`);
    const epic = (
      await query<EpicRow>(
        `SELECT id, project_id, type, status, version, source_type, external_id FROM owf_tasks
         WHERE workspace_id = $1 AND id = $2`,
        [ws, run.task_id]
      )
    ).rows[0] as EpicRow;
    if (epic.type !== 'epic')
      throw new FactoryError('validation_failed', `task ${epic.id} is a ${epic.type}, not an epic`);
    if (epic.status !== 'REFINING')
      throw new FactoryError(
        'invalid_transition',
        `epic ${epic.id} is ${epic.status}, not REFINING`
      );
    if (epic.source_type !== sourceName)
      throw new FactoryError(
        'cross_scope_reference',
        `epic ${epic.id} comes from ${epic.source_type}; its children go there, not to ${sourceName}`
      );
    return epic;
  }

  /** A scope decision is confirmed when it is this epic's, about this proposal, and approved. */
  async function scopeConfirmed(
    query: FactoryQuery,
    epic: EpicRow,
    record: RecordRow | undefined,
    hash: string,
    decisionId: string | undefined
  ): Promise<boolean> {
    if (!decisionId) return false;
    const decision = (
      await query<{ task_id: string; type: string; status: string; answer: string | null }>(
        'SELECT task_id, type, status, answer FROM owf_decisions WHERE workspace_id = $1 AND id = $2',
        [ws, decisionId]
      )
    ).rows[0];
    if (
      !decision ||
      decision.task_id !== epic.id ||
      decision.type !== 'scope_change' ||
      record?.scope_decision_id !== decisionId ||
      record.proposal_sha256 !== hash
    )
      throw new FactoryError(
        'validation_failed',
        `decision ${decisionId} is not this epic's scope decision for this proposal`,
        false,
        { decisionId }
      );
    if (decision.status !== 'answered')
      throw new FactoryError('invalid_transition', `scope decision ${decisionId} is not answered`);
    if (decision.answer !== 'approve')
      throw new FactoryError(
        'policy_denied',
        `the scope change was not approved (${decision.answer}); propose children within the epic`,
        false,
        { decisionId, answer: decision.answer }
      );
    return true;
  }

  return {
    async decompose(runId, raw, input) {
      const proposal = parseVersioned(decompositionProposalSchema, raw, 'decomposition proposal');
      const { order } = planDecomposition(proposal);
      const body = canonicalJson(proposal);
      const hash = sha(body);

      // 1. Record the proposal, or wait for its scope to be confirmed.
      const first = await db.withTransaction(async query => {
        const epic = await load(query, runId, input.source.source);
        const record = (
          await query<RecordRow>(
            `SELECT proposal_sha256, status, scope_decision_id FROM owf_decompositions
             WHERE workspace_id = $1 AND epic_task_id = $2`,
            [ws, epic.id]
          )
        ).rows[0];
        const made = await childRows(query, epic.id);
        if (record && record.proposal_sha256 !== hash && made.length > 0)
          throw new FactoryError(
            'conflict',
            `epic ${epic.id} already has children from another proposal; it cannot be replaced`,
            false,
            { children: made.length }
          );
        const confirmed =
          proposal.scopeChanges.length === 0 ||
          (await scopeConfirmed(query, epic, record, hash, input.scopeDecisionId));
        const at = now();
        const upsert = (status: RecordRow['status'], decisionId: string | null) =>
          query(
            `INSERT INTO owf_decompositions (workspace_id, epic_task_id, project_id, proposal, proposal_sha256,
              status, scope_decision_id, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
             ON CONFLICT (workspace_id, epic_task_id) DO UPDATE SET proposal = excluded.proposal,
               proposal_sha256 = excluded.proposal_sha256, status = excluded.status,
               scope_decision_id = excluded.scope_decision_id, updated_at = excluded.updated_at`,
            [ws, epic.id, epic.project_id, body, hash, status, decisionId, at]
          );
        if (confirmed) {
          await upsert('creating', input.scopeDecisionId ?? null);
          return { epic };
        }
        const tx = transactionDb(query, db.dialect);
        const asked = await decisionInbox(tx, ws, { clock, eventDestinations: destinations }).ask({
          type: 'scope_change',
          question: `Decomposing this epic adds work beyond it as written:\n${proposal.scopeChanges
            .map(c => `- ${c.item}: ${c.reason}`)
            .join('\n')}\nApprove these additions?`,
          options: [
            { id: 'approve', label: 'Approve the additions' },
            { id: 'reject', label: 'Keep the epic as written' },
          ],
          recommendation: 'Reject unless the additions are needed for the epic to be usable.',
          consequence: `Approving creates ${proposal.children.length} children including the additions; rejecting asks for a decomposition within the epic.`,
          taskId: epic.id,
          runId,
          requestedBy: input.requestedBy,
          evidenceRefs: [`decomposition:${hash}`, ...proposal.evidence].slice(0, 100),
        });
        await upsert('awaiting_scope', asked.decision.id);
        await query(
          `UPDATE owf_task_runs SET status = 'paused' WHERE workspace_id = $1 AND id = $2`,
          [ws, runId]
        );
        await transitionTask(
          tx,
          ws,
          {
            taskId: epic.id,
            expectedVersion: epic.version,
            to: 'WAITING_CLARIFICATION',
            context: { reason: 'scope_change' },
          },
          { clock, eventDestinations: destinations }
        );
        return { waiting: { decisionId: asked.decision.id, groupId: asked.groupId } };
      });
      if ('waiting' in first && first.waiting)
        return { outcome: 'awaiting_scope', ...first.waiting };
      const epic = (first as { epic: EpicRow }).epic;

      // 2. Create what is missing, in dependency order, each child once.
      const epicRef: SourceRef = { source: epic.source_type, externalId: epic.external_id };
      const byKey = new Map(proposal.children.map(c => [c.key, c]));
      let created = 0;
      for (const key of order) {
        const done = (await childRows((s, p) => db.query(s, p), epic.id)).some(
          r => r.child_key === key
        );
        if (done) continue;
        const child = byKey.get(key) as DecompositionChild;
        const ref = await input.source.createChildTask(
          epicRef,
          {
            title: child.title,
            description: child.description,
            type: child.type,
            priority: child.priority,
            risk: child.risk,
            acceptanceCriteria: child.acceptanceCriteria,
          },
          `${epic.id}:${key}`
        );
        const taskId = (
          await db.query<{ id: string }>(
            `SELECT id FROM owf_tasks WHERE workspace_id = $1 AND project_id = $2 AND source_type = $3
             AND external_id = $4`,
            [ws, epic.project_id, ref.source, ref.externalId]
          )
        ).rows[0]?.id;
        const inserted = await db.query(
          `INSERT INTO owf_epic_children (workspace_id, epic_task_id, child_key, source, external_id, task_id,
            created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (workspace_id, epic_task_id, child_key) DO NOTHING`,
          [ws, epic.id, key, ref.source, ref.externalId, taskId ?? null, now()]
        );
        if ((inserted.rowCount ?? 0) > 0) created++;
      }

      // 3. Dependencies between the children in the factory, and the epic waits on them.
      return db.withTransaction(async query => {
        const current = await load(query, runId, input.source.source);
        const rows = await childRows(query, epic.id);
        const taskOf = new Map(rows.map(r => [r.child_key, r.task_id]));
        for (const child of proposal.children) {
          const taskId = taskOf.get(child.key);
          for (const dep of child.dependsOn) {
            const depId = taskOf.get(dep);
            if (!taskId || !depId) continue;
            await query(
              `INSERT INTO owf_task_dependencies (workspace_id, project_id, task_id, depends_on_task_id)
               VALUES ($1, $2, $3, $4) ON CONFLICT (task_id, depends_on_task_id) DO NOTHING`,
              [ws, epic.project_id, taskId, depId]
            );
          }
        }
        await query(
          `UPDATE owf_decompositions SET status = 'created', updated_at = $3
           WHERE workspace_id = $1 AND epic_task_id = $2`,
          [ws, epic.id, now()]
        );
        await query(
          `UPDATE owf_task_runs SET status = 'succeeded', finished_at = $3 WHERE workspace_id = $1 AND id = $2`,
          [ws, runId, now()]
        );
        await transitionTask(
          transactionDb(query, db.dialect),
          ws,
          {
            taskId: epic.id,
            expectedVersion: current.version,
            to: 'BLOCKED',
            context: { reason: 'decomposed' },
          },
          { clock, eventDestinations: destinations }
        );
        return {
          outcome: 'created' as const,
          created,
          children: order.map(key => {
            const row = rows.find(r => r.child_key === key);
            return {
              key,
              ref: { source: row?.source as string, externalId: row?.external_id as string },
              ...(row?.task_id ? { taskId: row.task_id } : {}),
            };
          }),
        };
      });
    },

    async children(epicTaskId) {
      return (await childRows((s, p) => db.query(s, p), epicTaskId)).map(r => ({
        key: r.child_key,
        ref: { source: r.source, externalId: r.external_id },
        ...(r.task_id ? { taskId: r.task_id } : {}),
      }));
    },
  };
}
