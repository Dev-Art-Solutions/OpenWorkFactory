import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { FactoryError } from '@archon/factory-contracts';
import type { FactoryDb } from '@archon/factory-store';

/**
 * GitHub events (roles §6.2 step 8, security §7). Webhooks are signed, deduplicated and
 * reconciled with polling, so the factory's view of a pull request never moves backwards.
 *
 * - **Signature.** `X-Hub-Signature-256` is the HMAC-SHA256 of the raw body with the hook's
 *   secret, compared in constant time, as upstream Archon's GitHub adapter does
 *   (`verifyGitHubWebhookSignature`). An unsigned or tampered delivery is refused and nothing
 *   is recorded.
 * - **Dedup.** A delivery is kept once per `X-GitHub-Delivery` id and once per body. The
 *   signature covers only the body, so a captured delivery replayed under a new id is
 *   refused as a replay, and GitHub's own redelivery of the same id is a duplicate.
 * - **Order.** A pull request event carries its `updated_at`. An event older than what is
 *   already known is recorded as stale and changes nothing, so an out-of-order delivery
 *   cannot move a head back.
 * - **Polling.** `reconcile` reads the pull request through the forge and wins over events of
 *   the same time. `reconcileOpen` polls every open pull request, so a webhook that never
 *   arrived is caught up.
 */

export function verifyGitHubSignature(body: string, signature: string, secret: string): boolean {
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(body).digest('hex')}`);
  const actual = Buffer.from(signature);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface PullRequestObservation {
  /** `owner/name`, lower case. */
  repo: string;
  number: number;
  headSha: string;
  state: 'open' | 'closed' | 'merged';
  /** The forge's own `updated_at`. */
  updatedAt: string;
}

/** Reads a pull request's current state from the forge (a `read` operation). */
export interface PullRequestPoller {
  pull(repo: string, number: number): Promise<PullRequestObservation>;
}

export type DeliveryOutcome = 'applied' | 'stale' | 'ignored' | 'duplicate' | 'replayed';

export interface DeliveryResult {
  outcome: DeliveryOutcome;
  deliveryId: string;
  event: string;
  pullRequest?: PullRequestObservation;
}

interface PrRow {
  repo: string;
  number: number;
  head_sha: string;
  state: PullRequestObservation['state'];
  forge_updated_at: string;
}

const deny = (message: string) => new FactoryError('policy_denied', message);
const SHA = /^[0-9a-f]{40}$/;

function header(headers: Record<string, string | undefined>, name: string): string | undefined {
  const key = Object.keys(headers).find(k => k.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

/** The pull request a `pull_request` payload is about, or undefined when it is not one. */
function observationOf(payload: Record<string, unknown>): PullRequestObservation | undefined {
  const pr = payload.pull_request as Record<string, unknown> | undefined;
  const repo = (payload.repository as Record<string, unknown> | undefined)?.full_name;
  const head = (pr?.head as Record<string, unknown> | undefined)?.sha;
  if (!pr || typeof repo !== 'string' || typeof pr.number !== 'number') return undefined;
  if (typeof head !== 'string' || !SHA.test(head) || typeof pr.updated_at !== 'string')
    return undefined;
  if (Number.isNaN(Date.parse(pr.updated_at))) return undefined;
  return {
    repo: repo.toLowerCase(),
    number: pr.number,
    headSha: head,
    state: pr.merged === true ? 'merged' : pr.state === 'closed' ? 'closed' : 'open',
    updatedAt: new Date(pr.updated_at).toISOString(),
  };
}

export function githubEvents(
  db: FactoryDb,
  workspaceId: string,
  options: {
    /** The hook's secret, already resolved from its reference. */
    secret: string;
    poller: PullRequestPoller;
    /** Allowlisted repositories, `owner/name`; events about any other are ignored. */
    repositories: string[];
    clock?: () => Date;
  }
) {
  const clock = options.clock ?? (() => new Date());
  const allowed = new Set(options.repositories.map(r => r.toLowerCase()));
  if (options.secret.length === 0)
    throw new FactoryError('validation_failed', 'a webhook secret is required');

  async function current(
    repo: string,
    number: number
  ): Promise<PullRequestObservation | undefined> {
    const { rows } = await db.query<PrRow>(
      `SELECT repo, number, head_sha, state, forge_updated_at FROM owf_forge_pull_requests
        WHERE workspace_id = $1 AND repo = $2 AND number = $3`,
      [workspaceId, repo.toLowerCase(), number]
    );
    const row = rows[0];
    return row
      ? {
          repo: row.repo,
          number: Number(row.number),
          headSha: row.head_sha,
          state: row.state,
          updatedAt: row.forge_updated_at,
        }
      : undefined;
  }

  /**
   * Keep `seen` when it is newer than what is known; a poll also wins a tie. Returns whether
   * it was applied. Runs inside the caller's transaction when there is one.
   */
  async function apply(
    query: FactoryDb['query'],
    seen: PullRequestObservation,
    source: 'event' | 'poll'
  ): Promise<boolean> {
    const { rows } = await query<PrRow>(
      `SELECT forge_updated_at FROM owf_forge_pull_requests
        WHERE workspace_id = $1 AND repo = $2 AND number = $3`,
      [workspaceId, seen.repo, seen.number]
    );
    const known = rows[0]?.forge_updated_at;
    const now = clock().toISOString();
    if (known === undefined) {
      await query(
        `INSERT INTO owf_forge_pull_requests (workspace_id, repo, number, head_sha, state, forge_updated_at,
          source, observed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [workspaceId, seen.repo, seen.number, seen.headSha, seen.state, seen.updatedAt, source, now]
      );
      return true;
    }
    const newer = seen.updatedAt > known || (source === 'poll' && seen.updatedAt === known);
    if (!newer) return false;
    await query(
      `UPDATE owf_forge_pull_requests SET head_sha = $4, state = $5, forge_updated_at = $6, source = $7,
        observed_at = $8 WHERE workspace_id = $1 AND repo = $2 AND number = $3`,
      [workspaceId, seen.repo, seen.number, seen.headSha, seen.state, seen.updatedAt, source, now]
    );
    return true;
  }

  async function reconcile(repo: string, number: number) {
    if (!allowed.has(repo.toLowerCase())) throw deny(`${repo} is not an allowlisted repository`);
    const seen = await options.poller.pull(repo.toLowerCase(), number);
    if (
      seen.repo.toLowerCase() !== repo.toLowerCase() ||
      seen.number !== number ||
      !SHA.test(seen.headSha)
    )
      throw new FactoryError(
        'validation_failed',
        `the forge answered about another pull request than ${repo}#${number}`
      );
    const normalized = {
      ...seen,
      repo: seen.repo.toLowerCase(),
      updatedAt: new Date(seen.updatedAt).toISOString(),
    };
    const changed = await db.withTransaction(query => apply(query, normalized, 'poll'));
    return { changed, pullRequest: (await current(repo, number)) as PullRequestObservation };
  }

  return {
    current,
    reconcile,

    /** Poll every open pull request the factory knows of. */
    async reconcileOpen() {
      const { rows } = await db.query<{ repo: string; number: number }>(
        `SELECT repo, number FROM owf_forge_pull_requests WHERE workspace_id = $1 AND state = 'open'
          ORDER BY repo, number`,
        [workspaceId]
      );
      const results = [];
      for (const row of rows) results.push(await reconcile(row.repo, Number(row.number)));
      return results;
    },

    /** One webhook delivery, with its raw body exactly as received. */
    async receive(delivery: {
      headers: Record<string, string | undefined>;
      body: string;
    }): Promise<DeliveryResult> {
      const signature = header(delivery.headers, 'x-hub-signature-256');
      if (!signature) throw deny('the delivery is not signed');
      if (!verifyGitHubSignature(delivery.body, signature, options.secret))
        throw deny('the delivery signature does not match its body');
      const deliveryId = header(delivery.headers, 'x-github-delivery');
      const event = header(delivery.headers, 'x-github-event');
      if (!deliveryId || !/^[A-Za-z0-9-]{1,100}$/.test(deliveryId))
        throw new FactoryError(
          'validation_failed',
          'the delivery has no valid X-GitHub-Delivery id'
        );
      if (!event || !/^[a-z_]{1,100}$/.test(event))
        throw new FactoryError('validation_failed', 'the delivery has no valid X-GitHub-Event');
      let payload: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(delivery.body);
        if (parsed === null || typeof parsed !== 'object') throw new Error('not an object');
        payload = parsed as Record<string, unknown>;
      } catch {
        throw new FactoryError('validation_failed', 'the delivery body is not a JSON object');
      }
      const digest = createHash('sha256').update(delivery.body).digest('hex');
      const seen = event === 'pull_request' ? observationOf(payload) : undefined;
      const action = typeof payload.action === 'string' ? payload.action.slice(0, 100) : null;

      return db.withTransaction(async query => {
        const { rows } = await query<{ delivery_id: string }>(
          `SELECT delivery_id FROM owf_forge_deliveries
            WHERE workspace_id = $1 AND (delivery_id = $2 OR body_sha256 = $3)`,
          [workspaceId, deliveryId, digest]
        );
        if (rows.length > 0) {
          const outcome = rows.some(r => r.delivery_id === deliveryId) ? 'duplicate' : 'replayed';
          return { outcome, deliveryId, event };
        }
        let outcome: 'applied' | 'stale' | 'ignored' = 'ignored';
        if (seen && allowed.has(seen.repo))
          outcome = (await apply(query, seen, 'event')) ? 'applied' : 'stale';
        await query(
          `INSERT INTO owf_forge_deliveries (workspace_id, delivery_id, body_sha256, event, action, repo,
            subject_number, outcome, received_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            workspaceId,
            deliveryId,
            digest,
            event,
            action,
            seen?.repo ?? null,
            seen?.number ?? null,
            outcome,
            clock().toISOString(),
          ]
        );
        return {
          outcome,
          deliveryId,
          event,
          ...(seen && outcome !== 'ignored' ? { pullRequest: seen } : {}),
        };
      });
    },
  };
}
