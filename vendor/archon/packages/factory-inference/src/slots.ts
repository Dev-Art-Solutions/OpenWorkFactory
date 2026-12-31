import { FactoryError } from '@archon/factory-contracts';
import type { InferenceProfile } from './profile';

/**
 * Request-level permits. A permit is held only while one request is in flight,
 * from the moment it is sent until its response (streamed or not) has ended or
 * was cancelled. Agents, tasks and runs never hold one between requests, so 20
 * logical agents can share 2 model slots: the rest of their time goes to tools,
 * humans and CI, which need no slot.
 *
 * A request names the capacity keys it needs (a profile, a model on it, ...);
 * it is granted only when every key has room, so a full model does not block a
 * request for another model on the same profile. Waiters are served by
 * effective priority (priority plus one point per `agingMs` waited, so nothing
 * starves), then the project served longest ago (fair across projects), then
 * arrival order. A waiter whose signal aborts leaves the queue without taking a
 * slot; releasing a permit twice is a no-op.
 */

export interface PermitRequest {
  keys: readonly string[];
  project: string;
  priority?: number;
  signal?: AbortSignal;
  label?: string;
}

export interface Permit {
  readonly id: number;
  readonly keys: readonly string[];
  readonly project: string;
  readonly waitedMs: number;
  readonly released: boolean;
  release(): void;
}

export interface PermitPoolStats {
  name: string;
  active: number;
  queued: number;
  peakActive: number;
  granted: number;
  cancelledWaiting: number;
  maxWaitMs: number;
  totalWaitMs: number;
  /** Total milliseconds permits were held. */
  heldMs: number;
  byKey: Record<string, { active: number; limit: number; peak: number }>;
}

interface Waiter {
  seq: number;
  request: PermitRequest;
  enqueuedAt: number;
  resolve: (permit: Permit) => void;
  reject: (error: Error) => void;
  onAbort?: () => void;
}

export interface PermitPoolOptions {
  name: string;
  /** Capacity of a key; `Infinity` means the key does not limit. */
  limit: (key: string) => number;
  agingMs?: number;
  now?: () => number;
}

export class PermitPool {
  readonly name: string;
  readonly #limit: (key: string) => number;
  readonly #agingMs: number;
  readonly #now: () => number;
  readonly #active = new Map<string, number>();
  readonly #peakByKey = new Map<string, number>();
  readonly #lastServed = new Map<string, number>();
  #waiters: Waiter[] = [];
  #seq = 0;
  #permitSeq = 0;
  #activePermits = 0;
  #stats = {
    peakActive: 0,
    granted: 0,
    cancelledWaiting: 0,
    maxWaitMs: 0,
    totalWaitMs: 0,
    heldMs: 0,
  };

  constructor(options: PermitPoolOptions) {
    this.name = options.name;
    this.#limit = options.limit;
    this.#agingMs = options.agingMs ?? 30_000;
    this.#now = options.now ?? Date.now;
  }

  /** Waits for a permit; rejects with `retryable` (details.cancelled) if the signal aborts first. */
  acquire(request: PermitRequest): Promise<Permit> {
    this.#check(request);
    if (request.signal?.aborted) return Promise.reject(this.#cancelled(request));
    return new Promise<Permit>((resolve, reject) => {
      const waiter: Waiter = {
        seq: this.#seq++,
        request,
        enqueuedAt: this.#now(),
        resolve,
        reject,
      };
      if (request.signal) {
        waiter.onAbort = () => {
          const index = this.#waiters.indexOf(waiter);
          if (index < 0) return;
          this.#waiters.splice(index, 1);
          this.#stats.cancelledWaiting += 1;
          reject(this.#cancelled(request));
        };
        request.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.#waiters.push(waiter);
      this.#dispatch();
    });
  }

  /** A permit now, or null; never queues. */
  tryAcquire(request: Omit<PermitRequest, 'signal'>): Permit | null {
    this.#check(request);
    if (!this.#fits(request.keys)) return null;
    if (this.#waiters.some(w => w.request.keys.some(k => request.keys.includes(k)))) return null;
    return this.#grant(request, this.#now());
  }

  stats(): PermitPoolStats {
    const keys = new Set([...this.#active.keys(), ...this.#peakByKey.keys()]);
    for (const waiter of this.#waiters) for (const key of waiter.request.keys) keys.add(key);
    const byKey: PermitPoolStats['byKey'] = {};
    for (const key of [...keys].sort())
      byKey[key] = {
        active: this.#active.get(key) ?? 0,
        limit: this.#limit(key),
        peak: this.#peakByKey.get(key) ?? 0,
      };
    return {
      name: this.name,
      active: this.#activePermits,
      queued: this.#waiters.length,
      ...this.#stats,
      byKey,
    };
  }

  #check(request: Pick<PermitRequest, 'keys'>): void {
    if (request.keys.length === 0)
      throw new FactoryError('validation_failed', `${this.name}: a permit needs at least one key`);
    for (const key of request.keys) {
      const limit = this.#limit(key);
      if (!(limit >= 1))
        throw new FactoryError(
          'missing_capability',
          `${this.name}: no capacity configured for ${key}`,
          false,
          {
            key,
          }
        );
    }
  }

  #cancelled(request: PermitRequest): FactoryError {
    return new FactoryError(
      'retryable',
      `${this.name}: cancelled while waiting for ${request.keys.join(', ')}`,
      false,
      {
        cancelled: true,
        keys: request.keys,
      }
    );
  }

  #fits(keys: readonly string[]): boolean {
    return keys.every(key => (this.#active.get(key) ?? 0) < this.#limit(key));
  }

  #grant(request: Omit<PermitRequest, 'signal'>, enqueuedAt: number): Permit {
    const now = this.#now();
    for (const key of request.keys) {
      const active = (this.#active.get(key) ?? 0) + 1;
      this.#active.set(key, active);
      this.#peakByKey.set(key, Math.max(this.#peakByKey.get(key) ?? 0, active));
    }
    this.#activePermits += 1;
    this.#stats.peakActive = Math.max(this.#stats.peakActive, this.#activePermits);
    this.#stats.granted += 1;
    const waitedMs = now - enqueuedAt;
    this.#stats.maxWaitMs = Math.max(this.#stats.maxWaitMs, waitedMs);
    this.#stats.totalWaitMs += waitedMs;
    this.#lastServed.set(request.project, now);
    let released = false;
    const pool = this;
    return {
      id: ++this.#permitSeq,
      keys: [...request.keys],
      project: request.project,
      waitedMs,
      get released() {
        return released;
      },
      release() {
        if (released) return;
        released = true;
        pool.#stats.heldMs += pool.#now() - now;
        for (const key of request.keys) pool.#active.set(key, (pool.#active.get(key) ?? 1) - 1);
        pool.#activePermits -= 1;
        pool.#dispatch();
      },
    };
  }

  #dispatch(): void {
    for (;;) {
      const now = this.#now();
      let best: Waiter | undefined;
      let bestScore: [number, number, number] | undefined;
      for (const waiter of this.#waiters) {
        if (!this.#fits(waiter.request.keys)) continue;
        const effective =
          (waiter.request.priority ?? 0) + Math.floor((now - waiter.enqueuedAt) / this.#agingMs);
        const score: [number, number, number] = [
          -effective,
          this.#lastServed.get(waiter.request.project) ?? Number.NEGATIVE_INFINITY,
          waiter.seq,
        ];
        if (!bestScore || compare(score, bestScore) < 0) {
          best = waiter;
          bestScore = score;
        }
      }
      if (!best) return;
      this.#waiters.splice(this.#waiters.indexOf(best), 1);
      if (best.onAbort) best.request.signal?.removeEventListener('abort', best.onAbort);
      best.resolve(this.#grant(best.request, best.enqueuedAt));
    }
  }
}

function compare(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return (a[i] as number) - (b[i] as number);
  return 0;
}

/**
 * Holds a permit exactly as long as a streamed response: acquired before the
 * stream is opened, released when it ends, throws, or the consumer stops
 * reading (generator `return`), whichever comes first.
 */
export async function* streamWithPermit<T>(
  pool: PermitPool,
  request: PermitRequest,
  open: (signal: AbortSignal | undefined) => AsyncIterable<T>
): AsyncGenerator<T> {
  const permit = await pool.acquire(request);
  try {
    yield* open(request.signal);
  } finally {
    permit.release();
  }
}

// --- Inference slots ------------------------------------------------------------

export function profileSlotKey(profileId: string): string {
  return `profile:${profileId}`;
}
export function modelSlotKey(profileId: string, model: string): string {
  return `model:${profileId}/${model}`;
}

/** Keys one model request on a profile needs. */
export function inferenceSlotKeys(profile: InferenceProfile, model: string): string[] {
  return [profileSlotKey(profile.id), modelSlotKey(profile.id, model)];
}

/** A pool whose limits come from the profiles' concurrency settings. */
export function inferenceSlotPool(
  profiles: readonly InferenceProfile[],
  options: { agingMs?: number; now?: () => number } = {}
): PermitPool {
  const limits = new Map<string, number>();
  for (const profile of profiles) {
    limits.set(profileSlotKey(profile.id), profile.limits.maxConcurrentRequests);
    for (const model of profile.models)
      limits.set(
        modelSlotKey(profile.id, model.id),
        model.maxConcurrentRequests ?? profile.limits.maxConcurrentRequests
      );
  }
  return new PermitPool({ name: 'inference', limit: key => limits.get(key) ?? 0, ...options });
}
