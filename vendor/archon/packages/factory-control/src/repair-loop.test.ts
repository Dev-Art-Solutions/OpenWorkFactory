import { describe, expect, test } from 'bun:test';
import {
  type Defect,
  FactoryError,
  type FactoryErrorCode,
  type FindingSeverity,
  isTransitionAllowed,
  newId,
} from '@archon/factory-contracts';
import {
  type RepairItem,
  type RepairState,
  DEFAULT_REPAIR_LIMITS,
  type ReviewResult,
  SOFTWARE_FACTORY_PROFILE,
  type StageOutcome,
  defectOutcome,
  gateOnHead,
  recordCommit,
  recordGate,
  recordOutcome,
  resolvedProblems,
  resumeRepair,
  reviewOutcome,
  startRepair,
  taskStatusAfter,
} from './index';

const head = (n: number) => String(n).repeat(40).slice(0, 40);
const fp = (c: string) => c.repeat(64);
const A = fp('a');
const B = fp('b');
const C = fp('c');

const item = (fingerprint: string, severity: FindingSeverity = 'blocker', blocking = true) =>
  ({ id: newId(), fingerprint, severity, blocking }) satisfies RepairItem;

function review(headSha: string, items: RepairItem[]): StageOutcome {
  return {
    stage: 'review',
    gate: 'G3',
    headSha,
    status: items.some(i => i.blocking) ? 'FAIL' : 'PASS',
    items,
  };
}

function throwsCode(fn: () => unknown, code: FactoryErrorCode): FactoryError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).code).toBe(code);
    return error as FactoryError;
  }
  throw new Error(`expected ${code}, but it succeeded`);
}

const start = (limits?: Parameters<typeof startRepair>[0]['limits']) =>
  startRepair({ taskId: newId(), headSha: head(1), limits });

describe('a defect that gets fixed', () => {
  test('findings go to the developer, the commit voids the gate, the fix passes', () => {
    let s = start();
    const first = recordOutcome(s, review(head(1), [item(A), item(B, 'minor', false)]));
    expect(first.action).toMatchObject({
      kind: 'route',
      to: 'developer',
      stage: 'review',
      headSha: head(1),
      attempt: 1,
      of: 3,
    });
    if (first.action.kind !== 'route') throw new Error('expected a route');
    expect(first.action.items.map(i => i.fingerprint)).toEqual([A, B]);
    expect(first.action.items[0]).toMatchObject({ blocking: true, repeated: false });
    s = first.state;
    expect(s.status).toBe('repairing');
    expect(gateOnHead(s, 'G3')).toBe('FAIL');

    const commit = recordCommit(s, head(2));
    expect(commit.invalidated).toEqual(['G3']);
    expect(commit.action).toBeNull();
    s = commit.state;
    expect(gateOnHead(s, 'G3')).toBe('NOT_RUN');
    expect(s.cycles).toBe(1);

    const second = recordOutcome(s, review(head(2), []));
    expect(second.action).toEqual({
      kind: 'advance',
      stage: 'review',
      gate: 'G3',
      headSha: head(2),
    });
    expect(gateOnHead(second.state, 'G3')).toBe('PASS');
    expect(resolvedProblems(second.state)).toEqual([A]);
    expect(second.state.problems[A].resolvedOn).toBe(head(2));
  });

  test('a new commit voids every gate about the old head, passed ones included', () => {
    let s = start();
    s = recordOutcome(s, review(head(1), [])).state;
    s = recordOutcome(s, {
      stage: 'qa',
      gate: 'G4',
      headSha: head(1),
      status: 'FAIL',
      items: [item(C)],
    }).state;
    expect(gateOnHead(s, 'G3')).toBe('PASS');
    const commit = recordCommit(s, head(2));
    expect(commit.invalidated).toEqual(['G3', 'G4']);
    expect(gateOnHead(commit.state, 'G3')).toBe('NOT_RUN');
    expect(gateOnHead(commit.state, 'G4')).toBe('NOT_RUN');
  });

  test('a result about an old head is void', () => {
    let s = start();
    s = recordOutcome(s, review(head(1), [item(A)])).state;
    s = recordCommit(s, head(2)).state;
    const e = throwsCode(() => recordOutcome(s, review(head(1), [])), 'conflict');
    expect(e.message).toContain('another head');
    throwsCode(() => recordCommit(s, head(2)), 'validation_failed');
  });
});

describe('a repeated defect', () => {
  test('the same blocker on a second head escalates to a human', () => {
    let s = start();
    s = recordOutcome(s, review(head(1), [item(A)])).state;
    s = recordCommit(s, head(2)).state;
    const again = recordOutcome(s, review(head(2), [item(A)]));
    expect(again.action).toEqual({
      kind: 'escalate',
      escalation: { to: 'human', reason: 'repeated_failure', stage: 'review', fingerprints: [A] },
    });
    expect(again.state.status).toBe('escalated');
    expect(again.state.problems[A].heads).toEqual([head(1), head(2)]);
  });

  test('a stronger model gets one turn, then a human decides', () => {
    let s = start();
    s = recordOutcome(s, review(head(1), [item(A)])).state;
    s = recordCommit(s, head(2)).state;
    const first = recordOutcome(s, review(head(2), [item(A)]), { strongerModelAvailable: true });
    expect(first.action).toMatchObject({
      kind: 'escalate',
      escalation: { to: 'stronger_model', reason: 'repeated_failure' },
    });
    s = resumeRepair(first.state, { kind: 'stronger_model' });
    expect(s.status).toBe('checking');
    expect(s.problems[A].streak).toBe(0);
    s = recordCommit(s, head(3)).state;
    const third = recordOutcome(s, review(head(3), [item(A)]), { strongerModelAvailable: true });
    expect(third.action).toMatchObject({ kind: 'route', attempt: 1 });
    s = recordCommit(third.state, head(4)).state;
    const fourth = recordOutcome(s, review(head(4), [item(A)]), { strongerModelAvailable: true });
    expect(fourth.action).toMatchObject({
      kind: 'escalate',
      escalation: { to: 'human', reason: 'repeated_failure', fingerprints: [A] },
    });
  });

  test('a second review of the same head is not a repeat', () => {
    let s = start();
    s = recordOutcome(s, review(head(1), [item(A)])).state;
    const again = recordOutcome(s, review(head(1), [item(A)]));
    expect(again.action).toMatchObject({ kind: 'route', attempt: 2 });
    expect(again.state.problems[A].streak).toBe(1);
  });

  test('a fixed problem that comes back is marked regressed, not escalated at once', () => {
    let s = start();
    s = recordOutcome(s, review(head(1), [item(A)])).state;
    s = recordCommit(s, head(2)).state;
    s = recordOutcome(s, review(head(2), [])).state;
    s = recordCommit(s, head(3)).state;
    const back = recordOutcome(s, review(head(3), [item(A)]));
    if (back.action.kind !== 'route') throw new Error(`expected a route, got ${back.action.kind}`);
    expect(back.action.items[0]).toMatchObject({ fingerprint: A, repeated: true, regressed: true });
    expect(resolvedProblems(back.state)).toEqual([]);
  });

  test('blocking items come first, then by severity', () => {
    const reviewed = recordOutcome(start(), review(head(1), [])).state;
    const r = recordOutcome(reviewed, {
      stage: 'design',
      gate: 'G5',
      headSha: head(1),
      status: 'FAIL',
      items: [item(B, 'major', false), item(C, 'info', false), item(A, 'minor', true)],
    });
    if (r.action.kind !== 'route') throw new Error('expected a route');
    expect(r.action.items.map(i => i.fingerprint)).toEqual([A, B, C]);
  });

  test('a problem keeps its highest severity across rounds', () => {
    let s = start({ repeatLimit: 5 });
    s = recordOutcome(s, review(head(1), [item(A, 'major')])).state;
    s = recordCommit(s, head(2)).state;
    s = recordOutcome(s, review(head(2), [item(A, 'blocker')])).state;
    s = recordCommit(s, head(3)).state;
    const r = recordOutcome(s, review(head(3), [item(A, 'major')]));
    expect(r.state.problems[A].severity).toBe('blocker');
  });
});

describe('max attempts', () => {
  test('the third failed review of a stage escalates to a human', () => {
    let s = start();
    const fps = [A, B, C];
    let last: ReturnType<typeof recordOutcome> | undefined;
    for (let i = 0; i < 3; i++) {
      last = recordOutcome(s, review(head(i + 1), [item(fps[i])]));
      if (i < 2) {
        expect(last.action).toMatchObject({ kind: 'route', attempt: i + 1, of: 3 });
        s = recordCommit(last.state, head(i + 2)).state;
      }
    }
    expect(last?.action).toEqual({
      kind: 'escalate',
      escalation: { to: 'human', reason: 'stage_attempts', stage: 'review', fingerprints: [C] },
    });
    const escalated = last?.state as RepairState;
    throwsCode(() => recordOutcome(escalated, review(head(3), [])), 'invalid_transition');
    throwsCode(() => recordCommit(escalated, head(9)), 'invalid_transition');
    throwsCode(() => resumeRepair(escalated, { kind: 'stronger_model' }), 'policy_denied');
    throwsCode(
      () => resumeRepair(escalated, { kind: 'human', decidedBy: ' ' }),
      'validation_failed'
    );
    const resumed = resumeRepair(escalated, { kind: 'human', decidedBy: 'user:owner' });
    expect(resumed.stageFailures.review).toBe(0);
    expect(resumed.cycles).toBe(2);
    throwsCode(
      () => resumeRepair(resumed, { kind: 'human', decidedBy: 'user:owner' }),
      'invalid_transition'
    );
  });

  test('stages count their attempts apart', () => {
    let s = start();
    s = recordOutcome(s, review(head(1), [item(A)])).state;
    s = recordCommit(s, head(2)).state;
    s = recordOutcome(s, review(head(2), [])).state;
    const qa = recordOutcome(s, {
      stage: 'qa',
      gate: 'G4',
      headSha: head(2),
      status: 'FAIL',
      items: [item(B, 'major')],
    });
    expect(qa.action).toMatchObject({ kind: 'route', stage: 'qa', attempt: 1 });
    expect(qa.state.stageFailures).toEqual({ review: 1, qa: 1, design: 0 });
  });

  test('past the total repair cycles the change escalates on commit', () => {
    let s = start({ totalCycles: 2, perStage: 10, repeatLimit: 10 });
    s = recordOutcome(s, review(head(1), [item(A)])).state;
    s = recordCommit(s, head(2)).state;
    s = recordOutcome(s, review(head(2), [item(A)])).state;
    s = recordCommit(s, head(3)).state;
    s = recordOutcome(s, review(head(3), [item(A)])).state;
    const over = recordCommit(s, head(4));
    expect(over.action).toEqual({
      kind: 'escalate',
      escalation: { to: 'human', reason: 'repair_cycles', stage: 'review', fingerprints: [A] },
    });
    expect(over.state.cycles).toBe(3);
    expect(over.invalidated).toEqual(['G3']);
  });

  test('a result that neither passes nor fails waits and spends no attempt', () => {
    const s = start();
    const r = recordOutcome(s, { ...review(head(1), []), status: 'BLOCKED' });
    expect(r.action).toEqual({ kind: 'wait', stage: 'review', status: 'BLOCKED' });
    expect(r.state.stageFailures.review).toBe(0);
  });

  test('the default cycle budget comes from the engineering profile', () => {
    expect(DEFAULT_REPAIR_LIMITS.totalCycles).toBe(SOFTWARE_FACTORY_PROFILE.repairCycleBudget);
  });

  test('limits must be positive integers', () => {
    throwsCode(() => start({ perStage: 0 }), 'validation_failed');
    throwsCode(() => start({ totalCycles: 1.5 }), 'validation_failed');
    expect(start().limits).toEqual({ perStage: 3, totalCycles: 8, repeatLimit: 2 });
  });
});

describe('outcomes from reviews and defects', () => {
  test('only a certain blocker finding blocks a review', () => {
    const finding = (severity: FindingSeverity, uncertain: boolean, fingerprint: string) => ({
      schemaVersion: 1 as const,
      kind: 'finding' as const,
      id: newId(),
      changeId: newId(),
      headSha: head(1),
      severity,
      evidence: 'x',
      requirement: 'r',
      rationale: 'r',
      suggestion: '',
      verification: 'v',
      uncertain,
      fingerprint,
    });
    const result = {
      findings: [
        finding('blocker', false, A),
        finding('major', true, B),
        finding('minor', false, C),
      ],
      verdict: { headSha: head(1) },
      gate: { gate: 'G3', status: 'FAIL' },
      packetHash: fp('d'),
    } as unknown as ReviewResult;
    const outcome = reviewOutcome(result);
    expect(outcome).toMatchObject({
      stage: 'review',
      gate: 'G3',
      headSha: head(1),
      status: 'FAIL',
    });
    expect(outcome.items.map(i => i.blocking)).toEqual([true, false, false]);
  });

  test('a blocker or major defect fails QA even when the commands passed', () => {
    const defect = (severity: FindingSeverity, headSha = head(1)): Defect => ({
      schemaVersion: 1,
      kind: 'defect',
      id: newId(),
      changeId: newId(),
      headSha,
      source: 'qa',
      severity,
      title: 't',
      steps: ['s'],
      expected: 'e',
      actual: 'a',
      environment: 'ci',
      evidenceRefs: ['artifact://qa-log-1'],
      fingerprint: fp(severity[0]),
    });
    const qa = defectOutcome({
      stage: 'qa',
      headSha: head(1),
      defects: [defect('major')],
      status: 'PASS',
    });
    expect(qa).toMatchObject({ gate: 'G4', status: 'FAIL' });
    const design = defectOutcome({
      stage: 'design',
      headSha: head(1),
      defects: [defect('minor')],
      status: 'PASS',
    });
    expect(design).toMatchObject({ gate: 'G5', status: 'PASS' });
    expect(design.items[0].blocking).toBe(false);
    throwsCode(
      () =>
        defectOutcome({
          stage: 'qa',
          headSha: head(1),
          defects: [defect('minor', head(2))],
          status: 'PASS',
        }),
      'conflict'
    );
  });
});

describe('the task state each action leads to', () => {
  test('every action maps to a state a verifying task may take', () => {
    let s = start();
    const route = recordOutcome(s, review(head(1), [item(A)]));
    s = recordCommit(route.state, head(2)).state;
    const toModel = recordOutcome(s, review(head(2), [item(A)]), { strongerModelAvailable: true });
    const toHuman = recordOutcome(s, review(head(2), [item(A)]));
    const advance = recordOutcome(start(), review(head(1), []));
    const wait = recordOutcome(start(), { ...review(head(1), []), status: 'NOT_RUN' });
    const expected = [
      [route.action, 'CHANGES_REQUIRED'],
      [toModel.action, 'CHANGES_REQUIRED'],
      [toHuman.action, 'BLOCKED'],
      [advance.action, 'VERIFYING'],
      [wait.action, 'VERIFYING'],
    ] as const;
    for (const [action, status] of expected) {
      expect(taskStatusAfter(action)).toBe(status);
      if (status !== 'VERIFYING') expect(isTransitionAllowed('VERIFYING', status)).toBe(true);
    }
  });
});

describe('the final SHA', () => {
  test('a docs commit after every gate passed voids them all; each must run on the new head', () => {
    let s = start();
    s = recordGate(s, 'G2', head(1), 'PASS');
    s = recordOutcome(s, review(head(1), [])).state;
    s = recordOutcome(s, {
      stage: 'qa',
      gate: 'G4',
      headSha: head(1),
      status: 'PASS',
      items: [],
    }).state;
    s = recordOutcome(s, {
      stage: 'design',
      gate: 'G5',
      headSha: head(1),
      status: 'PASS',
      items: [],
    }).state;
    s = recordGate(s, 'G6', head(1), 'PASS');
    // The documentation role commits its guide update: a new final SHA.
    const docs = recordCommit(s, head(2));
    expect(docs.invalidated).toEqual(['G2', 'G3', 'G4', 'G5', 'G6']);
    for (const gate of ['G2', 'G3', 'G4', 'G5', 'G6'] as const)
      expect(gateOnHead(docs.state, gate)).toBe('NOT_RUN');
    // Results about the old head are refused; the new head starts again from G2.
    throwsCode(() => recordGate(docs.state, 'G6', head(1), 'PASS'), 'conflict');
    const rerun = recordGate(docs.state, 'G2', head(2), 'PASS');
    expect(gateOnHead(rerun, 'G2')).toBe('PASS');
    expect(gateOnHead(rerun, 'G6')).toBe('NOT_RUN');
  });

  test('an escalated change takes no gate results', () => {
    let s = start();
    s = recordOutcome(s, review(head(1), [item(A)])).state;
    s = recordCommit(s, head(2)).state;
    const escalated = recordOutcome(s, review(head(2), [item(A)])).state;
    throwsCode(() => recordGate(escalated, 'G2', head(2), 'PASS'), 'invalid_transition');
  });
});
