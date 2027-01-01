import { randomBytes, timingSafeEqual } from 'node:crypto';
import { FactoryError } from '@archon/factory-contracts';
import type { ResolvedProfile } from './profile';
import { inferenceSlotKeys, type PermitPool } from './slots';

/**
 * A loopback OpenAI-compatible gateway in front of one profile. An opaque
 * executor (OpenCode, any CLI that only takes a base URL) is pointed at it, so
 * OWF sees every model request even though it cannot see inside the agent:
 *
 * - each request takes an inference permit for the model in its body and holds
 *   it until the response, streamed or not, has been fully read or the client
 *   went away; nothing is held between requests;
 * - the provider credential is added here and never leaves OWF: the client
 *   authenticates with a per-gateway token instead;
 * - an unknown model is refused before anything is sent upstream.
 *
 * GET requests (model listings) pass without a permit: they are not inference.
 */

export interface InferenceGateway {
  readonly url: string;
  /** Bearer token the client must send; give it to the executor, not the provider key. */
  readonly token: string;
  readonly requests: { forwarded: number; refused: number };
  stop(): Promise<void>;
}

const HOP_HEADERS = new Set([
  'host',
  'authorization',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'accept-encoding',
]);
const RESPONSE_DROP = new Set([
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'connection',
]);

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function refuse(status: number, code: string, message: string): Response {
  return Response.json({ error: { type: code, code, message } }, { status });
}

export function startInferenceGateway(options: {
  pool: PermitPool;
  profile: ResolvedProfile;
  /** Project the permits are charged to (fairness across projects). */
  project: string;
  priority?: number;
  fetch?: typeof fetch;
}): InferenceGateway {
  const { pool, profile } = options;
  const upstreamFetch = options.fetch ?? fetch;
  const token = randomBytes(24).toString('base64url');
  const base = profile.profile.endpoint.replace(/\/+$/, '');
  const counters = { forwarded: 0, refused: 0 };

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const auth = req.headers.get('authorization') ?? '';
      if (!sameToken(auth.replace(/^Bearer /, ''), token)) {
        counters.refused += 1;
        return refuse(401, 'unauthorized', 'gateway token required');
      }
      const url = new URL(req.url);
      // The gateway mirrors the endpoint: `<gateway>/chat/completions` → `<endpoint>/chat/completions`.
      const target = `${base}${url.pathname}${url.search}`;
      const headers = new Headers();
      req.headers.forEach((value, name) => {
        if (!HOP_HEADERS.has(name.toLowerCase())) headers.set(name, value);
      });
      for (const [name, value] of Object.entries(profile.authHeaders())) headers.set(name, value);

      if (req.method === 'GET') {
        counters.forwarded += 1;
        const upstream = await upstreamFetch(target, {
          method: 'GET',
          headers,
          signal: req.signal,
        });
        return new Response(upstream.body, {
          status: upstream.status,
          headers: responseHeaders(upstream),
        });
      }

      const body = await req.text();
      let model: unknown;
      try {
        model = (JSON.parse(body) as { model?: unknown }).model;
      } catch {
        model = undefined;
      }
      if (typeof model !== 'string' || !profile.profile.models.some(m => m.id === model)) {
        counters.refused += 1;
        return refuse(
          400,
          'missing_capability',
          `model ${String(model)} is not on profile ${profile.id}`
        );
      }

      let permit: Awaited<ReturnType<PermitPool['acquire']>>;
      try {
        permit = await pool.acquire({
          keys: inferenceSlotKeys(profile.profile, model),
          project: options.project,
          priority: options.priority ?? 0,
          signal: req.signal,
          label: `gateway ${profile.id}`,
        });
      } catch (error) {
        counters.refused += 1;
        return refuse(
          499,
          'cancelled',
          error instanceof FactoryError ? error.message : 'cancelled'
        );
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        permit.release();
      };
      req.signal.addEventListener('abort', release, { once: true });

      let upstream: Response;
      try {
        upstream = await upstreamFetch(target, {
          method: req.method,
          headers,
          body,
          signal: req.signal,
        });
      } catch (error) {
        release();
        return refuse(502, 'upstream_unavailable', profile.redact((error as Error).message));
      }
      counters.forwarded += 1;
      if (!upstream.body) {
        release();
        return new Response(null, { status: upstream.status, headers: responseHeaders(upstream) });
      }
      const reader = upstream.body.getReader();
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { value, done } = await reader.read();
            if (done) {
              release();
              controller.close();
              return;
            }
            controller.enqueue(value);
          } catch (error) {
            release();
            controller.error(error);
          }
        },
        async cancel(reason) {
          release();
          await reader.cancel(reason).catch(() => undefined);
        },
      });
      return new Response(stream, { status: upstream.status, headers: responseHeaders(upstream) });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    token,
    requests: counters,
    async stop() {
      await server.stop(true);
    },
  };
}

function responseHeaders(upstream: Response): Headers {
  const headers = new Headers();
  upstream.headers.forEach((value, name) => {
    if (!RESPONSE_DROP.has(name.toLowerCase())) headers.set(name, value);
  });
  return headers;
}
