import { createHash } from 'node:crypto';
import { type DecisionRequest, FactoryError, newId } from '@archon/factory-contracts';
import { type FactoryDb, appendEvent } from '@archon/factory-store';
import type { AnswerResult, DecisionInbox, InboxItem, Principal } from './inbox';

/**
 * The decision API for external assistants (P05-05b; architecture §7: "MCP/API
 * should support external assistants to list/summarize questions … submit
 * answers … Never grant approval just because a client claims to be the user").
 *
 * An assistant is an API client an operator granted access to, on behalf of one
 * person, for some projects. Its caller identity is set by the authenticating
 * boundary (a verified API token), never by the request.
 *
 * - It lists the open questions of its projects only.
 * - It may answer the decision types its grant names, never `approval` or
 *   `risk_acceptance`. Its answer is recorded as `<person> via assistant:<client>`,
 *   so the audit trail shows both who it served and that a client answered.
 * - For anything else it proposes an answer. A proposal answers nothing: the
 *   person it serves confirms it with their own authenticated session, and the
 *   inbox records that person as the one who answered.
 * - It may not answer or propose on a decision its person or client asked.
 */

export type DecisionType = DecisionRequest['type'];

/** Types an assistant can never answer itself, whatever its grant says. */
export const HUMAN_ONLY_DECISION_TYPES: readonly DecisionType[] = ['approval', 'risk_acceptance'];

export interface AssistantGrant {
  /** The API client, as the authenticating boundary names it. */
  clientId: string;
  /** The OWF principal the assistant works for. */
  onBehalfOf: string;
  projectIds: readonly string[];
  /** Decision types it may answer directly; human-only types are ignored here. */
  answerTypes?: readonly DecisionType[];
}

export interface AssistantCaller {
  clientId: string;
  /** Set only by the authenticating boundary. */
  authenticated: boolean;
}

export interface AssistantQuestion {
  groupId: string;
  projectId: string;
  revision: number;
  type: DecisionType;
  question: string;
  options: InboxItem['options'];
  recommendation: string;
  consequence: string;
  /** The tasks this answer unblocks. */
  tasks: { taskId: string; title: string; status: string }[];
  /** Whether this assistant may answer it directly; otherwise it can only propose. */
  canAnswer: boolean;
  createdAt: string;
}

export interface AnswerProposal {
  proposalId: string;
  groupId: string;
  revision: number;
  clientId: string;
  onBehalfOf: string;
  answer: string;
  rationale: string;
  proposedAt: string;
}

export interface AssistantDecisionApi {
  listQuestions(
    caller: AssistantCaller,
    filter?: { projectId?: string }
  ): Promise<AssistantQuestion[]>;
  answer(
    caller: AssistantCaller,
    groupId: string,
    input: { answer: string; expectedRevision: number }
  ): Promise<AnswerResult>;
  propose(
    caller: AssistantCaller,
    groupId: string,
    input: { answer: string; expectedRevision: number; rationale?: string }
  ): Promise<AnswerProposal>;
  /** The proposals waiting for this person. */
  proposalsFor(principal: Principal): Promise<AnswerProposal[]>;
  /** The person an assistant served accepts its proposal: the inbox records them. */
  confirm(principal: Principal, proposalId: string): Promise<AnswerResult>;
}

const PROPOSED = 'decision.answer_proposed';
const CONFIRMED = 'decision.answer_proposal_confirmed';

export function assistantDecisionApi(
  db: FactoryDb,
  workspaceId: string,
  inbox: DecisionInbox,
  grants: readonly AssistantGrant[],
  options: { clock?: () => Date; eventDestinations?: readonly string[] } = {}
): AssistantDecisionApi {
  const clock = options.clock ?? (() => new Date());
  const destinations = options.eventDestinations ?? ['audit'];
  const byClient = new Map<string, AssistantGrant>();
  for (const grant of grants) {
    if (byClient.has(grant.clientId)) {
      throw new FactoryError('validation_failed', `client ${grant.clientId} has two grants`);
    }
    if (!grant.clientId.trim() || !grant.onBehalfOf.trim()) {
      throw new FactoryError('validation_failed', 'a grant needs a client and a person');
    }
    byClient.set(grant.clientId, grant);
  }

  const grantOf = (caller: AssistantCaller): AssistantGrant => {
    const grant = caller.authenticated ? byClient.get(caller.clientId) : undefined;
    if (!grant) {
      throw new FactoryError('forbidden', 'this client has no assistant grant', false);
    }
    return grant;
  };
  const mayAnswer = (grant: AssistantGrant, type: DecisionType) =>
    !HUMAN_ONLY_DECISION_TYPES.includes(type) && (grant.answerTypes ?? []).includes(type);
  const scoped = async (grant: AssistantGrant, groupId: string): Promise<InboxItem> => {
    const item = await inbox.get(groupId);
    // Out of scope looks the same as missing: the assistant learns nothing about it.
    if (!item || !grant.projectIds.includes(item.projectId)) {
      throw new FactoryError('not_found', `decision group ${groupId} not found`);
    }
    return item;
  };
  const notAsker = (grant: AssistantGrant, item: InboxItem, as: string) => {
    const askers = new Set(item.impact.map(m => m.requestedBy));
    if (askers.has(grant.onBehalfOf) || askers.has(grant.clientId) || askers.has(as)) {
      throw new FactoryError('policy_denied', 'an asker cannot answer its own decision');
    }
  };
  const actor = (grant: AssistantGrant) => `${grant.onBehalfOf} via assistant:${grant.clientId}`;
  const cleanAnswer = (item: InboxItem, answer: string) => {
    const text = answer.trim();
    if (!text || text.length > 10_000) {
      throw new FactoryError('validation_failed', 'an answer is 1 to 10000 characters');
    }
    if (item.options.length > 0 && !item.options.some(o => o.id === text)) {
      throw new FactoryError(
        'validation_failed',
        'the answer must be one of the option ids',
        false,
        {
          options: item.options.map(o => o.id),
        }
      );
    }
    return text;
  };
  const readProposals = async (where: string, params: unknown[]): Promise<AnswerProposal[]> => {
    const { rows } = await db.query<{ id: string; payload: string | null; timestamp: string }>(
      `SELECT id, payload, timestamp FROM owf_events WHERE workspace_id = $1 AND kind = $2 ${where}
       ORDER BY timestamp, id`,
      [workspaceId, PROPOSED, ...params]
    );
    return rows.map(row => {
      const p = JSON.parse(row.payload ?? '{}') as Omit<
        AnswerProposal,
        'proposalId' | 'proposedAt'
      >;
      return { ...p, proposalId: row.id, proposedAt: row.timestamp };
    });
  };

  return {
    async listQuestions(caller, filter = {}) {
      const grant = grantOf(caller);
      if (filter.projectId && !grant.projectIds.includes(filter.projectId)) return [];
      const out: AssistantQuestion[] = [];
      for (const projectId of filter.projectId ? [filter.projectId] : grant.projectIds) {
        for (const group of await inbox.list({ projectId })) {
          for (const item of group.items) {
            out.push({
              groupId: item.groupId,
              projectId: item.projectId,
              revision: item.revision,
              type: item.type,
              question: item.question,
              options: item.options,
              recommendation: item.recommendation,
              consequence: item.consequence,
              tasks: item.impact.map(m => ({
                taskId: m.taskId,
                title: m.taskTitle,
                status: m.taskStatus,
              })),
              canAnswer: mayAnswer(grant, item.type),
              createdAt: item.createdAt,
            });
          }
        }
      }
      return out;
    },

    async answer(caller, groupId, input) {
      const grant = grantOf(caller);
      const item = await scoped(grant, groupId);
      if (!mayAnswer(grant, item.type)) {
        throw new FactoryError(
          'policy_denied',
          `an assistant cannot answer a ${item.type} decision; propose it for ${grant.onBehalfOf} to confirm`,
          false,
          { type: item.type }
        );
      }
      notAsker(grant, item, actor(grant));
      return inbox.answer(groupId, {
        answer: cleanAnswer(item, input.answer),
        expectedRevision: input.expectedRevision,
        principal: { id: actor(grant), authenticated: true },
      });
    },

    async propose(caller, groupId, input) {
      const grant = grantOf(caller);
      const item = await scoped(grant, groupId);
      notAsker(grant, item, actor(grant));
      if (item.revision !== input.expectedRevision) {
        throw new FactoryError(
          'version_conflict',
          `decision group ${groupId} is at revision ${item.revision}`,
          true,
          { currentRevision: item.revision, expectedRevision: input.expectedRevision }
        );
      }
      const answer = cleanAnswer(item, input.answer);
      const rationale = (input.rationale ?? '').trim().slice(0, 10_000);
      const now = clock().toISOString();
      const payload = {
        groupId,
        revision: item.revision,
        clientId: grant.clientId,
        onBehalfOf: grant.onBehalfOf,
        answer,
        rationale,
      };
      const key = createHash('sha256')
        .update(JSON.stringify(['proposal', groupId, item.revision, grant.clientId, answer]))
        .digest('hex');
      const appended = await db.withTransaction(query =>
        appendEvent(query, workspaceId, {
          destinations,
          event: {
            schemaVersion: 1,
            id: newId(),
            aggregateId: groupId,
            aggregateVersion: item.revision,
            correlationId: newId(),
            kind: PROPOSED,
            timestamp: now,
            payload,
            idempotencyKey: `${PROPOSED}:${key}`,
          },
        })
      );
      const [stored] = await readProposals('AND id = $3', [appended.eventId]);
      return stored as AnswerProposal;
    },

    async proposalsFor(principal) {
      if (!principal.authenticated) return [];
      const open = new Set(
        (await inbox.list()).flatMap(g => g.items.map(i => `${i.groupId}:${i.revision}`))
      );
      return (await readProposals('', [])).filter(
        p => p.onBehalfOf === principal.id && open.has(`${p.groupId}:${p.revision}`)
      );
    },

    async confirm(principal, proposalId) {
      if (!principal.authenticated || !principal.id.trim()) {
        throw new FactoryError('forbidden', 'only an authenticated person can confirm');
      }
      const [proposal] = await readProposals('AND id = $3', [proposalId]);
      // Someone else's proposal looks the same as a missing one.
      if (!proposal || proposal.onBehalfOf !== principal.id) {
        throw new FactoryError('not_found', `proposal ${proposalId} not found`);
      }
      const result = await inbox.answer(proposal.groupId, {
        answer: proposal.answer,
        expectedRevision: proposal.revision,
        principal,
      });
      await db.withTransaction(query =>
        appendEvent(query, workspaceId, {
          destinations,
          event: {
            schemaVersion: 1,
            id: newId(),
            aggregateId: proposal.groupId,
            aggregateVersion: proposal.revision,
            correlationId: newId(),
            causationId: proposalId,
            kind: CONFIRMED,
            timestamp: clock().toISOString(),
            payload: { proposalId, confirmedBy: principal.id, clientId: proposal.clientId },
            idempotencyKey: `${CONFIRMED}:${proposalId}`,
          },
        })
      );
      return result;
    },
  };
}
