import { FactoryError } from '@archon/factory-contracts';
import { type FactoryDb, markFailed } from '@archon/factory-store';
import type { ForgeActor } from './forge-access';
import {
  type ForgeIntent,
  MERGE_INTENT,
  PR_CREATE_INTENT,
  dueForgeIntents,
  settleForgeIntents,
} from './forge-intents';
import type { MergeOutcome } from './merge-queue';
import type { PrDeliveryInput, PrDeliveryResult } from './pr-delivery';

/**
 * Forge recovery: after a crash, finish what the factory was doing on the forge, exactly once.
 *
 * `reconcile` reads the workspace's forge intents still open in the durable outbox and
 * replays each through the component that recorded it, which asks the forge first:
 *  - a pull request create (`prDelivery().open` with the recorded input): it finds the pull
 *    request by its head branch and adopts it, and creates it only when the forge has none;
 *  - a merge (`mergeQueue().process` for the recorded repository and base): it reads the pull
 *    request back, records a merge that landed at the approved head, and otherwise checks
 *    everything again and merges under the same head condition, which the forge enforces.
 * The component settles the intent once its outcome is recorded. A replay that must wait
 * (checks still running) leaves it open. A `retryable` failure is tried again after a
 * backoff, until `maxAttempts`; any other refusal (stale evidence, a policy refusal, a
 * conflict) marks it dead, for a human: recovery never forces an outcome.
 */

export interface ForgeRecoveryReport {
  resolved: { taskId: string; kind: ForgeIntent['kind']; outcome: string }[];
  waiting: { taskId: string; kind: ForgeIntent['kind'] }[];
  failed: { taskId: string; kind: ForgeIntent['kind']; state: 'failed' | 'dead'; error: string }[];
}

export function forgeRecovery(
  db: FactoryDb,
  workspaceId: string,
  options: {
    delivery: { open(input: PrDeliveryInput): Promise<PrDeliveryResult> };
    queue: {
      process(input: {
        actor: ForgeActor;
        repo: { host: string; path: string };
        base: string;
      }): Promise<MergeOutcome>;
    };
    clock?: () => Date;
    maxAttempts?: number;
    backoffMs?: number;
  }
) {
  const clock = options.clock ?? (() => new Date());
  const maxAttempts = options.maxAttempts ?? 8;
  const backoffMs = options.backoffMs ?? 60_000;

  async function replay(intent: ForgeIntent): Promise<string | null> {
    if (intent.kind === PR_CREATE_INTENT) {
      const result = await options.delivery.open(intent.payload.input as PrDeliveryInput);
      return `pr #${result.number} ${result.source}`;
    }
    // A merge: only while the task's entry is still in flight.
    const entries = await db.query<{ status: string; merge_commit: string | null }>(
      'SELECT status, merge_commit FROM owf_merge_queue WHERE workspace_id = $1 AND task_id = $2 AND seq = $3',
      [workspaceId, intent.taskId, intent.payload.seq]
    );
    const entry = entries.rows[0];
    if (!entry || entry.status === 'merged' || entry.status === 'removed') {
      await settleForgeIntents(db, workspaceId, intent.taskId, MERGE_INTENT);
      return entry ? `already ${entry.status}` : 'no entry';
    }
    const outcome = await options.queue.process({
      actor: intent.payload.actor as ForgeActor,
      repo: intent.payload.repo as { host: string; path: string },
      base: intent.payload.base as string,
    });
    if (outcome.outcome === 'empty' || outcome.outcome === 'waiting') return null;
    // The in-flight entry is the first of its queue, so the outcome is this task's.
    return outcome.outcome === 'merged'
      ? `merged ${outcome.mergeCommit}`
      : `removed ${outcome.reason}`;
  }

  return {
    async reconcile(): Promise<ForgeRecoveryReport> {
      const report: ForgeRecoveryReport = { resolved: [], waiting: [], failed: [] };
      const now = clock();
      for (const intent of await dueForgeIntents(db, workspaceId, now.toISOString())) {
        try {
          const outcome = await replay(intent);
          if (outcome === null) report.waiting.push({ taskId: intent.taskId, kind: intent.kind });
          else report.resolved.push({ taskId: intent.taskId, kind: intent.kind, outcome });
        } catch (error) {
          const retry = error instanceof FactoryError ? error.retryable : true;
          const message = error instanceof Error ? error.message : String(error);
          const state = await markFailed(
            db,
            intent.outboxId,
            message,
            new Date(now.getTime() + backoffMs * 2 ** intent.attempts).toISOString(),
            retry ? maxAttempts : 1
          );
          if (state !== 'unchanged')
            report.failed.push({ taskId: intent.taskId, kind: intent.kind, state, error: message });
        }
      }
      return report;
    },
  };
}
