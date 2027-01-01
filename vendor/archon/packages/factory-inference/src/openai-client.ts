import { FactoryError } from '@archon/factory-contracts';
import type { ResolvedProfile } from './profile';
import { parseSse } from './sse';

/**
 * A client for the OpenAI chat-completions wire shape (`/models`,
 * `/chat/completions`, blocking and SSE streaming), shared by every adapter
 * whose endpoint speaks it: InferHub (coordinator and node), Ollama's `/v1`,
 * generic OpenAI-compatible servers.
 *
 * Every failure is a typed FactoryError with the provider's status, its error
 * code and `retryAfterMs` when the server gave one, and its message scrubbed of
 * the profile's secrets. The profile's timeouts apply: connect (until headers),
 * idle (between streamed chunks) and the whole request.
 */

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_call_id?: string;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
}

export interface ChatTool {
  type: 'function';
  function: { name: string; description?: string; parameters: Record<string, unknown> };
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ChatTool[];
  responseFormat?:
    | { type: 'json_object' }
    | {
        type: 'json_schema';
        json_schema: { name: string; schema: Record<string, unknown>; strict?: boolean };
      };
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  /** Extra request headers for this call (never credentials; the profile adds those). */
  headers?: Record<string, string>;
}

export interface ChatUsage {
  inputTokens: number;
  outputTokens: number;
}

export type ChatChunk =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; index: number; id?: string; name?: string; arguments?: string }
  | { type: 'done'; finishReason: string; usage?: ChatUsage };

export interface ChatToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ChatResult {
  text: string;
  toolCalls: ChatToolCall[];
  finishReason: string;
  usage?: ChatUsage;
  durationMs: number;
}

export interface DiscoveredModel {
  id: string;
  ownedBy?: string;
  /** Present only when the server reports it (InferHub's additive `capabilities`). */
  capabilities?: string[];
}

export interface OpenAiClientOptions {
  fetch?: typeof fetch;
  /** Ask for a usage chunk at the end of a stream (`stream_options.include_usage`). */
  includeUsage?: boolean;
  /** Headers added to every call, e.g. an opt-in header the adapter decided on. */
  headers?: Record<string, string>;
}

export interface OpenAiCompatibleClient {
  readonly profile: ResolvedProfile;
  listModels(signal?: AbortSignal): Promise<DiscoveredModel[]>;
  streamChat(request: ChatRequest): AsyncGenerator<ChatChunk>;
  chat(request: ChatRequest): Promise<ChatResult>;
  /** A JSON POST under the endpoint (`/embeddings`, `/rerank`) with the profile's auth, limits and redaction. */
  postJson(path: string, body: unknown, signal?: AbortSignal): Promise<unknown>;
}

/** `Retry-After` as milliseconds: delta-seconds or an HTTP date. */
export function retryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

interface ProviderErrorBody {
  message?: string;
  type?: string;
  code?: string | null;
}

function errorBody(text: string): ProviderErrorBody {
  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
    if (parsed.error && typeof parsed.error === 'object') return parsed.error as ProviderErrorBody;
    if (typeof parsed.error === 'string') return { message: parsed.error };
    if (typeof parsed.message === 'string') return { message: parsed.message };
  } catch {
    // not JSON
  }
  return { message: text.slice(0, 300) };
}

/** Maps an HTTP failure from a provider onto a typed FactoryError. */
export function providerHttpError(
  profileId: string,
  status: number,
  bodyText: string,
  headers: Headers
): FactoryError {
  const body = errorBody(bodyText);
  const wait = retryAfterMs(headers.get('retry-after'));
  const details = {
    profile: profileId,
    status,
    ...(body.code ? { providerCode: body.code } : {}),
    ...(body.type ? { providerType: body.type } : {}),
    ...(wait !== undefined ? { retryAfterMs: wait } : {}),
  };
  const message = `${profileId}: ${status} ${body.message ?? ''}`.trim();
  if (status === 401) return new FactoryError('forbidden', message, false, details);
  if (status === 403) return new FactoryError('policy_denied', message, false, details);
  if (status === 402) return new FactoryError('budget_exceeded', message, false, details);
  if (status === 404) return new FactoryError('missing_capability', message, false, details);
  if (status === 408 || status === 429)
    return new FactoryError('retryable', message, true, details);
  if (status >= 500) return new FactoryError('source_unavailable', message, true, details);
  return new FactoryError('validation_failed', message, false, details);
}

function cancelled(profileId: string): FactoryError {
  return new FactoryError('retryable', `${profileId}: request cancelled`, false, {
    profile: profileId,
    cancelled: true,
  });
}

export function openAiCompatibleClient(
  profile: ResolvedProfile,
  options: OpenAiClientOptions = {}
): OpenAiCompatibleClient {
  const doFetch = options.fetch ?? fetch;
  const base = profile.profile.endpoint.replace(/\/+$/, '');
  const limits = profile.profile.limits;
  const id = profile.id;

  /** Sends a request; resolves once headers arrived, within the connect timeout. */
  async function send(
    method: string,
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
    headers: Record<string, string> = {}
  ): Promise<{ response: Response; controller: AbortController; clear: () => void }> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) controller.abort();
    let reason: 'connect' | 'request' | undefined;
    const overall = setTimeout(() => {
      reason = 'request';
      controller.abort();
    }, limits.requestTimeoutMs);
    const connect = setTimeout(() => {
      reason = 'connect';
      controller.abort();
    }, limits.connectTimeoutMs);
    const clear = () => {
      clearTimeout(overall);
      clearTimeout(connect);
      signal?.removeEventListener('abort', onAbort);
    };
    try {
      const response = await doFetch(`${base}${path}`, {
        method,
        headers: {
          accept: 'application/json, text/event-stream',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...options.headers,
          ...headers,
          ...profile.authHeaders(),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      clearTimeout(connect);
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        clear();
        throw profile.redactError(providerHttpError(id, response.status, text, response.headers));
      }
      return { response, controller, clear };
    } catch (error) {
      clear();
      if (error instanceof FactoryError) throw error;
      if (signal?.aborted) throw cancelled(id);
      if (reason === 'connect')
        throw new FactoryError(
          'source_unavailable',
          `${id}: no response within ${limits.connectTimeoutMs} ms`,
          true,
          {
            profile: id,
            timeout: 'connect',
          }
        );
      if (reason === 'request')
        throw new FactoryError(
          'retryable',
          `${id}: request exceeded ${limits.requestTimeoutMs} ms`,
          true,
          {
            profile: id,
            timeout: 'request',
          }
        );
      throw profile.redactError(
        new FactoryError('source_unavailable', `${id}: ${(error as Error).message}`, true, {
          profile: id,
        })
      );
    }
  }

  function payload(request: ChatRequest, stream: boolean): Record<string, unknown> {
    return {
      model: request.model,
      messages: request.messages,
      stream,
      ...(stream && options.includeUsage !== false
        ? { stream_options: { include_usage: true } }
        : {}),
      ...(request.tools?.length ? { tools: request.tools } : {}),
      ...(request.responseFormat ? { response_format: request.responseFormat } : {}),
      ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    };
  }

  async function* streamChat(request: ChatRequest): AsyncGenerator<ChatChunk> {
    const { response, controller, clear } = await send(
      'POST',
      '/chat/completions',
      payload(request, true),
      request.signal,
      request.headers
    );
    if (!response.body) {
      clear();
      throw new FactoryError('source_unavailable', `${id}: empty stream`, true, { profile: id });
    }
    let idle: ReturnType<typeof setTimeout> | undefined;
    let idleExpired = false;
    const armIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        idleExpired = true;
        controller.abort();
      }, limits.idleTimeoutMs);
    };
    armIdle();
    let finishReason: string | undefined;
    let usage: ChatUsage | undefined;
    const messages = parseSse(response.body);
    try {
      for await (const message of messages) {
        armIdle();
        if (message.data === '[DONE]') break;
        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(message.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (chunk.error) {
          const body =
            typeof chunk.error === 'object'
              ? (chunk.error as ProviderErrorBody)
              : { message: String(chunk.error) };
          throw profile.redactError(
            new FactoryError(
              'source_unavailable',
              `${id}: stream error: ${body.message ?? 'unknown'}`,
              true,
              {
                profile: id,
                midStream: true,
                ...(body.code ? { providerCode: body.code } : {}),
              }
            )
          );
        }
        const u = chunk.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
        if (u && typeof u === 'object')
          usage = {
            inputTokens: Number(u.prompt_tokens ?? 0),
            outputTokens: Number(u.completion_tokens ?? 0),
          };
        const choices = Array.isArray(chunk.choices)
          ? (chunk.choices as Record<string, unknown>[])
          : [];
        for (const choice of choices) {
          const delta = (choice.delta ?? {}) as Record<string, unknown>;
          if (typeof delta.content === 'string' && delta.content.length > 0)
            yield { type: 'text', text: delta.content };
          if (Array.isArray(delta.tool_calls))
            for (const call of delta.tool_calls as Record<string, unknown>[]) {
              const fn = (call.function ?? {}) as Record<string, unknown>;
              yield {
                type: 'tool_call',
                index: Number(call.index ?? 0),
                ...(typeof call.id === 'string' ? { id: call.id } : {}),
                ...(typeof fn.name === 'string' ? { name: fn.name } : {}),
                ...(typeof fn.arguments === 'string' ? { arguments: fn.arguments } : {}),
              };
            }
          if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
        }
      }
    } catch (error) {
      if (error instanceof FactoryError) throw error;
      if (request.signal?.aborted) throw cancelled(id);
      if (idleExpired)
        throw new FactoryError(
          'retryable',
          `${id}: no stream data for ${limits.idleTimeoutMs} ms`,
          true,
          {
            profile: id,
            timeout: 'idle',
          }
        );
      throw profile.redactError(
        new FactoryError(
          'source_unavailable',
          `${id}: stream broke: ${(error as Error).message}`,
          true,
          {
            profile: id,
            midStream: true,
          }
        )
      );
    } finally {
      clearTimeout(idle);
      clear();
      controller.abort();
      await messages.return(undefined);
    }
    if (!finishReason)
      throw new FactoryError(
        'source_unavailable',
        `${id}: stream ended without a finish reason`,
        true,
        {
          profile: id,
          midStream: true,
        }
      );
    yield { type: 'done', finishReason, ...(usage ? { usage } : {}) };
  }

  return {
    profile,
    async listModels(signal) {
      const { response, clear } = await send('GET', '/models', undefined, signal);
      try {
        const body = (await response.json()) as { data?: unknown };
        if (!Array.isArray(body.data))
          throw new FactoryError(
            'source_unavailable',
            `${id}: /models returned no data list`,
            true,
            { profile: id }
          );
        return body.data.flatMap(entry => {
          if (
            !entry ||
            typeof entry !== 'object' ||
            typeof (entry as { id?: unknown }).id !== 'string'
          )
            return [];
          const e = entry as { id: string; owned_by?: unknown; capabilities?: unknown };
          return [
            {
              id: e.id,
              ...(typeof e.owned_by === 'string' ? { ownedBy: e.owned_by } : {}),
              ...(Array.isArray(e.capabilities)
                ? { capabilities: e.capabilities.map(String) }
                : {}),
            },
          ];
        });
      } finally {
        clear();
      }
    },
    async postJson(path, body, signal) {
      const { response, clear } = await send('POST', path, body, signal);
      try {
        return await response.json();
      } catch {
        throw new FactoryError('source_unavailable', `${id}: ${path} returned no JSON`, true, {
          profile: id,
        });
      } finally {
        clear();
      }
    },
    streamChat,
    async chat(request) {
      const started = Date.now();
      const text: string[] = [];
      const calls = new Map<number, ChatToolCall>();
      let done: Extract<ChatChunk, { type: 'done' }> | undefined;
      for await (const chunk of streamChat(request)) {
        if (chunk.type === 'text') text.push(chunk.text);
        else if (chunk.type === 'tool_call') {
          const call = calls.get(chunk.index) ?? { id: '', name: '', arguments: '' };
          if (chunk.id) call.id = chunk.id;
          if (chunk.name) call.name += chunk.name;
          if (chunk.arguments) call.arguments += chunk.arguments;
          calls.set(chunk.index, call);
        } else done = chunk;
      }
      return {
        text: text.join(''),
        toolCalls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call),
        finishReason: done?.finishReason ?? 'unknown',
        ...(done?.usage ? { usage: done.usage } : {}),
        durationMs: Date.now() - started,
      };
    },
  };
}
