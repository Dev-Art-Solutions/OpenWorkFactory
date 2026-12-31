import { createHash } from 'node:crypto';
import {
  type DecisionInput,
  FactoryError,
  type KnowledgeProvider,
  type SourceRef,
  canonicalJson,
  newId,
} from '@archon/factory-contracts';
import type { FactoryDb, FactoryQuery } from '@archon/factory-store';
import { decisionDedupKey, type Principal } from './inbox';
import { lexicalScores } from './retrieval';

/**
 * Approved answers (P06-05). A human's answer to a project question is kept as
 * a `fact` or an `assumption`, with the decision it came from and who approved
 * keeping it. An assumption always expires; a fact may. Each question key (the
 * inbox's: type, options, wording up to case and whitespace) has versions: a
 * new approval supersedes the current one, and each version is stored once
 * with its hash.
 *
 * Only an exact key is an answer. `similar` finds approved answers to questions
 * that look alike, as suggestions for a human; a suggestion never answers, so a
 * question that merely resembles an approved one is asked, and nothing can be
 * approved by being close to something approved. An expired answer is not an
 * answer either. Turning an answer into knowledge is a proposal: it stays
 * `proposed` until a human approves it in the knowledge source.
 */

export type AnswerKind = 'fact' | 'assumption';

export interface ApprovedAnswer {
  id: string;
  projectId: string;
  dedupKey: string;
  version: number;
  question: string;
  answer: string;
  kind: AnswerKind;
  decisionId: string;
  approvedBy: string;
  approvedAt: string;
  expiresAt?: string;
  supersededBy?: string;
  sha256: string;
  knowledgeRef?: string;
  /** At the time it was read. */
  state: 'current' | 'expired' | 'superseded';
}

export type AnswerQuestion = Pick<DecisionInput, 'type' | 'question' | 'options'>;

export interface ApprovedAnswers {
  /** Keeps a human-answered decision as an approved answer; the approver may not be one who asked. */
  record(
    decisionId: string,
    input: { kind: AnswerKind; expiresAt?: string; principal: Principal }
  ): Promise<ApprovedAnswer>;
  /** The current, unexpired answer to exactly this question in the project. */
  find(projectId: string, question: AnswerQuestion): Promise<ApprovedAnswer | undefined>;
  /** The newest version for the key, whatever its state (for reuse decisions). */
  latest(projectId: string, dedupKey: string): Promise<ApprovedAnswer | undefined>;
  history(projectId: string, question: AnswerQuestion): Promise<ApprovedAnswer[]>;
  /** Current answers to questions that look like this text: suggestions, never answers. */
  similar(
    projectId: string,
    text: string,
    limit?: number
  ): Promise<{ answer: ApprovedAnswer; score: number; suggestion: true }[]>;
  /** Proposes a current answer as knowledge; the knowledge source keeps it proposed. */
  propose(
    answerId: string,
    provider: KnowledgeProvider,
    input: { author: string }
  ): Promise<SourceRef>;
}

interface Row {
  id: string;
  project_id: string;
  dedup_key: string;
  version: number;
  question: string;
  answer: string;
  kind: AnswerKind;
  decision_id: string;
  approved_by: string;
  approved_at: string;
  expires_at: string | null;
  superseded_by: string | null;
  sha256: string;
  knowledge_ref: string | null;
}

const hashOf = (r: {
  projectId: string;
  dedupKey: string;
  version: number;
  question: string;
  answer: string;
  kind: AnswerKind;
  decisionId: string;
  approvedBy: string;
  expiresAt?: string | null;
}) =>
  createHash('sha256')
    .update(
      canonicalJson({
        projectId: r.projectId,
        dedupKey: r.dedupKey,
        version: r.version,
        question: r.question,
        answer: r.answer,
        kind: r.kind,
        decisionId: r.decisionId,
        approvedBy: r.approvedBy,
        expiresAt: r.expiresAt ?? null,
      })
    )
    .digest('hex');

export function approvedAnswers(
  db: FactoryDb,
  workspaceId: string,
  options: { clock?: () => Date } = {}
): ApprovedAnswers {
  const clock = options.clock ?? (() => new Date());
  const ws = workspaceId;

  const toAnswer = (r: Row): ApprovedAnswer => {
    const fields = {
      projectId: r.project_id,
      dedupKey: r.dedup_key,
      version: Number(r.version),
      question: r.question,
      answer: r.answer,
      kind: r.kind,
      decisionId: r.decision_id,
      approvedBy: r.approved_by,
      expiresAt: r.expires_at,
    };
    if (hashOf(fields) !== r.sha256)
      throw new FactoryError('internal', `approved answer ${r.id} was changed in storage`);
    const now = clock().toISOString();
    return {
      id: r.id,
      projectId: r.project_id,
      dedupKey: r.dedup_key,
      version: Number(r.version),
      question: r.question,
      answer: r.answer,
      kind: r.kind,
      decisionId: r.decision_id,
      approvedBy: r.approved_by,
      approvedAt: r.approved_at,
      ...(r.expires_at ? { expiresAt: r.expires_at } : {}),
      ...(r.superseded_by ? { supersededBy: r.superseded_by } : {}),
      sha256: r.sha256,
      ...(r.knowledge_ref ? { knowledgeRef: r.knowledge_ref } : {}),
      state: r.superseded_by
        ? 'superseded'
        : r.expires_at && r.expires_at <= now
          ? 'expired'
          : 'current',
    };
  };

  const newest = async (query: FactoryQuery, projectId: string, key: string) => {
    const row = (
      await query<Row>(
        `SELECT * FROM owf_approved_answers WHERE workspace_id = $1 AND project_id = $2 AND dedup_key = $3
         ORDER BY version DESC LIMIT 1`,
        [ws, projectId, key]
      )
    ).rows[0];
    return row ? toAnswer(row) : undefined;
  };

  const keyOf = (q: AnswerQuestion) =>
    decisionDedupKey({ type: q.type, question: q.question, options: q.options });

  return {
    async record(decisionId, input) {
      if (!input.principal.authenticated || input.principal.id.trim() === '')
        throw new FactoryError('forbidden', 'keeping an answer needs an authenticated person');
      const now = clock().toISOString();
      if (input.kind === 'assumption' && !input.expiresAt)
        throw new FactoryError(
          'validation_failed',
          'an assumption must expire: give expiresAt',
          false,
          { kind: input.kind }
        );
      if (input.expiresAt !== undefined && !(Date.parse(input.expiresAt) > Date.parse(now)))
        throw new FactoryError(
          'validation_failed',
          `expiresAt ${input.expiresAt} is not in the future`
        );
      const expiresAt =
        input.expiresAt === undefined ? null : new Date(input.expiresAt).toISOString();
      return db.withTransaction(async query => {
        const decision = (
          await query<{
            project_id: string;
            type: DecisionInput['type'];
            question: string;
            options: string;
            status: string;
            answer: string | null;
            resolved_by: string | null;
          }>(
            `SELECT project_id, type, question, options, status, answer, resolved_by FROM owf_decisions
             WHERE workspace_id = $1 AND id = $2`,
            [ws, decisionId]
          )
        ).rows[0];
        if (!decision) throw new FactoryError('not_found', `decision ${decisionId} not found`);
        if (decision.status !== 'answered' || decision.answer === null || !decision.resolved_by)
          throw new FactoryError(
            'invalid_transition',
            `decision ${decisionId} is ${decision.status}; only a human's answer can be kept`
          );
        const askers = (
          await query<{ requested_by: string }>(
            `SELECT m2.requested_by FROM owf_decision_members m
             JOIN owf_decision_members m2 ON m2.group_id = m.group_id AND m2.workspace_id = m.workspace_id
             WHERE m.workspace_id = $1 AND m.decision_id = $2`,
            [ws, decisionId]
          )
        ).rows.map(r => r.requested_by);
        if (askers.includes(input.principal.id))
          throw new FactoryError(
            'policy_denied',
            `${input.principal.id} asked this question and cannot approve keeping its answer`,
            false,
            { principal: input.principal.id }
          );
        const question: AnswerQuestion = {
          type: decision.type,
          question: decision.question,
          options: JSON.parse(decision.options) as AnswerQuestion['options'],
        };
        const dedupKey = keyOf(question);
        const already = (
          await query<Row>(
            'SELECT * FROM owf_approved_answers WHERE workspace_id = $1 AND decision_id = $2',
            [ws, decisionId]
          )
        ).rows[0];
        if (already) {
          if (already.kind === input.kind && already.expires_at === expiresAt)
            return toAnswer(already);
          throw new FactoryError(
            'conflict',
            `decision ${decisionId} is already kept as version ${already.version}`,
            false,
            { answerId: already.id }
          );
        }
        const current = await newest(query, decision.project_id, dedupKey);
        const version = (current?.version ?? 0) + 1;
        const id = newId();
        const fields = {
          projectId: decision.project_id,
          dedupKey,
          version,
          question: decision.question,
          answer: decision.answer,
          kind: input.kind,
          decisionId,
          approvedBy: input.principal.id,
          expiresAt,
        };
        await query(
          `INSERT INTO owf_approved_answers (id, workspace_id, project_id, dedup_key, version, question, answer,
            kind, decision_id, approved_by, approved_at, expires_at, sha256)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
            id,
            ws,
            decision.project_id,
            dedupKey,
            version,
            decision.question,
            decision.answer,
            input.kind,
            decisionId,
            input.principal.id,
            now,
            expiresAt,
            hashOf(fields),
          ]
        );
        if (current)
          await query(
            'UPDATE owf_approved_answers SET superseded_by = $3 WHERE workspace_id = $1 AND id = $2',
            [ws, current.id, id]
          );
        return (await newest(query, decision.project_id, dedupKey)) as ApprovedAnswer;
      });
    },

    async find(projectId, question) {
      const answer = await newest((s, p) => db.query(s, p), projectId, keyOf(question));
      return answer?.state === 'current' ? answer : undefined;
    },

    async latest(projectId, dedupKey) {
      return newest((s, p) => db.query(s, p), projectId, dedupKey);
    },

    async history(projectId, question) {
      const { rows } = await db.query<Row>(
        `SELECT * FROM owf_approved_answers WHERE workspace_id = $1 AND project_id = $2 AND dedup_key = $3
         ORDER BY version`,
        [ws, projectId, keyOf(question)]
      );
      return rows.map(toAnswer);
    },

    async similar(projectId, text, limit = 5) {
      const { rows } = await db.query<Row>(
        `SELECT * FROM owf_approved_answers WHERE workspace_id = $1 AND project_id = $2
         AND superseded_by IS NULL ORDER BY approved_at, id`,
        [ws, projectId]
      );
      const current = rows.map(toAnswer).filter(a => a.state === 'current');
      const scores = lexicalScores(
        text,
        current.map(a => a.question)
      );
      return current
        .map((answer, i) => ({ answer, score: scores[i] as number, suggestion: true as const }))
        .filter(s => s.score > 0)
        .sort((a, b) => b.score - a.score || a.answer.id.localeCompare(b.answer.id))
        .slice(0, limit);
    },

    async propose(answerId, provider, input) {
      const row = (
        await db.query<Row>(
          'SELECT * FROM owf_approved_answers WHERE workspace_id = $1 AND id = $2',
          [ws, answerId]
        )
      ).rows[0];
      if (!row) throw new FactoryError('not_found', `approved answer ${answerId} not found`);
      const answer = toAnswer(row);
      if (answer.state !== 'current')
        throw new FactoryError(
          'invalid_transition',
          `approved answer ${answerId} is ${answer.state}; only a current answer becomes knowledge`
        );
      const ref = await provider.propose(
        { workspaceId: ws, projectId: answer.projectId },
        {
          category: 'decisions',
          title: answer.question.slice(0, 500),
          body: [
            `Question: ${answer.question}`,
            `Answer: ${answer.answer}`,
            answer.kind === 'assumption'
              ? `Kind: assumption, to be revisited by ${answer.expiresAt}`
              : `Kind: fact${answer.expiresAt ? `, valid until ${answer.expiresAt}` : ''}`,
            `Approved by ${answer.approvedBy} on ${answer.approvedAt} (decision ${answer.decisionId}, version ${answer.version}).`,
          ].join('\n'),
          sourceRef: `answer:${answer.id}@v${answer.version}`,
          author: input.author,
        },
        `answer:${answer.id}`
      );
      await db.query(
        'UPDATE owf_approved_answers SET knowledge_ref = $3 WHERE workspace_id = $1 AND id = $2',
        [ws, answer.id, `${ref.source}:${ref.externalId}`]
      );
      return ref;
    },
  };
}
