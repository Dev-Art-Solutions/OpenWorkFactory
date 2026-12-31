import { type ExecutorEvent, type ExecutorPort, isTerminal } from './executor';

/**
 * Bounds any executor in time. The whole run has `requestTimeoutMs`; a gap of
 * `idleTimeoutMs` with no event also ends it. Either way the inner executor is
 * asked to stop through its signal and gets `graceMs` to finish with its own
 * terminal event; after that the wrapper stops reading and reports
 * `interrupted` with reason `timeout` itself, so a wedged agent cannot hold the
 * run (or its inference slot) forever. A caller's abort is passed through.
 */
export function withDeadline(
  inner: ExecutorPort,
  limits: { requestTimeoutMs: number; idleTimeoutMs: number; graceMs?: number }
): ExecutorPort {
  const graceMs = limits.graceMs ?? 5_000;
  return {
    type: inner.type,
    async *execute(request) {
      const controller = new AbortController();
      let reason: 'timeout' | 'user' | undefined;
      const stop = (why: 'timeout' | 'user') => {
        if (reason) return;
        reason = why;
        controller.abort();
      };
      const onCallerAbort = () => stop('user');
      request.signal?.addEventListener('abort', onCallerAbort, { once: true });
      if (request.signal?.aborted) stop('user');
      const overall = setTimeout(() => stop('timeout'), limits.requestTimeoutMs);
      const iterator = inner
        .execute({ ...request, signal: controller.signal })
        [Symbol.asyncIterator]();
      try {
        for (;;) {
          const budget = reason ? graceMs : limits.idleTimeoutMs;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const expired = new Promise<'expired'>(resolve => {
            timer = setTimeout(() => resolve('expired'), budget);
          });
          const step = await Promise.race([iterator.next(), expired]);
          clearTimeout(timer);
          if (step === 'expired') {
            if (reason) {
              yield { type: 'interrupted', reason } satisfies ExecutorEvent;
              return;
            }
            stop('timeout');
            continue;
          }
          if (step.done) {
            yield reason
              ? { type: 'interrupted', reason }
              : { type: 'failed', message: `${inner.type} stream ended without a terminal event` };
            return;
          }
          const event = step.value;
          if (event.type === 'interrupted' && reason === 'timeout') {
            yield { type: 'interrupted', reason: 'timeout' };
            return;
          }
          yield event;
          if (isTerminal(event)) return;
        }
      } finally {
        clearTimeout(overall);
        request.signal?.removeEventListener('abort', onCallerAbort);
        controller.abort();
        // Do not wait on a wedged inner iterator: start its cleanup and move on.
        void iterator.return?.(undefined)?.catch(() => undefined);
      }
    },
  };
}
