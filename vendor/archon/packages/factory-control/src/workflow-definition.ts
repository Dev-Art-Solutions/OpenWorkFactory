import {
  DELIVERY_REQUIRES,
  FactoryError,
  type RoleDefinition,
  type TaskStatus,
  WORKFLOW_ENDS,
  type GenericWorkflow,
  genericWorkflowSchema,
} from '@archon/factory-contracts';
import { reachableStates } from './engineering-graph';

/**
 * Checks a generic workflow definition against the role registry and the environment.
 *
 * `validateGenericWorkflow` returns every problem (an empty list means the definition
 * may run):
 *  - ids: steps, gates and outputs are unique; the start is a step;
 *  - roles: every step's role is registered at that version, in the workflow's domain
 *    (a `custom` workflow may use any), allowed every tool the step needs, and able to
 *    produce what the step produces (it writes artifacts, and lists the output among its
 *    artifact types);
 *  - outputs and gates: every one a step names is declared; every required gate judges
 *    some step; the delivered output is declared and produced by a reachable step;
 *  - graph: every outcome goes to a step or an end; every step is reachable from the start;
 *    the start can finish (`@deliver` or `@done`); every move between steps, and into a
 *    wait, is one the task state machine allows; a wait resumes on one of its step's own
 *    outcomes; `@deliver` needs a delivery;
 *  - loops: every cycle passes a step with a budget, or a human's answer;
 *  - capabilities: what the workflow and its delivery need is available.
 */

export type GenericWorkflowProblem =
  | { code: 'duplicate_id'; kind: 'step' | 'gate' | 'output'; id: string }
  | { code: 'unknown_start'; start: string }
  | { code: 'unknown_role'; step: string; role: string }
  | { code: 'role_domain'; step: string; role: string; domain: string }
  | { code: 'tool_not_allowed'; step: string; role: string; tool: string }
  | { code: 'role_cannot_produce'; step: string; role: string; output: string }
  | { code: 'unknown_output'; step: string | null; output: string }
  | { code: 'unknown_gate'; step: string; gate: string }
  | { code: 'unjudged_gate'; gate: string }
  | { code: 'unknown_target'; step: string; outcome: string; target: string }
  | { code: 'unreachable_step'; step: string }
  | { code: 'no_finish' }
  | {
      code: 'unreachable_transition';
      step: string;
      outcome: string;
      fromState: TaskStatus;
      toState: TaskStatus;
    }
  | { code: 'dead_wait'; step: string; resumeOn: string }
  | { code: 'nothing_to_deliver'; step: string; outcome: string }
  | { code: 'delivery_without_output'; kind: string }
  | { code: 'undelivered_output'; output: string }
  | { code: 'unbounded_loop'; steps: string[] }
  | { code: 'missing_capability'; capability: string };

const ENDS = new Set<string>(WORKFLOW_ENDS);

export function parseGenericWorkflow(input: unknown): GenericWorkflow {
  const parsed = genericWorkflowSchema.safeParse(input);
  if (!parsed.success)
    throw new FactoryError(
      'validation_failed',
      `invalid generic workflow: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    );
  return parsed.data;
}

export function validateGenericWorkflow(
  input: unknown,
  context: { roles: readonly RoleDefinition[]; capabilities: ReadonlySet<string> }
): GenericWorkflowProblem[] {
  const def = parseGenericWorkflow(input);
  const problems: GenericWorkflowProblem[] = [];
  const duplicates = (kind: 'step' | 'gate' | 'output', ids: string[]) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) problems.push({ code: 'duplicate_id', kind, id });
      seen.add(id);
    }
  };
  duplicates(
    'step',
    def.steps.map(s => s.id)
  );
  duplicates(
    'gate',
    def.gates.map(g => g.id)
  );
  duplicates(
    'output',
    def.outputs.map(o => o.kind)
  );
  const steps = new Map(def.steps.map(s => [s.id, s]));
  const outputs = new Set(def.outputs.map(o => o.kind));
  const gates = new Set(def.gates.map(g => g.id));
  const roles = new Map(context.roles.map(r => [`${r.id}@${r.version}`, r]));
  if (!steps.has(def.start)) problems.push({ code: 'unknown_start', start: def.start });

  for (const step of def.steps) {
    const ref = `${step.role.id}@${step.role.version}`;
    const role = roles.get(ref);
    if (!role) problems.push({ code: 'unknown_role', step: step.id, role: ref });
    else {
      if (def.domain !== 'custom' && role.domain !== def.domain)
        problems.push({ code: 'role_domain', step: step.id, role: ref, domain: role.domain });
      const allowed = new Set(role.allowedTools.filter(t => !role.deniedTools.includes(t)));
      for (const tool of step.tools)
        if (!allowed.has(tool))
          problems.push({ code: 'tool_not_allowed', step: step.id, role: ref, tool });
      for (const output of step.produces)
        if (!allowed.has('artifact.write') || !role.artifactTypes.includes(output))
          problems.push({ code: 'role_cannot_produce', step: step.id, role: ref, output });
    }
    for (const output of step.produces)
      if (!outputs.has(output)) problems.push({ code: 'unknown_output', step: step.id, output });
    for (const gate of step.gates)
      if (!gates.has(gate)) problems.push({ code: 'unknown_gate', step: step.id, gate });
    for (const [outcome, target] of Object.entries(step.outcomes)) {
      if (ENDS.has(target)) {
        if (target === '@deliver' && def.delivery.kind === 'none')
          problems.push({ code: 'nothing_to_deliver', step: step.id, outcome });
        continue;
      }
      const next = steps.get(target);
      if (!next) {
        problems.push({ code: 'unknown_target', step: step.id, outcome, target });
        continue;
      }
      if (next.id !== step.id && !reachableStates(step.state).has(next.state))
        problems.push({
          code: 'unreachable_transition',
          step: step.id,
          outcome,
          fromState: step.state,
          toState: next.state,
        });
    }
    if (step.wait) {
      if (step.outcomes[step.wait.resumeOn] === undefined)
        problems.push({ code: 'dead_wait', step: step.id, resumeOn: step.wait.resumeOn });
      if (!reachableStates(step.state).has(step.wait.state))
        problems.push({
          code: 'unreachable_transition',
          step: step.id,
          outcome: `wait:${step.wait.kind}`,
          fromState: step.state,
          toState: step.wait.state,
        });
    }
  }
  for (const gate of def.gates)
    if (gate.required && !def.steps.some(s => s.gates.includes(gate.id)))
      problems.push({ code: 'unjudged_gate', gate: gate.id });

  // Reachability from the start, and whether the start can finish.
  const edges = (id: string) =>
    Object.values(steps.get(id)?.outcomes ?? {}).filter(target => steps.has(target));
  const reached = new Set<string>();
  const queue = steps.has(def.start) ? [def.start] : [];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (reached.has(id)) continue;
    reached.add(id);
    queue.push(...edges(id));
  }
  for (const step of def.steps)
    if (!reached.has(step.id)) problems.push({ code: 'unreachable_step', step: step.id });
  const finishes = [...reached].some(id =>
    Object.values(steps.get(id)?.outcomes ?? {}).some(t => t === '@deliver' || t === '@done')
  );
  if (steps.has(def.start) && !finishes) problems.push({ code: 'no_finish' });

  // Delivery.
  if (def.delivery.kind !== 'none') {
    const output = def.delivery.output;
    if (output === undefined)
      problems.push({ code: 'delivery_without_output', kind: def.delivery.kind });
    else if (!outputs.has(output)) problems.push({ code: 'unknown_output', step: null, output });
    else if (![...reached].some(id => steps.get(id)?.produces.includes(output)))
      problems.push({ code: 'undelivered_output', output });
  }

  // Loops: a cycle is bounded by a step with a budget, or by a human's answer resuming a wait.
  const loopEdges = new Map<string, string[]>();
  for (const step of def.steps) {
    loopEdges.set(
      step.id,
      Object.entries(step.outcomes)
        .filter(([outcome, target]) => {
          if (!steps.has(target)) return false;
          if (steps.get(target)?.budget !== undefined) return false;
          return !(step.wait?.kind === 'human' && step.wait.resumeOn === outcome);
        })
        .map(([, target]) => target)
    );
  }
  for (const cycle of cycles(loopEdges)) problems.push({ code: 'unbounded_loop', steps: cycle });

  for (const capability of new Set([...def.requires, ...DELIVERY_REQUIRES[def.delivery.kind]]))
    if (!context.capabilities.has(capability))
      problems.push({ code: 'missing_capability', capability });
  return problems;
}

/** The definition, or `validation_failed` naming every problem. */
export function checkGenericWorkflow(
  input: unknown,
  context: { roles: readonly RoleDefinition[]; capabilities: ReadonlySet<string> }
): GenericWorkflow {
  const problems = validateGenericWorkflow(input, context);
  if (problems.length > 0)
    throw new FactoryError(
      'validation_failed',
      `generic workflow has ${problems.length} problem(s): ${problems.map(p => p.code).join(', ')}`,
      false,
      { problems }
    );
  return parseGenericWorkflow(input);
}

/** The strongly connected groups of `edges` that contain a cycle, each sorted. */
function cycles(edges: ReadonlyMap<string, readonly string[]>): string[][] {
  let index = 0;
  const indexOf = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const found: string[][] = [];
  const visit = (node: string) => {
    indexOf.set(node, index);
    low.set(node, index);
    index++;
    stack.push(node);
    onStack.add(node);
    for (const next of edges.get(node) ?? []) {
      if (!indexOf.has(next)) {
        visit(next);
        low.set(node, Math.min(low.get(node) as number, low.get(next) as number));
      } else if (onStack.has(next))
        low.set(node, Math.min(low.get(node) as number, indexOf.get(next) as number));
    }
    if (low.get(node) === indexOf.get(node)) {
      const group: string[] = [];
      let member: string;
      do {
        member = stack.pop() as string;
        onStack.delete(member);
        group.push(member);
      } while (member !== node);
      if (group.length > 1 || (edges.get(node) ?? []).includes(node)) found.push(group.sort());
    }
  };
  for (const node of edges.keys()) if (!indexOf.has(node)) visit(node);
  return found;
}
