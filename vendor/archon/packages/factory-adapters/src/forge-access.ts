import { FactoryError, type SecretRef, secretRefSchema } from '@archon/factory-contracts';
import {
  checksCommitRequestSchema,
  checksRequestSchema,
  lifecycleReadRequestSchemas,
  mutationRequestSchemas,
} from '@archon/forge';
import { z } from 'zod';
import type { SecretResolver } from './registry';

/**
 * Who may do what on a forge (roles §6.2 steps 7–9, security §7). The operations are the
 * upstream forge contract's (`@archon/forge`), so a plugin for GitHub or any other forge is
 * driven by the same names. OWF adds one of its own, `git.push`, for pushing a task branch.
 *
 * - **Allowlisted repositories.** Only a repository the approved policy names is touched,
 *   matched on host and path.
 * - **Separate permissions.** Every operation the factory may perform needs exactly one of
 *   `read`, `push`, `comment` or `merge`; anything else is refused. Each permission of each
 *   repository has its own secret reference, so a token that may comment cannot merge.
 * - **Roles.** The policy grants permissions to roles. No role may hold both `push` and
 *   `merge`, so the role that writes a change never holds the token that lands it.
 * - **No self-merge.** A merge is refused for the pull request's author: the same role, run,
 *   session or principal.
 */

export const FORGE_PERMISSIONS = ['read', 'push', 'comment', 'merge'] as const;
export type ForgePermission = (typeof FORGE_PERMISSIONS)[number];

/** OWF's own operation, not in the forge contract: pushing the task branch with git. */
export const GIT_PUSH = 'git.push';

/** Every operation the factory may perform, and the permission it needs. */
export const FORGE_OPERATION_PERMISSION: Readonly<Record<string, ForgePermission>> = {
  'pr.view': 'read',
  'pr.head': 'read',
  'pr.files': 'read',
  'pr.reviews': 'read',
  'pr.threads': 'read',
  'pr.merge-state': 'read',
  'checks.state': 'read',
  'checks.commit': 'read',
  'repo.file': 'read',
  'actor.self': 'read',
  'workitem.view': 'read',
  'workitem.comments': 'read',
  [GIT_PUSH]: 'push',
  'pr.create': 'push',
  'pr.edit-body': 'push',
  'pr.draft': 'push',
  'pr.ready': 'push',
  'comment.upsert': 'comment',
  'workitem.comment.upsert': 'comment',
  'pr.thread.reply': 'comment',
  'pr.thread.resolve': 'comment',
  'pr.review.submit': 'comment',
  'pr.merge': 'merge',
};

/** The operation names of the upstream forge contract. */
export function upstreamForgeOperations(): string[] {
  return [
    checksRequestSchema,
    checksCommitRequestSchema,
    ...lifecycleReadRequestSchemas,
    ...mutationRequestSchemas,
  ]
    .map(s => s.shape.op.value)
    .sort();
}

const repositorySchema = z.strictObject({
  host: z.string().regex(/^[a-z0-9.-]+(:[0-9]{1,5})?$/, 'must be a host name'),
  path: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'must be owner/name'),
  /** One secret reference per permission; never the token itself. */
  credentials: z.strictObject({
    read: secretRefSchema,
    push: secretRefSchema,
    comment: secretRefSchema,
    merge: secretRefSchema,
  }),
  /** Role id → the permissions it holds on this repository. */
  roles: z.record(z.string().min(1).max(100), z.array(z.enum(FORGE_PERMISSIONS)).min(1)),
});

export const forgeAccessPolicySchema = z
  .strictObject({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
    version: z.number().int().min(1),
    repositories: z.array(repositorySchema).min(1).max(100),
  })
  .superRefine((policy, ctx) => {
    const seen = new Set<string>();
    policy.repositories.forEach((repo, i) => {
      const key = `${repo.host.toLowerCase()}/${repo.path.toLowerCase()}`;
      if (seen.has(key))
        ctx.addIssue({
          code: 'custom',
          message: `${key} is listed twice`,
          path: ['repositories', i],
        });
      seen.add(key);
      const refs = Object.values(repo.credentials);
      if (new Set(refs).size !== refs.length)
        ctx.addIssue({
          code: 'custom',
          message: 'each permission needs its own secret reference',
          path: ['repositories', i, 'credentials'],
        });
      for (const [role, permissions] of Object.entries(repo.roles))
        if (permissions.includes('push') && permissions.includes('merge'))
          ctx.addIssue({
            code: 'custom',
            message: `role ${role} may not both push and merge`,
            path: ['repositories', i, 'roles', role],
          });
    });
  });
export type ForgeAccessPolicy = z.infer<typeof forgeAccessPolicySchema>;

/** Who asks: an agent run in a role, or a human principal acting as one. */
export interface ForgeActor {
  roleId: string;
  runId?: string;
  sessionId?: string;
  principal?: string;
}

export interface ForgeAccessRequest {
  actor: ForgeActor;
  repo: { host: string; path: string };
  op: string;
  /** For an operation on a pull request: who wrote it. Required for `pr.merge`. */
  author?: ForgeActor;
}

export interface ForgeGrant {
  op: string;
  permission: ForgePermission;
  repo: string;
  secretRef: SecretRef;
  /** The resolved credential for this permission only. */
  credential: string;
}

const deny = (message: string, details: Record<string, unknown>) =>
  new FactoryError('policy_denied', message, false, details);

/** The same actor, by any identity the two share. */
function sameActor(a: ForgeActor, b: ForgeActor): string | null {
  if (a.roleId === b.roleId) return 'role';
  if (a.runId !== undefined && a.runId === b.runId) return 'run';
  if (a.sessionId !== undefined && a.sessionId === b.sessionId) return 'session';
  if (a.principal !== undefined && a.principal === b.principal) return 'principal';
  return null;
}

export function forgeAccess(policyInput: unknown, options: { secrets: SecretResolver }) {
  const policy = forgeAccessPolicySchema.parse(policyInput);
  return {
    policy,
    /**
     * Decide one operation and give the credential of its permission. Throws `policy_denied`
     * for a repository not allowlisted, an operation the factory does not perform, a role
     * without the permission, and a merge by the pull request's author.
     */
    async authorize(request: ForgeAccessRequest): Promise<ForgeGrant> {
      const repo = policy.repositories.find(
        r =>
          r.host.toLowerCase() === request.repo.host.toLowerCase() &&
          r.path.toLowerCase() === request.repo.path.toLowerCase()
      );
      if (!repo) {
        const asked = `${request.repo.host}/${request.repo.path}`;
        throw deny(`${asked} is not an allowlisted repository`, { repo: asked });
      }
      // The policy's own spelling, never the caller's.
      const name = `${repo.host}/${repo.path}`;
      const permission = Object.hasOwn(FORGE_OPERATION_PERMISSION, request.op)
        ? FORGE_OPERATION_PERMISSION[request.op]
        : undefined;
      if (!permission)
        throw deny(`${request.op} is not a forge operation the factory performs`, {
          op: request.op,
        });
      const held = Object.hasOwn(repo.roles, request.actor.roleId)
        ? repo.roles[request.actor.roleId]
        : [];
      if (!held.includes(permission))
        throw deny(`role ${request.actor.roleId} does not hold ${permission} on ${name}`, {
          role: request.actor.roleId,
          permission,
          repo: name,
        });
      if (permission === 'merge') {
        if (!request.author)
          throw deny('a merge names the author of the pull request', { op: request.op });
        const same = sameActor(request.actor, request.author);
        if (same)
          throw deny('the author of a pull request may not merge it', { op: request.op, same });
      }
      const secretRef = repo.credentials[permission];
      return {
        op: request.op,
        permission,
        repo: name,
        secretRef,
        credential: await options.secrets.resolve(secretRef),
      };
    },
  };
}
