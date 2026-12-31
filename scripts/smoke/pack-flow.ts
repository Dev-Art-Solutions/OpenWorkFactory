/**
 * Project the factory pack's stage graph into the flow OWF maps to task states.
 * Usage: bun scripts/smoke/pack-flow.ts <graph.json> <pack.yaml>
 *
 * <graph.json> is `archon pack graph --json` of the pack: its stages, outcomes, role
 * aliases and arrows as Archon reads them. Archon's graph does not carry a binding's
 * start `limit` or an event binding's `wake`, so those two are read from the pack's own
 * `.pack/pack.yaml`. Prints the projection as JSON; nothing is invented here.
 */
import { readFileSync } from 'node:fs';

const [graphPath, packPath] = process.argv.slice(2);
if (!graphPath || !packPath) {
  console.error('usage: bun scripts/smoke/pack-flow.ts <graph.json> <pack.yaml>');
  process.exit(2);
}

interface GraphStage {
  workflow: string;
  inFlow: boolean;
  observes: boolean;
  asks: boolean;
  waits: boolean;
  roles: { role: string }[];
  outcome: { values: { value: string; ends: boolean }[] } | null;
}
interface GraphArrow {
  from: { stage: string; outcome?: string; settled?: string; option?: string };
  to: string;
  linked: unknown;
  declared: { binding: string; problems: string[] } | null;
}
interface Graph {
  pack: string;
  stages: GraphStage[];
  entries: { binding: string; kind: string; stage: string }[];
  arrows: GraphArrow[];
  settings: { name: string; default: string | null }[];
  discoveryErrors: unknown[];
}
interface DeclaredBinding {
  limit?: { starts: number; reset_on?: string };
  wake?: { workflow: string; wait: string };
}

const graph = JSON.parse(readFileSync(graphPath, 'utf8')) as Graph;
const pack = Bun.YAML.parse(readFileSync(packPath, 'utf8')) as {
  bindings?: Record<string, DeclaredBinding>;
};
const bindings = pack.bindings ?? {};

if (graph.discoveryErrors.length > 0) {
  console.error(`pack graph has discovery errors: ${JSON.stringify(graph.discoveryErrors)}`);
  process.exit(1);
}
const problems = graph.arrows.filter(a => (a.declared?.problems.length ?? 0) > 0);
if (problems.length > 0) {
  console.error(`pack graph has arrows with problems: ${JSON.stringify(problems)}`);
  process.exit(1);
}

const flow = {
  pack: graph.pack,
  stages: graph.stages.map(s => ({
    workflow: s.workflow,
    inFlow: s.inFlow,
    observes: s.observes,
    asks: s.asks,
    waits: s.waits,
    roles: s.roles.map(r => r.role),
    outcomes: (s.outcome?.values ?? []).map(v => v.value),
    ends: (s.outcome?.values ?? []).filter(v => v.ends).map(v => v.value),
  })),
  entries: graph.entries,
  settings: graph.settings.map(s => ({ name: s.name, default: s.default })),
  wakes: Object.entries(bindings).flatMap(([binding, b]) =>
    b.wake ? [{ binding, stage: b.wake.workflow, wait: b.wake.wait }] : []
  ),
  arrows: graph.arrows.map(a => {
    const binding = a.declared?.binding;
    if (binding === undefined) throw new Error(`arrow to ${a.to} declares no binding`);
    const limit = bindings[binding]?.limit;
    return {
      binding,
      from:
        a.from.outcome !== undefined
          ? { stage: a.from.stage, outcome: a.from.outcome }
          : {
              stage: a.from.stage,
              settled: a.from.settled,
              ...(a.from.option !== undefined ? { option: a.from.option } : {}),
            },
      to: a.to,
      linked: a.linked !== null,
      limit: limit ? { starts: limit.starts, resetOn: limit.reset_on ?? null } : null,
    };
  }),
};
console.log(JSON.stringify(flow, null, 2));
