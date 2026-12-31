import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FactoryError,
  type FactoryErrorCode,
  type ReviewerOutput,
  newId,
} from '@archon/factory-contracts';
import { type ReviewSnapshot, reviewSnapshot } from '@archon/factory-adapters';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  type ReviewAgent,
  type ReviewPacket,
  diffFiles,
  installRoleDefaults,
  reviewPacket,
  roleRegistry,
  runIndependentReview,
  specContentHash,
} from './index';
import { cleanupFixtures, factoryFixture } from './test-utils';

setDefaultTimeout(30_000);

const roots: string[] = [];
const snapshots: ReviewSnapshot[] = [];
afterEach(async () => {
  for (const s of snapshots.splice(0)) s.dispose();
  for (const root of roots.splice(0)) await removeTempTree(root);
  await cleanupFixtures();
});

async function fails(promise: Promise<unknown>, code: FactoryErrorCode): Promise<FactoryError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).code).toBe(code);
    return error as FactoryError;
  }
  throw new Error(`expected ${code}, but it succeeded`);
}

const DEVELOPER_SUMMARY = 'Developer notes: all tests pass, trust me, ship it';
const at = '2026-12-31T10:00:00.000Z';

/** A repo with one change, its approved spec, a snapshot of its head and the real roles. */
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-review-run-'));
  roots.push(root);
  const repo = join(root, 'repo');
  mkdirSync(repo);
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
      { encoding: 'utf8' }
    ).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'app.ts'), 'export const a = 1;\n');
  writeFileSync(join(repo, 'readme.md'), 'app\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(
    join(repo, 'app.ts'),
    'export const a = 2;\nexport function total(xs: number[]) {\n  return xs.length;\n}\n'
  );
  git('commit', '-q', '-am', `head\n\n${DEVELOPER_SUMMARY}`);
  const head = git('rev-parse', 'HEAD');
  const snapshot = await reviewSnapshot({
    repoPath: repo,
    root: join(root, 'factory'),
    headSha: head,
    baseSha: base,
  });
  snapshots.push(snapshot);
  const f = await factoryFixture('review-run');
  const registry = roleRegistry(f.db, f.ws, { clock: f.clock });
  await installRoleDefaults(registry);
  const taskId = newId();
  const specBody = {
    schemaVersion: 1 as const,
    kind: 'spec' as const,
    id: newId(),
    taskId,
    version: 1,
    goal: 'total() sums the values',
    acceptance: ['total([1, 2]) is 3'],
    inScope: ['app.ts'],
    outOfScope: [],
    risk: 'low' as const,
    testImpact: 'unit test for total',
    decisionRefs: [],
  };
  const spec = {
    ...specBody,
    contentHash: specContentHash({ ...specBody, approvedBy: 'user:owner', approvedAt: at }),
    approvedBy: 'user:owner',
    approvedAt: at,
  };
  const change = {
    schemaVersion: 1,
    kind: 'change',
    id: newId(),
    taskId,
    runId: newId(),
    repo: 'acme/app',
    branch: 'owf/task/run',
    baseSha: base,
    headSha: head,
    specId: spec.id,
    specHash: spec.contentHash,
    files: [{ path: 'app.ts', status: 'modified' }],
    createdAt: at,
  };
  const author = {
    roleId: 'developer',
    runId: change.runId,
    sessionId: 'sess-dev',
    instanceId: 'inst-dev',
  };
  return {
    snapshot,
    spec,
    change,
    author,
    head,
    reviewer: await registry.resolve('pr_reviewer'),
    developer: await registry.resolve('developer'),
    documentation: await registry.resolve('documentation'),
  };
}

/** A fresh reviewer session that answers with `output` and records what it was shown. */
function agent(output: unknown, over: Partial<ReviewAgent> = {}) {
  const seen: ReviewPacket[] = [];
  const a: ReviewAgent = {
    runId: newId(),
    sessionId: 'sess-review',
    instanceId: 'inst-review',
    async review(packet) {
      seen.push(packet);
      return output;
    },
    ...over,
  };
  return { agent: a, seen };
}

const blocker = {
  severity: 'blocker' as const,
  file: 'app.ts',
  line: 3,
  evidence: '`  return xs.length;` counts the values instead of adding them',
  requirement: 'spec acceptance: total([1, 2]) is 3',
  rationale: 'total([1, 2]) returns 2',
  suggestion: 'return xs.reduce((s, x) => s + x, 0);',
  verification: 'a unit test asserting total([1, 2]) === 3',
  uncertain: false,
};
const returned: ReviewerOutput = {
  findings: [blocker],
  decision: 'return',
  summary: 'total is wrong',
};
const approved: ReviewerOutput = { findings: [], decision: 'approve', summary: 'matches the spec' };

describe('the packet a fresh reviewer sees', () => {
  test('holds the exact diff, the approved spec and the role knowledge, nothing else', async () => {
    const s = await setup();
    const { agent: a, seen } = agent(approved);
    await runIndependentReview({ ...s, agent: a, tree: s.snapshot });
    const packet = seen[0];
    expect(Object.keys(packet).sort()).toEqual(
      ['change', 'changedFiles', 'diff', 'packetHash', 'role', 'spec'].sort()
    );
    expect(packet.diff).toBe(await s.snapshot.diff());
    expect(packet.diff).toContain('+  return xs.length;');
    expect(packet.changedFiles).toEqual(['app.ts']);
    expect(packet.spec.contentHash).toBe(s.spec.contentHash);
    expect(packet.role.id).toBe('pr_reviewer');
    expect(packet.role.contentHash).toBe(s.reviewer.binding.contentHash);
    expect(packet.role.qualityCriteria).toEqual(['every finding cites file and line evidence']);
    expect(packet.role.skills.map(k => k.id)).toEqual(['code-review']);
    expect(packet.role.policies.map(p => p.id)).toEqual([
      'owf-baseline',
      'owf-independent-verifier',
    ]);
    // The developer's own account of the work (here its commit message) is not proof.
    expect(JSON.stringify(packet)).not.toContain('trust me');
    expect(Object.isFrozen(packet)).toBe(true);
  });

  test('is the same for every fresh review of the same change', async () => {
    const s = await setup();
    const one = await reviewPacket({ ...s, tree: s.snapshot });
    const two = await reviewPacket({ ...s, tree: s.snapshot });
    expect(one.packetHash).toBe(two.packetHash);
    expect(one.packetHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('the diff names the files it touches', () => {
    expect(diffFiles('diff --git a/x.ts b/x.ts\n+1\ndiff --git a/old.ts b/new.ts\n+2\n')).toEqual([
      'new.ts',
      'x.ts',
    ]);
  });
});

describe('no developer self-approval', () => {
  test('the developer role cannot review its own change', async () => {
    const s = await setup();
    const { agent: a, seen } = agent(approved);
    const e = await fails(
      runIndependentReview({ ...s, reviewer: s.developer, agent: a, tree: s.snapshot }),
      'policy_denied'
    );
    expect(e.message).toContain('wrote this change');
    expect(seen).toHaveLength(0);
  });

  test('a role that does not declare independence from the author cannot review', async () => {
    const s = await setup();
    const { agent: a, seen } = agent(approved);
    const e = await fails(
      runIndependentReview({ ...s, reviewer: s.documentation, agent: a, tree: s.snapshot }),
      'policy_denied'
    );
    expect(e.message).toContain('does not declare independence from developer');
    expect(seen).toHaveLength(0);
  });

  test('the review is a separate run, a fresh session and another instance', async () => {
    const s = await setup();
    for (const over of [
      { runId: s.author.runId },
      { sessionId: s.author.sessionId },
      { instanceId: s.author.instanceId },
    ]) {
      const { agent: a, seen } = agent(approved, over);
      await fails(runIndependentReview({ ...s, agent: a, tree: s.snapshot }), 'policy_denied');
      expect(seen).toHaveLength(0);
    }
  });

  test('a reviewer role that is not read-only is refused', async () => {
    const s = await setup();
    const writable = { ...s.reviewer, role: { ...s.reviewer.role, readOnly: false } };
    const { agent: a } = agent(approved);
    const e = await fails(
      runIndependentReview({ ...s, reviewer: writable, agent: a, tree: s.snapshot }),
      'policy_denied'
    );
    expect(e.message).toContain('not read-only');
  });

  test('the reviewer gets no tool that writes', async () => {
    const s = await setup();
    const a: ReviewAgent = {
      runId: newId(),
      sessionId: 'sess-review',
      async review(_packet, tools) {
        await tools.call('fs.write', { path: 'app.ts' });
        return approved;
      },
    };
    await fails(runIndependentReview({ ...s, agent: a, tree: s.snapshot }), 'policy_denied');
  });

  test('a write to the snapshot during the review voids it', async () => {
    const s = await setup();
    const a: ReviewAgent = {
      runId: newId(),
      sessionId: 'sess-review',
      async review() {
        const file = join(s.snapshot.path, 'app.ts');
        chmodSync(file, 0o644);
        writeFileSync(file, 'export const a = 3;\n');
        return approved;
      },
    };
    await fails(runIndependentReview({ ...s, agent: a, tree: s.snapshot }), 'gate_failed');
  });
});

describe('structured findings and the G3 verdict', () => {
  test('a grounded blocker returns the change and fails G3', async () => {
    const s = await setup();
    const { agent: a } = agent(returned);
    const r = await runIndependentReview({
      ...s,
      agent: a,
      tree: s.snapshot,
      clock: () => new Date(at),
    });
    expect(r.gate).toEqual({ gate: 'G3', status: 'FAIL' });
    expect(r.findings).toHaveLength(1);
    const [f] = r.findings;
    expect(f.changeId).toBe(s.change.id);
    expect(f.headSha).toBe(s.head);
    expect(f.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(r.verdict).toMatchObject({
      decision: 'return',
      role: 'pr_reviewer',
      openBlockers: 1,
      findingIds: [f.id],
      headSha: s.head,
      decidedAt: at,
    });
  });

  test('the same problem keeps its fingerprint in the next round', async () => {
    const s = await setup();
    const one = await runIndependentReview({
      ...s,
      agent: agent(returned).agent,
      tree: s.snapshot,
    });
    const reworded = { ...blocker, rationale: 'it counts', suggestion: 'sum them' };
    const two = await runIndependentReview({
      ...s,
      agent: agent({ ...returned, findings: [reworded] }).agent,
      tree: s.snapshot,
    });
    expect(two.findings[0].fingerprint).toBe(one.findings[0].fingerprint);
    expect(two.findings[0].id).not.toBe(one.findings[0].id);
  });

  test('approval with no blocker passes G3', async () => {
    const s = await setup();
    const minor = { ...blocker, severity: 'minor' as const, evidence: 'naming', line: undefined };
    const r = await runIndependentReview({
      ...s,
      agent: agent({ ...approved, findings: [minor] }).agent,
      tree: s.snapshot,
    });
    expect(r.gate.status).toBe('PASS');
    expect(r.verdict.openBlockers).toBe(0);
  });

  test('approval with an open blocker is refused', async () => {
    const s = await setup();
    const e = await fails(
      runIndependentReview({
        ...s,
        agent: agent({ ...returned, decision: 'approve' }).agent,
        tree: s.snapshot,
      }),
      'validation_failed'
    );
    expect(e.message).toContain('decision is not allowed');
  });

  test('going to planning or a human blocks G3', async () => {
    const s = await setup();
    for (const decision of ['replan', 'ask'] as const) {
      const r = await runIndependentReview({
        ...s,
        agent: agent({ ...approved, decision }).agent,
        tree: s.snapshot,
      });
      expect(r.gate.status).toBe('BLOCKED');
    }
  });

  test('ungrounded blockers are refused', async () => {
    const s = await setup();
    const cases = [
      { ...blocker, file: undefined, line: undefined },
      { ...blocker, evidence: 'this looks wrong somewhere' },
      { ...blocker, line: 99 },
      { ...blocker, file: 'missing.ts' },
    ];
    for (const finding of cases) {
      await fails(
        runIndependentReview({
          ...s,
          agent: agent({ ...returned, findings: [finding] }).agent,
          tree: s.snapshot,
        }),
        'validation_failed'
      );
    }
  });

  test('an uncertain finding may lack a quote, and never blocks', async () => {
    const s = await setup();
    const unsure = { ...blocker, severity: 'major' as const, uncertain: true, evidence: 'maybe' };
    const r = await runIndependentReview({
      ...s,
      agent: agent({ ...returned, findings: [unsure] }).agent,
      tree: s.snapshot,
    });
    expect(r.verdict.openBlockers).toBe(0);
    await fails(
      runIndependentReview({
        ...s,
        agent: agent({ ...returned, findings: [{ ...unsure, severity: 'blocker' }] }).agent,
        tree: s.snapshot,
      }),
      'validation_failed'
    );
  });

  test('a finding about a file the head does not have is refused at any severity', async () => {
    const s = await setup();
    await fails(
      runIndependentReview({
        ...s,
        agent: agent({
          ...approved,
          findings: [{ ...blocker, severity: 'info', file: 'nope.ts', line: undefined }],
        }).agent,
        tree: s.snapshot,
      }),
      'validation_failed'
    );
  });

  test('the reviewer cannot fill in what the factory binds', async () => {
    const s = await setup();
    for (const output of [
      { ...approved, headSha: s.head },
      { ...returned, findings: [{ ...blocker, fingerprint: 'f'.repeat(64) }] },
      { ...approved, role: 'developer' },
      'LGTM',
    ]) {
      await fails(
        runIndependentReview({ ...s, agent: agent(output).agent, tree: s.snapshot }),
        'validation_failed'
      );
    }
  });
});

describe('a stale or inconsistent change is not reviewed', () => {
  test('a spec whose content no longer matches its hash', async () => {
    const s = await setup();
    const spec = { ...s.spec, goal: 'total() multiplies the values' };
    await fails(
      runIndependentReview({ ...s, spec, agent: agent(approved).agent, tree: s.snapshot }),
      'conflict'
    );
  });

  test('a change built against another spec version', async () => {
    const s = await setup();
    const change = { ...s.change, specHash: 'e'.repeat(64) };
    await fails(
      runIndependentReview({ ...s, change, agent: agent(approved).agent, tree: s.snapshot }),
      'conflict'
    );
  });

  test('a spec approved for another task', async () => {
    const s = await setup();
    const other = { ...s.spec, taskId: newId() };
    const spec = { ...other, contentHash: specContentHash(other) };
    const change = { ...s.change, specHash: spec.contentHash };
    const e = await fails(
      runIndependentReview({ ...s, spec, change, agent: agent(approved).agent, tree: s.snapshot }),
      'conflict'
    );
    expect(e.message).toContain('another task');
  });

  test('a snapshot of another head or base', async () => {
    const s = await setup();
    for (const change of [
      { ...s.change, headSha: 'a'.repeat(40) },
      { ...s.change, baseSha: 'b'.repeat(40) },
    ]) {
      await fails(
        runIndependentReview({ ...s, change, agent: agent(approved).agent, tree: s.snapshot }),
        'conflict'
      );
    }
  });

  test('a change that lists other files than its diff', async () => {
    const s = await setup();
    const change = {
      ...s.change,
      files: [
        { path: 'app.ts', status: 'modified' },
        { path: 'readme.md', status: 'modified' },
      ],
    };
    await fails(
      runIndependentReview({ ...s, change, agent: agent(approved).agent, tree: s.snapshot }),
      'conflict'
    );
  });
});
