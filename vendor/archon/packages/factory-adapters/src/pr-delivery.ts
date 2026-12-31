import { createHash } from 'node:crypto';
import { FactoryError, type NotificationPort, type TaskStatus } from '@archon/factory-contracts';
import { type FactoryDb, transitionTask } from '@archon/factory-store';
import {
  type ForgePrRecord,
  type ForgeRequest,
  type ForgeResponse,
  forgeResponseSchema,
  temporaryErrorKinds,
} from '@archon/forge';
import type { ForgeActor, ForgeGrant, forgeAccess } from './forge-access';

/**
 * Pull request delivery: the change a task produced, put in front of its user as one pull
 * request, draft or ready, that says which head it is and what evidence that head passed.
 *
 * `open` does, in order, and stops at the first refusal:
 *  1. reads the task, which must be `READY_FOR_USER` (or already `WAITING_USER_REVIEW`,
 *     for a retry or a new head);
 *  2. asks the final evidence gate for passing evidence about this exact head
 *     (`finalEvidenceGate().require`): missing, stale or tampered evidence is `gate_failed`,
 *     and nothing reaches the forge;
 *  3. authorizes `pr.view` and the writes it may need (`pr.create`, `pr.edit-body`,
 *     `pr.ready`, `pr.draft`) under the forge access policy, each with only its own
 *     credential;
 *  4. finds the task's pull request: by the number it recorded, or else by its head branch,
 *     so a create whose answer was lost is found and adopted, never created twice. Only
 *     when the forge has none does it create one, and it records the operation first;
 *  5. checks that the pull request is open, on the task's head and base branches, and that
 *     its head is the evidence head;
 *  6. sets the body to the evidence summary when it differs, and the draft state asked for;
 *  7. records it, moves the task to `WAITING_USER_REVIEW` and notifies its user, once per
 *     head, evidence and draft state.
 *
 * A forge answer that is lost, malformed or a temporary failure is `retryable`: what was
 * recorded lets the next call read the forge and carry on from what it finds.
 */

const SHA = /^[0-9a-f]{40}$/;
const MARKER = '<!-- owf:evidence -->';

/** `finalEvidenceGate(...).require`, or anything that keeps its contract. */
export interface FinalEvidenceRequirer {
  require(input: { projectId: string; taskId: string; runId: string; headSha: string }): Promise<{
    manifest: {
      headSha: string;
      policy: string;
      gates: { gateId: string; status: string; executor: string }[];
      knownGaps: string[];
      privacy: { highestSensitivity: string; restrictedArtifacts: string[] };
    };
    manifestArtifactId: string;
    manifestHash: string;
  }>;
}

/** How the factory talks to a forge: one request, with the credential it was granted. */
export interface ForgeClient {
  dispatch(request: ForgeRequest, grant: ForgeGrant): Promise<unknown>;
}

export interface PrDeliveryInput {
  actor: ForgeActor;
  projectId: string;
  taskId: string;
  runId: string;
  repo: { host: string; path: string };
  /** The branch the change is on, and the branch it is for. */
  head: string;
  base: string;
  /** The commit the branch is at, which the evidence must be about. */
  headSha: string;
  title: string;
  draft: boolean;
}

export interface PrDeliveryResult {
  number: number;
  url: string;
  headSha: string;
  draft: boolean;
  manifestHash: string;
  /** How the pull request was found: created now, or already on the forge. */
  source: 'created' | 'recorded' | 'recovered';
  status: TaskStatus;
}

interface DeliveryRow {
  repo: string;
  head_branch: string;
  base_branch: string;
  head_sha: string;
  manifest_hash: string;
  draft: number;
  status: 'creating' | 'open';
  operation_id: string;
  number: number | null;
  url: string | null;
}

type Access = ReturnType<typeof forgeAccess>;

/** The pull request body: the head and its evidence, nothing restricted by name. */
export function prEvidenceBody(
  evidence: Awaited<ReturnType<FinalEvidenceRequirer['require']>>
): string {
  const { manifest } = evidence;
  const gates = manifest.gates.map(g => `| ${g.gateId} | ${g.status} | ${g.executor} |`);
  const gaps = manifest.knownGaps.length
    ? manifest.knownGaps.map(g => `- ${g}`)
    : ['- none recorded'];
  const restricted = manifest.privacy.restrictedArtifacts.length;
  return [
    MARKER,
    `Head: \`${manifest.headSha}\``,
    `Evidence: final manifest \`${evidence.manifestArtifactId}\` (sha256 \`${evidence.manifestHash}\`), policy \`${manifest.policy}\``,
    '',
    '| Gate | Status | Executor |',
    '| --- | --- | --- |',
    ...gates,
    '',
    'Known gaps:',
    ...gaps,
    '',
    `Highest sensitivity: ${manifest.privacy.highestSensitivity}${restricted ? `; ${restricted} restricted artifact(s) kept out of this pull request` : ''}.`,
    '',
  ].join('\n');
}

const repoName = (repo: { host: string; path: string }) => `${repo.host}/${repo.path}`;

export function prDelivery(
  db: FactoryDb,
  workspaceId: string,
  options: {
    forge: ForgeClient;
    access: Access;
    evidence: FinalEvidenceRequirer;
    notifier: NotificationPort;
    /** Who is told the pull request waits for review (default `owner`). */
    recipient?: string;
    clock?: () => Date;
  }
) {
  const now = () => (options.clock ?? (() => new Date()))().toISOString();

  /** One forge call, its answer checked; null when the outcome is unknown. */
  async function call(
    request: ForgeRequest,
    grant: ForgeGrant
  ): Promise<Extract<ForgeResponse, { ok: true }>['result'] | null> {
    let raw: unknown;
    try {
      raw = await options.forge.dispatch(request, grant);
    } catch {
      return null;
    }
    const parsed = forgeResponseSchema.safeParse(raw);
    if (!parsed.success || parsed.data.operationId !== request.operationId) return null;
    const response = parsed.data;
    // Each caller takes only the answer of its own operation; any other is a lost answer.
    if (response.ok) return response.result;
    const { error, mutation } = response;
    if (
      mutation?.outcome === 'outcome_unknown' ||
      error.kind === 'timeout' ||
      error.kind === 'process_failed' ||
      error.kind === 'invalid_response' ||
      (temporaryErrorKinds as readonly string[]).includes(error.kind)
    )
      return null;
    throw new FactoryError(
      error.kind === 'conflict' ? 'conflict' : 'source_unavailable',
      `the forge refused ${request.op}: ${error.message}`,
      false,
      { op: request.op, kind: error.kind }
    );
  }

  const lost = (op: string) =>
    new FactoryError('retryable', `the forge did not say whether ${op} was applied`, true, { op });

  return {
    async open(input: PrDeliveryInput): Promise<PrDeliveryResult> {
      if (!SHA.test(input.headSha))
        throw new FactoryError('validation_failed', 'the head must be a full commit SHA');
      if (!input.head || !input.base || !input.title.trim())
        throw new FactoryError(
          'validation_failed',
          'a pull request needs a head, a base and a title'
        );

      // 1. The task, in this workspace and project.
      const tasks = await db.query<{ status: TaskStatus; version: number; external_id: string }>(
        `SELECT status, version, external_id FROM owf_tasks
          WHERE workspace_id = $1 AND project_id = $2 AND id = $3`,
        [workspaceId, input.projectId, input.taskId]
      );
      const task = tasks.rows[0];
      if (!task)
        throw new FactoryError('not_found', `task ${input.taskId} not found in this project`);
      if (task.status !== 'READY_FOR_USER' && task.status !== 'WAITING_USER_REVIEW')
        throw new FactoryError(
          'invalid_transition',
          `a task in ${task.status} is not ready for its user`,
          false,
          { status: task.status }
        );

      // 2. Passing evidence about this exact head, or nothing goes out.
      const evidence = await options.evidence.require({
        projectId: input.projectId,
        taskId: input.taskId,
        runId: input.runId,
        headSha: input.headSha,
      });
      if (evidence.manifest.headSha !== input.headSha)
        throw new FactoryError(
          'gate_failed',
          `the final evidence is about ${evidence.manifest.headSha}`
        );
      const body = prEvidenceBody(evidence);

      // 3. Each operation under its own permission.
      const grant = async (op: string) =>
        options.access.authorize({ actor: input.actor, repo: input.repo, op });
      const viewGrant = await grant('pr.view');
      const writeGrant = await grant('pr.create');
      const repo = { host: input.repo.host, path: input.repo.path };
      const name = repoName(repo);

      const rows = await db.query<DeliveryRow>(
        'SELECT * FROM owf_pr_deliveries WHERE workspace_id = $1 AND task_id = $2',
        [workspaceId, input.taskId]
      );
      const recorded = rows.rows[0];
      if (
        recorded &&
        (recorded.repo !== name ||
          recorded.head_branch !== input.head ||
          recorded.base_branch !== input.base)
      )
        throw new FactoryError(
          'conflict',
          `task ${task.external_id} already has a pull request on ${recorded.repo} ${recorded.head_branch} → ${recorded.base_branch}`
        );

      const opId = (op: string) =>
        `owf-${op}-${createHash('sha256')
          .update(`${workspaceId}:${input.taskId}:${input.headSha}:${evidence.manifestHash}:${op}`)
          .digest('hex')
          .slice(0, 32)}`;

      const byHead = async (): Promise<{ pr: ForgePrRecord; body: string } | null> => {
        const result = await call(
          {
            operationId: opId('view-head'),
            op: 'pr.view',
            selector: { kind: 'head', repo, headRepo: repo, head: input.head, base: input.base },
          },
          viewGrant
        );
        if (result === null) throw lost('pr.view');
        if (result.op !== 'pr.view') throw lost('pr.view');
        return result.value ? { pr: result.value.pr, body: result.value.body } : null;
      };

      // 4. The task's pull request: the recorded one, the one on its head, or a new one.
      let pr: ForgePrRecord;
      let current: string | null;
      let source: PrDeliveryResult['source'];
      if (recorded?.number) {
        const result = await call(
          {
            operationId: opId('view'),
            op: 'pr.view',
            selector: { kind: 'number', ref: { repo, number: recorded.number } },
          },
          viewGrant
        );
        if (result === null || result.op !== 'pr.view') throw lost('pr.view');
        if (!result.value)
          throw new FactoryError(
            'conflict',
            `pull request #${recorded.number} of ${task.external_id} is gone from the forge`
          );
        pr = result.value.pr;
        current = result.value.body;
        source = 'recorded';
      } else {
        const found = await byHead();
        if (found) {
          pr = found.pr;
          current = found.body;
          source = 'recovered';
        } else {
          const operationId = opId('create');
          const at = now();
          await db.query(
            `INSERT INTO owf_pr_deliveries (workspace_id, project_id, task_id, repo, head_branch, base_branch,
               head_sha, manifest_hash, draft, status, operation_id, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'creating', $10, $11, $11)
             ON CONFLICT (workspace_id, task_id) DO UPDATE SET
               head_sha = excluded.head_sha, manifest_hash = excluded.manifest_hash,
               draft = excluded.draft, operation_id = excluded.operation_id,
               updated_at = excluded.updated_at`,
            [
              workspaceId,
              input.projectId,
              input.taskId,
              name,
              input.head,
              input.base,
              input.headSha,
              evidence.manifestHash,
              input.draft ? 1 : 0,
              operationId,
              at,
            ]
          );
          const created = await call(
            {
              operationId,
              op: 'pr.create',
              repo,
              headRepo: repo,
              head: input.head,
              headRevision: input.headSha,
              base: input.base,
              title: input.title,
              body,
              draft: input.draft,
            },
            writeGrant
          );
          if (created !== null && created.op === 'pr.create') {
            pr = created.value.pr;
            current = body;
            source = 'created';
          } else {
            // The answer was lost: what the forge holds now says whether it was created.
            const after = await byHead();
            if (!after) throw lost('pr.create');
            pr = after.pr;
            current = after.body;
            source = 'recovered';
          }
        }
      }

      // 5. The pull request is the task's, open, at the evidence head.
      if (pr.state !== 'open')
        throw new FactoryError(
          'conflict',
          `pull request #${pr.number} of ${task.external_id} is ${pr.state}`
        );
      if (pr.head !== input.head || pr.base !== input.base)
        throw new FactoryError(
          'conflict',
          `pull request #${pr.number} is ${pr.head} → ${pr.base}, not ${input.head} → ${input.base}`
        );
      if (pr.head_revision !== input.headSha)
        throw new FactoryError(
          'gate_failed',
          `pull request #${pr.number} is at ${pr.head_revision ?? 'an unknown head'}, not the evidence head ${input.headSha}`,
          false,
          { forge: pr.head_revision, evidence: input.headSha }
        );

      // 6. The evidence summary and the draft state asked for.
      const ref = { repo, number: pr.number };
      if (current !== body) {
        const edited = await call(
          { operationId: opId('edit-body'), op: 'pr.edit-body', ref, body },
          await grant('pr.edit-body')
        );
        if (edited === null || edited.op !== 'pr.edit-body') throw lost('pr.edit-body');
        pr = edited.value.pr;
      }
      if (pr.is_draft !== input.draft) {
        const op = input.draft ? 'pr.draft' : 'pr.ready';
        const moved = await call({ operationId: opId(op), op, ref }, await grant(op));
        if (moved === null || moved.op !== op) throw lost(op);
        pr = moved.value.pr;
        if (pr.is_draft !== input.draft) throw lost(op);
      }

      // 7. Recorded, waiting for its user, and they are told.
      await db.query(
        `INSERT INTO owf_pr_deliveries (workspace_id, project_id, task_id, repo, head_branch, base_branch,
           head_sha, manifest_hash, draft, status, operation_id, number, url, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'open', $10, $11, $12, $13, $13)
         ON CONFLICT (workspace_id, task_id) DO UPDATE SET
           head_sha = excluded.head_sha, manifest_hash = excluded.manifest_hash,
           draft = excluded.draft, status = 'open', number = excluded.number,
           url = excluded.url, updated_at = excluded.updated_at`,
        [
          workspaceId,
          input.projectId,
          input.taskId,
          name,
          input.head,
          input.base,
          input.headSha,
          evidence.manifestHash,
          input.draft ? 1 : 0,
          recorded?.operation_id ?? opId('create'),
          pr.number,
          pr.url,
          now(),
        ]
      );
      let status = task.status;
      if (status === 'READY_FOR_USER') {
        await transitionTask(
          db,
          workspaceId,
          { taskId: input.taskId, expectedVersion: task.version, to: 'WAITING_USER_REVIEW' },
          { clock: options.clock }
        );
        status = 'WAITING_USER_REVIEW';
      }
      const state = input.draft ? 'draft' : 'ready';
      await options.notifier.notify(
        {
          recipient: options.recipient ?? 'owner',
          subject: `Review ${task.external_id}: pull request #${pr.number} (${state})`,
          body: `${input.title}\n${name} ${input.head} → ${input.base} at ${input.headSha}\nEvidence ${evidence.manifestArtifactId} (sha256 ${evidence.manifestHash})`,
          links: [{ label: `Pull request #${pr.number}`, url: pr.url }],
        },
        `owf-pr/${input.taskId}/${input.headSha}/${evidence.manifestHash.slice(0, 16)}/${state}`
      );
      return {
        number: pr.number,
        url: pr.url,
        headSha: input.headSha,
        draft: pr.is_draft,
        manifestHash: evidence.manifestHash,
        source,
        status,
      };
    },
  };
}
