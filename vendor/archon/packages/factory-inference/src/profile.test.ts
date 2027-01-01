import { describe, expect, test } from 'bun:test';
import { inspect } from 'node:util';
import { FactoryError } from '@archon/factory-contracts';
import {
  describeProfile,
  hostAllowed,
  hostScope,
  type InferenceProfileInput,
  parseProfile,
  parseProfiles,
  profileHonours,
  requireCapabilities,
  resolveProfile,
} from './profile';

const SECRET = 'sk-test-0123456789abcdefghijklmnop';
const CA = '-----BEGIN CERTIFICATE-----\nMIIBfakeCA\n-----END CERTIFICATE-----';
const resolver = {
  resolve: async (ref: string): Promise<string> => {
    if (ref === 'env:OWF_TEST_KEY') return SECRET;
    if (ref === 'secret://vault/ca') return CA;
    throw new FactoryError('not_found', `no secret ${ref}`);
  },
};

function base(overrides: Partial<InferenceProfileInput> = {}): InferenceProfileInput {
  return {
    id: 'hub',
    type: 'inferhub-coordinator',
    endpoint: 'https://hub.example.com/v1',
    privacy: 'trusted-private',
    models: [{ id: 'qwen3:8b', capabilities: ['streaming', 'tool_calling'] }],
    auth: { secret: 'env:OWF_TEST_KEY' },
    ...overrides,
  };
}

function issuesOf(input: unknown, allowedHosts?: string[]): string[] {
  try {
    parseProfile(input, allowedHosts ? { allowedHosts } : {});
  } catch (error) {
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).code).toBe('validation_failed');
    return (error as FactoryError).details?.issues as string[];
  }
  throw new Error('expected the profile to be refused');
}

describe('parseProfile', () => {
  test('a valid profile gets defaults for limits and tls', () => {
    const profile = parseProfile(base(), { allowedHosts: ['*.example.com'] });
    expect(profile.limits).toEqual({
      maxConcurrentRequests: 1,
      requestTimeoutMs: 300_000,
      connectTimeoutMs: 10_000,
      idleTimeoutMs: 60_000,
    });
    expect(profile.tls.allowPlaintextPrivate).toBe(false);
    expect(profile.auth?.header).toBe('Authorization');
  });

  test('explicit concurrency, RPM, TPM and timeouts are kept', () => {
    const profile = parseProfile(
      base({
        type: 'openscale',
        privacy: 'approved-external',
        limits: {
          maxConcurrentRequests: 2,
          requestsPerMinute: 60,
          tokensPerMinute: 100_000,
          requestTimeoutMs: 120_000,
          connectTimeoutMs: 5_000,
          idleTimeoutMs: 30_000,
        },
      })
    );
    expect(profile.limits.maxConcurrentRequests).toBe(2);
    expect(profile.limits.tokensPerMinute).toBe(100_000);
  });

  test('invalid profiles are refused with every issue listed', () => {
    const issues = issuesOf({
      id: 'Bad Id',
      type: 'mystery',
      endpoint: 'ftp://x',
      privacy: 'secret',
      models: [],
      limits: { maxConcurrentRequests: 0, requestTimeoutMs: -1 },
    });
    for (const path of [
      'id',
      'type',
      'privacy',
      'models',
      'limits.maxConcurrentRequests',
      'limits.requestTimeoutMs',
    ])
      expect(issues.some(i => i.startsWith(`${path}:`))).toBe(true);
  });

  test('unknown keys are refused, not ignored', () => {
    expect(issuesOf({ ...base(), apiKey: 'x' }).join()).toContain('apiKey');
  });

  test('endpoint rules: absolute, http(s), no credentials, query or fragment', () => {
    expect(issuesOf(base({ endpoint: 'hub/v1' }))).toEqual(['endpoint: must be an absolute URL']);
    expect(issuesOf(base({ endpoint: 'ftp://hub.example.com' }))).toEqual([
      'endpoint: must be http or https',
    ]);
    expect(issuesOf(base({ endpoint: 'https://u:p@hub.example.com' }))).toEqual([
      'endpoint: must not carry credentials; use auth.secret',
    ]);
    expect(issuesOf(base({ endpoint: 'https://hub.example.com/v1?key=1' }))).toEqual([
      'endpoint: must not have a query or fragment',
    ]);
  });

  test('plain http only to loopback, or to a private host when explicitly allowed', () => {
    expect(parseProfile(base({ endpoint: 'http://127.0.0.1:11434' })).endpoint).toBe(
      'http://127.0.0.1:11434'
    );
    expect(parseProfile(base({ endpoint: 'http://localhost:11434' })).endpoint).toContain(
      'localhost'
    );
    expect(parseProfile(base({ endpoint: 'http://[::1]:8080' })).endpoint).toContain('::1');
    expect(issuesOf(base({ endpoint: 'http://hub.example.com' }))).toEqual([
      'endpoint: plain http is only allowed to a loopback or private host',
    ]);
    expect(issuesOf(base({ endpoint: 'http://192.168.1.20:5000' }))).toEqual([
      'endpoint: plain http to a private host needs tls.allowPlaintextPrivate',
    ]);
    const lan = parseProfile(
      base({ endpoint: 'http://192.168.1.20:5000', tls: { allowPlaintextPrivate: true } })
    );
    expect(lan.tls.allowPlaintextPrivate).toBe(true);
  });

  test('certificate verification cannot be turned off', () => {
    expect(issuesOf(base({ tls: { rejectUnauthorized: false } as never })).join()).toContain(
      'rejectUnauthorized'
    );
  });

  test('a local-only profile must point at a local host', () => {
    expect(issuesOf(base({ privacy: 'local-only' }))).toEqual([
      'privacy: a local-only profile must point at a loopback or private host',
    ]);
    expect(
      parseProfile(base({ privacy: 'local-only', endpoint: 'http://127.0.0.1:11434' })).privacy
    ).toBe('local-only');
  });

  test('the host must be in the allowlist when one is given', () => {
    expect(issuesOf(base(), ['api.openscale.example'])).toEqual([
      'endpoint: host hub.example.com is not in the allowlist',
    ]);
    expect(parseProfile(base(), { allowedHosts: ['hub.example.com'] }).id).toBe('hub');
    expect(
      issuesOf(base({ endpoint: 'https://example.com.evil.test' }), ['*.example.com'])
    ).toHaveLength(1);
  });

  test('duplicate models and per-model concurrency above the profile are refused', () => {
    const issues = issuesOf(
      base({
        models: [{ id: 'a', maxConcurrentRequests: 3 }, { id: 'a' }],
      })
    );
    expect(issues).toEqual([
      'models.0.maxConcurrentRequests: exceeds limits.maxConcurrentRequests',
      'models.1.id: duplicate model id',
    ]);
  });

  test('duplicate profile ids are refused', () => {
    expect(() => parseProfiles([base(), base()])).toThrow('duplicate id');
  });
});

describe('credentials never leak', () => {
  test('a pasted key is refused wherever it is put, and the error does not echo it', () => {
    const attempts: unknown[] = [
      base({ auth: { secret: SECRET as never } }),
      base({ headers: { 'X-Api-Key': SECRET } }),
      base({ headers: { Authorization: 'Bearer abc' } }),
      base({ endpoint: `https://user:${SECRET}@hub.example.com` }),
    ];
    for (const input of attempts) {
      let caught: unknown;
      try {
        parseProfile(input);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(FactoryError);
      const record = JSON.stringify((caught as FactoryError).toRecord());
      expect(record).not.toContain(SECRET);
      expect(record).not.toContain('abc');
    }
  });

  test('a resolved profile hides its secrets from JSON, inspect and strings', async () => {
    const resolved = await resolveProfile(
      parseProfile(base({ tls: { caRef: 'secret://vault/ca' } })),
      resolver
    );
    expect(resolved.authHeaders()).toEqual({ Authorization: `Bearer ${SECRET}` });
    expect(resolved.caBundle()).toBe(CA);
    for (const view of [
      JSON.stringify(resolved),
      JSON.stringify({ wrapped: resolved }),
      inspect(resolved, { depth: 10, showHidden: true }),
      String(resolved),
      `${resolved}`,
      JSON.stringify(describeProfile(resolved.profile)),
      JSON.stringify(Object.entries(resolved)),
    ]) {
      expect(view).not.toContain(SECRET);
      expect(view).not.toContain('MIIBfakeCA');
    }
    expect(JSON.stringify(resolved)).toContain('env:OWF_TEST_KEY');
  });

  test('a custom auth header carries the bare value', async () => {
    const resolved = await resolveProfile(
      parseProfile(base({ auth: { secret: 'env:OWF_TEST_KEY', header: 'x-api-key' } })),
      resolver
    );
    expect(resolved.authHeaders()).toEqual({ 'x-api-key': SECRET });
  });

  test('errors carrying a secret are scrubbed before they are logged or stored', async () => {
    const resolved = await resolveProfile(parseProfile(base()), resolver);
    const upstream = new Error(`401 for key ${SECRET} at hub.example.com`);
    const safe = resolved.redactError(upstream);
    expect(safe.message).toBe('401 for key [redacted] at hub.example.com');
    expect(safe.code).toBe('source_unavailable');
    const typed = resolved.redactError(
      new FactoryError('forbidden', `bad ${SECRET}`, false, { header: `Bearer ${SECRET}` })
    );
    expect(JSON.stringify(typed.toRecord())).not.toContain(SECRET);
    expect(typed.code).toBe('forbidden');
  });

  test('an unresolvable or empty secret fails the profile without naming a value', async () => {
    const missing = parseProfile(base({ auth: { secret: 'env:OWF_MISSING' } }));
    await expect(resolveProfile(missing, resolver)).rejects.toThrow('no secret env:OWF_MISSING');
    const empty = { resolve: async () => '' };
    await expect(resolveProfile(parseProfile(base()), empty)).rejects.toThrow(
      'env:OWF_TEST_KEY is empty'
    );
  });
});

describe('privacy and capabilities', () => {
  test('request privacy maps onto profile privacy classes', () => {
    const at = (privacy: 'local-only' | 'trusted-private' | 'approved-external' | 'public') => ({
      privacy,
    });
    expect(profileHonours(at('local-only'), 'local_only')).toBe(true);
    expect(profileHonours(at('trusted-private'), 'local_only')).toBe(false);
    expect(profileHonours(at('approved-external'), 'approved_providers')).toBe(true);
    expect(profileHonours(at('public'), 'approved_providers')).toBe(false);
    expect(profileHonours(at('public'), 'any_provider')).toBe(true);
  });

  test('missing model or capability is a typed missing_capability', () => {
    const profile = parseProfile(base());
    expect(() => requireCapabilities(profile, 'qwen3:8b', ['tool_calling'])).not.toThrow();
    expect(() => requireCapabilities(profile, 'qwen3:8b', ['vision', 'structured_output'])).toThrow(
      'lacks vision, structured_output'
    );
    expect(() => requireCapabilities(profile, 'nope', [])).toThrow('has no model nope');
  });

  test('host scope comes from the literal host only', () => {
    expect(hostScope('127.0.0.5')).toBe('loopback');
    expect(hostScope('10.1.2.3')).toBe('private');
    expect(hostScope('172.20.0.1')).toBe('private');
    expect(hostScope('172.32.0.1')).toBe('public');
    expect(hostScope('[fd12:3456::1]')).toBe('private');
    expect(hostScope('my-box.lan')).toBe('public');
  });

  test('hostAllowed matches exactly, case-insensitively and by wildcard suffix', () => {
    expect(hostAllowed('hub.example.com', ['hub.example.com'])).toBe(true);
    expect(hostAllowed('HUB.EXAMPLE.COM', ['hub.example.com'])).toBe(true);
    expect(hostAllowed('hub.example.com', ['HUB.EXAMPLE.COM'])).toBe(true);
    expect(hostAllowed('hub.example.com', ['*.example.com'])).toBe(true);
    expect(hostAllowed('other.net', ['*.example.com'])).toBe(false);
    expect(hostAllowed('example.com', ['*.example.com'])).toBe(false);
    expect(hostAllowed('hub.example.com', [])).toBe(false);
  });
});
