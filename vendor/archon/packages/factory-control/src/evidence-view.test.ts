import { afterEach, describe, expect, test } from 'bun:test';
import { newId } from '@archon/factory-contracts';
import { claimService, taskRepository } from '@archon/factory-store';
import { evidenceView, renderEvidence } from './evidence-view';
import { harnessRegistry } from './harness-registry';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

afterEach(cleanupFixtures);

const C1 = 'a'.repeat(40);
const C2 = 'b'.repeat(40);
const D1 = 'd'.repeat(64);
const D2 = 'e'.repeat(64);
const ART = `sha256:${'f'.repeat(64)}`;

async function setup() {
  const f = await factoryFixture('evidence');
  const p = await f.project('web');
  const id = newId();
  const stamp = f.clock().toISOString();
  await taskRepository(f.db, f.ws).create({
    schemaVersion: 1,
    id,
    workspaceId: f.ws,
    projectId: p.id,
    sourceType: 'local',
    externalId: 'T-1',
    externalVersion: '1',
    title: 'Add login',
    description: '',
    type: 'feature',
    priority: 'p2',
    risk: 'low',
    acceptanceCriteria: [],
    dependencies: [],
    status: 'READY',
    generation: 0,
    createdAt: stamp,
    updatedAt: stamp,
  });
  const claim = await claimService(f.db, f.ws, { clock: f.clock }).claim({
    taskId: id,
    owner: 'worker',
    expectedVersion: 1,
    leaseMs: 600_000,
    workflowVersion: 'build@1',
    contextSnapshotId: newId(),
  });
  const sql = (s: string, params: unknown[]) => f.db.query(s, params);
  return { ...f, p, id, claim, sql, stamp, view: evidenceView(f.db, f.ws) };
}

/** Everything a delivered, deployed task leaves behind. */
async function seed(s: Awaited<ReturnType<typeof setup>>) {
  const { sql, ws, p, id, claim, stamp } = s;
  await sql(
    `INSERT INTO owf_step_runs (id, workspace_id, project_id, task_run_id, step_id, role_version, state, provider, model, usage, timestamp)
     VALUES ($1, $2, $3, $4, 'implement', 'engineer@3', 'succeeded', 'ollama', 'inkling-2-mini', $5, $6),
            ($7, $2, $3, $4, 'review', 'reviewer@1', 'succeeded', 'anthropic', 'claude', $8, $6)`,
    [
      newId(),
      ws,
      p.id,
      claim.runId,
      JSON.stringify({ inputTokens: 1200, outputTokens: 300 }),
      stamp,
      newId(),
      JSON.stringify({ inputTokens: 800, outputTokens: 100, costUsd: 0.0125 }),
    ]
  );
  await sql(
    `INSERT INTO owf_gate_results (id, workspace_id, project_id, run_id, gate_id, status, trusted_executor, command_ref, evidence_refs, target_commit, policy_version, timestamp)
     VALUES ($1, $2, $3, $4, 'unit-tests', 'passed', 'local', 'cmd://bun-test', $5, $6, 'gates@2', $7)`,
    [newId(), ws, p.id, claim.runId, JSON.stringify(['artifact://junit/1']), C1, stamp]
  );
  await sql(
    'INSERT INTO owf_delivery_approvals (id, workspace_id, task_id, digest, decided_by, decided_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [newId(), ws, id, D1, 'owner', stamp]
  );
  await sql(
    `INSERT INTO owf_pr_approvals (id, workspace_id, project_id, task_id, number, head_sha, review_id, approver_host, approver_id, approver_login, policy_version, generation, approved_at)
     VALUES ($1, $2, $3, $4, 7, $5, 'r1', 'github.com', '42', 'reviewer', 'pr@1', 0, $6)`,
    [newId(), ws, p.id, id, C1, stamp]
  );
  await sql(
    `INSERT INTO owf_deploy_approvals (workspace_id, id, project_id, task_id, environment, target_commit, artifact_digest, policy_id, policy_version, approver, approved_at)
     VALUES ($1, $2, $3, $4, 'staging', $5, $6, 'deploy', 1, 'owner', $7)`,
    [ws, newId(), p.id, id, C1, ART, stamp]
  );
  await sql(
    `INSERT INTO owf_deployments (workspace_id, project_id, task_id, environment, provider, target_commit, artifact_digest, idempotency_key, policy_id, policy_version, status, created_at, updated_at)
     VALUES ($1, $2, $3, 'staging', 'local-staging', $4, $5, 'k1', 'deploy', 1, 'succeeded', $6, $6)`,
    [ws, p.id, id, C1, ART, stamp]
  );
  await sql(
    `INSERT INTO owf_context_snapshots (id, workspace_id, project_id, task_id, source_version, policy_version, knowledge_versions, created_at)
     VALUES ($1, $2, $3, $4, '1', 'p@1', $5, $6)`,
    [newId(), ws, p.id, id, JSON.stringify(['handbook/testing@4', 'adr/0007@1']), stamp]
  );
  await harnessRegistry(s.db, ws, {
    policy: { approvers: [], securityReviewers: [] },
    clock: s.clock,
  }).registerBaseline({
    projectId: p.id,
    roleId: 'engineer',
    roleVersion: 3,
    files: { 'system_prompt.md': 'x' },
    by: 'owner',
  });
}

describe('decision and evidence view', () => {
  test('exact revisions, gate evidence, inference and cost, deployment, knowledge and harness versions', async () => {
    const s = await setup();
    await seed(s);
    const v = await s.view.forTask(s.id, { deliveryDigest: D1, deployCommit: C1 });
    expect(v.approvals.map(a => [a.kind, a.state, a.revision])).toEqual([
      ['delivery', 'current', D1],
      ['pull_request', 'current', C1],
      ['deploy', 'current', `${C1} ${ART}`],
    ]);
    expect(v.actions.map(a => [a.action, a.enabled])).toEqual([
      ['deliver', true],
      ['merge', true],
      ['deploy', true],
    ]);
    expect(v.gates).toEqual([
      {
        gateId: 'unit-tests',
        status: 'passed',
        targetCommit: C1,
        evidenceRefs: ['artifact://junit/1'],
        policyVersion: 'gates@2',
      },
    ]);
    expect(v.inference).toMatchObject({ inputTokens: 2000, outputTokens: 400, costUsd: 0.0125 });
    expect(v.inference.steps.map(x => [x.stepId, x.model, x.costUsd])).toEqual([
      ['implement', 'inkling-2-mini', null],
      ['review', 'claude', 0.0125],
    ]);
    expect(v.deployments).toEqual([
      {
        environment: 'staging',
        provider: 'local-staging',
        targetCommit: C1,
        artifactDigest: ART,
        status: 'succeeded',
      },
    ]);
    expect(v.knowledgeVersions).toEqual(['handbook/testing@4', 'adr/0007@1']);
    expect(v.harness).toEqual([{ roleId: 'engineer', harnessVersion: 1 }]); // the reviewer has no harness yet
    await failsWith(s.view.forTask(newId()), 'not_found');
  });

  test('stale and invalidated approvals disable the action that relies on them', async () => {
    const s = await setup();
    await seed(s);
    // The delivery and the commit to deploy moved on; the PR got a new head.
    await s.sql(
      `INSERT INTO owf_pr_deliveries (workspace_id, project_id, task_id, repo, head_branch, base_branch, head_sha, manifest_hash, draft, status, operation_id, created_at, updated_at)
       VALUES ($1, $2, $3, 'acme/web', 'owf/t-1', 'main', $4, $5, 0, 'open', 'op1', $6, $6)`,
      [s.ws, s.p.id, s.id, C2, D2, s.stamp]
    );
    const v = await s.view.forTask(s.id, { deliveryDigest: D2, deployCommit: C2 });
    expect(v.approvals.map(a => [a.kind, a.state])).toEqual([
      ['delivery', 'stale'],
      ['pull_request', 'stale'],
      ['deploy', 'stale'],
    ]);
    expect(v.approvals[1]?.reason).toBe(`the pull request head is now ${C2.slice(0, 12)}`);
    expect(v.actions.every(a => !a.enabled)).toBe(true);
    expect(v.actions[0]?.reason).toBe(
      `disabled: the approval is stale (the delivery is now ${D2.slice(0, 12)})`
    );

    await s.sql(
      "UPDATE owf_pr_approvals SET invalidated_at = $2, invalidated_reason = 'dismissed by reviewer' WHERE task_id = $1",
      [s.id, s.stamp]
    );
    await s.sql('UPDATE owf_pr_deliveries SET head_sha = $2 WHERE task_id = $1', [s.id, C1]);
    const w = await s.view.forTask(s.id, { deliveryDigest: D1, deployCommit: C1 });
    expect(w.approvals.map(a => a.state)).toEqual(['current', 'invalidated', 'current']);
    expect(w.actions.map(a => [a.action, a.enabled])).toEqual([
      ['deliver', true],
      ['merge', false],
      ['deploy', true],
    ]);
    expect(w.actions[1]?.reason).toBe(
      'disabled: the approval is invalidated (dismissed by reviewer)'
    );

    const empty = await s.view.forTask(s.id);
    expect(empty.approvals.map(a => a.state)).toEqual(['current', 'invalidated', 'current']); // nothing to compare against
    const bare = await setup();
    const none = await bare.view.forTask(bare.id);
    expect(none.actions.map(a => a.reason)).toEqual([
      'disabled: no approval yet',
      'disabled: no approval yet',
      'disabled: no approval yet',
    ]);
    expect(none.inference.costUsd).toBeNull();
  });

  test('responsive text: wraps to the width, breaks long digests, loses nothing', async () => {
    const s = await setup();
    await seed(s);
    const v = await s.view.forTask(s.id, { deliveryDigest: D2, deployCommit: C1 });
    const wide = renderEvidence(v, { width: 200 });
    const narrow = renderEvidence(v, { width: 40 });
    for (const line of narrow) expect(line.length).toBeLessThanOrEqual(40);
    for (const line of wide) expect(line.length).toBeLessThanOrEqual(200);
    expect(narrow.length).toBeGreaterThan(wide.length);
    const squash = (lines: string[]) => lines.join('').replace(/\s+/g, '');
    expect(squash(narrow)).toBe(squash(wide)); // same content, only wrapped
    expect(wide).toContain(
      `  deliver: disabled; the approval is stale (the delivery is now ${D2.slice(0, 12)})`
    );
    expect(wide).toContain(
      'Inference: 2 steps; 2000 input tokens; 400 output tokens; cost 0.0125 USD'
    );
    expect(wide).toContain('Knowledge versions: handbook/testing@4, adr/0007@1');
    expect(wide).toContain('Harness versions: engineer v1');
    // Clamped to [40, 200]: a tiny width renders as 40, a huge one as 200.
    expect(renderEvidence(v, { width: 10 })).toEqual(narrow);
    expect(renderEvidence(v, { width: 5000 })).toEqual(wide);
    const longTitle = renderEvidence({ ...v, title: 'x'.repeat(300) }, { width: 5000 });
    expect(Math.max(...longTitle.map(l => l.length))).toBe(200);
    for (const line of narrow) expect(line).not.toMatch(/\u001b\[|\t/);
  });
});
