import {
  type AdapterConfig,
  type AdapterConfigInput,
  type AdapterKind,
  type AdapterKindMap,
  FactoryError,
  type SecretRef,
  adapterConfigSchema,
  invalidAdapterConfig,
} from '@archon/factory-contracts';
import type { z } from 'zod';

/**
 * Turns secret references into values at adapter construction time. The value
 * goes to the adapter and nowhere else: not into config, logs or errors.
 */
export interface SecretResolver {
  resolve(ref: SecretRef): Promise<string>;
}

/** Resolves `env:NAME` from the given environment; refuses `secret://` (no store configured). */
export function envSecretResolver(
  env: Record<string, string | undefined> = process.env
): SecretResolver {
  return {
    async resolve(ref) {
      if (!ref.startsWith('env:')) {
        throw new FactoryError(
          'missing_capability',
          `no secret store is configured for ${ref.split('/').slice(0, 3).join('/')}`,
          false,
          {
            ref,
          }
        );
      }
      const name = ref.slice(4);
      const value = env[name];
      if (value === undefined || value === '') {
        throw new FactoryError(
          'validation_failed',
          `environment variable ${name} is not set`,
          false,
          { ref }
        );
      }
      return value;
    },
  };
}

export interface AdapterDefinition<K extends AdapterKind, C> {
  kind: K;
  type: string;
  /** Validates `config`; its issues are reported as `validation_failed`. */
  configSchema: z.ZodType<C>;
  /** Secret names the adapter requires under `secrets`. */
  requiredSecrets?: readonly string[];
  create(
    config: C,
    secrets: Record<string, string>
  ): AdapterKindMap[K] | Promise<AdapterKindMap[K]>;
}

export interface ConfiguredAdapter<K extends AdapterKind = AdapterKind> {
  id: string;
  kind: K;
  type: string;
  instance: AdapterKindMap[K];
}

/**
 * Adapter types by (kind, type), and instances built from validated configs. A
 * type registers once; a second registration of the same (kind, type) is a
 * `conflict`, as is a second instance id in one configuration.
 */
export class AdapterRegistry {
  // biome-ignore lint/suspicious/noExplicitAny: definitions of different kinds share one map
  private readonly definitions = new Map<string, AdapterDefinition<AdapterKind, any>>();

  register<K extends AdapterKind, C>(definition: AdapterDefinition<K, C>): void {
    const key = `${definition.kind}:${definition.type}`;
    if (this.definitions.has(key)) {
      throw new FactoryError('conflict', `adapter type ${key} is already registered`, false, {
        kind: definition.kind,
        type: definition.type,
      });
    }
    this.definitions.set(key, definition);
  }

  types(): { kind: AdapterKind; type: string }[] {
    return [...this.definitions.values()]
      .map(d => ({ kind: d.kind, type: d.type }))
      .sort((a, b) => `${a.kind}:${a.type}`.localeCompare(`${b.kind}:${b.type}`));
  }

  /** Validate one config and build its adapter. */
  async create(input: AdapterConfigInput, secrets: SecretResolver): Promise<ConfiguredAdapter> {
    const parsed = adapterConfigSchema.safeParse(input);
    const id =
      typeof (input as { id?: unknown })?.id === 'string'
        ? (input as { id: string }).id
        : '<unnamed>';
    if (!parsed.success) {
      throw invalidAdapterConfig(
        id,
        parsed.error.issues.map(i => `${i.path.map(String).join('.') || '<root>'}: ${i.message}`)
      );
    }
    const config: AdapterConfig = parsed.data;
    const definition = this.definitions.get(`${config.kind}:${config.type}`);
    if (!definition) {
      throw new FactoryError(
        'missing_capability',
        `no adapter type ${config.kind}:${config.type} is registered`,
        false,
        {
          id: config.id,
          kind: config.kind,
          type: config.type,
        }
      );
    }
    const own = definition.configSchema.safeParse(config.config);
    if (!own.success) {
      throw invalidAdapterConfig(
        config.id,
        own.error.issues.map(
          i => `config.${i.path.map(String).join('.') || '<root>'}: ${i.message}`
        )
      );
    }
    const missing = (definition.requiredSecrets ?? []).filter(name => !(name in config.secrets));
    if (missing.length > 0) {
      throw invalidAdapterConfig(
        config.id,
        missing.map(name => `secrets.${name}: required`)
      );
    }
    const resolved: Record<string, string> = {};
    for (const [name, ref] of Object.entries(config.secrets))
      resolved[name] = await secrets.resolve(ref);
    const instance = await definition.create(own.data, resolved);
    return { id: config.id, kind: config.kind, type: config.type, instance };
  }

  /** Build every enabled adapter of a configuration; instance ids must be unique. */
  async configure(
    inputs: AdapterConfigInput[],
    secrets: SecretResolver
  ): Promise<Map<string, ConfiguredAdapter>> {
    const out = new Map<string, ConfiguredAdapter>();
    const ids = new Set<string>();
    for (const input of inputs) {
      const id = (input as { id?: unknown }).id;
      if (typeof id === 'string') {
        if (ids.has(id))
          throw new FactoryError('conflict', `adapter id ${id} is configured twice`, false, { id });
        ids.add(id);
      }
    }
    for (const input of inputs) {
      if (input.enabled === false) continue;
      const adapter = await this.create(input, secrets);
      out.set(adapter.id, adapter);
    }
    return out;
  }
}
