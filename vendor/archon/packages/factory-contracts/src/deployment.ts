import { z } from 'zod';
import { FactoryError } from './error';
import { idSchema } from './ids';
import type { DeploymentInput } from './infra-ports';

/**
 * Deployment: the environment policy a project declares, and the input every deployment
 * provider takes.
 *
 * A project either deploys (`mode: 'deploy'`, with the environments it may deploy to) or
 * says explicitly that it does not (`mode: 'no_deploy'`): a merged task is then done, and
 * any deployment request is refused. There is no implicit default: a policy must pick one.
 *
 * The `DeploymentProvider` port (infra-ports) is the seam. Its semantics, which every
 * provider must meet and the contract tests check:
 * - `preflight` decides nothing irreversible and reports every check, passed or failed.
 * - `deploy(input, idem)` starts at most one deployment per key: a retry with the same key
 *   and input answers the same operation (the answer may have been lost), the same key with
 *   other input is a `conflict`. It answers while the deployment is still `pending`.
 * - `getStatus` reports the provider's state; `pending`/`running` are never success.
 * - `rollback` returns an environment to an earlier successful deployment (`rollbackRef` is
 *   that deployment's operation id), with the same idempotency rules as `deploy`.
 */

export const ENVIRONMENT_KINDS = ['staging', 'production'] as const;
export type EnvironmentKind = (typeof ENVIRONMENT_KINDS)[number];

const environmentNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,62}$/, 'lowercase letters, digits and -');

export const deploymentEnvironmentSchema = z.strictObject({
  name: environmentNameSchema,
  kind: z.enum(ENVIRONMENT_KINDS),
  /** The deployment adapter's configured id. */
  provider: z.string().min(1).max(128),
  /** Whether a failed deployment may be rolled back automatically to the last good one. */
  rollback: z.boolean().default(true),
});
export type DeploymentEnvironment = z.infer<typeof deploymentEnvironmentSchema>;

export const environmentPolicySchema = z
  .strictObject({
    id: z.string().min(1).max(128),
    version: z.number().int().positive(),
    mode: z.enum(['deploy', 'no_deploy']),
    environments: z.array(deploymentEnvironmentSchema).max(32).default([]),
  })
  .superRefine((policy, ctx) => {
    if (policy.mode === 'no_deploy' && policy.environments.length > 0)
      ctx.addIssue({
        code: 'custom',
        path: ['environments'],
        message: 'a no-deploy policy names no environments',
      });
    if (policy.mode === 'deploy' && policy.environments.length === 0)
      ctx.addIssue({
        code: 'custom',
        path: ['environments'],
        message: 'a deploy policy names at least one environment',
      });
    const names = policy.environments.map(e => e.name);
    if (new Set(names).size !== names.length)
      ctx.addIssue({ code: 'custom', path: ['environments'], message: 'environment names repeat' });
  });
export type EnvironmentPolicy = z.infer<typeof environmentPolicySchema>;

export const deploymentInputSchema = z.strictObject({
  taskId: idSchema,
  environment: environmentNameSchema,
  targetCommit: z.string().regex(/^[0-9a-f]{40}$/, 'must be a 40-character git SHA'),
  artifactDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/, 'must be sha256:<hex>'),
});

/** The input, validated; a provider calls this before anything else. */
export function checkDeploymentInput(input: DeploymentInput): DeploymentInput {
  const parsed = deploymentInputSchema.safeParse(input);
  if (!parsed.success)
    throw new FactoryError(
      'validation_failed',
      `invalid deployment input: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    );
  return parsed.data;
}
