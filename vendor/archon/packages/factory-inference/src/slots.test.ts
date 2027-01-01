import { describe, expect, test } from 'bun:test';
import { FactoryError } from '@archon/factory-contracts';
import { collectExecution, fakeExecutor } from './executor';
import { parseProfile } from './profile';
import {
  inferenceSlotKeys,
  inferenceSlotPool,
  modelSlotKey,
  PermitPool,
  profileSlotKey,
  streamWithPermit,
} from './slots';

const hub = parseProfile({
  id: 'openscale',
  type: 'openscale',
  endpoint: 'https://api.openscale.example/v1',
  privacy: 'approved-external',
  limits: { maxConcurrentRequests: 2 },
  models: [{ id: 'coder' }, { id: 'reasoner', maxConcurrentRequests: 1 }],
});

/** A fake streamed model response that tracks how many are in flight. */
function makeModel() {
  const state = { inFlight: 0, peak: 0, calls: 0, aborted: 0 };
  async function* respond(
    chunks: number,
    chunkMs: number,
    signal?: AbortSignal
  ): AsyncGenerator<string> {
    state.inFlight += 1;
    state.calls += 1;
    state.peak = Math.max(state.peak, state.inFlight);
    try {
      for (let i = 0; i < chunks; i++) {
        if (signal?.aborted) {
          state.aborted += 1;
          return;
        }
        await Bun.sleep(chunkMs);
        yield `tok${i}`;
      }
    } finally {
      state.inFlight -= 1;
    }
  }
  return { state, respond };
}

describe('inference slots', () => {
  test('20 logical agents share 2 model slots; tool work holds no slot', async () => {
    const pool = inferenceSlotPool([hub]);
    const model = makeModel();
    let toolsInFlight = 0;
    let toolPeak = 0;
    let busyAgentsPeak = 0;
    let busyAgents = 0;
    const agent = async (n: number) => {
      busyAgents += 1;
      busyAgentsPeak = Math.max(busyAgentsPeak, busyAgents);
      for (let step = 0; step < 3; step++) {
        const tokens: string[] = [];
        for await (const token of streamWithPermit(
          pool,
          { keys: inferenceSlotKeys(hub, 'coder'), project: `p${n % 5}` },
          signal => model.respond(3, 2, signal)
        ))
          tokens.push(token);
        expect(tokens).toHaveLength(3);
        // tool work between model calls: no permit held
        toolsInFlight += 1;
        toolPeak = Math.max(toolPeak, toolsInFlight);
        await Bun.sleep(30);
        toolsInFlight -= 1;
      }
      busyAgents -= 1;
    };
    await Promise.all(Array.from({ length: 20 }, (_, n) => agent(n)));
    const stats = pool.stats();
    expect(model.state.calls).toBe(60);
    expect(model.state.peak).toBe(2);
    expect(stats.peakActive).toBe(2);
    expect(stats.active).toBe(0);
    expect(stats.queued).toBe(0);
    expect(stats.granted).toBe(60);
    expect(busyAgentsPeak).toBe(20);
    expect(toolPeak).toBeGreaterThan(2);
    expect(stats.byKey[profileSlotKey('openscale')]).toEqual({ active: 0, limit: 2, peak: 2 });
  });

  test('a per-model limit is honoured inside the profile limit, and does not block other models', async () => {
    const pool = inferenceSlotPool([hub]);
    const r1 = await pool.acquire({ keys: inferenceSlotKeys(hub, 'reasoner'), project: 'a' });
    let second = false;
    const r2 = pool.acquire({ keys: inferenceSlotKeys(hub, 'reasoner'), project: 'b' }).then(p => {
      second = true;
      return p;
    });
    const c1 = await pool.acquire({ keys: inferenceSlotKeys(hub, 'coder'), project: 'c' });
    await Bun.sleep(5);
    expect(second).toBe(false);
    expect(pool.stats().byKey[modelSlotKey('openscale', 'reasoner')]?.active).toBe(1);
    r1.release();
    c1.release();
    (await r2).release();
    expect(pool.stats().active).toBe(0);
  });

  test('cancelling a streaming request releases its slot to the next waiter', async () => {
    const pool = inferenceSlotPool([hub]);
    const model = makeModel();
    const controllers = [new AbortController(), new AbortController()];
    const finished: string[] = [];
    const long = (i: number) =>
      (async () => {
        for await (const _ of streamWithPermit(
          pool,
          {
            keys: inferenceSlotKeys(hub, 'coder'),
            project: `long${i}`,
            signal: controllers[i]?.signal,
          },
          signal => model.respond(1_000, 5, signal)
        ));
        finished.push(`long${i}`);
      })();
    const a = long(0);
    const b = long(1);
    await Bun.sleep(20);
    expect(pool.stats().active).toBe(2);
    const waiter = pool.acquire({ keys: inferenceSlotKeys(hub, 'coder'), project: 'next' });
    await Bun.sleep(5);
    expect(pool.stats().queued).toBe(1);
    controllers[0]?.abort();
    const permit = await waiter;
    expect(permit.project).toBe('next');
    expect(model.state.aborted).toBe(1);
    permit.release();
    controllers[1]?.abort();
    await Promise.all([a, b]);
    expect(pool.stats().active).toBe(0);
  });

  test('a consumer that stops reading a stream releases the slot', async () => {
    const pool = inferenceSlotPool([hub]);
    const model = makeModel();
    for await (const token of streamWithPermit(
      pool,
      { keys: inferenceSlotKeys(hub, 'coder'), project: 'p' },
      signal => model.respond(100, 1, signal)
    )) {
      if (token === 'tok2') break;
    }
    expect(pool.stats().active).toBe(0);
    expect(model.state.inFlight).toBe(0);
  });

  test('a stream that throws releases the slot', async () => {
    const pool = inferenceSlotPool([hub]);
    async function* broken(): AsyncGenerator<string> {
      yield 'a';
      throw new Error('connection reset');
    }
    await expect(
      (async () => {
        for await (const _ of streamWithPermit(
          pool,
          { keys: inferenceSlotKeys(hub, 'coder'), project: 'p' },
          broken
        ));
      })()
    ).rejects.toThrow('connection reset');
    expect(pool.stats().active).toBe(0);
  });

  test('cancelling while queued leaves the queue without taking a slot', async () => {
    const pool = inferenceSlotPool([hub]);
    const held = [
      await pool.acquire({ keys: inferenceSlotKeys(hub, 'coder'), project: 'a' }),
      await pool.acquire({ keys: inferenceSlotKeys(hub, 'coder'), project: 'a' }),
    ];
    const controller = new AbortController();
    const cancelled = pool.acquire({
      keys: inferenceSlotKeys(hub, 'coder'),
      project: 'b',
      signal: controller.signal,
    });
    const later = pool.acquire({ keys: inferenceSlotKeys(hub, 'coder'), project: 'c' });
    controller.abort();
    const error = await cancelled.catch(e => e);
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).details?.cancelled).toBe(true);
    held[0]?.release();
    expect((await later).project).toBe('c');
    expect(pool.stats().cancelledWaiting).toBe(1);
    // a request already aborted never queues
    const pre = new AbortController();
    pre.abort();
    await expect(
      pool.acquire({ keys: inferenceSlotKeys(hub, 'coder'), project: 'd', signal: pre.signal })
    ).rejects.toThrow('cancelled');
  });

  test('releasing twice is a no-op', async () => {
    const pool = inferenceSlotPool([hub]);
    const permit = await pool.acquire({ keys: inferenceSlotKeys(hub, 'coder'), project: 'a' });
    permit.release();
    permit.release();
    expect(permit.released).toBe(true);
    expect(pool.stats().byKey[profileSlotKey('openscale')]?.active).toBe(0);
  });

  test('unknown model or profile is a missing_capability, not an unlimited slot', () => {
    const pool = inferenceSlotPool([hub]);
    expect(() => pool.acquire({ keys: [modelSlotKey('openscale', 'nope')], project: 'a' })).toThrow(
      'no capacity configured'
    );
  });
});

describe('fairness', () => {
  function manualClock() {
    let t = 0;
    return { now: () => t, advance: (ms: number) => (t += ms) };
  }

  test('a busy project does not starve another: grants alternate across projects', async () => {
    let tick = 0;
    const pool = new PermitPool({ name: 't', limit: () => 1, now: () => ++tick });
    const first = await pool.acquire({ keys: ['k'], project: 'busy' });
    const order: string[] = [];
    const waits = [
      ...Array.from({ length: 4 }, () => 'busy'),
      ...Array.from({ length: 2 }, () => 'quiet'),
    ].map(project =>
      pool.acquire({ keys: ['k'], project }).then(p => {
        order.push(project);
        p.release();
      })
    );
    first.release();
    await Promise.all(waits);
    expect(order.slice(0, 4)).toEqual(['quiet', 'busy', 'quiet', 'busy']);
  });

  test('priority wins, and aging lets a low-priority waiter through', async () => {
    const clock = manualClock();
    const pool = new PermitPool({ name: 't', limit: () => 1, agingMs: 1_000, now: clock.now });
    const holder = await pool.acquire({ keys: ['k'], project: 'x' });
    const order: string[] = [];
    const track = (label: string, priority: number) =>
      pool.acquire({ keys: ['k'], project: label, priority }).then(p => {
        order.push(label);
        return p;
      });
    const low = track('low', 0);
    clock.advance(5_000);
    const high = track('high', 3);
    holder.release();
    (await low).release();
    (await high).release();
    // low waited 5 s → effective 5, beats high (3, waited 0)
    expect(order).toEqual(['low', 'high']);

    const holder2 = await pool.acquire({ keys: ['k'], project: 'x' });
    const order2: string[] = [];
    const a = pool.acquire({ keys: ['k'], project: 'a', priority: 0 }).then(p => {
      order2.push('a');
      return p;
    });
    const b = pool.acquire({ keys: ['k'], project: 'b', priority: 5 }).then(p => {
      order2.push('b');
      return p;
    });
    holder2.release();
    (await b).release();
    (await a).release();
    expect(order2).toEqual(['b', 'a']);
  });

  test('records wait and hold metrics', async () => {
    const clock = manualClock();
    const pool = new PermitPool({ name: 't', limit: () => 1, now: clock.now });
    const a = await pool.acquire({ keys: ['k'], project: 'a' });
    const b = pool.acquire({ keys: ['k'], project: 'b' });
    clock.advance(250);
    a.release();
    const permit = await b;
    expect(permit.waitedMs).toBe(250);
    clock.advance(100);
    permit.release();
    const stats = pool.stats();
    expect(stats.maxWaitMs).toBe(250);
    expect(stats.totalWaitMs).toBe(250);
    expect(stats.heldMs).toBe(350);
  });
});

describe('with an executor stream', () => {
  test('a slot is held only for the streamed request and freed at its terminal event', async () => {
    const pool = inferenceSlotPool([hub]);
    const executor = fakeExecutor(() => [{ type: 'text', messageId: 'm', text: 'ok' }], {
      delayMs: 2,
    });
    const summary = await collectExecution(
      streamWithPermit(pool, { keys: inferenceSlotKeys(hub, 'coder'), project: 'p' }, signal =>
        executor.execute({
          runId: 'r',
          prompt: 'p',
          model: 'coder',
          directory: '/w',
          ...(signal ? { signal } : {}),
        })
      )
    );
    expect(summary.terminal.type).toBe('succeeded');
    expect(pool.stats().active).toBe(0);
  });
});
