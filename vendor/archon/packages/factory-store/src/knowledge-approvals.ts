import { FactoryError, newId } from '@archon/factory-contracts';
import type { FactoryDb } from './db';
import { appendEvent } from './events';

/**
 * Human approve / reject decisions on knowledge, in `owf_knowledge_approvals`,
 * bound to one workspace. A decision names the exact content (sha256) it was
 * made on. One decision per content: recording the same decision again returns
 * the first record; the opposite decision on the same content is a `conflict`.
 * Each decision appends a `knowledge.approved` / `knowledge.rejected` event in
 * the same transaction, for the audit trail.
 */

export interface KnowledgeDecision {
  id: string;
  knowledgeId: string;
  version: string;
  contentHash: string;
  decision: 'approved' | 'rejected';
  decidedBy: string;
  reason: string;
  decidedAt: string;
}

export interface RecordKnowledgeDecision {
  knowledgeId: string;
  version: string;
  contentHash: string;
  decision: 'approved' | 'rejected';
  decidedBy: string;
  reason?: string;
}

interface Row {
  id: string;
  knowledge_id: string;
  version: string;
  content_hash: string;
  decision: 'approved' | 'rejected';
  decided_by: string;
  reason: string;
  decided_at: string;
}

const fromRow = (r: Row): KnowledgeDecision => ({
  id: r.id,
  knowledgeId: r.knowledge_id,
  version: r.version,
  contentHash: r.content_hash,
  decision: r.decision,
  decidedBy: r.decided_by,
  reason: r.reason,
  decidedAt: r.decided_at,
});

export interface KnowledgeApprovalLedger {
  record(input: RecordKnowledgeDecision): Promise<KnowledgeDecision>;
  /** Every decision of this workspace, oldest first. */
  list(): Promise<KnowledgeDecision[]>;
}

export function knowledgeApprovalRepository(
  db: FactoryDb,
  workspaceId: string,
  options: { clock?: () => Date; eventDestinations?: readonly string[] } = {}
): KnowledgeApprovalLedger {
  const now = () => (options.clock ?? (() => new Date()))().toISOString();
  return {
    async record(input) {
      if (!/^[0-9a-f]{64}$/.test(input.contentHash)) {
        throw new FactoryError('validation_failed', 'contentHash must be a sha256 hex digest');
      }
      if (!input.decidedBy.trim())
        throw new FactoryError('validation_failed', 'decidedBy is required');
      if (input.decision === 'rejected' && !input.reason?.trim()) {
        throw new FactoryError('validation_failed', 'a rejection needs a reason');
      }
      return db.withTransaction(async query => {
        const existing = (
          await query<Row>(
            `SELECT * FROM owf_knowledge_approvals
             WHERE workspace_id = $1 AND knowledge_id = $2 AND version = $3 AND content_hash = $4`,
            [workspaceId, input.knowledgeId, input.version, input.contentHash]
          )
        ).rows[0];
        if (existing) {
          if (existing.decision === input.decision) return fromRow(existing);
          throw new FactoryError(
            'conflict',
            `${input.knowledgeId}@${input.version} was already ${existing.decision} by ${existing.decided_by}`,
            false,
            { decision: existing.decision }
          );
        }
        const row: Row = {
          id: newId(),
          knowledge_id: input.knowledgeId,
          version: input.version,
          content_hash: input.contentHash,
          decision: input.decision,
          decided_by: input.decidedBy.trim(),
          reason: input.reason?.trim() ?? '',
          decided_at: now(),
        };
        await query(
          `INSERT INTO owf_knowledge_approvals (id, workspace_id, knowledge_id, version, content_hash, decision,
            decided_by, reason, decided_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            row.id,
            workspaceId,
            row.knowledge_id,
            row.version,
            row.content_hash,
            row.decision,
            row.decided_by,
            row.reason,
            row.decided_at,
          ]
        );
        await appendEvent(query, workspaceId, {
          destinations: options.eventDestinations ?? ['audit'],
          event: {
            schemaVersion: 1,
            id: newId(),
            aggregateId: row.id,
            aggregateVersion: 1,
            correlationId: row.id,
            kind: `knowledge.${row.decision}`,
            timestamp: row.decided_at,
            payload: {
              knowledgeId: row.knowledge_id,
              version: row.version,
              contentHash: row.content_hash,
              decidedBy: row.decided_by,
              reason: row.reason,
            },
            idempotencyKey: `knowledge.decision:${row.id}`,
          },
        });
        return fromRow(row);
      });
    },
    async list() {
      const { rows } = await db.query<Row>(
        'SELECT * FROM owf_knowledge_approvals WHERE workspace_id = $1 ORDER BY decided_at, id',
        [workspaceId]
      );
      return rows.map(fromRow);
    },
  };
}
