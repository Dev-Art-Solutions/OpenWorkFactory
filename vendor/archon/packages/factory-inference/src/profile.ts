import { inspect } from 'node:util';
import { z } from 'zod';
import {
  FactoryError,
  type InferenceRequest,
  looksLikeCredential,
  type SecretRef,
  secretRefSchema,
} from '@archon/factory-contracts';

/**
 * Provider profiles: what an inference endpoint is, what its models can do and
 * how hard OWF may push it. A profile is configuration, so it never holds a
 * credential: `auth.secret` names one, and `resolveProfile` turns the name into
 * a value that only the adapter can read.
 *
 * Endpoint rules, enforced at parse time rather than at first request:
 * - `https:` always; `http:` only to a loopback host, or to a private host when
 *   the profile says `tls.allowPlaintextPrivate` (a LAN node without TLS).
 * - Certificate verification cannot be switched off. A private CA is named by
 *   reference (`tls.caRef`) instead.
 * - The host must be in the caller's allowlist when one is given, so a profile
 *   cannot point traffic at a host the operator did not approve.
 * - A `local-only` profile must resolve to a loopback or private host.
 */

export const PROFILE_TYPES = [
  'inferhub-coordinator',
  'inferhub-node',
  'ollama',
  'openai-compatible',
  'openscale',
] as const;
export type ProfileType = (typeof PROFILE_TYPES)[number];

export const MODEL_CAPABILITIES = [
  'streaming',
  'tool_calling',
  'structured_output',
  'reasoning',
  'code',
  'vision',
] as const;
export type ModelCapability = (typeof MODEL_CAPABILITIES)[number];

/** Who may see what is sent to the endpoint, from most to least private. */
export const PRIVACY_CLASSES = [
  'local-only',
  'trusted-private',
  'approved-external',
  'public',
] as const;
export type PrivacyClass = (typeof PRIVACY_CLASSES)[number];

const positiveInt = z.number().int().positive();

const modelSchema = z.strictObject({
  /** The model name the endpoint expects, e.g. `qwen3:8b`. */
  id: z.string().min(1).max(200),
  capabilities: z.array(z.enum(MODEL_CAPABILITIES)).default([]),
  contextTokens: positiveInt.optional(),
  /** Overrides the profile's concurrency for this model. */
  maxConcurrentRequests: positiveInt.optional(),
});

const limitsSchema = z.strictObject({
  /** In-flight requests across the whole profile; requests queue beyond it. */
  maxConcurrentRequests: positiveInt.default(1),
  requestsPerMinute: positiveInt.optional(),
  tokensPerMinute: positiveInt.optional(),
  /** Whole request, including a streamed response. */
  requestTimeoutMs: positiveInt.max(3_600_000).default(300_000),
  connectTimeoutMs: positiveInt.max(120_000).default(10_000),
  /** No streamed chunk for this long ends the request. */
  idleTimeoutMs: positiveInt.max(600_000).default(60_000),
});

const headerName = z.string().regex(/^[A-Za-z0-9-]{1,64}$/, 'must be an HTTP header name');

const authSchema = z.strictObject({
  secret: secretRefSchema,
  /** Header that carries the credential; `Authorization` sends `Bearer <value>`. */
  header: headerName.default('Authorization'),
});

const tlsSchema = z.strictObject({
  /** PEM bundle of a private CA, by reference. */
  caRef: secretRefSchema.optional(),
  /** Allows `http:` to an RFC 1918 / ULA host. Loopback never needs it. */
  allowPlaintextPrivate: z.boolean().default(false),
});

export const inferenceProfileSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    type: z.enum(PROFILE_TYPES),
    endpoint: z.string().min(1),
    privacy: z.enum(PRIVACY_CLASSES),
    models: z.array(modelSchema).min(1),
    limits: limitsSchema.default({
      maxConcurrentRequests: 1,
      requestTimeoutMs: 300_000,
      connectTimeoutMs: 10_000,
      idleTimeoutMs: 60_000,
    }),
    auth: authSchema.optional(),
    tls: tlsSchema.default({ allowPlaintextPrivate: false }),
    /** Extra non-secret request headers, e.g. a routing hint. */
    headers: z.record(headerName, z.string().max(1000)).default({}),
  })
  .superRefine((profile, ctx) => {
    const url = parseEndpoint(profile.endpoint);
    if (typeof url === 'string') {
      ctx.addIssue({ code: 'custom', path: ['endpoint'], message: url });
    } else {
      const scope = hostScope(url.hostname);
      if (url.protocol === 'http:' && scope === 'public')
        ctx.addIssue({
          code: 'custom',
          path: ['endpoint'],
          message: 'plain http is only allowed to a loopback or private host',
        });
      if (url.protocol === 'http:' && scope === 'private' && !profile.tls.allowPlaintextPrivate)
        ctx.addIssue({
          code: 'custom',
          path: ['endpoint'],
          message: 'plain http to a private host needs tls.allowPlaintextPrivate',
        });
      if (profile.privacy === 'local-only' && scope === 'public')
        ctx.addIssue({
          code: 'custom',
          path: ['privacy'],
          message: 'a local-only profile must point at a loopback or private host',
        });
    }
    const seen = new Set<string>();
    profile.models.forEach((model, i) => {
      if (seen.has(model.id))
        ctx.addIssue({ code: 'custom', path: ['models', i, 'id'], message: 'duplicate model id' });
      seen.add(model.id);
      if (
        model.maxConcurrentRequests !== undefined &&
        model.maxConcurrentRequests > profile.limits.maxConcurrentRequests
      )
        ctx.addIssue({
          code: 'custom',
          path: ['models', i, 'maxConcurrentRequests'],
          message: 'exceeds limits.maxConcurrentRequests',
        });
    });
    for (const [name, value] of Object.entries(profile.headers)) {
      if (/^(authorization|proxy-authorization|cookie)$/i.test(name) || looksLikeCredential(value))
        ctx.addIssue({
          code: 'custom',
          path: ['headers', name],
          message: 'credentials go under auth.secret, by reference',
        });
    }
    if (profile.auth && profile.headers[profile.auth.header] !== undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['headers', profile.auth.header],
        message: 'set by auth; remove it from headers',
      });
  });

export type InferenceProfile = z.infer<typeof inferenceProfileSchema>;
export type InferenceProfileInput = z.input<typeof inferenceProfileSchema>;

export interface ProfileParseOptions {
  /** Hosts the operator approved. Exact names, or `*.example.com` for subdomains. */
  allowedHosts?: readonly string[];
}

/** Parses and validates a profile; any problem is one `validation_failed` listing every issue. */
export function parseProfile(input: unknown, options: ProfileParseOptions = {}): InferenceProfile {
  const id =
    input && typeof input === 'object' && typeof (input as { id?: unknown }).id === 'string'
      ? (input as { id: string }).id
      : '<unnamed>';
  const result = inferenceProfileSchema.safeParse(input);
  const issues = result.success
    ? []
    : result.error.issues.map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`);
  if (result.success && options.allowedHosts) {
    const host = new URL(result.data.endpoint).hostname.toLowerCase();
    if (!hostAllowed(host, options.allowedHosts))
      issues.push(`endpoint: host ${host} is not in the allowlist`);
  }
  if (issues.length > 0 || !result.success)
    throw new FactoryError(
      'validation_failed',
      `inference profile ${id}: ${issues.join('; ')}`,
      false,
      {
        id,
        issues,
      }
    );
  return result.data;
}

/** Parses a set of profiles and refuses duplicate ids. */
export function parseProfiles(
  inputs: readonly unknown[],
  options: ProfileParseOptions = {}
): InferenceProfile[] {
  const profiles = inputs.map(input => parseProfile(input, options));
  const ids = new Set<string>();
  for (const profile of profiles) {
    if (ids.has(profile.id))
      throw new FactoryError(
        'validation_failed',
        `inference profile ${profile.id}: duplicate id`,
        false,
        {
          id: profile.id,
          issues: ['id: duplicate'],
        }
      );
    ids.add(profile.id);
  }
  return profiles;
}

export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  const name = host.toLowerCase();
  return allowed.some(entry => {
    const rule = entry.toLowerCase();
    return rule.startsWith('*.') ? name.endsWith(rule.slice(1)) : name === rule;
  });
}

function parseEndpoint(value: string): URL | string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be an absolute URL';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'must be http or https';
  if (url.username || url.password) return 'must not carry credentials; use auth.secret';
  if (url.search || url.hash) return 'must not have a query or fragment';
  return url;
}

/**
 * Where a host sits, from its literal name. A DNS name other than `localhost`
 * counts as public: what it resolves to can change, so it cannot prove a
 * request stays local.
 */
export function hostScope(hostname: string): 'loopback' | 'private' | 'public' {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return 'loopback';
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127) return 'loopback';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
    return 'public';
  }
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return 'private';
  return 'public';
}

/**
 * Whether a profile may receive a request of the given privacy level. A
 * `local_only` request goes only to a local-only profile; `approved_providers`
 * excludes public endpoints; `any_provider` takes any.
 */
export function profileHonours(
  profile: Pick<InferenceProfile, 'privacy'>,
  privacy: InferenceRequest['privacy']
): boolean {
  if (privacy === 'local_only') return profile.privacy === 'local-only';
  if (privacy === 'approved_providers') return profile.privacy !== 'public';
  return true;
}

export function modelOf(
  profile: InferenceProfile,
  modelId: string
): InferenceProfile['models'][number] {
  const model = profile.models.find(m => m.id === modelId);
  if (!model)
    throw new FactoryError(
      'missing_capability',
      `profile ${profile.id} has no model ${modelId}`,
      false,
      {
        profile: profile.id,
        model: modelId,
      }
    );
  return model;
}

export function requireCapabilities(
  profile: InferenceProfile,
  modelId: string,
  required: readonly ModelCapability[]
): void {
  const model = modelOf(profile, modelId);
  const missing = required.filter(c => !model.capabilities.includes(c));
  if (missing.length > 0)
    throw new FactoryError(
      'missing_capability',
      `model ${modelId} on ${profile.id} lacks ${missing.join(', ')}`,
      false,
      { profile: profile.id, model: modelId, missing }
    );
}

// --- Resolution and redaction -------------------------------------------------

/** Turns a secret reference into its value (the same shape factory-adapters' resolver has). */
export interface ProfileSecretResolver {
  resolve(ref: SecretRef): Promise<string>;
}

const REDACTED = '[redacted]';

/**
 * A profile with its secrets resolved. The values sit in a private field, so
 * JSON, `inspect` and string conversion show only the references; an adapter
 * reads them through `authHeaders()` and `caBundle()` and scrubs what it logs
 * or rethrows with `redact()`.
 */
export class ResolvedProfile {
  readonly profile: InferenceProfile;
  readonly #secrets: ReadonlyMap<string, string>;

  constructor(profile: InferenceProfile, secrets: ReadonlyMap<string, string>) {
    this.profile = profile;
    this.#secrets = secrets;
  }

  get id(): string {
    return this.profile.id;
  }

  /** The same profile and secrets at another path of the same origin, e.g. Ollama's native API next to `/v1`. */
  withEndpoint(endpoint: string): ResolvedProfile {
    if (new URL(endpoint).origin !== new URL(this.profile.endpoint).origin)
      throw new FactoryError(
        'validation_failed',
        `profile ${this.profile.id}: ${endpoint} is another origin`
      );
    return new ResolvedProfile({ ...this.profile, endpoint }, this.#secrets);
  }

  /** Headers for one request: the profile's plain headers plus the credential. */
  authHeaders(): Record<string, string> {
    const headers = { ...this.profile.headers };
    const auth = this.profile.auth;
    if (auth) {
      const value = this.#secrets.get(auth.secret) ?? '';
      headers[auth.header] =
        auth.header.toLowerCase() === 'authorization' ? `Bearer ${value}` : value;
    }
    return headers;
  }

  caBundle(): string | undefined {
    const ref = this.profile.tls.caRef;
    return ref ? this.#secrets.get(ref) : undefined;
  }

  /** Replaces every resolved secret value in `text` with `[redacted]`. */
  redact(text: string): string {
    let out = text;
    for (const value of this.#secrets.values()) {
      if (value.length < 4) continue;
      out = out.split(value).join(REDACTED);
    }
    return out;
  }

  /** A FactoryError safe to log or store: message and details scrubbed of secret values. */
  redactError(error: unknown): FactoryError {
    if (error instanceof FactoryError) {
      const details = error.details
        ? (JSON.parse(this.redact(JSON.stringify(error.details))) as Record<string, unknown>)
        : undefined;
      return new FactoryError(error.code, this.redact(error.message), error.retryable, details);
    }
    const message = error instanceof Error ? error.message : String(error);
    return new FactoryError('source_unavailable', this.redact(message), true, { profile: this.id });
  }

  toJSON(): InferenceProfile {
    return this.profile;
  }

  toString(): string {
    return `ResolvedProfile(${this.profile.id})`;
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

export async function resolveProfile(
  profile: InferenceProfile,
  resolver: ProfileSecretResolver
): Promise<ResolvedProfile> {
  const refs = [profile.auth?.secret, profile.tls.caRef].filter(
    (ref): ref is SecretRef => ref !== undefined
  );
  const secrets = new Map<string, string>();
  for (const ref of refs) {
    const value = await resolver.resolve(ref);
    if (!value)
      throw new FactoryError(
        'validation_failed',
        `inference profile ${profile.id}: ${ref} is empty`,
        false,
        {
          id: profile.id,
          issues: [`${ref}: empty`],
        }
      );
    secrets.set(ref, value);
  }
  return new ResolvedProfile(profile, secrets);
}

/** The profile as an operator sees it: everything but secret values, which it never holds. */
export function describeProfile(profile: InferenceProfile): Record<string, unknown> {
  return {
    id: profile.id,
    type: profile.type,
    endpoint: profile.endpoint,
    privacy: profile.privacy,
    models: profile.models.map(m => ({ id: m.id, capabilities: m.capabilities })),
    limits: profile.limits,
    auth: profile.auth ? { header: profile.auth.header, secret: profile.auth.secret } : null,
    tls: profile.tls,
    headers: Object.keys(profile.headers),
  };
}
