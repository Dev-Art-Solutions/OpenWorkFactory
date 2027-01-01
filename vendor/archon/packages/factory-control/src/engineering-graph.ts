import {
  type EngineeringRecordKind,
  isTransitionAllowed,
  type PackFlow,
  type PackFlowArrow,
  TASK_STATUSES,
  type TaskStatus,
} from '@archon/factory-contracts';

/**
 * How OWF runs a workflow pack's stages as task states (roles §6.2). The pack's graph is
 * Archon's (`archon pack graph`, projected to a `PackFlow`); this profile only says what
 * each stage means for a task: the state the task stands in while it runs, the OWF roles
 * its `@alias`es act as, and the typed records it produces.
 */
export interface EngineeringStage {
  /** The task's state while the stage runs. */
  state: TaskStatus;
  /** The state while the stage's asks wait for a human; required for a stage that asks. */
  askState?: TaskStatus;
  /** The state while the stage waits on an event (CI, a branch going green). */
  waitState?: TaskStatus;
  /** A state an outcome leaves the task in, when the outcome ends or parks it. */
  outcomes?: Readonly<Record<string, TaskStatus>>;
  /** Per-stage alias meaning, where a pack alias acts as another role in this stage. */
  aliases?: Readonly<Record<string, string | null>>;
  produces: readonly EngineeringRecordKind[];
}

export interface EngineeringProfile {
  pack: string;
  /**
   * What each pack `@alias` acts as: an OWF role id, or null where OWF puts a human
   * decision in its place (a stage with a null alias must ask).
   */
  aliases: Readonly<Record<string, string | null>>;
  stages: Readonly<Record<string, EngineeringStage>>;
  /** Stages that are not steps of a task: they observe an item, or act on no task. */
  outside: readonly string[];
  /**
   * Bindings that start on an item a stage outside the task flow observed: OWF opens a
   * new task for them instead of moving the finished one.
   */
  followUps: Readonly<Record<string, string>>;
  /**
   * Loops OWF bounds itself: binding → most starts per task since it was last planned.
   * A loop through a binding with its own `limit`, or through a human's answer, is
   * bounded already.
   */
  budgets: Readonly<Record<string, number>>;
  /** Most repair cycles per task across all loops (roles §6.2: default 8). */
  repairCycleBudget: number;
  /** Pack settings OWF relies on, with the value it needs. */
  settings: Readonly<Record<string, string>>;
}

export type EngineeringGraphProblem =
  | { code: 'unmapped_stage'; stage: string }
  | { code: 'stale_stage'; stage: string }
  | { code: 'unknown_alias'; stage: string; alias: string }
  | { code: 'unknown_role'; stage: string; alias: string; role: string }
  | { code: 'human_alias_without_ask'; stage: string; alias: string }
  | { code: 'unknown_outcome'; stage: string; outcome: string }
  | { code: 'unmapped_wait'; stage: string; wait: 'ask' | 'event' }
  | { code: 'dead_wait'; stage: string; wait: 'ask' | 'event' }
  | {
      code: 'unreachable_transition';
      binding: string;
      from: string;
      to: string;
      fromState: TaskStatus;
      toState: TaskStatus;
    }
  | { code: 'unmapped_follow_up'; binding: string; from: string; to: string }
  | { code: 'stale_follow_up'; binding: string }
  | { code: 'unbounded_loop'; path: string[] }
  | { code: 'stale_budget'; binding: string }
  | { code: 'setting_mismatch'; setting: string; want: string; found: string | null };

/** Every status `to` can be reached from `from` through allowed moves (or `from` itself). */
export function reachableStates(from: TaskStatus): Set<TaskStatus> {
  const seen = new Set<TaskStatus>([from]);
  const queue: TaskStatus[] = [from];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const to of TASK_STATUSES) {
      if (!seen.has(to) && isTransitionAllowed(next, to)) {
        seen.add(to);
        queue.push(to);
      }
    }
  }
  return seen;
}

/** The OWF role an alias acts as in a stage, null for a human, undefined when unmapped. */
export function stageRole(
  profile: EngineeringProfile,
  stage: string,
  alias: string
): string | null | undefined {
  const own = profile.stages[stage]?.aliases;
  if (own && alias in own) return own[alias];
  return alias in profile.aliases ? profile.aliases[alias] : undefined;
}

/** The OWF roles a stage's aliases act as, humans left out. */
export function stageRoles(profile: EngineeringProfile, flow: PackFlow, stage: string): string[] {
  const declared = flow.stages.find(s => s.workflow === stage);
  const roles = (declared?.roles ?? []).flatMap(alias => stageRole(profile, stage, alias) ?? []);
  return [...new Set(roles)];
}

/** The task state a stage leaves the task in after `outcome`, or while it runs. */
export function stateAfter(
  profile: EngineeringProfile,
  stage: string,
  outcome?: string
): TaskStatus | undefined {
  const mapped = profile.stages[stage];
  if (!mapped) return undefined;
  return (outcome !== undefined ? mapped.outcomes?.[outcome] : undefined) ?? mapped.state;
}

function arrowSourceState(
  profile: EngineeringProfile,
  arrow: PackFlowArrow
): TaskStatus | undefined {
  const stage = profile.stages[arrow.from.stage];
  if (!stage) return undefined;
  return 'outcome' in arrow.from
    ? (stage.outcomes?.[arrow.from.outcome] ?? stage.state)
    : (stage.askState ?? stage.state);
}

/** An arrow a human's answer starts, or one with its own start limit, or one OWF budgets. */
function bounded(profile: EngineeringProfile, arrow: PackFlowArrow): boolean {
  return (
    !('outcome' in arrow.from) ||
    arrow.limit !== null ||
    profile.budgets[arrow.binding] !== undefined
  );
}

const arrowLabel = (arrow: PackFlowArrow): string =>
  'outcome' in arrow.from
    ? `${arrow.from.stage} --${arrow.from.outcome}--> ${arrow.to}`
    : `${arrow.from.stage} --answer--> ${arrow.to}`;

/**
 * Cycles left among the task's own steps once every bounded arrow is taken out: each is
 * a loop nothing stops. One path per cycle found; finding one removes its last arrow, so
 * every independent loop is reported.
 */
function unboundedLoops(arrows: readonly PackFlowArrow[]): string[][] {
  const remaining = [...arrows];
  const loops: string[][] = [];
  for (;;) {
    const cycle = findCycle(remaining);
    if (cycle === null) return loops;
    loops.push(cycle.map(arrowLabel));
    remaining.splice(remaining.indexOf(cycle[cycle.length - 1] as PackFlowArrow), 1);
  }
}

function findCycle(arrows: readonly PackFlowArrow[]): PackFlowArrow[] | null {
  const out = new Map<string, PackFlowArrow[]>();
  for (const arrow of arrows) {
    out.set(arrow.from.stage, [...(out.get(arrow.from.stage) ?? []), arrow]);
  }
  const state = new Map<string, 'open' | 'done'>();
  const trail: PackFlowArrow[] = [];
  const visit = (stage: string): PackFlowArrow[] | null => {
    state.set(stage, 'open');
    for (const arrow of out.get(stage) ?? []) {
      trail.push(arrow);
      const seen = state.get(arrow.to);
      if (seen === 'open') {
        const start = trail.findIndex(a => a.from.stage === arrow.to);
        return trail.slice(start);
      }
      if (seen === undefined) {
        const found = visit(arrow.to);
        if (found) return found;
      }
      trail.pop();
    }
    state.set(stage, 'done');
    return null;
  };
  for (const stage of [...out.keys()].sort()) {
    if (state.has(stage)) continue;
    const found = visit(stage);
    if (found) return found;
  }
  return null;
}

/**
 * Check a profile against a pack's real graph and OWF's role registry. Returns every
 * problem; an empty list means each in-flow stage is a mapped step or declared outside,
 * every alias resolves to a registered role (or a human where the stage asks), every
 * wait can be resumed, every move a step makes on its task is one the task state machine
 * allows, and every loop is bounded.
 */
export function validateEngineeringGraph(
  flow: PackFlow,
  profile: EngineeringProfile,
  registeredRoles: ReadonlySet<string>
): EngineeringGraphProblem[] {
  const problems: EngineeringGraphProblem[] = [];
  const byName = new Map(flow.stages.map(s => [s.workflow, s]));
  const outside = new Set(profile.outside);
  const isStep = (stage: string): boolean => profile.stages[stage] !== undefined;

  for (const stage of flow.stages) {
    if (!stage.inFlow || outside.has(stage.workflow) || isStep(stage.workflow)) continue;
    problems.push({ code: 'unmapped_stage', stage: stage.workflow });
  }
  for (const name of [...Object.keys(profile.stages), ...profile.outside]) {
    if (!byName.get(name)?.inFlow) problems.push({ code: 'stale_stage', stage: name });
  }

  for (const [name, mapped] of Object.entries(profile.stages)) {
    const stage = byName.get(name);
    if (!stage) continue;
    for (const alias of stage.roles) {
      const role = stageRole(profile, name, alias);
      if (role === undefined) problems.push({ code: 'unknown_alias', stage: name, alias });
      else if (role === null && !stage.asks)
        problems.push({ code: 'human_alias_without_ask', stage: name, alias });
      else if (role !== null && !registeredRoles.has(role))
        problems.push({ code: 'unknown_role', stage: name, alias, role });
    }
    for (const [outcome, after] of Object.entries(mapped.outcomes ?? {})) {
      if (!stage.outcomes.includes(outcome))
        problems.push({ code: 'unknown_outcome', stage: name, outcome });
      else if (!reachableStates(mapped.state).has(after))
        problems.push({
          code: 'unreachable_transition',
          binding: `${name}:${outcome}`,
          from: name,
          to: name,
          fromState: mapped.state,
          toState: after,
        });
    }
    if (stage.asks) {
      if (mapped.askState === undefined)
        problems.push({ code: 'unmapped_wait', stage: name, wait: 'ask' });
      const resumed = flow.arrows.some(a => a.from.stage === name && !('outcome' in a.from));
      if (!resumed) problems.push({ code: 'dead_wait', stage: name, wait: 'ask' });
    }
    if (stage.waits) {
      if (mapped.waitState === undefined)
        problems.push({ code: 'unmapped_wait', stage: name, wait: 'event' });
      if (!flow.wakes.some(w => w.stage === name))
        problems.push({ code: 'dead_wait', stage: name, wait: 'event' });
    }
    // Entering a wait is itself a move of the task.
    for (const [wait, waitState] of [
      ['ask', mapped.askState],
      ['event', mapped.waitState],
    ] as const) {
      if (waitState !== undefined && !reachableStates(mapped.state).has(waitState))
        problems.push({
          code: 'unreachable_transition',
          binding: `${name}:${wait}`,
          from: name,
          to: name,
          fromState: mapped.state,
          toState: waitState,
        });
    }
  }

  // The moves of a task along the arrows that start on its own item.
  const steps: PackFlowArrow[] = [];
  for (const arrow of flow.arrows) {
    if (arrow.linked) continue;
    const fromStep = isStep(arrow.from.stage);
    const toStep = isStep(arrow.to);
    if (!fromStep && toStep) {
      if (profile.followUps[arrow.binding] === undefined)
        problems.push({
          code: 'unmapped_follow_up',
          binding: arrow.binding,
          from: arrow.from.stage,
          to: arrow.to,
        });
      continue;
    }
    if (!fromStep || !toStep) continue;
    steps.push(arrow);
    const fromState = arrowSourceState(profile, arrow) as TaskStatus;
    const toState = profile.stages[arrow.to]?.state as TaskStatus;
    if (!reachableStates(fromState).has(toState))
      problems.push({
        code: 'unreachable_transition',
        binding: arrow.binding,
        from: arrow.from.stage,
        to: arrow.to,
        fromState,
        toState,
      });
  }
  for (const binding of Object.keys(profile.followUps)) {
    if (!flow.arrows.some(a => a.binding === binding))
      problems.push({ code: 'stale_follow_up', binding });
  }

  for (const path of unboundedLoops(steps.filter(arrow => !bounded(profile, arrow)))) {
    problems.push({ code: 'unbounded_loop', path });
  }
  for (const binding of Object.keys(profile.budgets)) {
    if (!steps.some(a => a.binding === binding)) problems.push({ code: 'stale_budget', binding });
  }

  for (const [setting, want] of Object.entries(profile.settings)) {
    const found = flow.settings.find(s => s.name === setting)?.default ?? null;
    if (found !== want) problems.push({ code: 'setting_mismatch', setting, want, found });
  }
  return problems;
}
