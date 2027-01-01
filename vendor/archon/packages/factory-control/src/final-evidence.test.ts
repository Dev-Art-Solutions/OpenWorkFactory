import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type FinalEvidencePolicy,
  buildPolicySchema,
  finalEvidencePolicySchema,
  newId,
} from '@archon/factory-contracts';
import { buildPolicyHash, buildRunner, gateRecorder } from '@archon/factory-adapters';
import { LocalArtifactStore, artifactRepository, claimService } from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { finalEvidenceGate, finalEvidencePolicyHash } from './index';
import { cleanupFixtures, factoryFixture } from './test-utils';

setDefaultTimeout(60_000);

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTempTree(root);
  await cleanupFixtures();
});

const BUILD = { name: 'owf-build', version: '1.0.0' };
const FACTORY = { name: 'owf-factory', version: '1.0.0' };

const policy: FinalEvidencePolicy = finalEvidencePolicySchema.parse({
  id: 'web-final',
  version: 1,
  trustedExecutors: ['owf-build@1.0.0', 'owf-factory@1.0.0'],
  required: [{ gateId: 'G2:build' }, { gateId: 'G3:review' }, { gateId: 'G6:docs' }],
});

const buildPolicy = buildPolicySchema.parse({
  id: 'web-build',
  version: 1,
  steps: [
    {
      name: 'build',
      gate: 'G2',
      argv: [process.execPath, '-e', 'console.log("built")'],
      timeoutMs: 30_000,
      required: true,
    },
  ],
});

/** A task run on a real repository, with the trusted build, review and docs results at h1. */
async function scene(name: string) {
  const f = await factoryFixture(name);
  const root = mkdtempSync(join(tmpdir(), `owf-${name}-`));
  roots.push(root);
  const repo = join(root, 'repo');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        repo,
        '-c',
        'user.name=owf-test',
        '-c',
        'user.email=owf-test@example.invalid',
        ...args,
      ],
      {
        encoding: 'utf8',
      }
    ).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'app.ts'), 'export const ok = true;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'h1');
  const h1 = git('rev-parse', 'HEAD');
  const project = await f.project('web');
  const taskId = await f.task(project.id);
  const claim = await claimService(f.db, f.ws, { clock: f.clock }).claim({
    taskId,
    owner: 'developer',
    expectedVersion: 1,
    leaseMs: 600_000,
    workflowVersion: 'engineering@1',
    contextSnapshotId: newId(),
  });
  const storeRoot = join(root, 'artifacts');
  const store = await LocalArtifactStore.open(storeRoot, { maxBytes: 10_000_000 });
  const artifacts = artifactRepository(f.db, store, f.ws, { clock: f.clock });
  const ids = { projectId: project.id, taskId, runId: claim.runId };
  const recorder = (executor = FACTORY) =>
    gateRecorder(f.db, f.ws, { artifacts, executor, clock: f.clock });
  const record = async (
    check: 'review' | 'docs',
    commit: string,
    status: 'PASS' | 'FAIL' | 'BLOCKED' | 'SKIPPED_BY_POLICY' = 'PASS',
    executor = FACTORY
  ) => {
    f.advance(1000);
    return recorder(executor).record({
      ...ids,
      gate: check === 'review' ? 'G3' : 'G6',
      check,
      status,
      commit,
      policyVersion: `${check}@1`,
      commandRef: `factory://${check}`,
      result: { status, findings: [] },
    });
  };
  const build = () => {
    f.advance(1000);
    return buildRunner(f.db, f.ws, { artifacts, executor: BUILD, clock: f.clock }).run({
      ...ids,
      worktree: repo,
      commit: git('rev-parse', 'HEAD'),
      policy: buildPolicy,
      approvedPolicyHash: buildPolicyHash(buildPolicy),
    });
  };
  const gate = finalEvidenceGate(f.db, f.ws, { artifacts });
  const evaluate = (headSha: string, p: unknown = policy, knownGaps?: string[]) =>
    gate.evaluate({
      ...ids,
      headSha,
      policy: p,
      approvedPolicyHash: finalEvidencePolicyHash(finalEvidencePolicySchema.parse(p)),
      knownGaps,
    });
  /** A row written straight into the table, as something other than a trusted check would. */
  const forge = async (
    gateId: string,
    commit: string,
    refs: string[],
    status = 'passed',
    executor = 'owf-factory@1.0.0'
  ) => {
    f.advance(1000);
    await f.db.query(
      `INSERT INTO owf_gate_results (id, workspace_id, project_id, run_id, gate_id, status,
        trusted_executor, command_ref, evidence_refs, target_commit, policy_version, timestamp)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'factory://forged', $8, $9, 'forged@1', $10)`,
      [
        newId(),
        f.ws,
        project.id,
        claim.runId,
        gateId,
        status,
        executor,
        JSON.stringify(refs),
        commit,
        f.clock().toISOString(),
      ]
    );
  };
  const all = async (h: string) => {
    await build();
    const review = await record('review', h);
    const docs = await record('docs', h);
    return { review, docs };
  };
  return {
    f,
    repo,
    git,
    h1,
    ids,
    artifacts,
    storeRoot,
    store,
    record,
    build,
    evaluate,
    forge,
    all,
    gate,
  };
}

const kinds = (r: { problems: { kind: string; gateId: string }[] }) =>
  r.problems.map(p => [p.kind, p.gateId]);

describe('final evidence gate', () => {
  test('every required trusted check at the exact head passes, with a manifest of digests', async () => {
    const s = await scene('final-pass');
    await s.all(s.h1);
    const result = await s.evaluate(s.h1, policy, ['no load test']);
    expect(result.problems).toEqual([]);
    expect(result.status).toBe('PASS');
    const m = result.manifest;
    expect(m?.headSha).toBe(s.h1);
    expect(m?.policy).toBe('web-final@1');
    expect(m?.gates.map(g => [g.gateId, g.status, g.executor])).toEqual([
      ['G2:build', 'passed', 'owf-build@1.0.0'],
      ['G3:review', 'passed', 'owf-factory@1.0.0'],
      ['G6:docs', 'passed', 'owf-factory@1.0.0'],
    ]);
    const build = m?.gates[0].artifacts.map(a => a.type).sort();
    expect(build).toEqual(['build-log', 'gate-evidence']);
    for (const g of m?.gates ?? [])
      for (const a of g.artifacts) expect((await s.artifacts.get(a.id))?.sha256).toBe(a.sha256);
    expect(m?.knownGaps).toEqual(['no load test']);
    expect(m?.privacy).toEqual({ highestSensitivity: 'internal', restrictedArtifacts: [] });
    // The manifest is kept, and its hash is the hash of what was kept.
    const saved = await s.artifacts.get(result.manifestArtifactId ?? '');
    expect(saved?.type).toBe('final-manifest');
    expect(saved?.sha256).toBe(result.manifestHash);
  });

  test('a missing required check blocks', async () => {
    const s = await scene('final-missing');
    await s.build();
    await s.record('review', s.h1);
    const result = await s.evaluate(s.h1);
    expect(result.status).toBe('BLOCKED');
    expect(kinds(result)).toEqual([['missing', 'G6:docs']]);
    expect(result.manifest).toBeUndefined();
  });

  test('results about an earlier commit are stale: a new head needs every check again', async () => {
    const s = await scene('final-stale');
    await s.all(s.h1);
    writeFileSync(join(s.repo, 'README.md'), '# Web\n');
    s.git('add', '.');
    s.git('commit', '-q', '-m', 'docs only');
    const h2 = s.git('rev-parse', 'HEAD');
    const stale = await s.evaluate(h2);
    expect(stale.status).toBe('BLOCKED');
    expect(stale.problems).toEqual([
      { kind: 'stale', gateId: 'G2:build', commits: [s.h1] },
      { kind: 'stale', gateId: 'G3:review', commits: [s.h1] },
      { kind: 'stale', gateId: 'G6:docs', commits: [s.h1] },
    ]);
    await s.all(h2);
    expect((await s.evaluate(h2)).status).toBe('PASS');
    // The old head's results still describe the old head only.
    expect((await s.evaluate(s.h1)).status).toBe('PASS');
  });

  test('a failed check fails; the latest result at the head is the one that counts', async () => {
    const s = await scene('final-failed');
    await s.all(s.h1);
    await s.record('review', s.h1, 'FAIL');
    const failed = await s.evaluate(s.h1);
    expect(failed.status).toBe('FAIL');
    expect(kinds(failed)).toEqual([['failed', 'G3:review']]);
    await s.record('review', s.h1, 'PASS');
    expect((await s.evaluate(s.h1)).status).toBe('PASS');
  });

  test('an unfinished check blocks; a skip counts only where the policy allows it', async () => {
    const s = await scene('final-skip');
    await s.build();
    await s.record('review', s.h1, 'BLOCKED');
    await s.record('docs', s.h1, 'SKIPPED_BY_POLICY');
    const result = await s.evaluate(s.h1);
    expect(result.status).toBe('FAIL');
    expect(result.problems).toEqual([
      { kind: 'not_passed', gateId: 'G3:review', status: 'error' },
      { kind: 'skip_not_allowed', gateId: 'G6:docs' },
    ]);
    const lenient = {
      ...policy,
      required: [{ gateId: 'G2:build' }, { gateId: 'G6:docs', allowSkip: true }],
    };
    expect((await s.evaluate(s.h1, lenient)).status).toBe('PASS');
    const reviewOnly = { ...policy, required: [{ gateId: 'G3:review' }] };
    const blocked = await s.evaluate(s.h1, reviewOnly);
    expect(blocked.status).toBe('BLOCKED');
    expect(kinds(blocked)).toEqual([['not_passed', 'G3:review']]);
  });

  test('a result from an executor the policy does not trust fails', async () => {
    const s = await scene('final-untrusted');
    await s.build();
    await s.record('review', s.h1, 'PASS', { name: 'developer-agent', version: '1.0.0' });
    await s.record('docs', s.h1);
    const result = await s.evaluate(s.h1);
    expect(result.status).toBe('FAIL');
    expect(result.problems).toEqual([
      { kind: 'untrusted_executor', gateId: 'G3:review', executor: 'developer-agent@1.0.0' },
    ]);
  });

  test('fake rows fail: no evidence, evidence of another run, or only an artifact that binds nothing', async () => {
    const s = await scene('final-fake');
    const build = await s.build();
    const { docs } = await s.all(s.h1);
    // A passing review row with nothing behind it.
    await s.forge('G3:review', s.h1, []);
    let result = await s.evaluate(s.h1);
    expect(result.status).toBe('FAIL');
    expect(kinds(result)).toEqual([['no_evidence', 'G3:review']]);
    // One that points at an artifact this run does not have.
    await s.forge('G3:review', s.h1, [newId()]);
    result = await s.evaluate(s.h1);
    expect(kinds(result)).toEqual([['artifact_missing', 'G3:review']]);
    // One that points only at a build log: real bytes, but nothing says what they prove.
    await s.forge('G3:review', s.h1, [build.steps[0].logArtifactId]);
    result = await s.evaluate(s.h1);
    expect(kinds(result)).toEqual([['no_evidence', 'G3:review']]);
    // One that borrows the docs record: it records another gate.
    await s.forge('G3:review', s.h1, [docs.recordArtifactId]);
    result = await s.evaluate(s.h1);
    expect(result.problems).toEqual([
      {
        kind: 'evidence_mismatch',
        gateId: 'G3:review',
        artifactId: docs.recordArtifactId,
        reason: 'it is a record of G6:docs',
      },
    ]);
  });

  test('an untrusted row with nothing behind it reports both', async () => {
    const s = await scene('final-fake-both');
    await s.all(s.h1);
    await s.forge('G3:review', s.h1, [], 'passed', 'developer-agent@1.0.0');
    const result = await s.evaluate(s.h1);
    expect(kinds(result)).toEqual([
      ['untrusted_executor', 'G3:review'],
      ['no_evidence', 'G3:review'],
    ]);
  });

  test('evidence of an earlier run of the same task does not count for this run', async () => {
    const s = await scene('final-other-run');
    await s.all(s.h1);
    const earlier = newId();
    await s.f.db.query(
      `INSERT INTO owf_task_runs (id, workspace_id, project_id, task_id, generation, workflow_version, status,
         attempt, started_at, context_snapshot_id)
       VALUES ($1, $2, $3, $4, 0, 'engineering@1', 'failed', 9, $5, $6)`,
      [earlier, s.f.ws, s.ids.projectId, s.ids.taskId, s.f.clock().toISOString(), newId()]
    );
    const elsewhere = await gateRecorder(s.f.db, s.f.ws, {
      artifacts: s.artifacts,
      executor: FACTORY,
    }).record({
      ...s.ids,
      runId: earlier,
      gate: 'G3',
      check: 'review',
      status: 'PASS',
      commit: s.h1,
      policyVersion: 'review@1',
      commandRef: 'factory://review',
      result: {},
    });
    await s.forge('G3:review', s.h1, [elsewhere.recordArtifactId]);
    const result = await s.evaluate(s.h1);
    expect(result.problems).toEqual([
      { kind: 'artifact_missing', gateId: 'G3:review', artifactId: elsewhere.recordArtifactId },
    ]);
  });

  test('a row that contradicts its own evidence fails', async () => {
    const s = await scene('final-mismatch');
    await s.build();
    const failedReview = await s.record('review', s.h1, 'FAIL');
    await s.record('docs', s.h1);
    // The record says FAIL; a row claiming PASS with it is a lie.
    await s.forge('G3:review', s.h1, [failedReview.recordArtifactId]);
    let result = await s.evaluate(s.h1);
    expect(result.problems).toEqual([
      {
        kind: 'evidence_mismatch',
        gateId: 'G3:review',
        artifactId: failedReview.recordArtifactId,
        reason: 'it says FAIL',
      },
    ]);
    // A row about h1 whose record is about another commit.
    const old = await s.record('review', 'a'.repeat(40));
    await s.forge('G3:review', s.h1, [old.recordArtifactId]);
    result = await s.evaluate(s.h1);
    expect(result.problems[0]).toMatchObject({
      kind: 'evidence_mismatch',
      reason: `it is about ${'a'.repeat(40)}`,
    });
    // A record kept by another executor than the row names.
    const own = await s.record('review', s.h1);
    await s.forge('G3:review', s.h1, [own.recordArtifactId], 'passed', 'owf-build@1.0.0');
    result = await s.evaluate(s.h1);
    expect(result.problems[0]).toMatchObject({ reason: 'it was recorded by owf-factory@1.0.0' });
  });

  test('build evidence must agree with its row and carry its own log', async () => {
    const s = await scene('final-build');
    const run = await s.build();
    await s.record('review', s.h1);
    await s.record('docs', s.h1);
    const step = run.steps[0];
    // Build evidence offered for another gate.
    await s.forge('G3:review', s.h1, [step.evidenceArtifactId, step.logArtifactId]);
    let result = await s.evaluate(s.h1);
    expect(result.problems).toEqual([
      {
        kind: 'evidence_mismatch',
        gateId: 'G3:review',
        artifactId: step.evidenceArtifactId,
        reason: 'it is evidence for G2',
      },
    ]);
    await s.record('review', s.h1);
    // Build evidence under the name of another trusted executor than the one that ran it.
    await s.forge(
      'G2:build',
      s.h1,
      [step.evidenceArtifactId, step.logArtifactId],
      'passed',
      'owf-factory@1.0.0'
    );
    result = await s.evaluate(s.h1);
    expect(result.problems).toEqual([
      {
        kind: 'evidence_mismatch',
        gateId: 'G2:build',
        artifactId: step.evidenceArtifactId,
        reason: 'it was run by owf-build@1.0.0',
      },
    ]);
    // The evidence record without the log it names.
    await s.forge('G2:build', s.h1, [step.evidenceArtifactId], 'passed', 'owf-build@1.0.0');
    result = await s.evaluate(s.h1);
    expect(result.problems).toEqual([
      {
        kind: 'evidence_mismatch',
        gateId: 'G2:build',
        artifactId: step.evidenceArtifactId,
        reason: 'its log is not part of the result',
      },
    ]);
    // With another log in its place.
    const other = await s.artifacts.save({
      ...s.ids,
      type: 'gate-log',
      name: 'other.log',
      mime: 'text/plain',
      sensitivity: 'internal',
      createdBy: 'owf-build',
      retentionPolicy: '90d',
      bytes: new TextEncoder().encode('all good\n'),
    });
    const real = await s.artifacts.get(step.logArtifactId);
    expect(real).toBeDefined();
    await s.f.db.query('UPDATE owf_artifacts SET id = $1 WHERE id = $2', [
      `${step.logArtifactId}-moved`,
      step.logArtifactId,
    ]);
    await s.f.db.query('UPDATE owf_artifacts SET id = $1 WHERE id = $2', [
      step.logArtifactId,
      other.id,
    ]);
    await s.forge(
      'G2:build',
      s.h1,
      [step.evidenceArtifactId, step.logArtifactId],
      'passed',
      'owf-build@1.0.0'
    );
    result = await s.evaluate(s.h1);
    expect(result.problems).toEqual([
      {
        kind: 'evidence_mismatch',
        gateId: 'G2:build',
        artifactId: step.evidenceArtifactId,
        reason: 'its log is not the output it recorded',
      },
    ]);
    // A row that says passed for a build whose evidence says FAIL, by another executor.
    await s.forge('G2:build', s.h1, [step.evidenceArtifactId], 'failed', 'owf-build@1.0.0');
    result = await s.evaluate(s.h1);
    expect(kinds(result)).toContainEqual(['failed', 'G2:build']);
    expect(result.problems).toContainEqual(
      expect.objectContaining({ kind: 'evidence_mismatch', reason: 'it says PASS' })
    );
  });

  test('an artifact whose bytes changed after it was recorded is tampered', async () => {
    const s = await scene('final-tampered');
    const { docs } = await s.all(s.h1);
    const artifact = await s.artifacts.get(docs.recordArtifactId);
    writeFileSync(join(s.storeRoot, ...(artifact?.storageRef ?? '').split('/')), '{"forged":true}');
    const result = await s.evaluate(s.h1);
    expect(result.status).toBe('FAIL');
    expect(kinds(result)).toEqual([['artifact_tampered', 'G6:docs']]);
  });

  test("the policy must be the approved one; the head exact; the run the task's, in this workspace", async () => {
    const s = await scene('final-refusals');
    await s.all(s.h1);
    const changed = { ...policy, required: [{ gateId: 'G2:build' }] };
    await expect(
      s.gate.evaluate({
        ...s.ids,
        headSha: s.h1,
        policy: changed,
        approvedPolicyHash: finalEvidencePolicyHash(policy),
      })
    ).rejects.toMatchObject({ code: 'policy_denied' });
    await expect(s.evaluate(s.h1.slice(0, 12))).rejects.toMatchObject({
      code: 'validation_failed',
    });
    await expect(
      s.gate.evaluate({
        ...s.ids,
        taskId: newId(),
        headSha: s.h1,
        policy,
        approvedPolicyHash: finalEvidencePolicyHash(policy),
      })
    ).rejects.toMatchObject({ code: 'not_found' });
    // Another workspace on the same database sees neither the run nor its rows.
    const other = finalEvidenceGate(s.f.db, newId(), { artifacts: s.artifacts });
    await expect(
      other.evaluate({
        ...s.ids,
        headSha: s.h1,
        policy,
        approvedPolicyHash: finalEvidencePolicyHash(policy),
      })
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(() =>
      finalEvidencePolicySchema.parse({
        ...policy,
        required: [{ gateId: 'G3:review' }, { gateId: 'G3:review' }],
      })
    ).toThrow('listed twice');
  });

  test('publishing requires the latest passing manifest, intact, at the head, with nothing after it', async () => {
    const s = await scene('final-require');
    const need = (headSha = s.h1) => s.gate.require({ ...s.ids, headSha });
    await s.all(s.h1);
    await expect(need()).rejects.toMatchObject({
      code: 'gate_failed',
      message: 'there is no passing final evidence for this run',
    });
    // A failing evaluation leaves nothing to publish with.
    await s.record('review', s.h1, 'FAIL');
    expect((await s.evaluate(s.h1)).status).toBe('FAIL');
    await expect(need()).rejects.toMatchObject({ code: 'gate_failed' });
    await s.record('review', s.h1);
    s.f.advance(1000);
    const passed = await s.evaluate(s.h1);
    const ok = await need();
    expect(ok.manifestArtifactId).toBe(passed.manifestArtifactId as string);
    expect(ok.manifestHash).toBe(passed.manifestHash as string);
    expect(ok.manifest.headSha).toBe(s.h1);
    // Another head is not covered by it.
    await expect(need('b'.repeat(40))).rejects.toMatchObject({
      code: 'gate_failed',
      details: { evidence: s.h1 },
    });
    // A result recorded after it, even a passing one, makes it stale until evaluated again.
    await s.record('docs', s.h1);
    await expect(need()).rejects.toMatchObject({
      code: 'gate_failed',
      details: { gates: ['G6:docs'] },
    });
    s.f.advance(1000);
    const again = await s.evaluate(s.h1);
    expect((await need()).manifestArtifactId).toBe(again.manifestArtifactId as string);
    // A manifest whose bytes changed is refused.
    const saved = await s.artifacts.get(again.manifestArtifactId as string);
    writeFileSync(
      join(s.storeRoot, ...(saved?.storageRef ?? '').split('/')),
      '{"kind":"final-evidence"}'
    );
    await expect(need()).rejects.toMatchObject({
      code: 'gate_failed',
      message: 'the final evidence does not match its digest',
    });
  });

  test('the recorder keeps only full commits and artifacts of the same run', async () => {
    const s = await scene('final-recorder');
    const rec = gateRecorder(s.f.db, s.f.ws, { artifacts: s.artifacts, executor: FACTORY });
    const base = {
      ...s.ids,
      gate: 'G6' as const,
      check: 'docs',
      status: 'PASS' as const,
      policyVersion: 'docs@1',
      commandRef: 'factory://docs',
      result: {},
    };
    await expect(rec.record({ ...base, commit: s.h1.slice(0, 7) })).rejects.toMatchObject({
      code: 'validation_failed',
    });
    await expect(rec.record({ ...base, commit: s.h1, check: 'docs check' })).rejects.toMatchObject({
      code: 'validation_failed',
    });
    await expect(
      rec.record({ ...base, commit: s.h1, evidenceArtifactIds: [newId()] })
    ).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});
