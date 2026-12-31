import { FactoryError, type FactoryErrorCode } from '@archon/factory-contracts';
import {
  ATELIER_ERROR_CODES,
  ATELIER_REFUSED_TOOLS,
  atelierMappedTools,
} from './atelier-capabilities';

/**
 * A minimal client for Atelier's MCP server (P05-02).
 *
 * It speaks stateless Streamable HTTP: each call is one JSON-RPC `tools/call`
 * POST with a bearer token and a JSON response, which Atelier serves without an
 * `initialize` session. It calls only the tools the capability map names and
 * refuses everything else before a request leaves the process.
 */

export interface AtelierMcpOptions {
  /** The MCP endpoint, e.g. `https://atelier.example/mcp`. */
  endpoint: string;
  /** A token with `mcp:read` (and `mcp:write` to write back). Never logged or echoed. */
  token: string;
  fetch?: typeof fetch;
  /** Per-call timeout; defaults to 30 s. */
  timeoutMs?: number;
}

export type AtelierToolResult = Record<string, unknown>;

const REFUSED = new Set(Object.keys(ATELIER_REFUSED_TOOLS));

export class AtelierMcpClient {
  private readonly endpoint: string;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly allowed = new Set(atelierMappedTools());
  private nextId = 1;

  constructor(options: AtelierMcpOptions) {
    let url: URL;
    try {
      url = new URL(options.endpoint);
    } catch {
      throw new FactoryError('validation_failed', 'Atelier endpoint is not a URL', false);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new FactoryError('validation_failed', 'Atelier endpoint must be http(s)', false);
    }
    if (!options.token)
      throw new FactoryError('validation_failed', 'Atelier token is empty', false);
    this.endpoint = url.toString();
    this.token = options.token;
    this.fetchFn = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** Calls one mapped tool and returns its `structuredContent`. */
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<AtelierToolResult> {
    if (REFUSED.has(name)) {
      throw new FactoryError('policy_denied', `OWF never calls ${name}`, false, {
        tool: name,
        reason: ATELIER_REFUSED_TOOLS[name as keyof typeof ATELIER_REFUSED_TOOLS],
      });
    }
    if (!this.allowed.has(name)) {
      throw new FactoryError(
        'policy_denied',
        `${name} is not in the Atelier capability map`,
        false,
        {
          tool: name,
        }
      );
    }
    const id = this.nextId++;
    let response: Response;
    try {
      response = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new FactoryError(
        'source_unavailable',
        `Atelier is unreachable: ${this.redact(error)}`,
        true,
        {
          tool: name,
        }
      );
    }
    return this.read(name, response);
  }

  private async read(name: string, response: Response): Promise<AtelierToolResult> {
    const text = await response.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    const record = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

    if (response.status === 401) {
      // Atelier answers `unauthorized` (no token) or `invalid_token` (expired, revoked, wrong).
      const reason = typeof record.error === 'string' ? record.error : 'unauthorized';
      throw new FactoryError(
        'forbidden',
        'Atelier rejected the token; an administrator must issue a new one',
        false,
        { tool: name, reason, renewal: 'manual' }
      );
    }
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      throw new FactoryError('retryable', 'Atelier rate limit reached', true, {
        tool: name,
        ...(Number.isFinite(seconds) && seconds > 0 ? { retryAfterMs: seconds * 1000 } : {}),
      });
    }
    if (response.status === 403) {
      throw new FactoryError('forbidden', 'Atelier refused the request', false, { tool: name });
    }
    if (!response.ok) {
      throw new FactoryError(
        'source_unavailable',
        `Atelier answered HTTP ${response.status}`,
        response.status >= 500,
        { tool: name, status: response.status }
      );
    }

    if (record.error && typeof record.error === 'object') {
      const rpc = record.error as { code?: unknown; message?: unknown };
      throw new FactoryError(
        'source_unavailable',
        `Atelier JSON-RPC error ${String(rpc.code)}`,
        false,
        {
          tool: name,
          rpcCode: rpc.code,
        }
      );
    }
    const result = record.result as
      | { isError?: boolean; structuredContent?: Record<string, unknown> }
      | undefined;
    if (!result || typeof result !== 'object') {
      throw new FactoryError('source_unavailable', 'Atelier returned no tool result', false, {
        tool: name,
      });
    }
    const structured = result.structuredContent ?? {};
    if (result.isError) {
      const error = (structured.error ?? {}) as {
        code?: unknown;
        message?: unknown;
        requestId?: unknown;
      };
      const atelierCode = typeof error.code === 'string' ? error.code : 'UNKNOWN';
      const code: FactoryErrorCode =
        ATELIER_ERROR_CODES[atelierCode as keyof typeof ATELIER_ERROR_CODES] ?? 'internal';
      throw new FactoryError(
        code,
        typeof error.message === 'string' ? this.redact(error.message) : atelierCode,
        code === 'retryable',
        {
          tool: name,
          atelierCode,
          ...(typeof error.requestId === 'string' ? { requestId: error.requestId } : {}),
        }
      );
    }
    return structured;
  }

  private redact(value: unknown): string {
    const text = value instanceof Error ? value.message : String(value);
    return text.split(this.token).join('[redacted]');
  }
}
