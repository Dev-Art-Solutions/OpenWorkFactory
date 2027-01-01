import { FactoryError } from '@archon/factory-contracts';

/**
 * The execution contract: a coding agent (OpenCode, or a fake in tests) runs
 * one prompt in an isolated workspace and streams what it does. The events are
 * OWF's own vocabulary, so the scheduler, budgets and evidence never depend on
 * one agent's wire format; each adapter maps its native stream onto them.
 */

export interface ExecutorTokens {
  input: number;
  output: number;
  reasoning: number;
}

export type ExecutorEvent =
  | { type: 'started'; sessionId: string }
  | { type: 'text_delta'; messageId: string; delta: string }
  | { type: 'text'; messageId: string; text: string }
  | { type: 'tool_started'; callId: string; name: string }
  | { type: 'tool_called'; callId: string; input: Record<string, unknown> }
  | { type: 'tool_succeeded'; callId: string; output: string }
  | { type: 'tool_failed'; callId: string; message: string }
  | { type: 'step_ended'; finish: string; tokens: ExecutorTokens; cost: number }
  /** One model step failed; the agent may retry it, so the run goes on. */
  | { type: 'step_failed'; message: string; status?: number; retryAfterMs?: number }
  | { type: 'permission_requested'; requestId: string; action: string; resources: string[] }
  | { type: 'succeeded' }
  | { type: 'failed'; message: string; status?: number; retryAfterMs?: number }
  | { type: 'interrupted'; reason: string };

export type TerminalEvent = Extract<
  ExecutorEvent,
  { type: 'succeeded' | 'failed' | 'interrupted' }
>;

export function isTerminal(event: ExecutorEvent): event is TerminalEvent {
  return event.type === 'succeeded' || event.type === 'failed' || event.type === 'interrupted';
}

export interface ExecutionRequest {
  runId: string;
  prompt: string;
  /** Model id on the profile the workspace was prepared for. */
  model: string;
  /** Absolute path the agent works in. */
  directory: string;
  signal?: AbortSignal;
}

export interface ExecutorPort {
  readonly type: string;
  /** Streams events; the last one is always a terminal event. */
  execute(request: ExecutionRequest): AsyncIterable<ExecutorEvent>;
}

/** Totals of one finished execution, built from its events. */
export interface ExecutionSummary {
  terminal: TerminalEvent;
  text: string;
  toolCalls: number;
  toolFailures: number;
  tokens: ExecutorTokens;
  cost: number;
  permissionRequests: number;
}

export async function collectExecution(
  events: AsyncIterable<ExecutorEvent>
): Promise<ExecutionSummary> {
  const texts: string[] = [];
  const tokens: ExecutorTokens = { input: 0, output: 0, reasoning: 0 };
  let cost = 0;
  let toolCalls = 0;
  let toolFailures = 0;
  let permissionRequests = 0;
  for await (const event of events) {
    if (event.type === 'text') texts.push(event.text);
    else if (event.type === 'tool_called') toolCalls += 1;
    else if (event.type === 'tool_failed') toolFailures += 1;
    else if (event.type === 'permission_requested') permissionRequests += 1;
    else if (event.type === 'step_ended') {
      tokens.input += event.tokens.input;
      tokens.output += event.tokens.output;
      tokens.reasoning += event.tokens.reasoning;
      cost += event.cost;
    } else if (isTerminal(event))
      return {
        terminal: event,
        text: texts.join('\n'),
        toolCalls,
        toolFailures,
        tokens,
        cost,
        permissionRequests,
      };
  }
  throw new FactoryError('internal', 'execution stream ended without a terminal event', true);
}

/**
 * A scripted executor for tests and simulations: it replays the given events,
 * stops with `interrupted` when the signal aborts, and appends `succeeded`
 * when the script has no terminal event of its own.
 */
export function fakeExecutor(
  script: (request: ExecutionRequest) => readonly ExecutorEvent[],
  options: { delayMs?: number } = {}
): ExecutorPort & { readonly requests: ExecutionRequest[] } {
  const requests: ExecutionRequest[] = [];
  return {
    type: 'fake',
    requests,
    async *execute(request) {
      requests.push(request);
      const events = [...script(request)];
      if (!events.some(isTerminal)) events.push({ type: 'succeeded' });
      for (const event of events) {
        if (options.delayMs) await Bun.sleep(options.delayMs);
        if (request.signal?.aborted) {
          yield { type: 'interrupted', reason: 'user' };
          return;
        }
        yield event;
        if (isTerminal(event)) return;
      }
    },
  };
}
