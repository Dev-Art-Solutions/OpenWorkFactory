import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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
import { z } from 'zod';
import { checkIdempotencyKey } from './idempotency';

/**
 * The Dev Art deployment adapter (P09-02): a `DeploymentProvider` over DeploymentTool's MCP
 * server (github.com/iovigi/DeploymentTool, contract pinned in
 * `test/fixtures/deploymenttool-mcp-contract.json`).
 *
 * DeploymentTool delivers an IIS site from Git through a release pipeline that the server's
 * administrator enrolled: it builds the commit on the server, switches IIS, checks health and
 * puts the previous release back when health or verification fails. What that means here:
 *
 * - **Preflight is read-only** (the dry run): the connection may deploy (`deploy_site` is
 *   listed), the environment's site is in scope, provisioned and sampled by a live worker,
 *   it has a release pipeline that allows the branch and rolls back on failure, and the
 *   target commit is on that branch. Nothing is queued.
 * - **The artifact is built by the server from the commit.** The approved artifact digest is
 *   not what runs, so a project must say so in the provider configuration
 *   (`artifact: 'built-from-commit'`) and bind its approval to the commit.
 * - **`deploy_site` takes no idempotency key**, so this adapter keeps one: a journal entry is
 *   written before the request leaves and completed with the deployment id after. A request
 *   whose answer was lost is never sent again: it is an unknown outcome that a person
 *   settles from DeploymentTool's history (`settleUnknown`).
 * - **There is no rollback operation.** `rollback` is a `missing_capability`; a deployment the
 *   server rolled back by itself reads `rolled_back`.
 *
 * Only the tools below are ever called; anything else is refused before a request leaves.
 */

const TOOLS = [
  'get_site_pipeline',
  'list_site_commits',
  'get_site_health',
  'deploy_site',
  'get_deployment',
] as const;
type DeploymentToolName = (typeof TOOLS)[number];

const OBJECT_ID = /^[a-f0-9]{24}$/;
/** DeploymentTool's `gitRef` pattern for branches. */
const BRANCH = /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}$/;

export const deploymentToolConfigSchema = z.strictObject({
  /** The MCP endpoint, `https://<dashboard-host>/mcp`. */
  endpoint: z.string().url(),
  /** Each deployable environment's DeploymentTool site id, and the branch it deploys. */
  environments: z
    .record(
      z.string().min(1).max(64),
      z.strictObject({
        siteId: z.string().regex(OBJECT_ID, 'a DeploymentTool site id (24 hex characters)'),
        /** Defaults to the pipeline's default branch. */
        branch: z.string().regex(BRANCH).optional(),
      })
    )
    .refine(e => Object.keys(e).length > 0, 'name at least one environment'),
  /** The project's acknowledgement that DeploymentTool builds what it deploys from the commit. */
  artifact: z.literal('built-from-commit'),
});
export type DeploymentToolConfig = z.infer<typeof deploymentToolConfigSchema>;

export interface DeploymentToolOptions {
  config: unknown;
  /** A scoped MCP connection token (`dtm_…`) or a DeploymentTool bearer token. Never logged. */
  token: string;
  /** Where the idempotency journal lives; survives restarts. */
  stateDir: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  clock?: () => Date;
}

/** A call answered by DeploymentTool: it either did or refused what was asked. */
class Answered extends FactoryError {}

export class DeploymentToolMcpClient {
  private nextId = 1;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly endpoint: string,
    private readonly token: string,
    options: { fetch?: typeof fetch; timeoutMs?: number } = {}
  ) {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' && url.protocol !== 'http:')
      throw new FactoryError('validation_failed', 'DeploymentTool endpoint must be http(s)');
    if (!token) throw new FactoryError('validation_failed', 'DeploymentTool token is empty');
    this.fetchFn = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** The tool names this connection is granted. */
  async listTools(): Promise<string[]> {
    const result = await this.rpc('tools/list', {}, 'tools/list');
    const tools = (result as { tools?: { name?: unknown }[] }).tools;
    if (!Array.isArray(tools))
      throw new FactoryError('source_unavailable', 'DeploymentTool returned no tool list');
    return tools.map(t => String(t.name));
  }

  /** Calls one of the adapter's tools and returns its JSON answer. */
  async call(name: DeploymentToolName, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!(TOOLS as readonly string[]).includes(name))
      throw new FactoryError('policy_denied', `OWF never calls ${name} on DeploymentTool`, false, {
        tool: name,
      });
    const result = (await this.rpc('tools/call', { name, arguments: args }, name)) as {
      isError?: boolean;
      content?: { type?: string; text?: string }[];
    };
    const text = result.content?.find(c => c.type === 'text')?.text ?? '';
    if (result.isError)
      throw new Answered(
        'gate_failed',
        `DeploymentTool refused ${name}: ${this.redact(text)}`,
        false,
        {
          tool: name,
        }
      );
    try {
      const value = JSON.parse(text) as unknown;
      if (value && typeof value === 'object') return value as Record<string, unknown>;
    } catch {
      // fall through
    }
    throw new FactoryError(
      'source_unavailable',
      `DeploymentTool answered ${name} with no JSON`,
      false,
      {
        tool: name,
      }
    );
  }

  private async rpc(method: string, params: Record<string, unknown>, what: string) {
    let response: Response;
    try {
      response = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const refused = (error as { cause?: { code?: unknown } })?.cause?.code === 'ECONNREFUSED';
      // A refused connection sent nothing; anything else may have reached the server.
      const Err = refused ? Answered : FactoryError;
      throw new Err(
        'source_unavailable',
        `DeploymentTool is unreachable: ${this.redact(error)}`,
        true,
        {
          tool: what,
          ...(refused ? {} : { sent: 'unknown' }),
        }
      );
    }
    const text = await response.text();
    if (response.status === 401)
      throw new Answered(
        'forbidden',
        'DeploymentTool rejected the token; issue a new scoped connection',
        false,
        {
          tool: what,
        }
      );
    if (response.status === 403)
      throw new Answered('forbidden', 'DeploymentTool refused the request', false, { tool: what });
    if (response.status === 429)
      throw new Answered('retryable', 'DeploymentTool rate limit reached', true, { tool: what });
    if (!response.ok)
      throw new FactoryError(
        'source_unavailable',
        `DeploymentTool answered HTTP ${response.status}`,
        response.status >= 500,
        {
          tool: what,
          status: response.status,
          sent: 'unknown',
        }
      );
    let body: { result?: unknown; error?: { code?: unknown } } | undefined;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (body?.error)
      throw new Answered(
        'source_unavailable',
        `DeploymentTool JSON-RPC error ${String(body.error.code)}`,
        false,
        {
          tool: what,
        }
      );
    if (!body || typeof body.result !== 'object' || body.result === null)
      throw new FactoryError(
        'source_unavailable',
        `DeploymentTool returned no result for ${what}`,
        false,
        {
          tool: what,
          sent: 'unknown',
        }
      );
    return body.result;
  }

  private redact(value: unknown): string {
    const text = value instanceof Error ? value.message : String(value);
    return text.split(this.token).join('[redacted]');
  }
}

interface JournalEntry {
  fingerprint: string;
  environment: string;
  state: 'sent' | 'answered' | 'not_deployed';
  operationId?: string;
  sentAt: string;
  settledBy?: string;
}
interface Journal {
  keys: Record<string, JournalEntry>;
}

const STATUS: Record<string, Deployment['status']> = {
  pending: 'pending',
  running: 'running',
  success: 'succeeded',
  failed: 'failed',
};

export interface DeploymentToolProvider extends DeploymentProvider {
  /**
   * Settles a request whose answer was lost, after a person read DeploymentTool's deployment
   * history: the deployment id it created, or `none` when it created nothing.
   */
  settleUnknown(idem: string, found: { operationId: string } | 'none', by: string): void;
}

export function deploymentToolProvider(options: DeploymentToolOptions): DeploymentToolProvider {
  const config = deploymentToolConfigSchema.parse(options.config);
  const client = new DeploymentToolMcpClient(config.endpoint, options.token, options);
  const now = () => (options.clock ?? (() => new Date()))().toISOString();
  mkdirSync(options.stateDir, { recursive: true });
  const journalPath = join(options.stateDir, 'deploymenttool-journal.json');
  const load = (): Journal =>
    existsSync(journalPath)
      ? (JSON.parse(readFileSync(journalPath, 'utf8')) as Journal)
      : { keys: {} };
  const save = (journal: Journal) => {
    const temp = `${journalPath}.${newId()}.tmp`;
    writeFileSync(temp, JSON.stringify(journal, null, 2));
    renameSync(temp, journalPath);
  };

  const target = (environment: string) => {
    const env = config.environments[environment];
    if (!env)
      throw new FactoryError(
        'missing_capability',
        `environment ${environment} has no DeploymentTool site in this configuration`,
        false,
        { environment }
      );
    return env;
  };

  async function preflight(raw: DeploymentInput): Promise<PreflightResult> {
    const input = checkDeploymentInput(raw);
    const checks: PreflightResult['checks'] = [];
    const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });
    const env = config.environments[input.environment];
    if (!env) {
      add('environment', false, `${input.environment} has no DeploymentTool site configured`);
      return { ok: false, checks };
    }
    add(
      'artifact',
      true,
      `built by DeploymentTool from ${input.targetCommit}; the digest is not what runs`
    );
    const reading = async <T>(name: string, read: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await read();
      } catch (error) {
        add(name, false, error instanceof Error ? error.message : String(error));
        return undefined;
      }
    };

    const tools = await reading('connection', () => client.listTools());
    if (!tools) return { ok: false, checks };
    const deploys = tools.includes('deploy_site');
    add(
      'connection',
      deploys,
      deploys
        ? 'may deploy'
        : 'this connection cannot deploy (deploy_site not granted; operator or higher)'
    );
    if (!deploys) return { ok: false, checks };

    const health = await reading('site', () => client.call('get_site_health', { id: env.siteId }));
    if (health) {
      add(
        'site',
        health.provisioning !== true,
        health.provisioning === true
          ? 'provisioning is incomplete'
          : String(health.name ?? env.siteId)
      );
      add('worker', health.workerStatus === 'online', `worker ${String(health.workerStatus)}`);
    }
    const pipeline = await reading('pipeline', () =>
      client.call('get_site_pipeline', { id: env.siteId })
    );
    if (!pipeline) return { ok: false, checks };
    const branch = env.branch ?? String(pipeline.defaultBranch ?? '');
    add(
      'rollback',
      pipeline.rollbackOnFailure !== false,
      pipeline.rollbackOnFailure === false
        ? 'the pipeline does not roll back on failure'
        : 'rolls back on failure'
    );
    add(
      'health check',
      typeof pipeline.health === 'string',
      typeof pipeline.health === 'string'
        ? String(pipeline.health)
        : 'the pipeline has no health check'
    );
    const refs = await reading('commit', () =>
      client.call('list_site_commits', { id: env.siteId, branch })
    );
    if (refs) {
      const allowed =
        Array.isArray(refs.branches) &&
        refs.branches.some(b => (b as { name?: unknown }).name === branch);
      add('branch', allowed, allowed ? branch : `${branch} is not allowed by the site's pipeline`);
      const commits = Array.isArray(refs.commits) ? (refs.commits as { sha?: unknown }[]) : [];
      const onBranch = commits.some(c => c.sha === input.targetCommit);
      add(
        'commit',
        onBranch,
        onBranch
          ? `${input.targetCommit} is on ${branch}`
          : `${input.targetCommit} is not among the last ${commits.length} commits of ${branch}`
      );
    }
    return { ok: checks.every(c => c.ok), checks };
  }

  return {
    type: 'devart-deploymenttool',
    preflight,

    async deploy(raw, idem) {
      const input = checkDeploymentInput(raw);
      checkIdempotencyKey(idem);
      const env = target(input.environment);
      const fingerprint = canonicalJson(input);
      let journal = load();
      const seen = journal.keys[idem];
      if (seen) {
        if (seen.fingerprint !== fingerprint)
          throw new FactoryError(
            'conflict',
            `idempotency key ${idem} was used for another deployment`,
            false,
            { idem }
          );
        if (seen.state === 'answered' && seen.operationId) return { operationId: seen.operationId };
        if (seen.state === 'sent')
          throw new FactoryError(
            'conflict',
            `deployment ${idem} was sent to DeploymentTool and its answer was lost: check the site's deployment history, then settle it`,
            false,
            { idem, outcome: 'unknown', siteId: env.siteId, sentAt: seen.sentAt }
          );
        // `not_deployed`, settled by a person: send it now.
      }
      journal.keys[idem] = {
        fingerprint,
        environment: input.environment,
        state: 'sent',
        sentAt: now(),
      };
      save(journal);
      let answer: Record<string, unknown>;
      try {
        answer = await client.call('deploy_site', {
          siteId: env.siteId,
          ...(env.branch ? { branch: env.branch } : {}),
          commit: input.targetCommit,
        });
      } catch (error) {
        if (error instanceof Answered) {
          // DeploymentTool answered and queued nothing: nothing to remember.
          journal = load();
          delete journal.keys[idem];
          save(journal);
        }
        throw error;
      }
      const operationId = String(answer._id ?? '');
      if (!OBJECT_ID.test(operationId))
        throw new FactoryError(
          'source_unavailable',
          'DeploymentTool queued a deployment without an id',
          false,
          {
            idem,
            outcome: 'unknown',
          }
        );
      journal = load();
      journal.keys[idem] = { ...journal.keys[idem], state: 'answered', operationId };
      save(journal);
      return { operationId };
    },

    async getStatus(operationId) {
      if (!OBJECT_ID.test(operationId))
        throw new FactoryError('not_found', `no DeploymentTool deployment ${operationId}`);
      const record = await client.call('get_deployment', { id: operationId, tail: 1 });
      if (record.status === 'failed' && record.rolledBack === true) return 'rolled_back';
      const status = STATUS[String(record.status)];
      if (!status)
        throw new FactoryError(
          'source_unavailable',
          `DeploymentTool reports status ${String(record.status)}`
        );
      return status;
    },

    async rollback() {
      throw new FactoryError(
        'missing_capability',
        'DeploymentTool has no rollback operation: its pipeline puts the previous release back by itself when health or verification fails; deploy the previous commit to go back by hand',
        false,
        { provider: 'devart-deploymenttool' }
      );
    },

    settleUnknown(idem, found, by) {
      const journal = load();
      const entry = journal.keys[idem];
      if (!entry || entry.state !== 'sent')
        throw new FactoryError(
          'invalid_transition',
          `deployment ${idem} has no unknown outcome to settle`
        );
      if (found === 'none') journal.keys[idem] = { ...entry, state: 'not_deployed', settledBy: by };
      else {
        if (!OBJECT_ID.test(found.operationId))
          throw new FactoryError(
            'validation_failed',
            'a DeploymentTool deployment id is 24 hex characters'
          );
        journal.keys[idem] = {
          ...entry,
          state: 'answered',
          operationId: found.operationId,
          settledBy: by,
        };
      }
      save(journal);
    },
  };
}
