import {
  type Defect,
  type EngineeringGate,
  FactoryError,
  type FindingSeverity,
  type GateVerdict,
  type TaskStatus,
} from '@archon/factory-contracts';
import type { ReviewResult } from './review-run';

/**
 * The repair loop between the developer and the independent checks (roles §6.2 steps 5–6,
 * gates §8). A check's result on the current head either advances the change or routes
 * what it found back to the developer. A new commit voids every gate result about the old
 * head. Each problem is tracked by fingerprint, so a fix is recognised (it no longer comes
 * back), and so is a repeat (it comes back on a new head). Retries are bounded: per stage,
 * in total repair cycles, and per repeated problem; past a bound the change escalates to a
 * stronger model once, then to a human.
 *
 * The state is plain JSON, kept by the caller with the run; every function returns a new one.
 */

export type RepairStage = 'review' | 'qa' | 'design';

export interface RepairLimits {
  /** Failed results a stage may have before it escalates (roles §6.2: 3). */
  perStage: number;
  /** Repair commits a change may have in all (roles §6.2: 8). */
  totalCycles: number;
  /** Consecutive failing heads on which the same problem may block before it is a repeat. */
  repeatLimit: number;
}

export const DEFAULT_REPAIR_LIMITS: RepairLimits = { perStage: 3, totalCycles: 8, repeatLimit: 2 };

/** One item a check found, reduced to what the loop decides on. */
export interface RepairItem {
  id: string;
  fingerprint: string;
  severity: FindingSeverity;
  /** Blocks the gate (a certain blocker finding, a blocker or major defect). */
  blocking: boolean;
}

/** A check's result on one head. */
export interface StageOutcome {
  stage: RepairStage;
  gate: EngineeringGate;
  headSha: string;
  status: GateVerdict;
  items: RepairItem[];
}

interface ProblemRecord {
  stage: RepairStage;
  severity: FindingSeverity;
  /** Heads on which it blocked, in order. */
  heads: string[];
  /** Consecutive results of its stage in which it blocked. */
  streak: number;
  /** The head on which it last stopped coming back. */
  resolvedOn: string | null;
  /** It came back after being resolved. */
  regressed: boolean;
}

export interface RepairState {
  taskId: string;
  headSha: string;
  limits: RepairLimits;
  status: 'checking' | 'repairing' | 'passed' | 'escalated';
  /** Gate results about `headSha` only; a new commit empties it. */
  gates: Partial<Record<EngineeringGate, GateVerdict>>;
  stageFailures: Record<RepairStage, number>;
  cycles: number;
  problems: Record<string, ProblemRecord>;
  /** A stronger model was already tried for a repeat. */
  usedStrongerModel: boolean;
  escalation: Escalation | null;
}

export interface Escalation {
  to: 'stronger_model' | 'human';
  reason: 'repeated_failure' | 'stage_attempts' | 'repair_cycles';
  stage: RepairStage;
  fingerprints: string[];
}

export type RepairAction =
  | { kind: 'advance'; stage: RepairStage; gate: EngineeringGate; headSha: string }
  | {
      kind: 'route';
      to: 'developer';
      stage: RepairStage;
      headSha: string;
      /** Blocking first, then by severity. */
      items: (RepairItem & { repeated: boolean; regressed: boolean })[];
      attempt: number;
      of: number;
    }
  | { kind: 'escalate'; escalation: Escalation }
  | { kind: 'wait'; stage: RepairStage; status: GateVerdict };

const SEVERITY_RANK: Record<FindingSeverity, number> = { blocker: 0, major: 1, minor: 2, info: 3 };

export function startRepair(input: {
  taskId: string;
  headSha: string;
  limits?: Partial<RepairLimits>;
}): RepairState {
  const limits = { ...DEFAULT_REPAIR_LIMITS, ...input.limits };
  for (const [key, value] of Object.entries(limits))
    if (!Number.isInteger(value) || value < 1)
      throw new FactoryError('validation_failed', `repair limit ${key} must be a positive integer`);
  return {
    taskId: input.taskId,
    headSha: input.headSha,
    limits,
    status: 'checking',
    gates: {},
    stageFailures: { review: 0, qa: 0, design: 0 },
    cycles: 0,
    problems: {},
    usedStrongerModel: false,
    escalation: null,
  };
}

/** A review's outcome: blocker findings block (the finding schema refuses an uncertain blocker). */
export function reviewOutcome(result: ReviewResult): StageOutcome {
  return {
    stage: 'review',
    gate: 'G3',
    headSha: result.verdict.headSha,
    status: result.gate.status,
    items: result.findings.map(f => ({
      id: f.id,
      fingerprint: f.fingerprint,
      severity: f.severity,
      blocking: f.severity === 'blocker',
    })),
  };
}

/** A QA or design outcome: blocker and major defects block; any blocking defect fails it. */
export function defectOutcome(input: {
  stage: 'qa' | 'design';
  headSha: string;
  defects: Defect[];
  /** The deterministic checks' own result; a blocking defect fails the gate regardless. */
  status: GateVerdict;
}): StageOutcome {
  const items = input.defects.map(d => {
    if (d.headSha !== input.headSha)
      throw new FactoryError('conflict', `defect ${d.id} is about another head`, false, {
        defect: d.id,
      });
    return {
      id: d.id,
      fingerprint: d.fingerprint,
      severity: d.severity,
      blocking: d.severity === 'blocker' || d.severity === 'major',
    };
  });
  return {
    stage: input.stage,
    gate: input.stage === 'qa' ? 'G4' : 'G5',
    headSha: input.headSha,
    status: items.some(i => i.blocking) && input.status === 'PASS' ? 'FAIL' : input.status,
    items,
  };
}

function escalate(state: RepairState, escalation: Escalation) {
  const next: RepairState = {
    ...state,
    status: 'escalated',
    escalation,
    usedStrongerModel: state.usedStrongerModel || escalation.to === 'stronger_model',
  };
  return { state: next, action: { kind: 'escalate', escalation } as RepairAction };
}

/** Record a check's result on the current head and decide what happens next. */
export function recordOutcome(
  state: RepairState,
  outcome: StageOutcome,
  options: { strongerModelAvailable?: boolean } = {}
): { state: RepairState; action: RepairAction } {
  if (state.status === 'escalated')
    throw new FactoryError('invalid_transition', 'the change is escalated; a human decides next');
  if (outcome.headSha !== state.headSha)
    throw new FactoryError('conflict', 'the result is about another head; it is void', false, {
      result: outcome.headSha,
      head: state.headSha,
    });
  // QA and design check what an independent review passed on this head (roles §6.2: fix,
  // then review, then QA or design again).
  if (outcome.stage !== 'review' && state.gates.G3 !== 'PASS')
    throw new FactoryError(
      'dependency_not_ready',
      `${outcome.stage} waits for an independent review of this head`,
      false,
      { head: state.headSha, stage: outcome.stage }
    );
  const gates = { ...state.gates, [outcome.gate]: outcome.status };
  const problems = { ...state.problems };
  const blocking = new Set(outcome.items.filter(i => i.blocking).map(i => i.fingerprint));
  // A problem of this stage that does not block now is resolved on this head.
  for (const [fp, p] of Object.entries(problems))
    if (p.stage === outcome.stage && p.streak > 0 && !blocking.has(fp))
      problems[fp] = { ...p, streak: 0, resolvedOn: outcome.headSha };
  for (const item of outcome.items.filter(i => i.blocking)) {
    const prior = problems[item.fingerprint];
    problems[item.fingerprint] = prior
      ? {
          ...prior,
          severity:
            SEVERITY_RANK[item.severity] < SEVERITY_RANK[prior.severity]
              ? item.severity
              : prior.severity,
          heads: prior.heads.includes(outcome.headSha)
            ? prior.heads
            : [...prior.heads, outcome.headSha],
          streak: prior.heads.includes(outcome.headSha) ? prior.streak : prior.streak + 1,
          regressed: prior.regressed || (prior.streak === 0 && prior.resolvedOn !== null),
        }
      : {
          stage: outcome.stage,
          severity: item.severity,
          heads: [outcome.headSha],
          streak: 1,
          resolvedOn: null,
          regressed: false,
        };
  }
  let next: RepairState = { ...state, gates, problems };

  if (outcome.status === 'PASS') {
    next = { ...next, status: 'checking' };
    return {
      state: next,
      action: { kind: 'advance', stage: outcome.stage, gate: outcome.gate, headSha: state.headSha },
    };
  }
  if (outcome.status !== 'FAIL')
    return { state: next, action: { kind: 'wait', stage: outcome.stage, status: outcome.status } };

  const failures = state.stageFailures[outcome.stage] + 1;
  next = { ...next, stageFailures: { ...state.stageFailures, [outcome.stage]: failures } };
  const repeats = [...blocking].filter(fp => problems[fp].streak >= state.limits.repeatLimit);
  if (repeats.length > 0) {
    const stronger = (options.strongerModelAvailable ?? false) && !state.usedStrongerModel;
    return escalate(next, {
      to: stronger ? 'stronger_model' : 'human',
      reason: 'repeated_failure',
      stage: outcome.stage,
      fingerprints: repeats.sort(),
    });
  }
  if (failures >= state.limits.perStage)
    return escalate(next, {
      to: 'human',
      reason: 'stage_attempts',
      stage: outcome.stage,
      fingerprints: [...blocking].sort(),
    });
  const items = [...outcome.items]
    .sort(
      (a, b) =>
        Number(b.blocking) - Number(a.blocking) ||
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
        a.fingerprint.localeCompare(b.fingerprint)
    )
    .map(i => ({
      ...i,
      repeated: (problems[i.fingerprint]?.heads.length ?? 0) > 1,
      regressed: problems[i.fingerprint]?.regressed ?? false,
    }));
  next = { ...next, status: 'repairing' };
  return {
    state: next,
    action: {
      kind: 'route',
      to: 'developer',
      stage: outcome.stage,
      headSha: state.headSha,
      items,
      attempt: failures,
      of: state.limits.perStage,
    },
  };
}

/**
 * The developer committed a repair: every gate result about the old head is void, and the
 * change goes back through its checks. Past the cycle budget it escalates instead.
 */
export function recordCommit(
  state: RepairState,
  newHead: string
): { state: RepairState; invalidated: EngineeringGate[]; action: RepairAction | null } {
  if (state.status === 'escalated')
    throw new FactoryError('invalid_transition', 'the change is escalated; a human decides next');
  if (newHead === state.headSha)
    throw new FactoryError('validation_failed', 'a repair commit moves the head');
  const invalidated = (Object.keys(state.gates) as EngineeringGate[]).sort();
  const cycles = state.cycles + 1;
  const next: RepairState = {
    ...state,
    headSha: newHead,
    gates: {},
    cycles,
    status: 'checking',
  };
  if (cycles > state.limits.totalCycles) {
    const open = Object.entries(state.problems)
      .filter(([, p]) => p.streak > 0)
      .map(([fp]) => fp)
      .sort();
    const { state: escalated, action } = escalate(next, {
      to: 'human',
      reason: 'repair_cycles',
      stage: open.length > 0 ? state.problems[open[0]].stage : 'review',
      fingerprints: open,
    });
    return { state: escalated, invalidated, action };
  }
  return { state: next, invalidated, action: null };
}

/**
 * Record a gate that is not a repair stage (G2 build, G6 documentation) for the current head.
 * Like every gate result it is void once the head moves.
 */
export function recordGate(
  state: RepairState,
  gate: EngineeringGate,
  headSha: string,
  status: GateVerdict
): RepairState {
  if (state.status === 'escalated')
    throw new FactoryError('invalid_transition', 'the change is escalated; a human decides next');
  if (headSha !== state.headSha)
    throw new FactoryError('conflict', 'the result is about another head; it is void', false, {
      result: headSha,
      head: state.headSha,
    });
  return { ...state, gates: { ...state.gates, [gate]: status } };
}

/** A gate's result about the current head; anything older is void, so NOT_RUN. */
export function gateOnHead(state: RepairState, gate: EngineeringGate): GateVerdict {
  return state.gates[gate] ?? 'NOT_RUN';
}

/** Problems that blocked and then stopped coming back. */
export function resolvedProblems(state: RepairState): string[] {
  return Object.entries(state.problems)
    .filter(([, p]) => p.streak === 0 && p.resolvedOn !== null)
    .map(([fp]) => fp)
    .sort();
}

/**
 * Resume an escalated change on its current head. A stronger model takes over only an
 * escalation that asked for one; a human may resume any, and must be named. The repeated
 * problems get a fresh streak and the stages fresh attempts; the cycle count and the
 * problem history stay, so the total budget still holds.
 */
export function resumeRepair(
  state: RepairState,
  by: { kind: 'stronger_model' } | { kind: 'human'; decidedBy: string }
): RepairState {
  if (state.status !== 'escalated' || state.escalation === null)
    throw new FactoryError('invalid_transition', 'the change is not escalated');
  if (by.kind === 'stronger_model' && state.escalation.to !== 'stronger_model')
    throw new FactoryError('policy_denied', 'this escalation is for a human to decide');
  if (by.kind === 'human' && by.decidedBy.trim() === '')
    throw new FactoryError('validation_failed', 'a resumption names who decided');
  const problems = { ...state.problems };
  for (const fp of state.escalation.fingerprints)
    if (problems[fp]) problems[fp] = { ...problems[fp], streak: 0 };
  return {
    ...state,
    status: 'checking',
    escalation: null,
    problems,
    stageFailures: { review: 0, qa: 0, design: 0 },
  };
}

/**
 * Where a verifying task goes on an action: a route back to the developer, or a retry with
 * a stronger model, is CHANGES_REQUIRED; an escalation to a human is BLOCKED; an advance or
 * a wait keeps it VERIFYING until the remaining gates decide.
 */
export function taskStatusAfter(action: RepairAction): TaskStatus {
  switch (action.kind) {
    case 'route':
      return 'CHANGES_REQUIRED';
    case 'escalate':
      return action.escalation.to === 'human' ? 'BLOCKED' : 'CHANGES_REQUIRED';
    default:
      return 'VERIFYING';
  }
}
