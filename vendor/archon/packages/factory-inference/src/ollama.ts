import { FactoryError, type InferenceRequest } from '@archon/factory-contracts';
import {
  type ChatChunk,
  type ChatRequest,
  type ChatResult,
  type OpenAiCompatibleClient,
  openAiCompatibleClient,
  providerHttpError,
} from './openai-client';
import { type ModelCapability, profileHonours, type ResolvedProfile } from './profile';

/**
 * Ollama on this machine (or a private host), through the two protocols the
 * running Ollama actually serves:
 *
 * - native: `GET /api/tags` lists local models; `POST /api/show` gives a
 *   model's `capabilities` (documented example `["completion", "vision"]`; the
 *   server also reports `tools`, `thinking`, `embedding`, `insert`) and its
 *   context length as `model_info["<arch>.context_length"]`; `POST /api/chat`
 *   takes `format` as `"json"` or a JSON schema. Native errors are
 *   `{"error": "<message>"}` (observed on Ollama 0.40.22: 404
 *   `model 'x' not found`).
 * - OpenAI-compatible `/v1`: chat completions with streaming, tools, JSON mode
 *   and `stream_options.include_usage` (Ollama's compatibility page). Errors use
 *   the OpenAI envelope (observed: 404 `not_found_error`, 400
 *   `invalid_request_error`).
 *
 * Streaming and tools go through `/v1`. A JSON-schema response goes through
 * native `/api/chat` with `format: <schema>`, because the compatibility page
 * documents JSON mode but not `json_schema`.
 *
 * An Ollama profile must be `local-only`: it is the provider for work that may
 * not leave the machine or the private network, and the profile parser already
 * refuses a local-only profile on a public host.
 */

/** Ollama capability names mapped onto profile capabilities; others are kept but not mapped. */
const CAPABILITY_MAP: Record<string, ModelCapability> = {
  tools: 'tool_calling',
  vision: 'vision',
  thinking: 'reasoning',
};

export interface OllamaModelInfo {
  name: string;
  /** Raw capability names as Ollama reports them. */
  ollamaCapabilities: string[];
  /** Mapped onto profile capabilities; `completion` adds streaming and structured output. */
  capabilities: ModelCapability[];
  chat: boolean;
  embedding: boolean;
  contextTokens?: number;
  parameterSize?: string;
  quantization?: string;
}

export interface OllamaProfileCheck {
  models: OllamaModelInfo[];
  missing: string[];
  /** Profile capabilities a model does not report. */
  contradicted: { model: string; missing: ModelCapability[] }[];
  /** Profile context sizes larger than the model's. */
  contextTooLarge: { model: string; profile: number; modelContext: number }[];
}

export interface OllamaProvider {
  readonly profile: ResolvedProfile;
  version(signal?: AbortSignal): Promise<string>;
  listLocal(
    signal?: AbortSignal
  ): Promise<{ name: string; parameterSize?: string; quantization?: string }[]>;
  show(model: string, signal?: AbortSignal): Promise<OllamaModelInfo>;
  checkProfile(signal?: AbortSignal): Promise<OllamaProfileCheck>;
  stream(
    request: ChatRequest & { privacy: InferenceRequest['privacy'] }
  ): AsyncGenerator<ChatChunk>;
  chat(request: ChatRequest & { privacy: InferenceRequest['privacy'] }): Promise<ChatResult>;
}

export function ollamaProvider(
  profile: ResolvedProfile,
  options: { fetch?: typeof fetch } = {}
): OllamaProvider {
  if (profile.profile.type !== 'ollama')
    throw new FactoryError(
      'validation_failed',
      `profile ${profile.id} is ${profile.profile.type}, not ollama`
    );
  if (profile.profile.privacy !== 'local-only')
    throw new FactoryError(
      'validation_failed',
      `ollama profile ${profile.id} must be local-only`,
      false,
      {
        profile: profile.id,
        privacy: profile.profile.privacy,
      }
    );
  const doFetch = options.fetch ?? fetch;
  const origin = new URL(profile.profile.endpoint).origin;
  const openai: OpenAiCompatibleClient = openAiCompatibleClient(
    profile.withEndpoint(`${origin}/v1`),
    {
      fetch: doFetch,
    }
  );
  const limits = profile.profile.limits;

  async function native(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await doFetch(`${origin}${path}`, {
        method,
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...profile.authHeaders(),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: signal ?? AbortSignal.timeout(limits.requestTimeoutMs),
      });
    } catch (error) {
      if (signal?.aborted)
        throw new FactoryError('retryable', `${profile.id}: request cancelled`, false, {
          profile: profile.id,
          cancelled: true,
        });
      throw profile.redactError(
        new FactoryError(
          'source_unavailable',
          `${profile.id}: ollama unreachable: ${(error as Error).message}`,
          true,
          {
            profile: profile.id,
          }
        )
      );
    }
    if (!response.ok)
      throw profile.redactError(
        providerHttpError(
          profile.id,
          response.status,
          await response.text().catch(() => ''),
          response.headers
        )
      );
    return response.json();
  }

  async function show(model: string, signal?: AbortSignal): Promise<OllamaModelInfo> {
    const body = (await native('POST', '/api/show', { model }, signal)) as {
      capabilities?: unknown;
      model_info?: Record<string, unknown>;
      details?: { parameter_size?: unknown; quantization_level?: unknown };
    };
    const raw = Array.isArray(body.capabilities) ? body.capabilities.map(String) : [];
    const mapped = new Set<ModelCapability>();
    if (raw.includes('completion')) {
      mapped.add('streaming');
      mapped.add('structured_output');
    }
    for (const name of raw) {
      const capability = CAPABILITY_MAP[name];
      if (capability) mapped.add(capability);
    }
    const info = body.model_info ?? {};
    const arch =
      typeof info['general.architecture'] === 'string' ? info['general.architecture'] : undefined;
    const context = arch ? info[`${arch}.context_length`] : undefined;
    return {
      name: model,
      ollamaCapabilities: raw,
      capabilities: [...mapped].sort(),
      chat: raw.includes('completion'),
      embedding: raw.includes('embedding'),
      ...(typeof context === 'number' ? { contextTokens: context } : {}),
      ...(typeof body.details?.parameter_size === 'string'
        ? { parameterSize: body.details.parameter_size }
        : {}),
      ...(typeof body.details?.quantization_level === 'string'
        ? { quantization: body.details.quantization_level }
        : {}),
    };
  }

  function guard(request: ChatRequest & { privacy: InferenceRequest['privacy'] }): void {
    if (!profileHonours(profile.profile, request.privacy))
      throw new FactoryError(
        'policy_denied',
        `${profile.id} cannot take a ${request.privacy} request`
      );
    if (!profile.profile.models.some(m => m.id === request.model))
      throw new FactoryError(
        'missing_capability',
        `profile ${profile.id} has no model ${request.model}`,
        false,
        {
          profile: profile.id,
          model: request.model,
        }
      );
  }

  async function nativeSchemaChat(request: ChatRequest): Promise<ChatResult> {
    const started = Date.now();
    const format = request.responseFormat;
    const schema = format?.type === 'json_schema' ? format.json_schema.schema : 'json';
    const body = (await native(
      'POST',
      '/api/chat',
      {
        model: request.model,
        messages: request.messages.map(m => ({ role: m.role, content: m.content })),
        stream: false,
        format: schema,
        ...(request.temperature !== undefined
          ? { options: { temperature: request.temperature } }
          : {}),
      },
      request.signal
    )) as {
      message?: { content?: unknown };
      done_reason?: unknown;
      prompt_eval_count?: unknown;
      eval_count?: unknown;
    };
    return {
      text: typeof body.message?.content === 'string' ? body.message.content : '',
      toolCalls: [],
      finishReason: typeof body.done_reason === 'string' ? body.done_reason : 'stop',
      usage: {
        inputTokens: Number(body.prompt_eval_count ?? 0),
        outputTokens: Number(body.eval_count ?? 0),
      },
      durationMs: Date.now() - started,
    };
  }

  return {
    profile,
    async version(signal) {
      const body = (await native('GET', '/api/version', undefined, signal)) as {
        version?: unknown;
      };
      return String(body.version ?? '');
    },
    async listLocal(signal) {
      const body = (await native('GET', '/api/tags', undefined, signal)) as { models?: unknown };
      if (!Array.isArray(body.models))
        throw new FactoryError(
          'source_unavailable',
          `${profile.id}: /api/tags returned no models list`,
          true
        );
      return body.models.flatMap(entry => {
        const m = entry as {
          name?: unknown;
          details?: { parameter_size?: unknown; quantization_level?: unknown };
        };
        if (typeof m.name !== 'string') return [];
        return [
          {
            name: m.name,
            ...(typeof m.details?.parameter_size === 'string'
              ? { parameterSize: m.details.parameter_size }
              : {}),
            ...(typeof m.details?.quantization_level === 'string'
              ? { quantization: m.details.quantization_level }
              : {}),
          },
        ];
      });
    },
    show,
    async checkProfile(signal) {
      const local = new Set((await this.listLocal(signal)).map(m => m.name));
      const check: OllamaProfileCheck = {
        models: [],
        missing: [],
        contradicted: [],
        contextTooLarge: [],
      };
      for (const model of profile.profile.models) {
        if (!local.has(model.id)) {
          check.missing.push(model.id);
          continue;
        }
        const info = await show(model.id, signal);
        check.models.push(info);
        const missing = model.capabilities.filter(
          c => !info.capabilities.includes(c) && c !== 'code'
        );
        if (missing.length > 0) check.contradicted.push({ model: model.id, missing });
        if (model.contextTokens && info.contextTokens && model.contextTokens > info.contextTokens)
          check.contextTooLarge.push({
            model: model.id,
            profile: model.contextTokens,
            modelContext: info.contextTokens,
          });
      }
      return check;
    },
    async *stream(request) {
      guard(request);
      yield* openai.streamChat(request);
    },
    async chat(request) {
      guard(request);
      // Native `format` carries a schema but this path sends no tools; with tools, `/v1` takes both.
      if (request.responseFormat && !request.tools?.length) return nativeSchemaChat(request);
      return openai.chat(request);
    },
  };
}
