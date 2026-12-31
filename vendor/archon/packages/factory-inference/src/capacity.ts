import { FactoryError } from '@archon/factory-contracts';
import { type ExecutorPort, isTerminal } from './executor';
import { type PermitPool, PermitPool as Pool } from './slots';

/**
 * Tool capacity and executor admission.
 *
 * Tool work (shell, builds, tests, a headless browser, an environment that only
 * one run may use at a time) has its own pool, separate from inference: a run
 * running a 10-minute test suite holds a tool permit and no model slot, and a
 * model stream never waits behind a browser.
 *
 * An executor is admitted to inference in one of two ways, never both:
 * - `gateway`: its model requests go through `startInferenceGateway`, which
 *   takes a permit per request; the executor itself takes none.
 * - `session`: the executor cannot be instrumented, so it holds one inference
 *   permit for its whole run (conservative; it may idle on tools while holding
 *   it, which is the documented cost of not routing it through a gateway).
 * Taking a session permit and also routing through a gateway would queue every
 * request twice; `admitExecutor` makes that combination unrepresentable.
 */

export interface ToolCapacity {
  /** Concurrent CPU-heavy tool runs (builds, tests). */
  cpu: number;
  /** Concurrent headless browsers. */
  browser: number;
  /** Named environments that admit one run at a time, e.g. `staging-db`. */
  exclusive?: readonly string[];
}

export const TOOL_KEYS = {
  cpu: 'tool:cpu',
  browser: 'tool:browser',
  exclusive: (name: string) => `lock:${name}`,
} as const;

export function toolCapacityPool(
  capacity: ToolCapacity,
  options: { now?: () => number } = {}
): PermitPool {
  for (const [name, value] of [
    ['cpu', capacity.cpu],
    ['browser', capacity.browser],
  ] as const)
    if (!Number.isInteger(value) || value < 1)
      throw new FactoryError(
        'validation_failed',
        `tool capacity ${name} must be a positive integer`
      );
  const exclusive = new Set(capacity.exclusive ?? []);
  return new Pool({
    name: 'tools',
    limit: key => {
      if (key === TOOL_KEYS.cpu) return capacity.cpu;
      if (key === TOOL_KEYS.browser) return capacity.browser;
      if (key.startsWith('lock:') && exclusive.has(key.slice(5))) return 1;
      return 0;
    },
    ...options,
  });
}

/** Runs `work` holding the tool permits it needs, and only for as long as it runs. */
export async function withToolPermit<T>(
  pool: PermitPool,
  request: { keys: readonly string[]; project: string; signal?: AbortSignal },
  work: () => Promise<T>
): Promise<T> {
  const permit = await pool.acquire(request);
  try {
    return await work();
  } finally {
    permit.release();
  }
}

export type ExecutorAdmission =
  | { mode: 'gateway' }
  | {
      mode: 'session';
      pool: PermitPool;
      keys: readonly string[];
      project: string;
      priority?: number;
    };

/**
 * Wraps an executor according to its admission. In `session` mode the permit is
 * taken before the run starts and released at its terminal event (or when the
 * consumer stops reading), never retained after the run.
 */
export function admitExecutor(executor: ExecutorPort, admission: ExecutorAdmission): ExecutorPort {
  if (admission.mode === 'gateway') return executor;
  return {
    type: executor.type,
    async *execute(request) {
      const permit = await admission.pool.acquire({
        keys: admission.keys,
        project: admission.project,
        priority: admission.priority ?? 0,
        ...(request.signal ? { signal: request.signal } : {}),
        label: `session ${request.runId}`,
      });
      try {
        for await (const event of executor.execute(request)) {
          if (isTerminal(event)) permit.release();
          yield event;
          if (isTerminal(event)) return;
        }
      } finally {
        permit.release();
      }
    },
  };
}
