import { FactoryError } from '@archon/factory-contracts';
import { type FactoryDb, taskRepository } from '@archon/factory-store';

/**
 * The decision and evidence view of one task (P12-01b): what was approved and on exactly
 * which revision, the gate evidence, what inference it used and cost, where it is deployed,
 * and which knowledge and harness versions shaped it.
 *
 * An approval is only good for the revision it names. When the revision has moved on (a new
 * PR head, a new delivery digest, a new commit to deploy) the approval is shown as `stale`,
 * an approval the forge withdrew as `invalidated`, and the action that would rely on it is
 * listed as disabled with the reason. The view never acts; it only says what may be done.
 *
 * `renderEvidence` wraps to the reader's width (a narrow terminal or a wide one), breaking long
 * digests too, and keeps every line labelled.
 */

export type ApprovalState = 'current' | 'stale' | 'invalidated';

export interface ApprovalView {
  kind: 'delivery' | 'pull_request' | 'deploy';
  revision: string;
  approver: string;
  at: string;
  state: ApprovalState;
  reason?: string;
  environment?: string;
}

export interface EvidenceView {
  taskId: string;
  externalId: string;
  title: string;
  approvals: ApprovalView[];
  actions: { action: string; enabled: boolean; reason: string }[];
  gates: {
    gateId: string;
    status: string;
    targetCommit: string | null;
    evidenceRefs: string[];
    policyVersion: string;
  }[];
  inference: {
    steps: {
      stepId: string;
      roleVersion: string;
      provider: string | null;
      model: string | null;
      inputTokens: number;
      outputTokens: number;
      costUsd: number | null;
    }[];
    inputTokens: number;
    outputTokens: number;
    /** Null when no step reported a cost (local models often do not). */
    costUsd: number | null;
  };
  deployments: {
    environment: string;
    provider: string;
    targetCommit: string;
    artifactDigest: string;
    status: string;
  }[];
  knowledgeVersions: string[];
  harness: { roleId: string; harnessVersion: number }[];
}

export interface CurrentRevision {
  /** The digest the delivery manifest has now. */
  deliveryDigest?: string;
  /** The commit a deployment would ship now. */
  deployCommit?: string;
}

const short = (sha: string) => sha.slice(0, 12);

export function evidenceView(db: FactoryDb, workspaceId: string) {
  const tasks = taskRepository(db, workspaceId);
  const q = <T>(sql: string, params: unknown[]) => db.query<T>(sql, params).then(r => r.rows);

  return {
    async forTask(taskId: string, current: CurrentRevision = {}): Promise<EvidenceView> {
      const found = await tasks.get(taskId);
      if (!found) throw new FactoryError('not_found', `task ${taskId} is not in this workspace`);
      const task = found.task;
      const approvals: ApprovalView[] = [];

      for (const a of await q<{ digest: string; decided_by: string; decided_at: string }>(
        'SELECT digest, decided_by, decided_at FROM owf_delivery_approvals WHERE workspace_id = $1 AND task_id = $2 ORDER BY decided_at',
        [workspaceId, taskId]
      )) {
        const stale = current.deliveryDigest !== undefined && current.deliveryDigest !== a.digest;
        approvals.push({
          kind: 'delivery',
          revision: a.digest,
          approver: a.decided_by,
          at: a.decided_at,
          state: stale ? 'stale' : 'current',
          ...(stale
            ? { reason: `the delivery is now ${short(current.deliveryDigest ?? '')}` }
            : {}),
        });
      }

      const prHead = (
        await q<{ head_sha: string }>(
          'SELECT head_sha FROM owf_pr_deliveries WHERE workspace_id = $1 AND task_id = $2',
          [workspaceId, taskId]
        )
      )[0]?.head_sha;
      for (const a of await q<{
        head_sha: string;
        approver_login: string | null;
        approver_id: string;
        approved_at: string;
        invalidated_at: string | null;
        invalidated_reason: string | null;
      }>(
        `SELECT head_sha, approver_login, approver_id, approved_at, invalidated_at, invalidated_reason FROM owf_pr_approvals
         WHERE workspace_id = $1 AND task_id = $2 ORDER BY approved_at`,
        [workspaceId, taskId]
      )) {
        const state: ApprovalState = a.invalidated_at
          ? 'invalidated'
          : prHead !== undefined && prHead !== a.head_sha
            ? 'stale'
            : 'current';
        approvals.push({
          kind: 'pull_request',
          revision: a.head_sha,
          approver: a.approver_login ?? a.approver_id,
          at: a.approved_at,
          state,
          ...(state === 'invalidated'
            ? { reason: a.invalidated_reason ?? 'withdrawn on the forge' }
            : state === 'stale'
              ? { reason: `the pull request head is now ${short(prHead ?? '')}` }
              : {}),
        });
      }

      for (const a of await q<{
        environment: string;
        target_commit: string;
        artifact_digest: string;
        approver: string;
        approved_at: string;
      }>(
        `SELECT environment, target_commit, artifact_digest, approver, approved_at FROM owf_deploy_approvals
         WHERE workspace_id = $1 AND task_id = $2 ORDER BY approved_at`,
        [workspaceId, taskId]
      )) {
        const stale =
          current.deployCommit !== undefined && current.deployCommit !== a.target_commit;
        approvals.push({
          kind: 'deploy',
          revision: `${a.target_commit} ${a.artifact_digest}`,
          approver: a.approver,
          at: a.approved_at,
          environment: a.environment,
          state: stale ? 'stale' : 'current',
          ...(stale
            ? { reason: `the commit to deploy is now ${short(current.deployCommit ?? '')}` }
            : {}),
        });
      }

      const usable = (kind: ApprovalView['kind']) =>
        approvals.find(a => a.kind === kind && a.state === 'current');
      const action = (name: string, kind: ApprovalView['kind']) => {
        const ok = usable(kind);
        const latest = [...approvals].reverse().find(a => a.kind === kind);
        return {
          action: name,
          enabled: ok !== undefined,
          reason: ok
            ? `approved on ${short(ok.revision)} by ${ok.approver}`
            : latest
              ? `disabled: the approval is ${latest.state} (${latest.reason ?? 'no reason recorded'})`
              : 'disabled: no approval yet',
        };
      };
      const actions = [
        action('deliver', 'delivery'),
        action('merge', 'pull_request'),
        action('deploy', 'deploy'),
      ];

      const runIds = (
        await q<{ id: string }>(
          'SELECT id FROM owf_task_runs WHERE workspace_id = $1 AND task_id = $2',
          [workspaceId, taskId]
        )
      ).map(r => r.id);
      const inList = (n: number) => runIds.map((_, i) => `$${i + n}`).join(', ');
      const gates =
        runIds.length === 0
          ? []
          : (
              await q<{
                gate_id: string;
                status: string;
                target_commit: string | null;
                evidence_refs: string;
                policy_version: string;
              }>(
                `SELECT gate_id, status, target_commit, evidence_refs, policy_version FROM owf_gate_results
                 WHERE workspace_id = $1 AND run_id IN (${inList(2)}) ORDER BY timestamp, gate_id`,
                [workspaceId, ...runIds]
              )
            ).map(g => ({
              gateId: g.gate_id,
              status: g.status,
              targetCommit: g.target_commit,
              evidenceRefs: JSON.parse(g.evidence_refs) as string[],
              policyVersion: g.policy_version,
            }));

      const steps =
        runIds.length === 0
          ? []
          : (
              await q<{
                step_id: string;
                role_version: string;
                provider: string | null;
                model: string | null;
                usage: string | null;
              }>(
                `SELECT step_id, role_version, provider, model, usage FROM owf_step_runs
                 WHERE workspace_id = $1 AND task_run_id IN (${inList(2)}) ORDER BY timestamp, step_id`,
                [workspaceId, ...runIds]
              )
            ).map(s => {
              const u = s.usage
                ? (JSON.parse(s.usage) as {
                    inputTokens?: number;
                    outputTokens?: number;
                    costUsd?: number;
                  })
                : {};
              return {
                stepId: s.step_id,
                roleVersion: s.role_version,
                provider: s.provider,
                model: s.model,
                inputTokens: u.inputTokens ?? 0,
                outputTokens: u.outputTokens ?? 0,
                costUsd: u.costUsd ?? null,
              };
            });
      const costs = steps.map(s => s.costUsd).filter((c): c is number => c !== null);

      const deployments = (
        await q<{
          environment: string;
          provider: string;
          target_commit: string;
          artifact_digest: string;
          status: string;
        }>(
          `SELECT environment, provider, target_commit, artifact_digest, status FROM owf_deployments
           WHERE workspace_id = $1 AND task_id = $2 ORDER BY environment`,
          [workspaceId, taskId]
        )
      ).map(d => ({
        environment: d.environment,
        provider: d.provider,
        targetCommit: d.target_commit,
        artifactDigest: d.artifact_digest,
        status: d.status,
      }));

      const snapshot = (
        await q<{ knowledge_versions: string }>(
          'SELECT knowledge_versions FROM owf_context_snapshots WHERE workspace_id = $1 AND task_id = $2 ORDER BY created_at DESC, id LIMIT 1',
          [workspaceId, taskId]
        )
      )[0];
      const knowledgeVersions = snapshot
        ? (JSON.parse(snapshot.knowledge_versions) as unknown[]).map(v =>
            typeof v === 'string' ? v : JSON.stringify(v)
          )
        : [];

      const roles = [
        ...new Set(steps.map(s => s.roleVersion.split('@')[0] ?? s.roleVersion)),
      ].sort();
      const harness: EvidenceView['harness'] = [];
      for (const roleId of roles) {
        const row = (
          await q<{ harness_version: number }>(
            `SELECT harness_version FROM owf_harness_promotions WHERE workspace_id = $1 AND project_id = $2 AND role_id = $3
             ORDER BY seq DESC LIMIT 1`,
            [workspaceId, task.projectId, roleId]
          )
        )[0];
        if (row) harness.push({ roleId, harnessVersion: Number(row.harness_version) });
      }

      return {
        taskId,
        externalId: task.externalId,
        title: task.title,
        approvals,
        actions,
        gates,
        inference: {
          steps,
          inputTokens: steps.reduce((a, s) => a + s.inputTokens, 0),
          outputTokens: steps.reduce((a, s) => a + s.outputTokens, 0),
          costUsd: costs.length === 0 ? null : costs.reduce((a, c) => a + c, 0),
        },
        deployments,
        knowledgeVersions,
        harness,
      };
    },
  };
}

/** Wrap one labelled line to `width`, indenting continuations; long tokens are broken too. */
function wrap(text: string, width: number, indent: string): string[] {
  const out: string[] = [];
  let line = '';
  const lead = text.match(/^ */)?.[0] ?? '';
  const cont = lead + indent;
  for (let word of text.trimStart().split(' ')) {
    for (;;) {
      const prefix = line === '' ? (out.length === 0 ? lead : cont) : `${line} `;
      if (prefix.length + word.length <= width) {
        line = prefix + word;
        break;
      }
      if (line !== '' && line.trim() !== '') {
        out.push(line);
        line = '';
        continue;
      }
      // The word alone does not fit: break it.
      const room = width - prefix.length;
      out.push(prefix + word.slice(0, room));
      word = word.slice(room);
      line = '';
    }
  }
  if (line.trim() !== '') out.push(line);
  return out;
}

export function renderEvidence(v: EvidenceView, options: { width?: number } = {}): string[] {
  const width = Math.max(40, Math.min(options.width ?? 100, 200));
  const raw: string[] = [`Task ${v.externalId}: ${v.title}`, 'Approvals:'];
  if (v.approvals.length === 0) raw.push('  none');
  for (const a of v.approvals)
    raw.push(
      `  Approval (${a.kind.replace('_', ' ')}${a.environment ? `, ${a.environment}` : ''}): ${a.state}; revision ${a.revision}; by ${a.approver} at ${a.at}${a.reason ? `; ${a.reason}` : ''}`
    );
  raw.push('Actions:');
  for (const x of v.actions)
    raw.push(
      `  ${x.action}: ${x.enabled ? 'enabled' : 'disabled'}; ${x.reason.replace(/^disabled: /, '')}`
    );
  raw.push(`Gates: ${v.gates.length === 0 ? 'none' : v.gates.length}`);
  for (const g of v.gates)
    raw.push(
      `  Gate ${g.gateId}: ${g.status}; commit ${g.targetCommit ?? 'none'}; policy ${g.policyVersion}; evidence ${g.evidenceRefs.join(', ') || 'none'}`
    );
  raw.push(
    `Inference: ${v.inference.steps.length} steps; ${v.inference.inputTokens} input tokens; ${v.inference.outputTokens} output tokens; cost ${v.inference.costUsd === null ? 'not reported' : `${v.inference.costUsd.toFixed(4)} USD`}`
  );
  for (const s of v.inference.steps)
    raw.push(
      `  Step ${s.stepId} (${s.roleVersion}): ${s.provider ?? 'unknown provider'} ${s.model ?? 'unknown model'}; ${s.inputTokens} in, ${s.outputTokens} out; cost ${s.costUsd === null ? 'not reported' : `${s.costUsd} USD`}`
    );
  raw.push(`Deployments: ${v.deployments.length === 0 ? 'none' : v.deployments.length}`);
  for (const d of v.deployments)
    raw.push(
      `  Deployment ${d.environment}: ${d.status}; ${d.provider}; commit ${d.targetCommit}; artifact ${d.artifactDigest}`
    );
  raw.push(
    `Knowledge versions: ${v.knowledgeVersions.length === 0 ? 'none' : v.knowledgeVersions.join(', ')}`
  );
  raw.push(
    `Harness versions: ${v.harness.length === 0 ? 'none' : v.harness.map(h => `${h.roleId} v${h.harnessVersion}`).join(', ')}`
  );
  return raw.flatMap(line => wrap(line, width, '    '));
}
