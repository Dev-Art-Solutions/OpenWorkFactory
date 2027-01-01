import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import contract from './fixtures/opencode-2.7.0-contract.json';
import { collectExecution, type ExecutorEvent, fakeExecutor } from './executor';
import {
  mapOpenCodeEvent,
  OPENCODE_KEY_ENV,
  OPENCODE_PIN,
  openCodeConfig,
  openCodeServerExecutor,
  prepareOpenCodeWorkspace,
} from './opencode';
import { parseProfile, resolveProfile } from './profile';
import { parseSse } from './sse';

const SECRET = 'sk-opencode-test-0123456789abcdef';
const roots: string[] = [];
const servers: { stop(force?: boolean): void }[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const root of roots.splice(0)) await removeTempTree(root);
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'owf-opencode-'));
  roots.push(root);
  return root;
}

async function profile() {
  return resolveProfile(
    parseProfile({
      id: 'hub',
      type: 'inferhub-coordinator',
      endpoint: 'https://hub.example.com/v1',
      privacy: 'trusted-private',
      models: [{ id: 'qwen3-coder', capabilities: ['streaming', 'tool_calling', 'code'] }],
      auth: { secret: 'env:OWF_TEST_KEY' },
    }),
    { resolve: async () => SECRET }
  );
}

const SESSION = 'ses_test1';
const MSG = 'msg_1';

/** A V2 event as the published contract shapes it. */
function v2(type: string, data: Record<string, unknown>) {
  return { id: `evt_${type}`, created: 1, type, data: { sessionID: SESSION, ...data } };
}

const SCRIPT = [
  v2('session.execution.started', {}),
  v2('session.text.delta', { assistantMessageID: MSG, ordinal: 0, delta: 'Read' }),
  v2('session.text.delta', { assistantMessageID: MSG, ordinal: 0, delta: 'ing' }),
  v2('session.text.ended', { assistantMessageID: MSG, ordinal: 0, text: 'Reading' }),
  v2('session.tool.input.started', { assistantMessageID: MSG, id: 'call_1', name: 'read' }),
  v2('session.tool.called', {
    assistantMessageID: MSG,
    id: 'call_1',
    input: { path: 'a.ts' },
    executed: true,
  }),
  v2('session.tool.success', {
    assistantMessageID: MSG,
    id: 'call_1',
    content: [{ type: 'text', text: 'ok' }],
    executed: true,
  }),
  v2('permission.asked', { id: 'per_1', action: 'shell', resources: ['rm -rf /'] }),
  v2('session.step.failed', {
    assistantMessageID: MSG,
    error: { type: 'api', message: 'busy', status: 429, retryAfterMs: 50 },
    cost: 0,
    tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }),
  v2('session.step.ended', {
    assistantMessageID: MSG,
    finish: 'stop',
    cost: 0.01,
    tokens: { input: 120, output: 30, reasoning: 5, cache: { read: 0, write: 0 } },
  }),
  {
    id: 'evt_other',
    created: 1,
    type: 'session.text.ended',
    data: { sessionID: 'ses_other', assistantMessageID: MSG, ordinal: 0, text: 'not ours' },
  },
  { id: 'evt_new', created: 1, type: 'session.some.future.event', data: { sessionID: SESSION } },
  v2('session.execution.succeeded', {}),
];

type Recorded = { method: string; path: string; body: unknown };

/**
 * A fake OpenCode server: refuses request bodies that break the published
 * contract and streams the given events over SSE once the prompt arrives.
 */
function fakeServer(
  events: unknown[],
  options: { version?: string; hangAfterEvents?: boolean } = {}
) {
  const recorded: Recorded[] = [];
  let release: (() => void) | undefined;
  const prompted = new Promise<void>(r => {
    release = r;
  });
  const encoder = new TextEncoder();
  const ops = contract.operations as Record<
    string,
    { body: { required: string[]; properties: string[] } | null }
  >;
  function checkBody(op: string, body: unknown): string | null {
    const shape = ops[op]?.body;
    if (!shape) return null;
    const keys = Object.keys((body ?? {}) as object);
    const unknown = keys.filter(k => !shape.properties.includes(k));
    const missing = shape.required.filter(k => !keys.includes(k));
    return unknown.length || missing.length ? `unknown ${unknown} missing ${missing}` : null;
  }
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body =
        req.method === 'POST' && req.headers.get('content-type') ? await req.json() : undefined;
      recorded.push({ method: req.method, path: url.pathname, body });
      const template = url.pathname
        .replace(/ses_[^/]+/, '{sessionID}')
        .replace(/per_[^/]+/, '{requestID}');
      const op = `${req.method} ${template}`;
      if (!(op in ops)) return new Response('no such route', { status: 404 });
      const problem = checkBody(op, body);
      if (problem) return new Response(problem, { status: 400 });
      if (op === 'GET /api/info')
        return Response.json({
          version: options.version ?? OPENCODE_PIN.version,
          pid: 1,
          urls: [],
          paths: { tmp: '/tmp' },
        });
      if (op === 'POST /api/session') return Response.json({ data: { id: SESSION } });
      if (op === 'POST /api/session/{sessionID}/prompt') {
        release?.();
        return Response.json({ data: { id: 'msg_u', sessionID: SESSION, type: 'user' } });
      }
      if (op === 'POST /api/session/{sessionID}/interrupt')
        return Response.json({ interrupted: true });
      if (op === 'POST /api/session/{sessionID}/permission/{requestID}/reply')
        return new Response(null, { status: 204 });
      // GET /api/event
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode(': connected\n\n'));
          await prompted;
          for (const event of events) {
            const text = JSON.stringify(event);
            // split one message across two chunks to exercise the framing
            const cut = Math.floor(text.length / 2);
            controller.enqueue(encoder.encode(`event: message\ndata: ${text.slice(0, cut)}`));
            controller.enqueue(encoder.encode(`${text.slice(cut)}\n\n`));
          }
          if (!options.hangAfterEvents) controller.close();
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, recorded };
}

async function drain(events: AsyncIterable<ExecutorEvent>): Promise<ExecutorEvent[]> {
  const out: ExecutorEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe('isolated workspace and home', () => {
  test('each run gets its own workspace and home with only the OWF config', async () => {
    const root = scratch();
    const resolved = await profile();
    const ws = await prepareOpenCodeWorkspace({ root, runId: 'run-1', profile: resolved });
    expect(statSync(ws.directory).isDirectory()).toBe(true);
    expect(ws.configPath).toBe(join(root, 'run-1', 'home', '.config', 'opencode', 'opencode.json'));
    const config = JSON.parse(readFileSync(ws.configPath, 'utf8'));
    expect(config.update).toBe('disable');
    expect(config.model).toBe('owf/qwen3-coder');
    expect(config.providers.owf.settings).toEqual({
      baseURL: 'https://hub.example.com/v1',
      timeout: 300_000,
      chunkTimeout: 60_000,
      apiKey: `{env:${OPENCODE_KEY_ENV}}`,
    });
    expect(config.permissions).toContainEqual({
      action: 'shell',
      resource: 'git push *',
      effect: 'deny',
    });
    expect(readFileSync(ws.configPath, 'utf8')).not.toContain(SECRET);

    const env = ws.childEnv({
      PATH: '/bin',
      HOME: '/real/home',
      GITHUB_TOKEN: 'ghp_x',
      OPENAI_API_KEY: 'sk-y',
    });
    expect(env.HOME).toBe(ws.home);
    expect(env.USERPROFILE).toBe(ws.home);
    expect(env.XDG_CONFIG_HOME).toBe(join(ws.home, '.config'));
    expect(env.PATH).toBe('/bin');
    expect(env[OPENCODE_KEY_ENV]).toBe(SECRET);
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    // Temp folders stay inside the run, on Windows too.
    for (const name of ['TMPDIR', 'TEMP', 'TMP']) expect(env[name]).toBe(join(ws.runDir, 'tmp'));
    expect(statSync(join(ws.runDir, 'tmp')).isDirectory()).toBe(true);
    // Nothing from the operator's folders or the repository reconfigures the server.
    for (const name of [
      'OPENCODE_DISABLE_CLAUDE_CODE',
      'OPENCODE_DISABLE_PROJECT_CONFIG',
      'OPENCODE_DISABLE_MODELS_FETCH',
      'OPENCODE_DISABLE_AUTOUPDATE',
    ])
      expect(env[name]).toBe('1');
    expect(JSON.stringify(ws)).not.toContain(SECRET);
  });

  test('two runs never share a directory, and a reused run id is refused', async () => {
    const root = scratch();
    const resolved = await profile();
    const a = await prepareOpenCodeWorkspace({ root, runId: 'run-a', profile: resolved });
    const b = await prepareOpenCodeWorkspace({ root, runId: 'run-b', profile: resolved });
    expect(a.directory).not.toBe(b.directory);
    expect(a.home).not.toBe(b.home);
    await expect(
      prepareOpenCodeWorkspace({ root, runId: 'run-a', profile: resolved })
    ).rejects.toThrow('already exists');
    await expect(
      prepareOpenCodeWorkspace({ root, runId: '../escape', profile: resolved })
    ).rejects.toThrow('invalid run id');
    await expect(
      prepareOpenCodeWorkspace({ root: 'relative', runId: 'x', profile: resolved })
    ).rejects.toThrow('absolute');
    await a.cleanup();
    expect(() => statSync(a.runDir)).toThrow();
    expect(statSync(b.runDir).isDirectory()).toBe(true);
  });

  test('a profile without auth writes no apiKey and sets no key variable', async () => {
    const local = await resolveProfile(
      parseProfile({
        id: 'ollama',
        type: 'ollama',
        endpoint: 'http://127.0.0.1:11434/v1',
        privacy: 'local-only',
        models: [{ id: 'qwen3:8b', contextTokens: 32_768 }, { id: 'other' }],
      }),
      { resolve: async () => '' }
    );
    const config = openCodeConfig(local) as {
      providers: {
        owf: { settings: Record<string, unknown>; models: Record<string, Record<string, unknown>> };
      };
    };
    expect(config.providers.owf.settings.apiKey).toBeUndefined();
    // A known context window reaches OpenCode; an unknown one is left to its default.
    expect(config.providers.owf.models['qwen3:8b']?.limit).toEqual({
      context: 32_768,
      output: 8192,
    });
    expect(config.providers.owf.models.other?.limit).toBeUndefined();
    const ws = await prepareOpenCodeWorkspace({ root: scratch(), runId: 'r', profile: local });
    expect(ws.childEnv({})[OPENCODE_KEY_ENV]).toBeUndefined();
  });
});

describe('contract fixture', () => {
  test('is pinned to the release the adapter targets', () => {
    expect(contract.release.tag).toBe(OPENCODE_PIN.tag);
    expect(contract.release.commit).toBe(OPENCODE_PIN.commit);
  });

  test('every scripted event carries the fields the published schema requires', () => {
    const events = contract.events as Record<string, { required: string[]; properties: string[] }>;
    for (const event of SCRIPT) {
      const shape = events[event.type];
      if (!shape) continue;
      for (const field of shape.required) expect(Object.keys(event.data)).toContain(field);
      for (const field of Object.keys(event.data)) expect(shape.properties).toContain(field);
      for (const field of contract.eventEnvelope.required)
        expect(Object.keys(event)).toContain(field);
    }
  });

  test('the mapping covers every event in the fixture and ignores the rest', () => {
    for (const type of Object.keys(contract.events)) {
      const sample = SCRIPT.find(e => e.type === type);
      if (sample) expect(mapOpenCodeEvent(sample, SESSION)).not.toBeNull();
    }
    expect(mapOpenCodeEvent(v2('session.some.future.event', {}), SESSION)).toBeNull();
    expect(
      mapOpenCodeEvent(
        v2('session.text.ended', { assistantMessageID: MSG, text: 'x' }),
        'ses_other'
      )
    ).toBeNull();
    expect(() =>
      mapOpenCodeEvent(v2('session.text.delta', { assistantMessageID: MSG, delta: 7 }), SESSION)
    ).toThrow('delta');
  });
});

describe('parseSse', () => {
  test('handles split chunks, CRLF, comments and multi-line data', async () => {
    const encoder = new TextEncoder();
    const chunks = [
      ': hi\r\n\r\nid: 1\r\nda',
      'ta: {"a":\r\ndata: 1}\r\n\r\nevent: x\ndata: two\n\n',
      'data: tail',
    ];
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const chunk of chunks) c.enqueue(encoder.encode(chunk));
        c.close();
      },
    });
    const out = [];
    for await (const m of parseSse(body)) out.push(m);
    expect(out).toEqual([
      { id: '1', data: '{"a":\n1}' },
      { event: 'x', data: 'two' },
    ]);
  });
});

describe('OpenCode server executor (fake server)', () => {
  test('streams mapped events in order and answers permissions by policy', async () => {
    const server = fakeServer(SCRIPT);
    const asked: string[] = [];
    const executor = openCodeServerExecutor({
      baseUrl: server.url,
      permissionPolicy: (action, resources) => {
        asked.push(`${action}:${resources.join(' ')}`);
        return 'reject';
      },
    });
    const events = await drain(
      executor.execute({
        runId: 'run-1',
        prompt: 'fix it',
        model: 'qwen3-coder',
        directory: '/w/run-1/workspace',
      })
    );
    expect(events.map(e => e.type)).toEqual([
      'started',
      'text_delta',
      'text_delta',
      'text',
      'tool_started',
      'tool_called',
      'tool_succeeded',
      'permission_requested',
      'step_failed',
      'step_ended',
      'succeeded',
    ]);
    expect(asked).toEqual(['shell:rm -rf /']);
    const reply = server.recorded.find(r => r.path.endsWith('/permission/per_1/reply'));
    expect(reply?.body).toEqual({ decision: 'reject' });
    const create = server.recorded.find(r => r.method === 'POST' && r.path === '/api/session');
    expect(create?.body).toEqual({
      title: 'owf run-1',
      location: { directory: '/w/run-1/workspace' },
      model: { id: 'qwen3-coder', providerID: 'owf' },
      metadata: { owfRunId: 'run-1' },
    });
    expect(server.recorded.find(r => r.path.endsWith('/prompt'))?.body).toEqual({ text: 'fix it' });
  });

  test('collectExecution totals text, tools and tokens', async () => {
    const server = fakeServer(SCRIPT);
    const summary = await collectExecution(
      openCodeServerExecutor({ baseUrl: server.url }).execute({
        runId: 'r',
        prompt: 'p',
        model: 'qwen3-coder',
        directory: '/w',
      })
    );
    expect(summary.terminal).toEqual({ type: 'succeeded' });
    expect(summary.text).toBe('Reading');
    expect(summary.toolCalls).toBe(1);
    expect(summary.tokens).toEqual({ input: 120, output: 30, reasoning: 5 });
    expect(summary.permissionRequests).toBe(1);
  });

  test('a server that is not the pinned release is refused before any session', async () => {
    const server = fakeServer(SCRIPT, { version: '3.0.1' });
    await expect(
      drain(
        openCodeServerExecutor({ baseUrl: server.url }).execute({
          runId: 'r',
          prompt: 'p',
          model: 'm',
          directory: '/w',
        })
      )
    ).rejects.toThrow('not the pinned 2.7.x');
    expect(server.recorded.map(r => r.path)).toEqual(['/api/info']);
  });

  test('a stream that ends without a terminal event ends in failed', async () => {
    const server = fakeServer(SCRIPT.slice(0, 3));
    const events = await drain(
      openCodeServerExecutor({ baseUrl: server.url }).execute({
        runId: 'r',
        prompt: 'p',
        model: 'm',
        directory: '/w',
      })
    );
    expect(events.at(-1)).toEqual({
      type: 'failed',
      message: 'opencode event stream ended before the session finished',
    });
  });

  test('execution failure carries status and retry hint', async () => {
    const server = fakeServer([
      v2('session.execution.failed', {
        error: { type: 'api', message: 'plan_slots_busy', status: 429, retryAfterMs: 2000 },
      }),
    ]);
    const events = await drain(
      openCodeServerExecutor({ baseUrl: server.url }).execute({
        runId: 'r',
        prompt: 'p',
        model: 'm',
        directory: '/w',
      })
    );
    expect(events.at(-1)).toEqual({
      type: 'failed',
      message: 'plan_slots_busy',
      status: 429,
      retryAfterMs: 2000,
    });
  });
});

describe('fake executor', () => {
  test('replays a script, records requests and appends succeeded', async () => {
    const executor = fakeExecutor(() => [{ type: 'text', messageId: 'm', text: 'done' }]);
    const summary = await collectExecution(
      executor.execute({ runId: 'r', prompt: 'p', model: 'm', directory: '/w' })
    );
    expect(summary.terminal.type).toBe('succeeded');
    expect(executor.requests).toHaveLength(1);
  });

  test('stops with interrupted when the signal aborts', async () => {
    const controller = new AbortController();
    const executor = fakeExecutor(
      () => [
        { type: 'text_delta', messageId: 'm', delta: 'a' },
        { type: 'text_delta', messageId: 'm', delta: 'b' },
      ],
      { delayMs: 5 }
    );
    const seen: ExecutorEvent[] = [];
    for await (const event of executor.execute({
      runId: 'r',
      prompt: 'p',
      model: 'm',
      directory: '/w',
      signal: controller.signal,
    })) {
      seen.push(event);
      controller.abort();
    }
    expect(seen.map(e => e.type)).toEqual(['text_delta', 'interrupted']);
  });
});
