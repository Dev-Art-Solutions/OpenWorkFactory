import { FactoryError, TOOL_CATALOG, type ToolName } from '@archon/factory-contracts';
import { assertToolAllowed, type ResolvedRole } from './roles';

/** What a review run reads: one exact commit, and nothing it can write. */
export interface ReadOnlyTree {
  readonly headSha: string;
  readonly baseSha: string | undefined;
  list(): string[];
  read(path: string): Buffer;
  diff(): Promise<string>;
  /** What on disk differs from the commit, when the tree can tell. */
  verify?(): { intact: boolean };
}

/**
 * The tools a review run gets over a read-only snapshot. A tool the role may not use is
 * refused by the role registry (`assertToolAllowed`); a tool the role may use but that
 * writes or executes is refused here too, because a review snapshot offers only reads,
 * whatever the role (roles §6.1: the reviewer is read-only for code).
 */
export function reviewTools(role: ResolvedRole, tree: ReadOnlyTree) {
  return {
    headSha: tree.headSha,
    async call(tool: string, args: { path?: string } = {}): Promise<string | string[]> {
      assertToolAllowed(role, tool);
      const effect = TOOL_CATALOG[tool as ToolName];
      if (effect === 'write' || effect === 'exec')
        throw new FactoryError(
          'policy_denied',
          `${tool} ${effect === 'write' ? 'writes' : 'executes'}; a review snapshot offers only reads`,
          false,
          { tool, roleId: role.role.id }
        );
      switch (tool) {
        case 'fs.read':
          if (args.path === undefined)
            throw new FactoryError('validation_failed', 'fs.read needs a path');
          return tree.read(args.path).toString('utf8');
        case 'git.read':
          return args.path === 'files' ? tree.list() : tree.diff();
        default:
          throw new FactoryError(
            'missing_capability',
            `${tool} is not served over a review snapshot`,
            false,
            { tool }
          );
      }
    },
  };
}

/**
 * Where a role's run may execute (roles §6: sandbox, egress, read-only reviewer).
 * `egress: 'none'` is no network at all; `writes: 'none'` is a read-only snapshot.
 */
export interface SandboxRequirement {
  egress: 'none' | 'open';
  nonRoot: boolean;
  writes: 'none' | 'worktree';
}

export const ROLE_SANDBOX: Readonly<Record<string, SandboxRequirement>> = {
  pr_reviewer: { egress: 'none', nonRoot: true, writes: 'none' },
  developer: { egress: 'none', nonRoot: true, writes: 'worktree' },
  qa: { egress: 'none', nonRoot: true, writes: 'worktree' },
  designer: { egress: 'none', nonRoot: true, writes: 'worktree' },
  documentation: { egress: 'none', nonRoot: true, writes: 'worktree' },
};

/**
 * What an Archon isolation backend can enforce, read from its code:
 * - `container` (`ContainerBackendConfig.network`): `none` gives no egress, `bridge` NAT.
 *   Its runner image has no `USER`, and its overlay needs root inside the container
 *   (FUSE, or CAP_SYS_ADMIN in native mode): it cannot run the agent as non-root.
 * - `in-place`: runs as the host user, so it is non-root exactly when that user is; it
 *   controls no network.
 */
export interface BackendCapabilities {
  id: 'container' | 'in-place';
  egress: readonly SandboxRequirement['egress'][];
  nonRoot: boolean;
}

export function archonBackends(host: { isRoot: boolean }): BackendCapabilities[] {
  return [
    { id: 'container', egress: ['none', 'open'], nonRoot: false },
    { id: 'in-place', egress: ['open'], nonRoot: !host.isRoot },
  ];
}

/** The container settings a sandbox resolves to, in Archon's `ContainerBackendConfig` shape. */
export interface ContainerSandbox {
  backend: 'container';
  config: { image: string; network: 'none' | 'bridge'; memoryMb: number; pidsLimit: number };
}
export type ResolvedSandbox = ContainerSandbox | { backend: 'in-place' };

/**
 * Pick a backend that enforces every part of the requirement. Writes are enforced by the
 * workspace a run gets (a review snapshot or its own worktree), not by the backend. When
 * none fits, this refuses with what each backend lacks rather than running weaker.
 */
export function resolveSandbox(
  requirement: SandboxRequirement,
  backends: readonly BackendCapabilities[],
  container: { image: string; memoryMb: number; pidsLimit: number }
): ResolvedSandbox {
  const lacks: Record<string, string[]> = {};
  for (const backend of backends) {
    const missing: string[] = [];
    if (!backend.egress.includes(requirement.egress)) missing.push(`egress ${requirement.egress}`);
    if (requirement.nonRoot && !backend.nonRoot) missing.push('non-root execution');
    if (missing.length === 0)
      return backend.id === 'container'
        ? {
            backend: 'container',
            config: {
              ...container,
              network: requirement.egress === 'none' ? 'none' : 'bridge',
            },
          }
        : { backend: 'in-place' };
    lacks[backend.id] = missing;
  }
  throw new FactoryError(
    'missing_capability',
    `no isolation backend enforces this sandbox: ${Object.entries(lacks)
      .map(([id, missing]) => `${id} lacks ${missing.join(' and ')}`)
      .join('; ')}`,
    false,
    { lacks }
  );
}
