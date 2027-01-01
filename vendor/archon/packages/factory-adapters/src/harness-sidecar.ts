import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  checkHarnessResult,
  FactoryError,
  type FactoryErrorCode,
  HARNESS_ERROR_CODES,
  HARNESS_PROTOCOL_VERSION,
  type HarnessErrorCode,
  type HarnessManifest,
  type HarnessResult,
  harnessManifestSchema,
  harnessResultSchema,
} from '@archon/factory-contracts';

/**
 * Client for the Harness2 sidecar over an authenticated loopback transport (P11-02).
 *
 * The sidecar is a separate local process. OWF never talks to it unless the workspace
 * enabled it (`enabled: false` refuses every call with `disabled`), and only over plain
 * HTTP to a loopback address: there is nothing to encrypt that leaves the machine, but any
 * local process can open the port, so both directions are authenticated with a shared
 * secret of at least 32 bytes.
 *
 * - Every request carries `x-owf-nonce` (fresh random), `x-owf-timestamp` and
 *   `x-owf-signature` = HMAC-SHA256(secret, `METHOD\nPATH\nnonce\ntimestamp\nbody`).
 * - Every answer must carry `x-owf-signature` = HMAC-SHA256(secret,
 *   `response\nnonce\nstatus\nbody`), bound to the request's nonce, so a process squatting
 *   on the port cannot answer and an old answer cannot be replayed. A missing or wrong
 *   signature is `unauthorized`, even on a 200.
 *
 * A run is cut off at the manifest's `caps.timeoutMs` (`timeout`) or when the caller's
 * signal aborts (`cancelled`); either way the client then asks the sidecar, best effort,
 * to cancel the experiment. A result that does not parse, does not match the schema, or is
 * not an answer to this manifest is `malformed_result`, `scope_violation` or
 * `budget_exceeded`; it is never returned.
 */

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const CANCEL_TIMEOUT_MS = 2000;

const TO_FACTORY: Record<HarnessErrorCode, { code: FactoryErrorCode; retryable: boolean }> = {
  disabled: { code: 'policy_denied', retryable: false },
  unauthorized: { code: 'forbidden', retryable: false },
  timeout: { code: 'retryable', retryable: true },
  cancelled: { code: 'conflict', retryable: false },
  malformed_result: { code: 'validation_failed', retryable: false },
  version_unsupported: { code: 'unsupported_schema_version', retryable: false },
  scope_violation: { code: 'cross_scope_reference', retryable: false },
  budget_exceeded: { code: 'budget_exceeded', retryable: false },
  unavailable: { code: 'source_unavailable', retryable: true },
  sidecar_failed: { code: 'internal', retryable: false },
};

export function harnessError(
  code: HarnessErrorCode,
  message: string,
  details: Record<string, unknown> = {}
): FactoryError {
  const m = TO_FACTORY[code];
  return new FactoryError(m.code, message, m.retryable, { harnessCode: code, ...details });
}

/** The harness code of an error thrown by this client, if it is one. */
export function harnessCodeOf(error: unknown): HarnessErrorCode | undefined {
  if (!(error instanceof FactoryError)) return undefined;
  const c = error.details?.harnessCode;
  return typeof c === 'string' && (HARNESS_ERROR_CODES as readonly string[]).includes(c)
    ? (c as HarnessErrorCode)
    : undefined;
}

export function signRequest(
  secret: string,
  method: string,
  path: string,
  nonce: string,
  timestamp: string,
  body: string
): string {
  return createHmac('sha256', secret)
    .update(`${method}\n${path}\n${nonce}\n${timestamp}\n${body}`)
    .digest('hex');
}

export function signResponse(secret: string, nonce: string, status: number, body: string): string {
  return createHmac('sha256', secret)
    .update(`response\n${nonce}\n${status}\n${body}`)
    .digest('hex');
}

function sameHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface HarnessSidecarOptions {
  /** Off unless the workspace enabled the sidecar. */
  enabled: boolean;
  /** `http://127.0.0.1:<port>`, `http://[::1]:<port>` or `http://localhost:<port>`. */
  endpoint: string;
  /** Shared secret, at least 32 characters; never logged or sent. */
  secret: string;
  fetch?: typeof fetch;
  clock?: () => Date;
}

export interface HarnessSidecar {
  health(): Promise<{ protocolVersion: number }>;
  run(manifest: HarnessManifest, options?: { signal?: AbortSignal }): Promise<HarnessResult>;
}

export function harnessSidecar(options: HarnessSidecarOptions): HarnessSidecar {
  const doFetch = options.fetch ?? fetch;
  const clock = options.clock ?? (() => new Date());
  let base: URL | undefined;
  if (options.enabled) {
    try {
      base = new URL(options.endpoint);
    } catch {
      throw harnessError('disabled', 'harness sidecar endpoint is not a URL');
    }
    if (base.protocol !== 'http:' || !LOOPBACK.has(base.hostname) || base.pathname !== '/')
      throw harnessError(
        'disabled',
        'harness sidecar must be a loopback http://host:port endpoint',
        {
          endpoint: options.endpoint,
        }
      );
    if (options.secret.length < 32)
      throw harnessError('disabled', 'harness sidecar secret is shorter than 32 characters');
  }

  function requireEnabled(): URL {
    if (!base)
      throw harnessError('disabled', 'the harness sidecar is not enabled for this workspace');
    return base;
  }

  async function call(
    method: 'GET' | 'POST',
    path: string,
    body: string,
    signal: AbortSignal
  ): Promise<{ status: number; text: string }> {
    const url = new URL(path, requireEnabled());
    const nonce = randomBytes(16).toString('hex');
    const timestamp = clock().toISOString();
    let res: Response;
    try {
      res = await doFetch(url, {
        method,
        body: method === 'POST' ? body : undefined,
        signal,
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          'x-owf-nonce': nonce,
          'x-owf-timestamp': timestamp,
          'x-owf-signature': signRequest(
            options.secret,
            method,
            url.pathname,
            nonce,
            timestamp,
            body
          ),
        },
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw harnessError('unavailable', `harness sidecar unreachable: ${(error as Error).message}`);
    }
    const buf = await readCapped(res);
    const text = new TextDecoder().decode(buf);
    const sig = res.headers.get('x-owf-signature') ?? '';
    if (!sig || !sameHex(sig, signResponse(options.secret, nonce, res.status, text)))
      throw harnessError(
        'unauthorized',
        `harness sidecar answer to ${path} is not signed with the shared secret`,
        {
          status: res.status,
        }
      );
    return { status: res.status, text };
  }

  function failFromStatus(status: number, text: string): never {
    let code: HarnessErrorCode | undefined;
    let message = '';
    try {
      const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } };
      const c = parsed.error?.code;
      if (typeof c === 'string' && (HARNESS_ERROR_CODES as readonly string[]).includes(c))
        code = c as HarnessErrorCode;
      if (typeof parsed.error?.message === 'string') message = parsed.error.message.slice(0, 500);
    } catch {
      // not JSON: fall through to the status
    }
    if (status === 401 || status === 403) code = 'unauthorized';
    code ??= status >= 500 ? 'unavailable' : 'sidecar_failed';
    throw harnessError(code, `harness sidecar answered ${status}${message ? `: ${message}` : ''}`, {
      status,
    });
  }

  async function cancel(experimentId: string): Promise<void> {
    const ctl = AbortSignal.timeout(CANCEL_TIMEOUT_MS);
    try {
      await call('POST', `/v1/experiments/${experimentId}/cancel`, '', ctl);
    } catch {
      // best effort: the sidecar's own timeout still bounds the experiment
    }
  }

  return {
    async health() {
      requireEnabled();
      const { status, text } = await call(
        'GET',
        '/v1/health',
        '',
        AbortSignal.timeout(CANCEL_TIMEOUT_MS * 5)
      );
      if (status !== 200) failFromStatus(status, text);
      let v: unknown;
      try {
        v = (JSON.parse(text) as { protocolVersion?: unknown }).protocolVersion;
      } catch {
        throw harnessError('malformed_result', 'harness sidecar health answer is not JSON');
      }
      if (v !== HARNESS_PROTOCOL_VERSION)
        throw harnessError(
          'version_unsupported',
          `harness sidecar speaks protocol ${String(v)}, OWF speaks ${HARNESS_PROTOCOL_VERSION}`
        );
      return { protocolVersion: v };
    },

    async run(input, runOptions = {}) {
      requireEnabled();
      const parsed = harnessManifestSchema.safeParse(input);
      if (!parsed.success)
        throw new FactoryError(
          'validation_failed',
          `invalid harness manifest: ${parsed.error.message}`
        );
      const manifest = parsed.data;
      if (runOptions.signal?.aborted)
        throw harnessError('cancelled', 'harness experiment cancelled before it started');

      const timer = AbortSignal.timeout(manifest.caps.timeoutMs);
      const signal = runOptions.signal ? AbortSignal.any([timer, runOptions.signal]) : timer;
      let answer: { status: number; text: string };
      try {
        answer = await call('POST', '/v1/experiments', JSON.stringify(manifest), signal);
      } catch (error) {
        if (!signal.aborted) throw error;
        await cancel(manifest.experimentId);
        if (runOptions.signal?.aborted)
          throw harnessError('cancelled', 'harness experiment cancelled', {
            experimentId: manifest.experimentId,
          });
        throw harnessError('timeout', `harness experiment exceeded ${manifest.caps.timeoutMs} ms`, {
          experimentId: manifest.experimentId,
        });
      }
      if (answer.status !== 200) failFromStatus(answer.status, answer.text);

      let json: unknown;
      try {
        json = JSON.parse(answer.text);
      } catch {
        throw harnessError('malformed_result', 'harness sidecar result is not JSON');
      }
      const version = (json as { protocolVersion?: unknown } | null)?.protocolVersion;
      if (version !== undefined && version !== HARNESS_PROTOCOL_VERSION)
        throw harnessError(
          'version_unsupported',
          `harness result uses protocol ${String(version)}`
        );
      const result = harnessResultSchema.safeParse(json);
      if (!result.success)
        throw harnessError(
          'malformed_result',
          `harness result does not match the schema: ${result.error.message.slice(0, 1000)}`
        );
      const problems = checkHarnessResult(manifest, result.data);
      if (problems.length > 0) {
        const codes = new Set(problems.map(p => p.code));
        const code: HarnessErrorCode =
          codes.has('category_not_permitted') || codes.has('wrong_parent')
            ? 'scope_violation'
            : codes.has('over_budget')
              ? 'budget_exceeded'
              : 'malformed_result';
        throw harnessError(
          code,
          `harness result does not answer this manifest: ${problems.map(p => p.code).join(', ')}`,
          {
            problems,
          }
        );
      }
      return result.data;
    },
  };
}

async function readCapped(res: Response): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > MAX_RESPONSE_BYTES)
    throw harnessError('malformed_result', 'harness sidecar answer is too large');
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > MAX_RESPONSE_BYTES)
    throw harnessError('malformed_result', 'harness sidecar answer is too large');
  return buf;
}
