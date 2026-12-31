import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  type Deployment,
  type DeploymentInput,
  type DeploymentProvider,
  FactoryError,
  type PreflightResult,
  canonicalJson,
  checkDeploymentInput,
  newId,
} from '@archon/factory-contracts';
import { checkIdempotencyKey } from './idempotency';

/**
 * Deployment providers: the explicit no-deploy provider, and a local staging provider.
 *
 * The local staging provider is a real deployment target on this machine, not a fake that
 * answers success: an environment is a directory; a deployment copies the artifact whose
 * sha256 is the requested digest into a release of its own and, once it has run, points the
 * environment's `current` at it. Its operations and their idempotency keys live in a state
 * file next to the releases, so a second provider over the same root (after a restart, or a
 * lost answer) answers the same operations. A deployment answers `pending` and advances
 * only when told to (`advance`), or by itself one step after each status read with
 * `autoAdvance`: so a caller that treats `pending` as success is caught. It deploys to
 * staging environments only: a production-looking name is refused at construction.
 */

type Status = Deployment['status'];

interface Operation {
  id: string;
  kind: 'deploy' | 'rollback';
  idempotencyKey: string;
  fingerprint: string;
  input: DeploymentInput;
  status: Status;
  /** The release the operation puts in place: its own for a deploy, the target's for a rollback. */
  release: string;
  rollbackRef?: string;
  /** For a rollback: the deployment it replaced. */
  replaced?: string;
  startedAt: string;
  finishedAt?: string;
}

interface State {
  operations: Record<string, Operation>;
  /** `deploy|<key>` or `rollback|<key>` to the operation id. */
  keys: Record<string, string>;
  /** The environment's live operation (a successful deploy, or the target of a rollback). */
  current: Record<string, string>;
}

/** The provider for a project whose policy is no-deploy: every deployment is refused. */
export function noDeployProvider(): DeploymentProvider {
  const refuse = (what: string) =>
    new FactoryError('policy_denied', `no-deploy mode: this project does not ${what}`);
  return {
    type: 'no-deploy',
    async preflight(input) {
      checkDeploymentInput(input);
      return {
        ok: false,
        checks: [
          { name: 'mode', ok: false, detail: 'no-deploy mode: this project does not deploy' },
        ],
      };
    },
    async deploy() {
      throw refuse('deploy');
    },
    async getStatus(operationId) {
      throw new FactoryError(
        'not_found',
        `no deployment ${operationId}: this project does not deploy`
      );
    },
    async rollback() {
      throw refuse('roll back');
    },
  };
}

const PRODUCTION = /(^|-)(prod|production|live)(-|$)/;

export interface LocalStagingOptions {
  /** Where the environments, releases and state file live. */
  root: string;
  /** The staging environments this provider serves. */
  environments: string[];
  /** The artifact file for a digest, or undefined when there is none. */
  artifact: (digest: string) => string | undefined;
  /** Advance an operation one step per status read, as a remote that progresses by itself. */
  autoAdvance?: boolean;
  clock?: () => Date;
}

export interface LocalStagingProvider extends DeploymentProvider {
  /** Move an operation on: pending → running → succeeded, or to `failed`. */
  advance(operationId: string, to?: 'running' | 'succeeded' | 'failed'): Status;
  /** What runs in an environment now, or undefined before its first deployment. */
  current(
    environment: string
  ):
    | { operationId: string; artifactDigest: string; targetCommit: string; path: string }
    | undefined;
  /** Every operation, oldest first, as the provider records them. */
  operations(): Operation[];
}

export function localStagingDeployment(options: LocalStagingOptions): LocalStagingProvider {
  const clock = options.clock ?? (() => new Date());
  for (const name of options.environments)
    if (PRODUCTION.test(name))
      throw new FactoryError(
        'policy_denied',
        `the local staging provider does not serve ${name}: it deploys to staging only`
      );
  const environments = new Set(options.environments);
  mkdirSync(options.root, { recursive: true });
  const statePath = join(options.root, 'state.json');

  const load = (): State =>
    existsSync(statePath)
      ? (JSON.parse(readFileSync(statePath, 'utf8')) as State)
      : { operations: {}, keys: {}, current: {} };
  const save = (state: State) => {
    const temp = `${statePath}.${newId()}.tmp`;
    writeFileSync(temp, JSON.stringify(state, null, 2));
    renameSync(temp, statePath);
  };
  const operation = (state: State, id: string) => {
    const op = state.operations[id];
    if (!op) throw new FactoryError('not_found', `no deployment operation ${id}`);
    return op;
  };
  const digestOf = (path: string) =>
    `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;

  async function preflight(input: DeploymentInput): Promise<PreflightResult> {
    const valid = checkDeploymentInput(input);
    const state = load();
    const checks: PreflightResult['checks'] = [];
    checks.push(
      environments.has(valid.environment)
        ? { name: 'environment', ok: true }
        : {
            name: 'environment',
            ok: false,
            detail: `${valid.environment} is not a staging environment of this provider`,
          }
    );
    const path = options.artifact(valid.artifactDigest);
    if (!path || !existsSync(path))
      checks.push({ name: 'artifact', ok: false, detail: `no artifact ${valid.artifactDigest}` });
    else {
      const actual = digestOf(path);
      checks.push(
        actual === valid.artifactDigest
          ? { name: 'artifact', ok: true }
          : { name: 'artifact', ok: false, detail: `the artifact's digest is ${actual}` }
      );
    }
    const busy = Object.values(state.operations).find(
      op =>
        op.input.environment === valid.environment &&
        (op.status === 'pending' || op.status === 'running')
    );
    checks.push(
      busy
        ? { name: 'lock', ok: false, detail: `operation ${busy.id} is still ${busy.status}` }
        : { name: 'lock', ok: true }
    );
    return { ok: checks.every(c => c.ok), checks };
  }

  /** The operation a key already started, or undefined; a key reused for other input conflicts. */
  function replay(state: State, slot: string, fingerprint: string, key: string) {
    const id = state.keys[slot];
    if (id === undefined) return undefined;
    if (operation(state, id).fingerprint !== fingerprint)
      throw new FactoryError(
        'conflict',
        `idempotency key ${key} was already used for a different deployment`,
        false,
        { key }
      );
    return { operationId: id };
  }

  function refuseUnlessReady(result: PreflightResult) {
    if (!result.ok)
      throw new FactoryError(
        'gate_failed',
        `deployment preflight failed: ${result.checks
          .filter(c => !c.ok)
          .map(c => `${c.name}: ${c.detail ?? 'failed'}`)
          .join('; ')}`,
        false,
        { checks: result.checks }
      );
  }

  function step(state: State, op: Operation, to?: 'running' | 'succeeded' | 'failed'): Status {
    if (op.status !== 'pending' && op.status !== 'running')
      throw new FactoryError('invalid_transition', `operation ${op.id} is already ${op.status}`);
    const next = to ?? (op.status === 'pending' ? 'running' : 'succeeded');
    if (next === 'running' && op.status !== 'pending')
      throw new FactoryError('invalid_transition', `operation ${op.id} is already running`);
    if (next === 'succeeded' && op.status !== 'running')
      throw new FactoryError('invalid_transition', `operation ${op.id} has not started running`);
    op.status = next;
    if (next !== 'running') op.finishedAt = clock().toISOString();
    if (next === 'succeeded') {
      const env = op.input.environment;
      if (op.kind === 'rollback') {
        const replaced = state.current[env];
        if (replaced) {
          operation(state, replaced).status = 'rolled_back';
          op.replaced = replaced;
        }
        state.current[env] = op.rollbackRef as string;
      } else state.current[env] = op.id;
    }
    return next;
  }

  return {
    type: 'local-staging',
    preflight,

    async deploy(input, idem) {
      const key = checkIdempotencyKey(idem);
      const valid = checkDeploymentInput(input);
      const fingerprint = canonicalJson(valid);
      const known = replay(load(), `deploy|${key}`, fingerprint, key);
      if (known) return known;
      refuseUnlessReady(await preflight(valid));
      const state = load();
      const again = replay(state, `deploy|${key}`, fingerprint, key);
      if (again) return again;
      const id = newId();
      const release = join(options.root, 'releases', id);
      mkdirSync(release, { recursive: true });
      copyFileSync(options.artifact(valid.artifactDigest) as string, join(release, 'artifact'));
      state.operations[id] = {
        id,
        kind: 'deploy',
        idempotencyKey: key,
        fingerprint,
        input: valid,
        status: 'pending',
        release: id,
        startedAt: clock().toISOString(),
      };
      state.keys[`deploy|${key}`] = id;
      save(state);
      return { operationId: id };
    },

    async getStatus(operationId) {
      const state = load();
      const op = operation(state, operationId);
      const seen = op.status;
      // A remote that progresses by itself: the read sees where it is, then it moves on.
      if (options.autoAdvance && (seen === 'pending' || seen === 'running')) {
        step(state, op);
        save(state);
      }
      return seen;
    },

    async rollback(input, idem) {
      const key = checkIdempotencyKey(idem);
      const valid = checkDeploymentInput({
        taskId: input.taskId,
        environment: input.environment,
        targetCommit: input.targetCommit,
        artifactDigest: input.artifactDigest,
      });
      const fingerprint = canonicalJson({ ...valid, rollbackRef: input.rollbackRef });
      const known = replay(load(), `rollback|${key}`, fingerprint, key);
      if (known) return known;
      const state = load();
      const target = state.operations[input.rollbackRef];
      const refuse = (why: string) =>
        new FactoryError('validation_failed', `cannot roll back to ${input.rollbackRef}: ${why}`);
      if (!environments.has(valid.environment))
        throw new FactoryError(
          'policy_denied',
          `${valid.environment} is not a staging environment of this provider`
        );
      if (!target || target.kind !== 'deploy') throw refuse('it is not a deployment');
      if (target.input.environment !== valid.environment)
        throw refuse(`it deployed to ${target.input.environment}`);
      if (target.status !== 'succeeded' && target.status !== 'rolled_back')
        throw refuse(`it is ${target.status}, not a deployment that ran`);
      if (state.current[valid.environment] === target.id) throw refuse('it is already current');
      if (
        target.input.artifactDigest !== valid.artifactDigest ||
        target.input.targetCommit !== valid.targetCommit
      )
        throw refuse('the input names another commit or digest than that deployment');
      const busy = Object.values(state.operations).find(
        op =>
          op.input.environment === valid.environment &&
          (op.status === 'pending' || op.status === 'running')
      );
      if (busy)
        throw new FactoryError(
          'conflict',
          `operation ${busy.id} is still ${busy.status} on ${valid.environment}`
        );
      const id = newId();
      state.operations[id] = {
        id,
        kind: 'rollback',
        idempotencyKey: key,
        fingerprint,
        input: valid,
        status: 'pending',
        release: target.release,
        rollbackRef: target.id,
        startedAt: clock().toISOString(),
      };
      state.keys[`rollback|${key}`] = id;
      save(state);
      return { operationId: id };
    },

    advance(operationId, to) {
      const state = load();
      const status = step(state, operation(state, operationId), to);
      save(state);
      return status;
    },

    current(environment) {
      const state = load();
      const id = state.current[environment];
      if (id === undefined) return undefined;
      const op = operation(state, id);
      return {
        operationId: id,
        artifactDigest: op.input.artifactDigest,
        targetCommit: op.input.targetCommit,
        path: join(options.root, 'releases', op.release, 'artifact'),
      };
    },

    operations() {
      // Insertion order: the state file keeps operations in the order they started.
      return Object.values(load().operations);
    },
  };
}
