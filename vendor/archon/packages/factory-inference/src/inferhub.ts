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
