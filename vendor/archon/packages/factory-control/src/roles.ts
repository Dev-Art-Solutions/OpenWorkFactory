import { createHash } from 'node:crypto';
import {
  FactoryError,
  type PolicyDefinition,
  type RoleBinding,
  type RoleDefinition,
  type RoleOperation,
  type SkillDefinition,
  TOOL_CATALOG,
  type ToolName,
  canonicalJson,
  newId,
  policyDefinitionSchema,
  roleDefinitionSchema,
  skillDefinitionSchema,
} from '@archon/factory-contracts';
import type { FactoryDb } from '@archon/factory-store';

/** The part of a schema this module needs (factory-control does not depend on zod). */
interface Schema<T> {
  safeParse(
    value: unknown
  ): { success: true; data: T } | { success: false; error: { issues: SchemaIssue[] } };
}
interface SchemaIssue {
  path: PropertyKey[];
  message: string;
}

/**
 * The role registry (P06-01): versioned role, skill and policy definitions, each
 * immutable once published, and the role instances that run them.
 *
 * - **Immutable versions.** Publishing an (id, version) again with the same content
 *   is a no-op; with other content it is a `conflict`. A change is a new version.
 * - **Resolution.** A role resolves its skills and policies at the exact versions it
 *   names. Its effective tools are its allowed tools minus its own and its
 *   policies' denials; its denied operations are the union. A skill that needs a
 *   tool the role cannot use makes the role invalid.
 * - **Binding.** A run executes a `RoleBinding`: the role id, the version, and the
 *   hash of the resolved definition. Loading a binding checks the hash, so a run
 *   keeps the exact role it started with, whatever is published later.
 * - **Instances.** At most `maxInstances` instances of a role (all versions) are
 *   active at once; an offline instance does not count.
 */

type Kind = 'role' | 'skill' | 'policy';

export interface ResolvedRole {
  role: RoleDefinition;
  skills: SkillDefinition[];
  policies: PolicyDefinition[];
  /** Allowed tools minus every denial, in catalog order. */
  tools: ToolName[];
  deniedOperations: RoleOperation[];
  binding: RoleBinding;
}

export interface RoleInstance {
  id: string;
  roleId: string;
  roleVersion: number;
  label: string;
  state: 'idle' | 'busy' | 'draining' | 'offline';
  heartbeatAt: string;
  currentRun: string | null;
}

export interface PublishResult {
  created: boolean;
  contentHash: string;
}

export interface RoleRegistry {
  publishSkill(definition: SkillDefinition): Promise<PublishResult>;
  publishPolicy(definition: PolicyDefinition): Promise<PublishResult>;
  /** Validates the role against the skills and policies it names, which must be published. */
  publishRole(definition: RoleDefinition): Promise<PublishResult>;
  /** The role at a version, or its highest published version. */
  resolve(roleId: string, version?: number): Promise<ResolvedRole>;
  /** The role a run was bound to; refuses a binding whose hash no longer matches. */
  load(binding: RoleBinding): Promise<ResolvedRole>;
  versions(roleId: string): Promise<number[]>;
  startInstance(binding: RoleBinding, label: string): Promise<RoleInstance>;
  setInstanceState(
    instanceId: string,
    state: RoleInstance['state'],
    currentRun?: string | null
  ): Promise<RoleInstance>;
  instances(roleId?: string): Promise<RoleInstance[]>;
}

/** Throws `policy_denied` unless the resolved role may use the tool. */
export function assertToolAllowed(role: ResolvedRole, tool: string): asserts tool is ToolName {
  if (!(role.tools as string[]).includes(tool)) {
    throw new FactoryError(
      'policy_denied',
      `role ${role.role.id} v${role.role.version} may not use ${tool}`,
      false,
      { roleId: role.role.id, version: role.role.version, tool }
    );
  }
}

/** Throws `policy_denied` when the resolved role is denied the operation. */
export function assertOperationAllowed(role: ResolvedRole, operation: RoleOperation): void {
  if (role.deniedOperations.includes(operation)) {
    throw new FactoryError(
      'policy_denied',
      `role ${role.role.id} v${role.role.version} may not ${operation}`,
      false,
      { roleId: role.role.id, version: role.role.version, operation }
    );
  }
}

function hashOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function parseDefinition<T>(schema: Schema<T>, value: unknown, kind: Kind): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new FactoryError('validation_failed', `invalid ${kind} definition`, false, {
      issues: parsed.error.issues
        .slice(0, 10)
        .map(i => `${i.path.map(String).join('.')}: ${i.message}`),
    });
  }
  return parsed.data;
}

interface DefinitionRow {
  definition: string;
  content_hash: string;
}

interface InstanceRow {
  id: string;
  role_id: string;
  role_version: number;
  label: string;
  state: RoleInstance['state'];
  heartbeat_at: string;
  current_run: string | null;
}

const toInstance = (row: InstanceRow): RoleInstance => ({
  id: row.id,
  roleId: row.role_id,
  roleVersion: Number(row.role_version),
  label: row.label,
  state: row.state,
  heartbeatAt: row.heartbeat_at,
  currentRun: row.current_run,
});

export function roleRegistry(
  db: FactoryDb,
  workspaceId: string,
  options: { clock?: () => Date } = {}
): RoleRegistry {
  const clock = options.clock ?? (() => new Date());

  /** A stored definition, refused when its content no longer matches its hash. */
  const read = async (
    kind: Kind,
    id: string,
    version: number
  ): Promise<DefinitionRow | undefined> => {
    const row = (
      await db.query<DefinitionRow>(
        `SELECT definition, content_hash FROM owf_role_definitions
         WHERE workspace_id = $1 AND kind = $2 AND definition_id = $3 AND version = $4`,
        [workspaceId, kind, id, version]
      )
    ).rows[0];
    if (row && hashOf(JSON.parse(row.definition)) !== row.content_hash) {
      throw new FactoryError(
        'internal',
        `${kind} ${id} v${version} was changed in storage; it no longer matches its hash`,
        false,
        { kind, id, version }
      );
    }
    return row;
  };

  const publish = async (
    kind: Kind,
    definition: { id: string; version: number }
  ): Promise<PublishResult> => {
    const contentHash = hashOf(definition);
    return db.withTransaction(async query => {
      const existing = (
        await query<{ content_hash: string }>(
          `SELECT content_hash FROM owf_role_definitions
           WHERE workspace_id = $1 AND kind = $2 AND definition_id = $3 AND version = $4`,
          [workspaceId, kind, definition.id, definition.version]
        )
      ).rows[0];
      if (existing) {
        if (existing.content_hash === contentHash) return { created: false, contentHash };
        throw new FactoryError(
          'conflict',
          `${kind} ${definition.id} v${definition.version} is published with other content; publish a new version`,
          false,
          { kind, id: definition.id, version: definition.version }
        );
      }
      await query(
        `INSERT INTO owf_role_definitions (workspace_id, kind, definition_id, version, content_hash, definition, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          workspaceId,
          kind,
          definition.id,
          definition.version,
          contentHash,
          canonicalJson(definition),
          clock().toISOString(),
        ]
      );
      return { created: true, contentHash };
    });
  };

  const loadPart = async <T>(
    kind: 'skill' | 'policy',
    schema: Schema<T>,
    ref: { id: string; version: number },
    roleId: string
  ): Promise<T> => {
    const row = await read(kind, ref.id, ref.version);
    if (!row) {
      throw new FactoryError(
        'validation_failed',
        `role ${roleId} names ${kind} ${ref.id} v${ref.version}, which is not published`,
        false,
        { kind, id: ref.id, version: ref.version }
      );
    }
    return parseDefinition(schema, JSON.parse(row.definition), kind);
  };

  const assemble = async (role: RoleDefinition): Promise<Omit<ResolvedRole, 'binding'>> => {
    const skills: SkillDefinition[] = [];
    for (const ref of role.skills) {
      skills.push(await loadPart('skill', skillDefinitionSchema, ref, role.id));
    }
    const policies: PolicyDefinition[] = [];
    for (const ref of role.policies) {
      policies.push(await loadPart('policy', policyDefinitionSchema, ref, role.id));
    }
    const denied = new Set<ToolName>([
      ...role.deniedTools,
      ...policies.flatMap(p => p.deniedTools),
    ]);
    const allowed = new Set(role.allowedTools);
    const tools = (Object.keys(TOOL_CATALOG) as ToolName[]).filter(
      t => allowed.has(t) && !denied.has(t)
    );
    for (const skill of skills) {
      const missing = skill.requiredTools.filter(t => !tools.includes(t));
      if (missing.length) {
        throw new FactoryError(
          'validation_failed',
          `role ${role.id} v${role.version} includes skill ${skill.id}, which needs ${missing.join(', ')}`,
          false,
          { skill: skill.id, missing }
        );
      }
    }
    const deniedOperations = [
      ...new Set([...role.deniedOperations, ...policies.flatMap(p => p.deniedOperations)]),
    ];
    return { role, skills, policies, tools, deniedOperations };
  };

  const resolveAt = async (roleId: string, version: number): Promise<ResolvedRole> => {
    const row = await read('role', roleId, version);
    if (!row) throw new FactoryError('not_found', `role ${roleId} v${version} is not published`);
    const role = parseDefinition(roleDefinitionSchema, JSON.parse(row.definition), 'role');
    const parts = await assemble(role);
    return {
      ...parts,
      binding: {
        roleId,
        version,
        contentHash: hashOf({
          role: row.content_hash,
          skills: parts.skills.map(hashOf),
          policies: parts.policies.map(hashOf),
        }),
      },
    };
  };

  const load = async (binding: RoleBinding): Promise<ResolvedRole> => {
    const resolved = await resolveAt(binding.roleId, binding.version);
    if (resolved.binding.contentHash !== binding.contentHash) {
      throw new FactoryError(
        'conflict',
        `role ${binding.roleId} v${binding.version} no longer matches the binding`,
        false,
        { expected: binding.contentHash, actual: resolved.binding.contentHash }
      );
    }
    return resolved;
  };

  const versions = async (roleId: string): Promise<number[]> =>
    (
      await db.query<{ version: number }>(
        `SELECT version FROM owf_role_definitions
         WHERE workspace_id = $1 AND kind = 'role' AND definition_id = $2 ORDER BY version`,
        [workspaceId, roleId]
      )
    ).rows.map(r => Number(r.version));

  return {
    publishSkill: definition =>
      publish('skill', parseDefinition(skillDefinitionSchema, definition, 'skill')),
    publishPolicy: definition =>
      publish('policy', parseDefinition(policyDefinitionSchema, definition, 'policy')),
    async publishRole(definition) {
      const role = parseDefinition(roleDefinitionSchema, definition, 'role');
      await assemble(role);
      return publish('role', role);
    },
    async resolve(roleId, version) {
      const all = await versions(roleId);
      const chosen = version ?? all.at(-1);
      if (chosen === undefined)
        throw new FactoryError('not_found', `role ${roleId} is not published`);
      return resolveAt(roleId, chosen);
    },
    load,
    versions,
    async startInstance(binding, label) {
      const resolved = await load(binding);
      const now = clock().toISOString();
      const id = newId();
      return db.withTransaction(async query => {
        const active = Number(
          (
            await query<{ n: number }>(
              `SELECT COUNT(*) AS n FROM owf_role_instances
               WHERE workspace_id = $1 AND role_id = $2 AND state <> 'offline'`,
              [workspaceId, binding.roleId]
            )
          ).rows[0]?.n ?? 0
        );
        if (active >= resolved.role.maxInstances) {
          throw new FactoryError(
            'conflict',
            `role ${binding.roleId} already has ${active} active instances (limit ${resolved.role.maxInstances})`,
            true,
            { reason: 'instance_limit', limit: resolved.role.maxInstances, active }
          );
        }
        await query(
          `INSERT INTO owf_role_instances (workspace_id, id, role_id, role_version, content_hash, label, state,
            heartbeat_at, current_run, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'idle', $7, NULL, $7)`,
          [
            workspaceId,
            id,
            binding.roleId,
            binding.version,
            binding.contentHash,
            label.slice(0, 200),
            now,
          ]
        );
        return {
          id,
          roleId: binding.roleId,
          roleVersion: binding.version,
          label: label.slice(0, 200),
          state: 'idle' as const,
          heartbeatAt: now,
          currentRun: null,
        };
      });
    },
    async setInstanceState(instanceId, state, currentRun = null) {
      const now = clock().toISOString();
      const changed = await db.query(
        `UPDATE owf_role_instances SET state = $3, current_run = $4, heartbeat_at = $5
         WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, instanceId, state, state === 'busy' ? currentRun : null, now]
      );
      if (changed.rowCount !== 1) {
        throw new FactoryError('not_found', `role instance ${instanceId} not found`);
      }
      const row = (
        await db.query<InstanceRow>(
          'SELECT * FROM owf_role_instances WHERE workspace_id = $1 AND id = $2',
          [workspaceId, instanceId]
        )
      ).rows[0] as InstanceRow;
      return toInstance(row);
    },
    async instances(roleId) {
      const { rows } = await db.query<InstanceRow>(
        `SELECT * FROM owf_role_instances WHERE workspace_id = $1 ${roleId ? 'AND role_id = $2' : ''}
         ORDER BY created_at, id`,
        roleId ? [workspaceId, roleId] : [workspaceId]
      );
      return rows.map(toInstance);
    },
  };
}
