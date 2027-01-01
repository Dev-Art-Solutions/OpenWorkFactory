import { type DecisionInput, FactoryError } from '@archon/factory-contracts';
import { ATELIER_SOURCE } from './atelier-capabilities';
import { type AtelierTaskSource, atelierDecisionId } from './atelier-task-source';

/**
 * The decision inbox ⇄ Atelier bridge (P05-05a).
 *
 * OWF's decision inbox groups the same question from several tasks of one project
 * and answers the group once, waking exactly the runs that asked. This bridge
 * carries each open group to Atelier and the answers back:
 *
 * - publish: for every Atelier task in an open group, the question is asked on
 *   that task (`requestDecision`). The key is `owf-decision.<group>.r<revision>`,
 *   so publishing again changes nothing and a revised group asks anew.
 * - collect: the first task of the group whose question for the current revision
 *   has an answer settles the group through `inbox.answer`, as the principal the
 *   source mapped the comment's author to. Atelier authenticated the author and
 *   the source accepts only configured answerers, so the principal is marked
 *   authenticated; the inbox still refuses an asker answering itself.
 *
 * An answer to an older revision is not applied: the group moved on and its new
 * question is already on the task. A group answered elsewhere (the OWF CLI) is
 * not open any more and is skipped, so answers are applied once.
 */

/** The parts of factory-control's `DecisionInbox` the bridge uses. */
export interface DecisionInboxPort {
  list(): Promise<
    {
      projectId: string;
      items: {
        groupId: string;
        revision: number;
        type: DecisionInput['type'];
        question: string;
        options: { id: string; label: string }[];
        recommendation: string;
        consequence: string;
        impact: { taskId: string }[];
      }[];
    }[]
  >;
  answer(
    groupId: string,
    input: {
      answer: string;
      expectedRevision: number;
      principal: { id: string; authenticated: boolean };
    }
  ): Promise<unknown>;
}

export interface DecisionSyncReport {
  /** Questions asked on Atelier tasks by this run (a repeat is not counted). */
  published: { groupId: string; revision: number; externalId: string }[];
  /** Groups settled from an Atelier answer. */
  answered: { groupId: string; revision: number; answer: string; principal: string }[];
  /** Answers the inbox refused, with its error code. */
  refused: { groupId: string; code: string }[];
}

export function decisionKey(groupId: string, revision: number): string {
  return `owf-decision.${groupId}.r${revision}`;
}

export async function syncAtelierDecisions(
  source: AtelierTaskSource,
  inbox: DecisionInboxPort,
  /** OWF task id → its source and external id (from the task repository). */
  resolveTask: (taskId: string) => Promise<{ sourceType: string; externalId: string } | undefined>,
  options: { workspaceId: string }
): Promise<DecisionSyncReport> {
  const report: DecisionSyncReport = { published: [], answered: [], refused: [] };
  const groups = (await inbox.list()).flatMap(project => project.items);
  for (const group of groups) {
    const key = decisionKey(group.groupId, group.revision);
    const refs: { source: string; externalId: string }[] = [];
    for (const member of group.impact) {
      const task = await resolveTask(member.taskId);
      if (task?.sourceType !== ATELIER_SOURCE) continue;
      refs.push({ source: ATELIER_SOURCE, externalId: task.externalId });
    }
    const input: DecisionInput = {
      type: group.type,
      question: group.question,
      options: group.options,
      recommendation: group.recommendation,
      consequence: group.consequence,
    };
    const answers: { answer: string; principal: string }[] = [];
    for (const ref of refs) {
      const id = atelierDecisionId(options.workspaceId, key, ref.externalId);
      const existing = (await source.listDecisions(ref)).items.find(d => d.id === id);
      if (!existing) {
        const asked = await source.requestDecision(ref, input, key);
        report.published.push({
          groupId: group.groupId,
          revision: group.revision,
          externalId: asked.externalId,
        });
      } else if (
        existing.status === 'answered' &&
        existing.resolvedBy &&
        existing.answer !== undefined
      ) {
        answers.push({ answer: existing.answer, principal: existing.resolvedBy });
      }
    }
    for (const { answer, principal } of answers) {
      try {
        await inbox.answer(group.groupId, {
          answer,
          expectedRevision: group.revision,
          principal: { id: principal, authenticated: true },
        });
        report.answered.push({
          groupId: group.groupId,
          revision: group.revision,
          answer,
          principal,
        });
        break;
      } catch (error) {
        if (!(error instanceof FactoryError)) throw error;
        report.refused.push({ groupId: group.groupId, code: error.code });
        // A refused answer (an asker answering itself, a stale revision) leaves the
        // group open; another task's answer may still settle it.
      }
    }
  }
  return report;
}
