import {
  type DeploymentEnvironment,
  type EnvironmentPolicy,
  FactoryError,
  environmentPolicySchema,
} from '@archon/factory-contracts';

/**
 * Where a merged task goes, by the project's environment policy.
 *
 * A no-deploy project's merged task is done; asking it to deploy anywhere is refused, so a
 * project that never declared environments cannot be deployed by accident. A deploying
 * project's merged task waits for deployment to one of the environments it named; any
 * other environment is refused. The route decides nothing about approvals, locks or
 * credentials: those belong to the deployment step itself.
 */

export type DeploymentRoute =
  | { route: 'no_deploy'; next: 'DONE'; policy: { id: string; version: number } }
  | {
      route: 'deploy';
      next: 'DEPLOY_PENDING';
      environment: DeploymentEnvironment;
      policy: { id: string; version: number };
    };

export function parseEnvironmentPolicy(input: unknown): EnvironmentPolicy {
  const parsed = environmentPolicySchema.safeParse(input);
  if (!parsed.success)
    throw new FactoryError(
      'validation_failed',
      `invalid environment policy: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    );
  return parsed.data;
}

/**
 * The route for a merged task. `environment` is the one the task asks for; a deploying
 * project with a single environment may leave it out.
 */
export function deploymentRoute(policyInput: unknown, environment?: string): DeploymentRoute {
  const policy = parseEnvironmentPolicy(policyInput);
  const ref = { id: policy.id, version: policy.version };
  if (policy.mode === 'no_deploy') {
    if (environment !== undefined)
      throw new FactoryError(
        'policy_denied',
        `policy ${policy.id}@${policy.version} is no-deploy: nothing deploys to ${environment}`,
        false,
        { policy: ref, environment }
      );
    return { route: 'no_deploy', next: 'DONE', policy: ref };
  }
  if (environment === undefined) {
    const [only, ...more] = policy.environments;
    if (!only || more.length > 0)
      throw new FactoryError(
        'validation_failed',
        `policy ${policy.id}@${policy.version} names ${policy.environments.length} environments: say which`,
        false,
        { policy: ref }
      );
    return { route: 'deploy', next: 'DEPLOY_PENDING', environment: only, policy: ref };
  }
  const chosen = policy.environments.find(e => e.name === environment);
  if (!chosen)
    throw new FactoryError(
      'policy_denied',
      `environment ${environment} is not in policy ${policy.id}@${policy.version}`,
      false,
      { policy: ref, environment }
    );
  return { route: 'deploy', next: 'DEPLOY_PENDING', environment: chosen, policy: ref };
}
