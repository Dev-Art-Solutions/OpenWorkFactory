import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { FactoryError } from '@archon/factory-contracts';
import {
  type ExecutionRequest,
  type ExecutorEvent,
  type ExecutorPort,
  isTerminal,
} from './executor';
import type { ResolvedProfile } from './profile';
import { parseSse } from './sse';

/**
 * OpenCode as an execution adapter, through its documented HTTP server API
 * (OpenAPI 3.1 at https://opencode.ai/docs/openapi.json). The CLI's headless
 * `run` output format is not documented, so OWF does not parse it.
 *
 * Every run gets its own directory with a `workspace/` the agent works in and a
 * `home/` that holds the only OpenCode configuration it sees: one provider built
 * from an OWF profile, updates disabled, and the permission rules OWF chose.
 * The server also ignores the repository's own OpenCode config and any skills or
 * instructions outside the run (see `childEnv`).
 * The provider credential is never written to disk; the config names it with
 * OpenCode's documented `{env:VAR}` substitution and only the child environment
 * carries the value.
 *
 * `fixtures/opencode-<version>-contract.json` is the subset of the published
 * OpenAPI document this adapter relies on; the contract test checks the fake
 * server and the event mapping against it.
 */

export const OPENCODE_PIN = {
  version: '2.7.0',
  tag: 'v2.7.0',
  commit: '0bca64a044e2313bc4120aabb9b7eef995dcee1c',
  repository: 'https://github.com/anomalyco/opencode',
  openapi: 'https://opencode.ai/docs/openapi.json',
} as const;

/** Provider id OWF registers in the generated config; models are `owf/<model>`. */
export const OPENCODE_PROVIDER_ID = 'owf';
/** Child environment variable that carries the provider credential. */
export const OPENCODE_KEY_ENV = 'OWF_PROVIDER_API_KEY';

export interface OpenCodePermissionRule {
  action: string;
  resource: string;
  effect: 'allow' | 'deny' | 'ask';
}

/**
 * Default rules: edits inside the workspace are allowed, every shell command
 * asks (and the executor's policy answers), pushing is denied outright.
 */
export const DEFAULT_OPENCODE_PERMISSIONS: readonly OpenCodePermissionRule[] = [
  { action: 'edit', resource: '*', effect: 'allow' },
  { action: 'shell', resource: '*', effect: 'ask' },
  { action: 'shell', resource: 'git push *', effect: 'deny' },
];

/** Where an OWF inference gateway listens and the token it expects. */
export interface OpenCodeGatewayRoute {
  url: string;
  token: string;
}

/** The opencode.json OWF writes for a run. Holds references only, never a secret value. */
export function openCodeConfig(
  profile: ResolvedProfile,
  permissions: readonly OpenCodePermissionRule[] = DEFAULT_OPENCODE_PERMISSIONS,
  gateway?: OpenCodeGatewayRoute
): Record<string, unknown> {
  const p = profile.profile;
  const settings: Record<string, unknown> = {
    baseURL: gateway ? gateway.url : p.endpoint,
    timeout: p.limits.requestTimeoutMs,
    chunkTimeout: p.limits.idleTimeoutMs,
  };
  if (p.auth || gateway) settings.apiKey = `{env:${OPENCODE_KEY_ENV}}`;
  return {
    $schema: 'https://opencode.ai/config.json',
    update: 'disable',
    model: `${OPENCODE_PROVIDER_ID}/${p.models[0]?.id}`,
    providers: {
      [OPENCODE_PROVIDER_ID]: {
        name: `OWF ${p.id}`,
        settings,
        ...(Object.keys(p.headers).length > 0 ? { headers: p.headers } : {}),
        models: Object.fromEntries(
          p.models.map(m => [
            m.id,
            {
              name: m.id,
              // Without it OpenCode assumes a 200k window and compacts too late for a
              // local model served with a smaller context.
              ...(m.contextTokens
                ? {
                    limit: {
                      context: m.contextTokens,
                      output: Math.min(8192, Math.floor(m.contextTokens / 4)),
                    },
                  }
                : {}),
            },
          ])
        ),
      },
    },
    permissions,
  };
}

export interface OpenCodeWorkspace {
  readonly runDir: string;
  /** Where the agent works; passed to the server as the session location. */
  readonly directory: string;
  readonly home: string;
  readonly configPath: string;
  /** Environment for an OpenCode process serving this run; carries the credential. */
  childEnv(base?: Readonly<Record<string, string | undefined>>): Record<string, string>;
  /** Removes the run directory. */
  cleanup(): Promise<void>;
}

/** Variables a child keeps from the parent; everything else is dropped. */
const INHERITED_ENV = [
  'PATH',
  'Path',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'LANG',
  'TZ',
];

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export async function prepareOpenCodeWorkspace(options: {
  root: string;
  runId: string;
  profile: ResolvedProfile;
  permissions?: readonly OpenCodePermissionRule[];
  /**
   * Route model requests through an OWF inference gateway: the config points at
   * the gateway and the child gets the gateway token, never the provider key.
   */
  gateway?: OpenCodeGatewayRoute;
}): Promise<OpenCodeWorkspace> {
  const { root, runId, profile } = options;
  if (!isAbsolute(root))
    throw new FactoryError('validation_failed', 'workspace root must be absolute');
  if (!RUN_ID.test(runId)) throw new FactoryError('validation_failed', `invalid run id ${runId}`);
  const runDir = resolve(root, runId);
  const existing = await readdir(runDir).catch(() => null);
  if (existing && existing.length > 0)
    throw new FactoryError('conflict', `run directory for ${runId} already exists`, false, {
      runId,
    });
  const directory = join(runDir, 'workspace');
  const home = join(runDir, 'home');
  const configDir = join(home, '.config', 'opencode');
  const configPath = join(configDir, 'opencode.json');
  await mkdir(directory, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await mkdir(join(home, '.local', 'share'), { recursive: true });
  await mkdir(join(runDir, 'tmp'), { recursive: true });
  await writeFile(
    configPath,
    `${JSON.stringify(openCodeConfig(profile, options.permissions, options.gateway), null, 2)}\n`
  );
  const key = options.gateway
    ? options.gateway.token
    : profile.profile.auth
      ? profile.authHeaders()[profile.profile.auth.header]
      : undefined;
  return {
    runDir,
    directory,
    home,
    configPath,
    childEnv(base = process.env) {
      const env: Record<string, string> = {};
      for (const name of INHERITED_ENV) {
        const value = base[name];
        if (value !== undefined) env[name] = value;
      }
      Object.assign(env, {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        XDG_DATA_HOME: join(home, '.local', 'share'),
        XDG_STATE_HOME: join(home, '.local', 'state'),
        XDG_CACHE_HOME: join(home, '.cache'),
        TMPDIR: join(runDir, 'tmp'),
        // Windows reads these, not TMPDIR; OpenCode approves its temp folder for the agent.
        TEMP: join(runDir, 'tmp'),
        TMP: join(runDir, 'tmp'),
        // Measured against 2.7.0: without these the server reads skills and Claude Code
        // instructions from the operator's own folders (it walks up from the workspace,
        // so a run root under the user's profile picked up every skill there), lets a
        // repository's own opencode.json change providers and permissions, and fetches
        // the public model catalog.
        OPENCODE_DISABLE_CLAUDE_CODE: '1',
        OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        OPENCODE_DISABLE_MODELS_FETCH: '1',
        OPENCODE_DISABLE_AUTOUPDATE: '1',
      });
      if (key !== undefined) env[OPENCODE_KEY_ENV] = key.replace(/^Bearer /, '');
      return env;
    },
    async cleanup() {
      const rel = relative(resolve(root), runDir);
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel))
        throw new FactoryError(
          'internal',
          'refusing to remove a directory outside the workspace root'
        );
      // On Windows a just-stopped server's files stay locked for a moment (EBUSY, EPERM).
      for (let attempt = 1; ; attempt += 1) {
        try {
          await rm(runDir, { recursive: true, force: true });
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (attempt >= 20 || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY'))
            throw error;
          await new Promise(done => setTimeout(done, 250));
        }
      }
    },
  };
}

// --- Event stream -------------------------------------------------------------

type Json = Record<string, unknown>;

function str(data: Json, key: string): string {
  const value = data[key];
  if (typeof value !== 'string')
    throw new FactoryError('validation_failed', `opencode event field ${key} is not a string`);
  return value;
}

function toolOutput(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map(part =>
      part && typeof part === 'object' && (part as Json).type === 'text'
        ? String((part as Json).text)
        : `[file ${String((part as Json)?.uri ?? '')}]`
    )
    .join('\n');
}

function errorOf(data: Json): { message: string; status?: number; retryAfterMs?: number } {
  const error = (data.error ?? {}) as Json;
  return {
    message: typeof error.message === 'string' ? error.message : 'unknown error',
    ...(typeof error.status === 'number' ? { status: error.status } : {}),
    ...(typeof error.retryAfterMs === 'number' ? { retryAfterMs: error.retryAfterMs } : {}),
  };
}

/**
 * Maps one OpenCode V2 event onto the OWF vocabulary. Events of other sessions
 * and event types OWF does not use map to null, so a newer server that adds
 * event types keeps working; a known event with a malformed payload throws.
 */
export function mapOpenCodeEvent(raw: unknown, sessionId: string): ExecutorEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const { type, data } = raw as { type?: unknown; data?: unknown };
  if (typeof type !== 'string' || !data || typeof data !== 'object') return null;
  const d = data as Json;
  if (d.sessionID !== sessionId) return null;
  switch (type) {
    case 'session.execution.started':
      return { type: 'started', sessionId };
    case 'session.text.delta':
      return {
        type: 'text_delta',
        messageId: str(d, 'assistantMessageID'),
        delta: str(d, 'delta'),
      };
    case 'session.text.ended':
      return { type: 'text', messageId: str(d, 'assistantMessageID'), text: str(d, 'text') };
    case 'session.tool.input.started':
      return { type: 'tool_started', callId: str(d, 'id'), name: str(d, 'name') };
    case 'session.tool.called':
      return { type: 'tool_called', callId: str(d, 'id'), input: (d.input ?? {}) as Json };
    case 'session.tool.success':
      return { type: 'tool_succeeded', callId: str(d, 'id'), output: toolOutput(d.content) };
    case 'session.tool.failed':
      return { type: 'tool_failed', callId: str(d, 'id'), message: errorOf(d).message };
    case 'session.step.ended': {
      const tokens = (d.tokens ?? {}) as Json;
      return {
        type: 'step_ended',
        finish: str(d, 'finish'),
        tokens: {
          input: Number(tokens.input ?? 0),
          output: Number(tokens.output ?? 0),
          reasoning: Number(tokens.reasoning ?? 0),
        },
        cost: Number(d.cost ?? 0),
      };
    }
    case 'session.step.failed':
      return { type: 'step_failed', ...errorOf(d) };
    case 'session.execution.failed':
      return { type: 'failed', ...errorOf(d) };
    case 'permission.asked':
      return {
        type: 'permission_requested',
        requestId: str(d, 'id'),
        action: str(d, 'action'),
        resources: Array.isArray(d.resources) ? d.resources.map(String) : [],
      };
    case 'session.execution.succeeded':
      return { type: 'succeeded' };
    case 'session.execution.interrupted':
      return { type: 'interrupted', reason: str(d, 'reason') };
    default:
      return null;
  }
}

// --- Server executor ----------------------------------------------------------

export type PermissionDecision = 'once' | 'reject';

export interface OpenCodeServerOptions {
  /** Base URL of a running `opencode` server that serves this run's home. */
  baseUrl: string;
  fetch?: typeof fetch;
  /** Extra headers for every server call, e.g. server auth. */
  headers?: Record<string, string>;
  /** Answers each permission the agent asks for; rejects everything by default. */
  permissionPolicy?: (action: string, resources: readonly string[]) => PermissionDecision;
  /** Major.minor the server must report; defaults to the pinned release. */
  expectedVersion?: string;
  /** After an abort, how long to wait for the server's own `interrupted` before dropping the stream. */
  abortGraceMs?: number;
}

export function openCodeServerExecutor(options: OpenCodeServerOptions): ExecutorPort {
  const doFetch = options.fetch ?? fetch;
  const base = options.baseUrl.replace(/\/+$/, '');
  const policy = options.permissionPolicy ?? (() => 'reject' as const);
  const abortGraceMs = options.abortGraceMs ?? 5_000;
  const expected = (options.expectedVersion ?? OPENCODE_PIN.version)
    .split('.')
    .slice(0, 2)
    .join('.');

  async function call(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<Response> {
    let response: Response;
    try {
      response = await doFetch(`${base}${path}`, {
        method,
        headers: {
          ...options.headers,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      throw new FactoryError(
        'source_unavailable',
        `opencode server unreachable: ${(error as Error).message}`,
        true
      );
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const code =
        response.status === 401 || response.status === 403 ? 'forbidden' : 'source_unavailable';
      throw new FactoryError(
        code,
        `opencode ${method} ${path} → ${response.status} ${text.slice(0, 200)}`,
        response.status >= 500,
        {
          status: response.status,
        }
      );
    }
    return response;
  }

  return {
    type: 'opencode',
    async *execute(request: ExecutionRequest) {
      const info = (await (await call('GET', '/api/info')).json()) as { version?: string };
      const version = String(info.version ?? '');
      if (version.split('.').slice(0, 2).join('.') !== expected)
        throw new FactoryError(
          'missing_capability',
          `opencode server ${version || '?'} is not the pinned ${expected}.x`,
          false,
          {
            version,
            expected,
          }
        );
      const created = (await (
        await call('POST', '/api/session', {
          title: `owf ${request.runId}`,
          location: { directory: request.directory },
          model: { id: request.model, providerID: OPENCODE_PROVIDER_ID },
          metadata: { owfRunId: request.runId },
        })
      ).json()) as { data?: { id?: string } };
      const sessionId = created.data?.id;
      if (!sessionId)
        throw new FactoryError('source_unavailable', 'opencode did not return a session id', true);

      const streamAbort = new AbortController();
      const stream = await call('GET', '/api/event', undefined, streamAbort.signal);
      if (!stream.body)
        throw new FactoryError('source_unavailable', 'opencode event stream has no body', true);
      const messages = parseSse(stream.body);
      yield { type: 'started', sessionId } satisfies ExecutorEvent;
      await call('POST', `/api/session/${sessionId}/prompt`, { text: request.prompt });

      let interruptSent = false;
      let dropStream: ReturnType<typeof setTimeout> | undefined;
      const interrupt = () => {
        if (interruptSent) return;
        interruptSent = true;
        void call('POST', `/api/session/${sessionId}/interrupt`).catch(() => undefined);
        // A server that never confirms the interrupt must not keep this stream open.
        dropStream = setTimeout(() => streamAbort.abort(), abortGraceMs);
      };
      request.signal?.addEventListener('abort', interrupt, { once: true });
      if (request.signal?.aborted) interrupt();
      try {
        try {
          for await (const message of messages) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(message.data);
            } catch {
              continue;
            }
            const event = mapOpenCodeEvent(parsed, sessionId);
            if (!event || event.type === 'started') continue;
            yield event;
            if (event.type === 'permission_requested') {
              await call('POST', `/api/session/${sessionId}/permission/${event.requestId}/reply`, {
                decision: policy(event.action, event.resources),
              });
            }
            if (isTerminal(event)) return;
          }
        } catch (error) {
          yield interruptSent
            ? { type: 'interrupted', reason: 'user' }
            : {
                type: 'failed',
                message: `opencode event stream failed: ${(error as Error).message}`,
              };
          return;
        }
        yield interruptSent
          ? { type: 'interrupted', reason: 'user' }
          : { type: 'failed', message: 'opencode event stream ended before the session finished' };
      } finally {
        clearTimeout(dropStream);
        request.signal?.removeEventListener('abort', interrupt);
        streamAbort.abort();
        await messages.return(undefined);
      }
    },
  };
}
