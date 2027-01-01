import { describe, expect, test } from 'bun:test';
import {
  type AdapterConfigInput,
  type NotificationPort,
  adapterConfigSchema,
  looksLikeCredential,
  secretRefSchema,
} from '@archon/factory-contracts';
import { z } from 'zod';
import { AdapterRegistry, FakeTaskSource, envSecretResolver } from './index';
import { failsWith } from './test/task-source-contract';

/** A notification adapter that records what it was built with. */
function notificationDefinition(type = 'webhook') {
  const built: { url: string; secrets: Record<string, string> }[] = [];
  return {
    built,
    definition: {
      kind: 'notification' as const,
      type,
      configSchema: z.strictObject({
        url: z.url(),
        retries: z.number().int().min(0).max(5).default(2),
      }),
      requiredSecrets: ['token'],
      create: (config: { url: string }, secrets: Record<string, string>): NotificationPort => {
        built.push({ url: config.url, secrets });
        return { type, notify: async () => ({ notificationId: 'n-1' }) };
      },
    },
  };
}

const env = { OWF_WEBHOOK_TOKEN: 'value-from-env' };
const webhook = (extra: Partial<AdapterConfigInput> = {}): AdapterConfigInput => ({
  id: 'team-webhook',
  kind: 'notification',
  type: 'webhook',
  config: { url: 'https://hooks.example.test/owf' },
  secrets: { token: 'env:OWF_WEBHOOK_TOKEN' },
  ...extra,
});

describe('adapter registry', () => {
  test('builds an adapter from a valid config, resolving secrets only at construction', async () => {
    const registry = new AdapterRegistry();
    const { definition, built } = notificationDefinition();
    registry.register(definition);
    const adapter = await registry.create(webhook(), envSecretResolver(env));
    expect(adapter).toMatchObject({ id: 'team-webhook', kind: 'notification', type: 'webhook' });
    expect(built).toEqual([
      { url: 'https://hooks.example.test/owf', secrets: { token: 'value-from-env' } },
    ]);
    expect(registry.types()).toEqual([{ kind: 'notification', type: 'webhook' }]);
  });

  test('duplicate registration of a (kind, type) is a conflict; the same type under another kind is fine', () => {
    const registry = new AdapterRegistry();
    registry.register(notificationDefinition().definition);
    expect(() => registry.register(notificationDefinition().definition)).toThrow(
      expect.objectContaining({ code: 'conflict' })
    );
    registry.register({
      kind: 'task_source',
      type: 'webhook',
      configSchema: z.strictObject({}),
      create: () => new FakeTaskSource({ source: 'webhook' }),
    });
    expect(registry.types().length).toBe(2);
  });

  test('duplicate instance ids in one configuration are a conflict', async () => {
    const registry = new AdapterRegistry();
    registry.register(notificationDefinition().definition);
    await failsWith(registry.configure([webhook(), webhook()], envSecretResolver(env)), 'conflict');
    const ok = await registry.configure(
      [webhook(), webhook({ id: 'second', enabled: false }), webhook({ id: 'third' })],
      envSecretResolver(env)
    );
    expect([...ok.keys()]).toEqual(['team-webhook', 'third']);
  });

  const invalid: [string, AdapterConfigInput | Record<string, unknown>, RegExp][] = [
    ['bad id', webhook({ id: 'Team Webhook' }), /id/],
    ['unknown kind', { ...webhook(), kind: 'pager' }, /kind/],
    ['unknown field', { ...webhook(), extra: 1 }, /extra|Unrecognized/i],
    ['adapter config fails its schema', webhook({ config: { url: 'not a url' } }), /config\.url/],
    [
      'adapter config extra key',
      webhook({ config: { url: 'https://x.test', verbose: true } }),
      /config/,
    ],
    ['required secret missing', webhook({ secrets: {} }), /secrets\.token: required/],
    [
      'raw secret instead of a reference',
      webhook({ secrets: { token: 'abc123' } }),
      /secrets\.token/,
    ],
    [
      'token pasted into config',
      webhook({ config: { url: 'https://x.test', header: 'ghp_abcdefghijklmnopqrstuvwxyz0123' } }),
      /config\.header: looks like a secret/,
    ],
    [
      'secret-named config key',
      webhook({ config: { url: 'https://x.test', api_key: 'whatever' } }),
      /config\.api_key/,
    ],
    [
      'nested credential',
      webhook({ config: { url: 'https://x.test', auth: { bearer: 'sk-abcdefghijklmnop1234' } } }),
      /config\.auth\.bearer/,
    ],
  ];
  test.each(invalid)('invalid config is refused: %s', async (_name, config, message) => {
    const registry = new AdapterRegistry();
    registry.register(notificationDefinition().definition);
    const error = await failsWith(
      registry.create(config as AdapterConfigInput, envSecretResolver(env)),
      'validation_failed'
    );
    expect(error.message).toMatch(message);
    expect(error.message).not.toContain('value-from-env');
  });

  test('an unregistered type is missing_capability; an unset env secret and a secret store are refused', async () => {
    const registry = new AdapterRegistry();
    await failsWith(registry.create(webhook(), envSecretResolver(env)), 'missing_capability');
    registry.register(notificationDefinition().definition);
    const unset = await failsWith(
      registry.create(webhook(), envSecretResolver({})),
      'validation_failed'
    );
    expect(unset.message).toContain('OWF_WEBHOOK_TOKEN');
    await failsWith(
      registry.create(
        webhook({ secrets: { token: 'secret://vault/owf/webhook' } }),
        envSecretResolver(env)
      ),
      'missing_capability'
    );
  });
});

describe('secret references', () => {
  test('only env:NAME and secret://store/path are references', () => {
    for (const ok of [
      'env:GITHUB_TOKEN',
      'env:A',
      'secret://vault/owf/github',
      'secret://kv-1/a.b_c-d',
    ]) {
      expect([ok, secretRefSchema.safeParse(ok).success]).toEqual([ok, true]);
    }
    for (const bad of [
      'GITHUB_TOKEN',
      'env:lower',
      'env:',
      'secret://',
      'secret://Vault/x',
      'secret://vault/',
      'ghp_x',
      'https://vault/x',
    ]) {
      expect([bad, secretRefSchema.safeParse(bad).success]).toEqual([bad, false]);
    }
  });

  test('credential shapes are recognized; ordinary values are not', () => {
    for (const secret of [
      'ghp_abcdefghijklmnopqrstuvwxyz0123',
      'github_pat_11ABCDEFG0123456789_abcdef',
      'sk-abcdefghijklmnop1234',
      'xoxb-1234567890-abcdef',
      'AKIAABCDEFGHIJKLMNOP',
      '-----BEGIN RSA PRIVATE KEY-----',
    ]) {
      expect([secret, looksLikeCredential(secret)]).toEqual([secret, true]);
    }
    for (const plain of ['https://hooks.example.test/owf', 'main', 'sk-short', 'my-project']) {
      expect([plain, looksLikeCredential(plain)]).toEqual([plain, false]);
    }
  });

  test('the config schema keeps references and defaults', () => {
    const parsed = adapterConfigSchema.parse({
      id: 'local-tasks',
      kind: 'task_source',
      type: 'local',
    });
    expect(parsed).toEqual({
      id: 'local-tasks',
      kind: 'task_source',
      type: 'local',
      enabled: true,
      config: {},
      secrets: {},
    });
  });
});
