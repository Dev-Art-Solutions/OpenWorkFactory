import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { withDeadline } from './deadline';
import { type ExecutorEvent, type ExecutorPort, fakeExecutor } from './executor';
import { prepareOpenCodeWorkspace } from './opencode';
import { openCodeProcessExecutor } from './opencode-process';
import { parseProfile, resolveProfile } from './profile';

const FAKE = join(import.meta.dir, 'test', 'fake-opencode-process.ts');
const SECRET = 'sk-process-test-0123456789abcdef';
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTempTree(root);
});

async function workspace(runId = 'run-1') {
  const root = mkdtempSync(join(tmpdir(), 'owf-ocproc-'));
  roots.push(root);
  const profile = await resolveProfile(
    parseProfile({
      id: 'hub',
      type: 'openai-compatible',
      endpoint: 'https://hub.example.com/v1',
      privacy: 'approved-external',
      models: [{ id: 'm' }],
      auth: { secret: 'env:OWF_TEST_KEY' },
    }),
    { resolve: async () => SECRET }
  );
  return prepareOpenCodeWorkspace({ root, runId, profile });
}

function processExecutor(ws: Awaited<ReturnType<typeof workspace>>, mode: string, extra = {}) {
  return openCodeProcessExecutor({
    workspace: ws,
    command: [process.execPath, FAKE, '{port}', mode],
    readyTimeoutMs: 10_000,
    killGraceMs: 500,
    abortGraceMs: 300,
    baseEnv: { PATH: process.env.PATH, GITHUB_TOKEN: 'ghp_parent_token_should_not_pass' },
    ...extra,
  });
}

async function drain(events: AsyncIterable<ExecutorEvent>): Promise<ExecutorEvent[]> {
  const out: ExecutorEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

const request = (ws: { directory: string }, signal?: AbortSignal) => ({
  runId: 'run-1',
  prompt: 'p',
  model: 'm',
  directory: ws.directory,
  ...(signal ? { signal } : {}),
});

describe('OpenCode process executor (fake process)', () => {
  test('runs in the isolated home and finishes', async () => {
    const ws = await workspace();
    const events = await drain(processExecutor(ws, 'ok').execute(request(ws)));
    expect(events.map(e => e.type)).toEqual(['started', 'text', 'succeeded']);
    const env = JSON.parse(readFileSync(join(ws.directory, 'env.json'), 'utf8'));
    expect(env.HOME).toBe(ws.home);
    expect(env.USERPROFILE).toBe(ws.home);
    expect(env.XDG_CONFIG_HOME).toBe(join(ws.home, '.config'));
    expect(env.OWF_PROVIDER_API_KEY).toBe('set');
    expect(env.GITHUB_TOKEN).toBeNull();
    // The server password reaches the child only through its environment.
    expect(env.OPENCODE_SERVER_PASSWORD).toBe('set');
  });

  test('a process that exits before it is ready fails with its exit code', async () => {
    const ws = await workspace();
    const events = await drain(processExecutor(ws, 'exit-early').execute(request(ws)));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'failed' });
    expect((events[0] as { message: string }).message).toContain(
      'exited with code 2 before it was ready'
    );
  });

  test('a process that dies mid-run ends the run as failed with the exit code', async () => {
    const ws = await workspace();
    const events = await drain(processExecutor(ws, 'exit-mid').execute(request(ws)));
    expect(events.map(e => e.type)).toEqual(['started', 'text_delta', 'failed']);
    expect((events.at(-1) as { message: string }).message).toContain('exited with code 3');
  });

  test('cancel asks the server to interrupt and the run ends interrupted', async () => {
    const ws = await workspace();
    const controller = new AbortController();
    const seen: ExecutorEvent[] = [];
    for await (const event of processExecutor(ws, 'interruptible').execute(
      request(ws, controller.signal)
    )) {
      seen.push(event);
      if (event.type === 'started') controller.abort();
    }
    expect(seen.map(e => e.type)).toEqual(['started', 'interrupted']);
    expect(seen.at(-1)).toEqual({ type: 'interrupted', reason: 'user' });
  });

  test('a server that ignores the interrupt is dropped after the grace period', async () => {
    const ws = await workspace();
    const controller = new AbortController();
    const started = Date.now();
    const seen: ExecutorEvent[] = [];
    for await (const event of processExecutor(ws, 'hang').execute(request(ws, controller.signal))) {
      seen.push(event);
      if (event.type === 'text_delta') controller.abort();
    }
    expect(seen.at(-1)).toEqual({ type: 'interrupted', reason: 'user' });
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  test('timeout stops a hung agent, kills the process and cleans the workspace', async () => {
    const ws = await workspace();
    const executor = withDeadline(processExecutor(ws, 'hang', { cleanupWorkspace: true }), {
      requestTimeoutMs: 1_500,
      idleTimeoutMs: 400,
      graceMs: 3_000,
    });
    const events = await drain(executor.execute(request(ws)));
    expect(events.at(-1)).toEqual({ type: 'interrupted', reason: 'timeout' });
    // cleanup runs when the process executor's generator finishes
    for (let i = 0; i < 100 && existsSync(ws.runDir); i++) await Bun.sleep(50);
    expect(existsSync(ws.runDir)).toBe(false);
  });

  test('a consumer that stops reading still stops the process', async () => {
    const ws = await workspace();
    const executor = processExecutor(ws, 'hang', { cleanupWorkspace: true });
    for await (const event of executor.execute(request(ws))) {
      if (event.type === 'text_delta') break;
    }
    expect(existsSync(ws.runDir)).toBe(false);
  });

  test('a command without a {port} placeholder is refused', async () => {
    const ws = await workspace();
    expect(() =>
      openCodeProcessExecutor({ workspace: ws, command: ['opencode', 'serve'] })
    ).toThrow('{port}');
  });
});

describe('withDeadline', () => {
  const never: ExecutorPort = {
    type: 'never',
    async *execute() {
      yield { type: 'started', sessionId: 's' };
      await new Promise(() => undefined);
    },
  };

  test('idle timeout ends a silent run as interrupted: timeout', async () => {
    const started = Date.now();
    const events = await drain(
      withDeadline(never, { requestTimeoutMs: 10_000, idleTimeoutMs: 100, graceMs: 100 }).execute({
        runId: 'r',
        prompt: 'p',
        model: 'm',
        directory: '/w',
      })
    );
    expect(events).toEqual([
      { type: 'started', sessionId: 's' },
      { type: 'interrupted', reason: 'timeout' },
    ]);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test('overall timeout ends a chatty run, and the inner executor sees the abort', async () => {
    const chatty = fakeExecutor(
      () =>
        Array.from({ length: 200 }, (_, i) => ({
          type: 'text_delta' as const,
          messageId: 'm',
          delta: String(i),
        })),
      { delayMs: 10 }
    );
    const events = await drain(
      withDeadline(chatty, { requestTimeoutMs: 200, idleTimeoutMs: 1_000, graceMs: 500 }).execute({
        runId: 'r',
        prompt: 'p',
        model: 'm',
        directory: '/w',
      })
    );
    expect(events.at(-1)).toEqual({ type: 'interrupted', reason: 'timeout' });
    expect(events.length).toBeLessThan(200);
    expect(chatty.requests[0]?.signal?.aborted).toBe(true);
  });

  test('a caller abort passes through as user', async () => {
    const controller = new AbortController();
    const slow = fakeExecutor(
      () => [
        { type: 'text_delta', messageId: 'm', delta: 'a' },
        { type: 'text_delta', messageId: 'm', delta: 'b' },
      ],
      { delayMs: 20 }
    );
    const seen: ExecutorEvent[] = [];
    for await (const event of withDeadline(slow, {
      requestTimeoutMs: 5_000,
      idleTimeoutMs: 5_000,
    }).execute({
      runId: 'r',
      prompt: 'p',
      model: 'm',
      directory: '/w',
      signal: controller.signal,
    })) {
      seen.push(event);
      controller.abort();
    }
    expect(seen.at(-1)).toEqual({ type: 'interrupted', reason: 'user' });
  });

  test('a run that finishes in time is untouched', async () => {
    const events = await drain(
      withDeadline(
        fakeExecutor(() => [{ type: 'text', messageId: 'm', text: 'ok' }]),
        {
          requestTimeoutMs: 1_000,
          idleTimeoutMs: 1_000,
        }
      ).execute({ runId: 'r', prompt: 'p', model: 'm', directory: '/w' })
    );
    expect(events.map(e => e.type)).toEqual(['text', 'succeeded']);
  });
});

/**
 * Optional live smoke against a real local OpenCode. Runs only when the
 * operator sets OWF_OPENCODE_SMOKE_COMMAND (the serve command with `{port}`)
 * and OWF_OPENCODE_SMOKE_ENDPOINT (a local OpenAI-compatible endpoint, e.g.
 * Ollama); no credential is embedded or required. OWF_OPENCODE_SMOKE_CONTEXT is the
 * context window the endpoint serves the model with (default 32768).
 *
 * The agent fixes a typo with its edit tool; shell is denied in the config (a
 * rejected permission ends an OpenCode 2.7 session, it is not handed back to the
 * model). Against 2.7.0 with a local 32k model this also catches a server that
 * reads the operator's own skills: the prompt then outgrows the window.
 */
const smokeCommand = process.env.OWF_OPENCODE_SMOKE_COMMAND;
const smokeEndpoint = process.env.OWF_OPENCODE_SMOKE_ENDPOINT;
describe.skipIf(!smokeCommand || !smokeEndpoint)('live OpenCode smoke (optional)', () => {
  test('a real server answers a prompt in an isolated home', async () => {
    const root = mkdtempSync(join(tmpdir(), 'owf-ocsmoke-'));
    roots.push(root);
    const model = process.env.OWF_OPENCODE_SMOKE_MODEL ?? 'qwen3:8b';
    const profile = await resolveProfile(
      parseProfile({
        id: 'smoke',
        type: 'ollama',
        endpoint: smokeEndpoint,
        privacy: 'local-only',
        models: [
          { id: model, contextTokens: Number(process.env.OWF_OPENCODE_SMOKE_CONTEXT ?? 32_768) },
        ],
      }),
      { resolve: async () => '' }
    );
    const ws = await prepareOpenCodeWorkspace({
      root,
      runId: 'smoke',
      profile,
      permissions: [
        { action: 'edit', resource: '*', effect: 'allow' },
        { action: 'shell', resource: '*', effect: 'deny' },
      ],
    });
    writeFileSync(join(ws.directory, 'README.md'), '# Hello\n\nThis projct greets people.\n');
    const executor = withDeadline(
      openCodeProcessExecutor({
        workspace: ws,
        command: JSON.parse(smokeCommand as string) as string[],
        readyTimeoutMs: 60_000,
      }),
      { requestTimeoutMs: 180_000, idleTimeoutMs: 120_000 }
    );
    const events = await drain(
      executor.execute({
        runId: 'smoke',
        prompt: 'Fix the spelling mistake in README.md. Change nothing else.',
        model,
        directory: ws.directory,
      })
    );
    expect(events.at(-1)).toEqual({ type: 'succeeded' });
    expect(readFileSync(join(ws.directory, 'README.md'), 'utf8')).toBe(
      '# Hello\n\nThis project greets people.\n'
    );
  }, 240_000);
});
