import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type PackFlow,
  changeSchema,
  defectSchema,
  engineeringEvidenceSchema,
  engineeringSpecSchema,
  findingSchema,
  packFlowSchema,
  verdictSchema,
} from '@archon/factory-contracts';
import {
  type EngineeringProfile,
  ENGINEERING_ROLES,
  GENERIC_ROLES,
  SOFTWARE_FACTORY_PROFILE,
  installRoleDefaults,
  reachableStates,
  roleRegistry,
  stageRoles,
  stateAfter,
  validateEngineeringGraph,
} from './index';
import { cleanupFixtures, factoryFixture } from './test-utils';

afterEach(cleanupFixtures);

/** The vendored pack's real graph, as `scripts/pack-flow.sh --write` read it. */
const FLOW: PackFlow = packFlowSchema.parse(
  JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/software-factory.flow.json'), 'utf8'))
);
const copy = <T>(value: T): T => structuredClone(value);
const P = SOFTWARE_FACTORY_PROFILE;

/** The roles OWF's own registry resolves, so a mapped role is a real registered one. */
async function registeredRoles(): Promise<Set<string>> {
  const f = await factoryFixture('engineering-graph');
  const registry = roleRegistry(f.db, f.ws, { clock: f.clock });
  await installRoleDefaults(registry);
  const roles = new Set<string>();
  for (const role of [...ENGINEERING_ROLES, ...GENERIC_ROLES]) {
    const resolved = await registry.resolve(role.id);
    roles.add(resolved.binding.roleId);
  }
  return roles;
}

const codes = (problems: { code: string }[]) => problems.map(p => p.code);

describe('engineering graph: the real pack', () => {
  test('every in-flow stage is mapped or outside, and the profile has no problem', async () => {
    const roles = await registeredRoles();
    expect(validateEngineeringGraph(FLOW, P, roles)).toEqual([]);
    const inFlow = FLOW.stages.filter(s => s.inFlow).map(s => s.workflow);
    expect(inFlow).toHaveLength(20);
    expect([...Object.keys(P.stages), ...P.outside].sort()).toEqual([...inFlow].sort());
    // The graph is the real one: its loops, waits and human answers are all there.
    expect(FLOW.arrows.length).toBeGreaterThan(100);
    expect(
      FLOW.arrows
        .filter(a => a.limit !== null)
        .map(a => a.binding)
        .sort()
    ).toEqual([
      'replan-after-build',
      'replan-after-check',
      'stage-build-after-check',
      'stage-build-after-host',
    ]);
    expect(FLOW.wakes.map(w => w.stage).sort()).toEqual([
      'catchup',
      'land',
      'land',
      'landed',
      'stage-host',
    ]);
  });

  test('stages map to task states and OWF roles; the land gate is a human', () => {
    expect(stateAfter(P, 'plan', 'planned')).toBe('READY');
    expect(stateAfter(P, 'stage-build')).toBe('EXECUTING');
    expect(stateAfter(P, 'stage-check', 'return')).toBe('CHANGES_REQUIRED');
    expect(stateAfter(P, 'land', 'landed')).toBe('MERGED');
    expect(stateAfter(P, 'inspect')).toBeUndefined();
    expect(stageRoles(P, FLOW, 'stage-build')).toEqual(['developer']);
    expect(stageRoles(P, FLOW, 'stage-check').sort()).toEqual([
      'designer',
      'documentation',
      'pr_reviewer',
      'qa',
    ]);
    expect(stageRoles(P, FLOW, 'stage-host').sort()).toEqual(['devops', 'documentation']);
    expect(stageRoles(P, FLOW, 'landgate')).toEqual([]);
    expect(P.stages.landgate?.state).toBe('WAITING_USER_REVIEW');
    expect(P.stages['stage-check']?.produces).toEqual(['finding', 'defect', 'verdict']);
  });

  test('a merge whose base moved goes back to rework, which the state machine allows', () => {
    // The land stage returns a change to its builder (pack.yaml `stage-build-after-land`).
    expect(reachableStates('MERGE_PENDING').has('EXECUTING')).toBe(true);
    expect(reachableStates('MERGED').has('EXECUTING')).toBe(false);
  });
});

describe('engineering graph: role refs', () => {
  test('an alias mapped to a role the registry does not hold is refused', async () => {
    const roles = await registeredRoles();
    const profile: EngineeringProfile = {
      ...P,
      aliases: { ...P.aliases, '@builder': 'senior_developer' },
    };
    expect(validateEngineeringGraph(FLOW, profile, roles)).toEqual([
      { code: 'unknown_role', stage: 'stage-build', alias: '@builder', role: 'senior_developer' },
    ]);
  });

  test('an alias the profile does not map is refused in every stage that names it', async () => {
    const roles = await registeredRoles();
    const { '@verdict': _dropped, ...aliases } = P.aliases;
    const problems = validateEngineeringGraph(FLOW, { ...P, aliases }, roles);
    expect(problems).toEqual([{ code: 'unknown_alias', stage: 'stage-check', alias: '@verdict' }]);
  });

  test('a human in place of an agent only where the stage can ask', async () => {
    const roles = await registeredRoles();
    const profile: EngineeringProfile = { ...P, aliases: { ...P.aliases, '@host': null } };
    // stage-host asks, so a human there is fine; catchup never asks.
    expect(validateEngineeringGraph(FLOW, profile, roles)).toEqual([
      { code: 'human_alias_without_ask', stage: 'catchup', alias: '@host' },
    ]);
  });

  test('a per-stage alias overrides the pack-wide one', () => {
    expect(stageRoles(P, FLOW, 'triage')).toEqual(['po']);
    expect(stageRoles(P, FLOW, 'stage-check')).toContain('pr_reviewer');
    expect(stageRoles(P, FLOW, 'stage-check')).not.toContain('po');
  });
});

describe('engineering graph: loops', () => {
  test.each(Object.keys(P.budgets))(
    'without the budget on %s a loop nothing stops is reported',
    async binding => {
      const roles = await registeredRoles();
      const budgets = { ...P.budgets };
      delete budgets[binding];
      const problems = validateEngineeringGraph(FLOW, { ...P, budgets }, roles);
      expect(problems.length).toBeGreaterThan(0);
      expect(new Set(codes(problems))).toEqual(new Set(['unbounded_loop']));
      const arrow = FLOW.arrows.find(a => a.binding === binding);
      const label =
        arrow && 'outcome' in arrow.from
          ? `${arrow.from.stage} --${arrow.from.outcome}--> ${arrow.to}`
          : '';
      // Every loop found runs through the arrow that lost its budget, and nothing else.
      for (const problem of problems) {
        expect((problem as { path: string[] }).path).toContain(label);
      }
    }
  );

  test('a pack loop whose own start limit is removed is reported as a path', async () => {
    const roles = await registeredRoles();
    const flow = copy(FLOW);
    const returned = flow.arrows.find(a => a.binding === 'stage-build-after-check');
    if (!returned) throw new Error('fixture lost stage-build-after-check');
    returned.limit = null;
    expect(validateEngineeringGraph(flow, P, roles)).toEqual([
      {
        code: 'unbounded_loop',
        path: ['stage-build --built--> stage-check', 'stage-check --return--> stage-build'],
      },
    ]);
  });

  test('a loop through a human answer is bounded by that human', async () => {
    const roles = await registeredRoles();
    const answered = FLOW.arrows.filter(
      a => a.from.stage === 'stage-build' && a.to === 'stage-build'
    );
    expect(answered.length).toBeGreaterThan(0);
    expect(answered.every(a => !('outcome' in a.from))).toBe(true);
    expect(validateEngineeringGraph(FLOW, P, roles)).toEqual([]);
  });

  test('a budget on a binding the pack no longer has is stale', async () => {
    const roles = await registeredRoles();
    const profile = { ...P, budgets: { ...P.budgets, 'stage-build-after-ghost': 2 } };
    expect(validateEngineeringGraph(FLOW, profile, roles)).toEqual([
      { code: 'stale_budget', binding: 'stage-build-after-ghost' },
    ]);
  });
});

describe('engineering graph: waits', () => {
  test('a stage that waits on CI with no wake binding is a dead wait', async () => {
    const roles = await registeredRoles();
    const flow = copy(FLOW);
    flow.wakes = flow.wakes.filter(w => w.stage !== 'stage-host');
    expect(validateEngineeringGraph(flow, P, roles)).toEqual([
      { code: 'dead_wait', stage: 'stage-host', wait: 'event' },
    ]);
  });

  test('a stage whose asks no answer resumes is a dead wait', async () => {
    const roles = await registeredRoles();
    const flow = copy(FLOW);
    flow.arrows = flow.arrows.filter(a => a.from.stage !== 'plan' || 'outcome' in a.from);
    expect(validateEngineeringGraph(flow, P, roles)).toEqual([
      { code: 'dead_wait', stage: 'plan', wait: 'ask' },
    ]);
  });

  test('a waiting stage needs a state to wait in', async () => {
    const roles = await registeredRoles();
    const { askState: _a, ...link } = P.stages.link as NonNullable<(typeof P.stages)['link']>;
    const { waitState: _w, ...catchup } = P.stages.catchup as NonNullable<
      (typeof P.stages)['catchup']
    >;
    const profile = { ...P, stages: { ...P.stages, link, catchup } };
    expect(validateEngineeringGraph(FLOW, profile, roles)).toEqual([
      { code: 'unmapped_wait', stage: 'link', wait: 'ask' },
      { code: 'unmapped_wait', stage: 'catchup', wait: 'event' },
    ]);
  });
});

describe('engineering graph: states and mapping', () => {
  test('an answer resumes the task from the state its ask left it in', async () => {
    const roles = await registeredRoles();
    const check = P.stages['stage-check'] as NonNullable<(typeof P.stages)['stage-check']>;
    // An ask that left the task cancelled resumes nothing: every answered arrow is refused.
    const profile = {
      ...P,
      stages: { ...P.stages, 'stage-check': { ...check, askState: 'CANCELLED' as const } },
    };
    const answered = FLOW.arrows.filter(
      a => a.from.stage === 'stage-check' && !('outcome' in a.from) && !a.linked
    );
    expect(answered.length).toBe(7);
    const problems = validateEngineeringGraph(FLOW, profile, roles);
    expect(problems).toHaveLength(answered.length);
    for (const problem of problems) {
      expect(problem).toMatchObject({
        code: 'unreachable_transition',
        from: 'stage-check',
        fromState: 'CANCELLED',
      });
    }
  });

  test('a move the task state machine does not allow is reported with its binding', async () => {
    const roles = await registeredRoles();
    const profile = {
      ...P,
      stages: { ...P.stages, discoveries: { state: 'DISCOVERED' as const, produces: [] } },
    };
    expect(validateEngineeringGraph(FLOW, profile, roles)).toEqual([
      {
        code: 'unreachable_transition',
        binding: 'discoveries-after-land',
        from: 'land',
        to: 'discoveries',
        fromState: 'MERGED',
        toState: 'DISCOVERED',
      },
    ]);
  });

  test('an outcome mapped to a state its stage cannot reach, or to no outcome, is refused', async () => {
    const roles = await registeredRoles();
    const plan = P.stages.plan as NonNullable<(typeof P.stages)['plan']>;
    const profile = {
      ...P,
      stages: {
        ...P.stages,
        plan: {
          ...plan,
          outcomes: { ...plan.outcomes, planned: 'DISCOVERED' as const, shipped: 'DONE' as const },
        },
      },
    };
    expect(validateEngineeringGraph(FLOW, profile, roles)).toEqual([
      {
        code: 'unreachable_transition',
        binding: 'plan:planned',
        from: 'plan',
        to: 'plan',
        fromState: 'REFINING',
        toState: 'DISCOVERED',
      },
      { code: 'unknown_outcome', stage: 'plan', outcome: 'shipped' },
    ]);
  });

  test('an unmapped stage, a stale one, and an unmapped follow-up are refused', async () => {
    const roles = await registeredRoles();
    const { discoveries: _d, ...stages } = P.stages;
    const { 'plan-after-remaining': _f, ...followUps } = P.followUps;
    const profile = {
      ...P,
      stages: { ...stages, deploy: { state: 'DEPLOYING' as const, produces: [] } },
      followUps: { ...followUps, 'plan-after-ghost': 'gone' },
    };
    expect(validateEngineeringGraph(FLOW, profile, roles)).toEqual([
      { code: 'unmapped_stage', stage: 'discoveries' },
      { code: 'stale_stage', stage: 'deploy' },
      {
        code: 'unmapped_follow_up',
        binding: 'plan-after-remaining',
        from: 'remaining',
        to: 'plan',
      },
      { code: 'stale_follow_up', binding: 'plan-after-ghost' },
    ]);
  });

  test('a pack whose land gate lands on policy by default is refused', async () => {
    const roles = await registeredRoles();
    const flow = copy(FLOW);
    const gate = flow.settings.find(s => s.name === 'land_gate');
    if (!gate) throw new Error('fixture lost land_gate');
    gate.default = 'policy';
    expect(validateEngineeringGraph(flow, P, roles)).toEqual([
      { code: 'setting_mismatch', setting: 'land_gate', want: 'shadow', found: 'policy' },
    ]);
  });
});

describe('engineering records', () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const sha = (c: string) => c.repeat(40);
  const hash = (c: string) => c.repeat(64);
  const at = '2026-12-31T10:00:00.000Z';
  const base = { schemaVersion: 1 as const };

  const spec = {
    ...base,
    kind: 'spec',
    id: id(1),
    taskId: id(2),
    version: 1,
    goal: 'Export invoices as CSV',
    acceptance: ['The export lists every invoice of the period'],
    inScope: ['invoice export'],
    outOfScope: [],
    risk: 'low',
    testImpact: 'new export test',
    decisionRefs: [],
    contentHash: hash('a'),
    approvedBy: 'user:po-owner',
    approvedAt: at,
  };
  const change = {
    ...base,
    kind: 'change',
    id: id(3),
    taskId: id(2),
    runId: id(4),
    repo: 'acme/app',
    branch: 'owf/task-2',
    baseSha: sha('1'),
    headSha: sha('2'),
    specId: id(1),
    specHash: hash('a'),
    files: [{ path: 'src/export.ts', status: 'added' }],
    createdAt: at,
  };
  const finding = {
    ...base,
    kind: 'finding',
    id: id(5),
    changeId: id(3),
    headSha: sha('2'),
    severity: 'major',
    file: 'src/export.ts',
    line: 12,
    evidence: 'rows.map(r => r.total) drops refunds',
    requirement: 'The export lists every invoice of the period',
    rationale: 'refunds are invoices',
    suggestion: 'include refunds',
    verification: 'a refund appears in the export test',
    uncertain: false,
    fingerprint: hash('b'),
  };
  const defect = {
    ...base,
    kind: 'defect',
    id: id(6),
    changeId: id(3),
    headSha: sha('2'),
    source: 'qa',
    severity: 'blocker',
    title: 'Export button does nothing',
    steps: ['open invoices', 'press Export'],
    expected: 'a CSV downloads',
    actual: 'nothing happens',
    environment: 'chromium, seeded test account',
    evidenceRefs: ['artifact://trace/1'],
    fingerprint: hash('c'),
  };
  const verdict = {
    ...base,
    kind: 'verdict',
    id: id(7),
    changeId: id(3),
    headSha: sha('2'),
    decision: 'return',
    role: 'pr_reviewer',
    findingIds: [id(5)],
    defectIds: [],
    openBlockers: 0,
    summary: 'refunds missing',
    decidedAt: at,
  };
  const evidence = {
    ...base,
    kind: 'evidence',
    id: id(8),
    taskId: id(2),
    gate: 'G2',
    status: 'PASS',
    commit: sha('2'),
    executor: 'owf-runner',
    executorVersion: '0.21.2',
    policyVersion: 'build/v1',
    command: 'bun test',
    exitCode: 0,
    startedAt: at,
    finishedAt: '2026-12-31T10:01:00.000Z',
    outputHash: hash('d'),
  };

  test('valid records of each kind parse', () => {
    expect(
      engineeringEvidenceSchema.parse({
        ...evidence,
        status: 'BLOCKED',
        exitCode: undefined,
        signal: 'SIGTERM',
      }).signal
    ).toBe('SIGTERM');
    expect(engineeringSpecSchema.parse(spec).kind).toBe('spec');
    expect(changeSchema.parse(change).kind).toBe('change');
    expect(findingSchema.parse(finding).kind).toBe('finding');
    expect(defectSchema.parse(defect).kind).toBe('defect');
    expect(verdictSchema.parse(verdict).kind).toBe('verdict');
    expect(engineeringEvidenceSchema.parse(evidence).kind).toBe('evidence');
    expect(
      engineeringEvidenceSchema.parse({
        ...evidence,
        status: 'SKIPPED_BY_POLICY',
        exitCode: undefined,
        skipPolicy: 'policy://design/not-applicable',
      }).status
    ).toBe('SKIPPED_BY_POLICY');
  });

  const refused: [string, () => unknown][] = [
    ['a spec with no acceptance', () => engineeringSpecSchema.parse({ ...spec, acceptance: [] })],
    [
      'a change that does not move past its base',
      () => changeSchema.parse({ ...change, headSha: sha('1') }),
    ],
    [
      'a change with a path outside the repository',
      () => changeSchema.parse({ ...change, files: [{ path: '../secrets', status: 'added' }] }),
    ],
    [
      'a change listing a file twice',
      () => changeSchema.parse({ ...change, files: [change.files[0], change.files[0]] }),
    ],
    [
      'a finding with a line but no file',
      () => findingSchema.parse({ ...finding, file: undefined }),
    ],
    [
      'an uncertain blocking finding',
      () => findingSchema.parse({ ...finding, severity: 'blocker', uncertain: true }),
    ],
    ['a defect without evidence', () => defectSchema.parse({ ...defect, evidenceRefs: [] })],
    [
      'an approval with open blockers',
      () => verdictSchema.parse({ ...verdict, decision: 'approve', openBlockers: 1 }),
    ],
    ['a verdict by the developer', () => verdictSchema.parse({ ...verdict, role: 'developer' })],
    [
      'a return that names nothing found',
      () => verdictSchema.parse({ ...verdict, findingIds: [] }),
    ],
    [
      'PASS with a failing exit code',
      () => engineeringEvidenceSchema.parse({ ...evidence, exitCode: 1 }),
    ],
    [
      'a gate that ran without an exit code',
      () => engineeringEvidenceSchema.parse({ ...evidence, status: 'FAIL', exitCode: undefined }),
    ],
    [
      'NOT_RUN with an exit code',
      () => engineeringEvidenceSchema.parse({ ...evidence, status: 'NOT_RUN' }),
    ],
    [
      'a skip without its policy',
      () =>
        engineeringEvidenceSchema.parse({
          ...evidence,
          status: 'SKIPPED_BY_POLICY',
          exitCode: undefined,
        }),
    ],
    [
      'evidence that finished before it started',
      () =>
        engineeringEvidenceSchema.parse({ ...evidence, finishedAt: '2026-12-31T09:00:00.000Z' }),
    ],
    ['an unknown gate', () => engineeringEvidenceSchema.parse({ ...evidence, gate: 'G12' })],
    [
      'a killed process that also claims an exit code',
      () => engineeringEvidenceSchema.parse({ ...evidence, status: 'BLOCKED', signal: 'SIGTERM' }),
    ],
    [
      'a killed process recorded as FAIL',
      () =>
        engineeringEvidenceSchema.parse({
          ...evidence,
          status: 'FAIL',
          exitCode: undefined,
          signal: 'SIGKILL',
        }),
    ],
  ];
  test.each(refused)('%s is refused', (_name, parse) => {
    expect(parse).toThrow();
  });
});
