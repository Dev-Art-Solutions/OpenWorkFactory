import {
  FactoryError,
  type InferenceMessage,
  type InferencePort,
  type InferenceRequest,
  type InferenceResult,
} from '@archon/factory-contracts';
import {
  type ChatRequest,
  type ChatResult,
  type DiscoveredModel,
  type OpenAiClientOptions,
  openAiCompatibleClient,
} from './openai-client';
import { type ModelCapability, profileHonours, type ResolvedProfile } from './profile';

/**
 * InferHub Coordinator, through its documented OpenAI surface (InferHub README,
 * "What it serves"; verified against v3.150.0, commit 046f47a):
 *
 * - `GET /v1/models` lists `{id, object, created, owned_by, capabilities?}`.
 *   `owned_by: "inferhub-community"` marks a model only community machines
 *   (other owners) hold; `capabilities` is InferHub's additive list (`chat`,
 *   `embed`, ...), omitted when empty.
 * - `POST /v1/chat/completions`, blocking and SSE; a failure after the first
 *   byte is an error frame followed by `[DONE]`.
 * - `Authorization: Bearer <key>`; loopback may be unauthenticated.
 * - Errors use the OpenAI envelope: 404 `model_not_found`, 429
 *   `rate_limit_exceeded`, 402 `insufficient_quota`, 503 + `Retry-After` when
 *   the fleet is full or nothing provides the capability, 403 for a community
 *   model without `X-InferHub-Community: accept`.
 *
 * Community routing sends text to machines of other owners, so OWF never sends
 * the accept header unless the adapter was built with `allowCommunity` and the
 * request's privacy is `any_provider`; otherwise a community model is refused
 * here, before anything leaves (§5.2: disabled for confidential tasks).
 */

export const INFERHUB_VERIFIED = {
  version: 'v3.150.0',
  commit: '046f47ab5d6144a5b51fbddcd3b4f863c385ea5a',
  communityOwner: 'inferhub-community',
  communityHeader: 'X-InferHub-Community',
} as const;

export interface InferHubModel extends DiscoveredModel {
  community: boolean;
}

export interface ProfileCheck {
  /** Profile models the server lists. */
  available: string[];
  /** Profile models the server does not list. */
  missing: string[];
  /** Profile models the server lists only through community machines. */
  community: string[];
  /** Capabilities the profile claims that the server's list contradicts (`chat` absent). */
  contradicted: { model: string; claimed: ModelCapability[]; reported: string[] }[];
}

export interface InferHubAdapter {
  readonly kind: 'coordinator' | 'node';
  discover(signal?: AbortSignal): Promise<InferHubModel[]>;
  checkProfile(signal?: AbortSignal): Promise<ProfileCheck>;
  chat(request: ChatRequest & { privacy: InferenceRequest['privacy'] }): Promise<ChatResult>;
  stream(
    request: ChatRequest & { privacy: InferenceRequest['privacy'] }
  ): ReturnType<ReturnType<typeof openAiCompatibleClient>['streamChat']>;
  /** The contract port: one completion for a scheduled inference request. */
  port: InferencePort;
}

export interface InferHubOptions extends Pick<OpenAiClientOptions, 'fetch' | 'includeUsage'> {
  /** Allow requests marked `any_provider` to reach community machines. Off by default. */
  allowCommunity?: boolean;
}

/** Shared by the coordinator and the node adapter: they differ in what they promise, not in the wire. */
export function inferHubAdapter(
  kind: 'coordinator' | 'node',
  profile: ResolvedProfile,
  options: InferHubOptions = {}
): InferHubAdapter {
  const expected = kind === 'coordinator' ? 'inferhub-coordinator' : 'inferhub-node';
  if (profile.profile.type !== expected)
    throw new FactoryError(
      'validation_failed',
      `profile ${profile.id} is ${profile.profile.type}, not ${expected}`
    );
  const client = openAiCompatibleClient(profile, {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.includeUsage !== undefined ? { includeUsage: options.includeUsage } : {}),
  });
  let community: Set<string> | undefined;

  async function discover(signal?: AbortSignal): Promise<InferHubModel[]> {
    const models = (await client.listModels(signal)).map(m => ({
      ...m,
      community: m.ownedBy === INFERHUB_VERIFIED.communityOwner,
    }));
    community = new Set(models.filter(m => m.community).map(m => m.id));
    return models;
  }

  async function prepare(
    request: ChatRequest & { privacy: InferenceRequest['privacy'] }
  ): Promise<ChatRequest> {
    if (!profileHonours(profile.profile, request.privacy))
      throw new FactoryError(
        'policy_denied',
        `profile ${profile.id} (${profile.profile.privacy}) cannot take a ${request.privacy} request`,
        false,
        { profile: profile.id, privacy: request.privacy }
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
    if (!community) await discover(request.signal);
    const isCommunity = community?.has(request.model) ?? false;
    if (!isCommunity) return request;
    if (!options.allowCommunity || request.privacy !== 'any_provider')
      throw new FactoryError(
        'policy_denied',
        `${request.model} on ${profile.id} runs only on community machines; not allowed for this request`,
        false,
        { profile: profile.id, model: request.model, community: true }
      );
    return {
      ...request,
      headers: { ...request.headers, [INFERHUB_VERIFIED.communityHeader]: 'accept' },
    };
  }

  async function* stream(request: ChatRequest & { privacy: InferenceRequest['privacy'] }) {
    yield* client.streamChat(await prepare(request));
  }

  return {
    kind,
    discover,
    async checkProfile(signal) {
      const listed = new Map((await discover(signal)).map(m => [m.id, m]));
      const check: ProfileCheck = { available: [], missing: [], community: [], contradicted: [] };
      for (const model of profile.profile.models) {
        const found = listed.get(model.id);
        if (!found) {
          check.missing.push(model.id);
          continue;
        }
        check.available.push(model.id);
        if (found.community) check.community.push(model.id);
        if (
          found.capabilities &&
          !found.capabilities.includes('chat') &&
          model.capabilities.length > 0
        )
          check.contradicted.push({
            model: model.id,
            claimed: model.capabilities,
            reported: found.capabilities,
          });
      }
      return check;
    },
    async chat(request) {
      return client.chat(await prepare(request));
    },
    stream,
    port: {
      type: `inferhub-${kind}`,
      async complete(
        request: InferenceRequest,
        messages: InferenceMessage[]
      ): Promise<InferenceResult> {
        const result = await client.chat(
          await prepare({
            model: request.model,
            privacy: request.privacy,
            messages: messages.map(m => ({ ...m })),
          })
        );
        return {
          text: result.text,
          usage: {
            inputTokens: result.usage?.inputTokens ?? 0,
            outputTokens: result.usage?.outputTokens ?? 0,
            durationMs: result.durationMs,
          },
          provider: profile.id,
          model: request.model,
        };
      },
    },
  };
}

export function inferHubCoordinator(
  profile: ResolvedProfile,
  options: InferHubOptions = {}
): InferHubAdapter {
  return inferHubAdapter('coordinator', profile, options);
}

// --- Standalone (solo) node ----------------------------------------------------

/**
 * What a solo node reports about itself (InferHub README "Solo mode", and
 * `LocalStatusEndpoints.cs`): `GET /health` is open and says `mode: "solo"`;
 * `GET /api/status` is a smaller document than the hub's, with the node's
 * capability kinds (`chat`, `embed`, `transcribe`, ...), its enforced
 * concurrency and its models.
 */
export interface SoloNodeStatus {
  mode: 'solo';
  nodeVersion?: string;
  backend?: { name?: string; health?: string | null };
  kinds: string[];
  concurrency: { limit: number; inFlight: number } | null;
  models: string[];
}

export interface NodeCapabilityReport {
  status: SoloNodeStatus;
  profile: ProfileCheck;
  /** Problems that make the profile wrong for this node. */
  problems: string[];
  /** What a solo node does not do that a coordinator does; facts, not failures. */
  limitations: string[];
}

/** Limits of a solo node relative to a coordinator, from the README's "What it serves". */
export const SOLO_NODE_LIMITATIONS = [
  'no routing or failover: one machine, one backend',
  'no community or shared compute: models are only this node',
  'no fleet APIs (/api/admin, /metrics, /console answer 404)',
  'concurrency over the node cap waits LocalApi:MaxWaitSeconds, then 503 + Retry-After',
  'tool calls and structured output are translated to the backend; whether a model honours them depends on that model',
] as const;

export interface InferHubNodeAdapter extends InferHubAdapter {
  status(signal?: AbortSignal): Promise<SoloNodeStatus>;
  checkCapabilities(signal?: AbortSignal): Promise<NodeCapabilityReport>;
}

export function inferHubNode(
  profile: ResolvedProfile,
  options: Omit<InferHubOptions, 'allowCommunity'> = {}
): InferHubNodeAdapter {
  const adapter = inferHubAdapter('node', profile, options);
  const doFetch = options.fetch ?? fetch;
  const origin = new URL(profile.profile.endpoint).origin;

  async function getJson(path: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await doFetch(`${origin}${path}`, {
        headers: { accept: 'application/json', ...profile.authHeaders() },
        signal: signal ?? AbortSignal.timeout(profile.profile.limits.connectTimeoutMs),
      });
    } catch (error) {
      throw profile.redactError(
        new FactoryError(
          'source_unavailable',
          `${profile.id}: ${path}: ${(error as Error).message}`,
          true,
          {
            profile: profile.id,
          }
        )
      );
    }
    if (!response.ok)
      throw new FactoryError(
        'source_unavailable',
        `${profile.id}: ${path} → ${response.status}`,
        response.status >= 500,
        {
          profile: profile.id,
          status: response.status,
        }
      );
    return (await response.json()) as Record<string, unknown>;
  }

  async function status(signal?: AbortSignal): Promise<SoloNodeStatus> {
    const health = await getJson('/health', signal);
    if (health.mode !== 'solo')
      throw new FactoryError(
        'missing_capability',
        `${profile.id}: ${origin} is not a solo InferHub node (health mode ${String(health.mode ?? 'absent')})`,
        false,
        { profile: profile.id, mode: health.mode ?? null }
      );
    const doc = await getJson('/api/status', signal);
    const concurrency = doc.concurrency as
      | { limit?: unknown; inFlight?: unknown }
      | null
      | undefined;
    const backend = (doc.backend ?? {}) as { name?: unknown; health?: unknown };
    return {
      mode: 'solo',
      ...(typeof doc.nodeVersion === 'string' ? { nodeVersion: doc.nodeVersion } : {}),
      backend: {
        ...(typeof backend.name === 'string' ? { name: backend.name } : {}),
        health: typeof backend.health === 'string' ? backend.health : null,
      },
      kinds: Array.isArray(doc.capabilities) ? doc.capabilities.map(String) : [],
      concurrency:
        concurrency && typeof concurrency.limit === 'number'
          ? { limit: concurrency.limit, inFlight: Number(concurrency.inFlight ?? 0) }
          : null,
      models: Array.isArray(doc.models)
        ? doc.models.map(m => String((m as { name?: unknown }).name ?? '')).filter(Boolean)
        : [],
    };
  }

  return {
    ...adapter,
    status,
    async checkCapabilities(signal) {
      const nodeStatus = await status(signal);
      const check = await adapter.checkProfile(signal);
      const problems: string[] = [];
      if (!nodeStatus.kinds.includes('chat')) problems.push('the node does not serve chat');
      for (const model of check.missing) problems.push(`model ${model} is not on the node`);
      if (check.community.length > 0)
        problems.push(`a solo node listed community models: ${check.community.join(', ')}`);
      const limit = profile.profile.limits.maxConcurrentRequests;
      if (nodeStatus.concurrency && limit > nodeStatus.concurrency.limit)
        problems.push(
          `profile allows ${limit} concurrent requests but the node enforces ${nodeStatus.concurrency.limit}`
        );
      if (nodeStatus.backend?.health && nodeStatus.backend.health !== 'healthy')
        problems.push(`backend health is ${nodeStatus.backend.health}`);
      return {
        status: nodeStatus,
        profile: check,
        problems,
        limitations: [...SOLO_NODE_LIMITATIONS],
      };
    },
  };
}
