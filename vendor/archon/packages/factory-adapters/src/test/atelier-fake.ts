/**
 * An in-process stand-in for Atelier's MCP server, built from the contract
 * fixture. It answers stateless JSON-RPC `tools/call` POSTs the way Atelier's
 * server does: bearer auth (401 `unauthorized` / `invalid_token`), tool results
 * as `structuredContent`, tool errors as `isError` with `structuredContent.error`,
 * a tool missing from the fixture as a JSON-RPC error, and required arguments
 * checked against the fixture's input schema. It is a fixture, not Atelier:
 * behaviour beyond the recorded contract belongs to the handlers a test passes.
 */
import contract from './fixtures/atelier-mcp-contract.json';

export interface FakeAtelierIdentity {
  userId: string;
  organizationId: string;
  roleSlug: string;
  clientId: string;
  scopes: string[];
}

export type FakeToolHandler = (args: Record<string, unknown>) => unknown | Promise<unknown>;

/** Thrown by a handler to answer with an Atelier tool error. */
export class FakeAtelierToolError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export interface FakeAtelierOptions {
  token: string;
  identity: FakeAtelierIdentity;
  /** Tools the token may call; defaults to every fixture tool its scopes reach. */
  tools?: string[];
  impersonating?: boolean;
  handlers?: Record<string, FakeToolHandler>;
}

export interface FakeAtelierCall {
  name: string;
  args: Record<string, unknown>;
  authorization: string | null;
}

interface FixtureTool {
  name: string;
  oauthScopes: string[];
  inputSchema: { required?: string[] };
}
const FIXTURE = new Map(
  (contract.tools as unknown as FixtureTool[]).map(tool => [tool.name, tool])
);

export interface FakeAtelier {
  url: string;
  calls: FakeAtelierCall[];
  /** Next N requests answer 429 with Retry-After. */
  rateLimit(count: number, retryAfterSeconds?: number): void;
  setToken(token: string): void;
  setIdentity(identity: Partial<FakeAtelierIdentity>): void;
  stop(): Promise<void>;
}

export function startFakeAtelier(options: FakeAtelierOptions): FakeAtelier {
  let token = options.token;
  const identity = { ...options.identity };
  const calls: FakeAtelierCall[] = [];
  let limited = 0;
  let retryAfter = 60;

  const reachable = () =>
    options.tools ??
    [...FIXTURE.values()]
      .filter(tool => tool.oauthScopes.every(scope => identity.scopes.includes(scope)))
      .map(tool => tool.name);

  const builtin: Record<string, FakeToolHandler> = {
    atelier_capabilities_get: () => ({
      user: { id: identity.userId, name: 'OWF agent', email: 'agent@example.invalid' },
      organization: { id: identity.organizationId, name: 'Example', slug: 'example' },
      role: { slug: identity.roleSlug, name: identity.roleSlug },
      oauth: { clientId: identity.clientId, scopes: identity.scopes },
      tools: reachable(),
    }),
    atelier_me_get: () => ({
      id: identity.userId,
      role: identity.roleSlug,
      organizationId: identity.organizationId,
      isSuperAdmin: false,
      impersonating: Boolean(options.impersonating),
    }),
  };

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (limited > 0) {
        limited--;
        return json(429, { error: 'rate_limited' }, { 'retry-after': String(retryAfter) });
      }
      const authorization = request.headers.get('authorization');
      if (!authorization) return json(401, { error: 'unauthorized' });
      if (authorization !== `Bearer ${token}`) return json(401, { error: 'invalid_token' });

      const message = (await request.json()) as {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      const id = message.id ?? null;
      if (message.method !== 'tools/call' || typeof message.params?.name !== 'string') {
        return json(200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'Method not found' },
        });
      }
      const name = message.params.name;
      const args = message.params.arguments ?? {};
      calls.push({ name, args, authorization });

      const tool = FIXTURE.get(name);
      if (!tool || !reachable().includes(name)) {
        return json(200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${name}` },
        });
      }
      const toolError = (code: string, text: string) =>
        json(200, {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `${code}: ${text}` }],
            structuredContent: { error: { code, message: text } },
          },
        });
      for (const field of tool.inputSchema.required ?? []) {
        if (args[field] === undefined)
          return toolError('VALIDATION_ERROR', `${field} is required.`);
      }
      const handler = options.handlers?.[name] ?? builtin[name];
      if (!handler) return toolError('NOT_IMPLEMENTED', `${name} has no fake handler`);
      try {
        const value = await handler(args);
        const structured: Record<string, unknown> =
          value && typeof value === 'object' && !Array.isArray(value)
            ? { ...(value as Record<string, unknown>) }
            : { value };
        if (options.impersonating) {
          structured._atelierExecutionContext = {
            impersonating: true,
            organizationId: identity.organizationId,
            organizationName: 'Example',
          };
        }
        return json(200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(value) }],
            structuredContent: structured,
          },
        });
      } catch (error) {
        if (error instanceof FakeAtelierToolError) return toolError(error.code, error.message);
        return toolError('INTERNAL_ERROR', 'Internal error');
      }
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    calls,
    rateLimit(count, seconds = 60) {
      limited = count;
      retryAfter = seconds;
    },
    setToken(value) {
      token = value;
    },
    setIdentity(patch) {
      Object.assign(identity, patch);
    },
    async stop() {
      await server.stop(true);
    },
  };
}
