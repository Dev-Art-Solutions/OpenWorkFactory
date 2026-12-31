import { afterEach, describe, expect, test } from 'bun:test';
import {
  FactoryError,
  type HarnessManifest,
  type HarnessResult,
  newId,
} from '@archon/factory-contracts';
import { harnessCodeOf, harnessSidecar, signRequest, signResponse } from './harness-sidecar';

const SECRET = 's'.repeat(40);

type Mode =
  | 'ok'
  | 'not_json'
  | 'bad_schema'
  | 'wrong_experiment'
  | 'forbidden_category'
  | 'over_budget'
  | 'adopt_unknown'
  | 'unsigned'
  | 'wrong_key'
  | 'replayed'
  | 'hang'
  | 'error_budget'
  | 'crash'
  | 'forbid'
  | 'v2';

interface Fake {
  url: string;
  seen: { path: string; authed: boolean }[];
  cancelled: string[];
  stop: () => void;
}

const fakes: Fake[] = [];
afterEach(() => {
  for (const f of fakes.splice(0)) f.stop();
});

/** A fake sidecar on 127.0.0.1 that checks OWF's signature and answers per `mode`. */
function fakeSidecar(mode: Mode): Fake {
  const seen: Fake['seen'] = [];
  const cancelled: string[] = [];
  let lastNonce = '';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === 'POST' ? await req.text() : '';
      const nonce = req.headers.get('x-owf-nonce') ?? '';
      const ts = req.headers.get('x-owf-timestamp') ?? '';
      const authed =
        req.headers.get('x-owf-signature') ===
        signRequest(SECRET, req.method, url.pathname, nonce, ts, body);
      seen.push({ path: url.pathname, authed });
      const reply = (status: number, payload: string, key = SECRET, useNonce = nonce) =>
        new Response(payload, {
          status,
          headers:
            mode === 'unsigned'
              ? {}
              : { 'x-owf-signature': signResponse(key, useNonce, status, payload) },
        });
      if (!authed)
        return reply(
          401,
          JSON.stringify({ error: { code: 'unauthorized', message: 'bad signature' } })
        );
      if (url.pathname.endsWith('/cancel')) {
        cancelled.push(url.pathname.split('/')[3] ?? '');
        return reply(200, '{}');
      }
      if (url.pathname === '/v1/health')
        return reply(200, JSON.stringify({ protocolVersion: mode === 'v2' ? 2 : 1 }));
      const manifest = JSON.parse(body) as HarnessManifest;
      const prior = lastNonce;
      lastNonce = nonce;
      const good = result(manifest);
      switch (mode) {
        case 'hang':
          await new Promise(r => setTimeout(r, 5000));
          return reply(200, JSON.stringify(good));
        case 'not_json':
          return reply(200, '{"protocolVersion":1, candidates: [');
        case 'bad_schema':
          return reply(200, JSON.stringify({ ...good, candidates: [{ label: 'c1' }] }));
        case 'wrong_experiment':
          return reply(200, JSON.stringify({ ...good, experimentId: newId() }));
        case 'forbidden_category':
          return reply(
            200,
            JSON.stringify({
              ...good,
              candidates: [{ ...good.candidates[0], editCategories: ['skills', 'plugins'] }],
            })
          );
        case 'over_budget':
          return reply(200, JSON.stringify({ ...good, metrics: { costUsd: 99, rollouts: 4 } }));
        case 'adopt_unknown':
          return reply(200, JSON.stringify({ ...good, recommended: 'ghost' }));
        case 'wrong_key':
          return reply(200, JSON.stringify(good), 'k'.repeat(40));
        case 'replayed':
          return reply(200, JSON.stringify(good), SECRET, prior || 'stale');
        case 'error_budget':
          return reply(
            409,
            JSON.stringify({ error: { code: 'budget_exceeded', message: 'k too large' } })
          );
        case 'forbid':
          return reply(403, 'forbidden');
        case 'crash':
          return reply(500, 'Traceback (most recent call last): ...');
        case 'v2':
          return reply(200, JSON.stringify({ ...good, protocolVersion: 2 }));
        default:
          return reply(200, JSON.stringify(good));
      }
    },
  });
  const fake = {
    url: `http://127.0.0.1:${server.port}`,
    seen,
    cancelled,
    stop: () => server.stop(true),
  };
  fakes.push(fake);
  return fake;
}

function manifest(over: Partial<HarnessManifest> = {}): HarnessManifest {
  return {
    protocolVersion: 1,
    experimentId: newId(),
    workspaceId: newId(),
    projectId: newId(),
    role: { id: 'engineer', version: 3 },
    snapshot: { ref: 'snapshot://ctx/1', sha256: 'a'.repeat(64) },
    baselineRunIds: [newId()],
    editCategories: ['system_prompt', 'skills'],
    caps: { k: 2, maxCostUsd: 5, timeoutMs: 60_000 },
    evaluationSuiteRefs: ['suite://engineer/regression'],
    modelSlotRef: 'slot://local/inkling',
    issuedAt: '2027-01-01T00:00:00.000Z',
    ...over,
  };
}

function result(m: HarnessManifest): HarnessResult {
  return {
    protocolVersion: 1,
    experimentId: m.experimentId,
    status: 'completed',
    candidates: [
      {
        label: 'c1',
        parent: m.role,
        editCategories: ['skills'],
        diffSha256: 'b'.repeat(64),
        treeSha256: 'c'.repeat(64),
        artifactRef: 'artifact://harness/c1',
      },
    ],
    probes: [
      { candidate: 'baseline', runRef: 'run://b', delivered: true, metrics: { score: 0.5 } },
      { candidate: 'c1', runRef: 'run://c1', delivered: true, metrics: { score: 0.7 } },
    ],
    metrics: { costUsd: 1.25, rollouts: 6 },
    reflection: 'c1 adds a test-first skill',
    recommendation: 'adopt',
    recommended: 'c1',
    errors: [],
  };
}

async function failure(
  p: Promise<unknown>
): Promise<{ harness?: string; code?: string; retryable?: boolean }> {
  try {
    await p;
  } catch (error) {
    if (!(error instanceof FactoryError)) throw error;
    return { harness: harnessCodeOf(error), code: error.code, retryable: error.retryable };
  }
  throw new Error('expected a failure');
}

describe('harness sidecar transport', () => {
  test('disabled by default; enabled only for a loopback endpoint with a long secret', async () => {
    const off = harnessSidecar({ enabled: false, endpoint: 'http://example.com', secret: '' });
    expect(await failure(off.run(manifest()))).toEqual({
      harness: 'disabled',
      code: 'policy_denied',
      retryable: false,
    });
    expect(await failure(off.health())).toMatchObject({ harness: 'disabled' });
    for (const endpoint of [
      'http://10.0.0.5:9000',
      'https://127.0.0.1:9000',
      'http://127.0.0.1:9000/x',
      'nope',
    ])
      expect(() => harnessSidecar({ enabled: true, endpoint, secret: SECRET })).toThrow(
        FactoryError
      );
    expect(() =>
      harnessSidecar({ enabled: true, endpoint: 'http://127.0.0.1:1', secret: 'short' })
    ).toThrow(/32 characters/);
    expect(() =>
      harnessSidecar({ enabled: true, endpoint: 'http://[::1]:9000', secret: SECRET })
    ).not.toThrow();
  });

  test('a signed, in-scope result comes back; the request was authenticated', async () => {
    const fake = fakeSidecar('ok');
    const client = harnessSidecar({ enabled: true, endpoint: fake.url, secret: SECRET });
    expect(await client.health()).toEqual({ protocolVersion: 1 });
    const m = manifest();
    const r = await client.run(m);
    expect(r.experimentId).toBe(m.experimentId);
    expect(r.recommended).toBe('c1');
    expect(fake.seen.every(s => s.authed)).toBe(true);
    // An invalid manifest never leaves OWF.
    const bad = { ...manifest(), editCategories: ['permissions'] } as unknown as HarnessManifest;
    expect(await failure(client.run(bad))).toMatchObject({ code: 'validation_failed' });
    const noGate = { ...manifest(), editCategories: ['guardrails'] } as unknown as HarnessManifest;
    expect(await failure(client.run(noGate))).toMatchObject({ code: 'validation_failed' });
    expect(fake.seen.filter(s => s.path === '/v1/experiments')).toHaveLength(1);
  });

  test('malformed or out-of-scope results are refused with typed codes', async () => {
    const cases: [Mode, string, string][] = [
      ['not_json', 'malformed_result', 'validation_failed'],
      ['bad_schema', 'malformed_result', 'validation_failed'],
      ['wrong_experiment', 'malformed_result', 'validation_failed'],
      ['adopt_unknown', 'malformed_result', 'validation_failed'],
      ['forbidden_category', 'scope_violation', 'cross_scope_reference'],
      ['over_budget', 'budget_exceeded', 'budget_exceeded'],
      ['v2', 'version_unsupported', 'unsupported_schema_version'],
      ['error_budget', 'budget_exceeded', 'budget_exceeded'],
      ['crash', 'unavailable', 'source_unavailable'],
      ['forbid', 'unauthorized', 'forbidden'],
    ];
    for (const [mode, harness, code] of cases) {
      const fake = fakeSidecar(mode);
      const client = harnessSidecar({ enabled: true, endpoint: fake.url, secret: SECRET });
      expect({ mode, ...(await failure(client.run(manifest()))) }).toMatchObject({
        mode,
        harness,
        code,
      });
    }
    const v2 = harnessSidecar({ enabled: true, endpoint: fakeSidecar('v2').url, secret: SECRET });
    expect(await failure(v2.health())).toMatchObject({ harness: 'version_unsupported' });
  });

  test('answers that are unsigned, signed with another key or replayed are unauthorized; so is a wrong OWF key', async () => {
    for (const mode of ['unsigned', 'wrong_key', 'replayed'] as Mode[]) {
      const client = harnessSidecar({
        enabled: true,
        endpoint: fakeSidecar(mode).url,
        secret: SECRET,
      });
      if (mode === 'replayed') await client.run(manifest()).catch(() => undefined); // primes a nonce
      expect({ mode, ...(await failure(client.run(manifest()))) }).toMatchObject({
        mode,
        harness: 'unauthorized',
        code: 'forbidden',
      });
    }
    const fake = fakeSidecar('ok');
    const wrong = harnessSidecar({ enabled: true, endpoint: fake.url, secret: 'w'.repeat(40) });
    // The fake signs its 401 with the real key, which the client cannot verify either way.
    expect(await failure(wrong.run(manifest()))).toMatchObject({ harness: 'unauthorized' });
    expect(fake.seen.at(-1)?.authed).toBe(false);
  });

  test('timeout and cancel cut the call off and ask the sidecar to cancel; unreachable is retryable', async () => {
    const fake = fakeSidecar('hang');
    const client = harnessSidecar({ enabled: true, endpoint: fake.url, secret: SECRET });
    const slow = manifest({ caps: { k: 1, maxCostUsd: 1, timeoutMs: 1000 } });
    const started = Date.now();
    expect(await failure(client.run(slow))).toEqual({
      harness: 'timeout',
      code: 'retryable',
      retryable: true,
    });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(fake.cancelled).toEqual([slow.experimentId]);

    const ctl = new AbortController();
    const m = manifest();
    const pending = client.run(m, { signal: ctl.signal });
    setTimeout(() => ctl.abort(), 100);
    expect(await failure(pending)).toMatchObject({ harness: 'cancelled', code: 'conflict' });
    expect(fake.cancelled).toContain(m.experimentId);

    const already = new AbortController();
    already.abort();
    const before = fake.seen.length;
    expect(await failure(client.run(manifest(), { signal: already.signal }))).toMatchObject({
      harness: 'cancelled',
    });
    expect(fake.seen.length).toBe(before); // nothing was sent, not even a cancel

    fake.stop();
    expect(await failure(client.run(manifest()))).toMatchObject({
      harness: 'unavailable',
      retryable: true,
    });
  });
});
