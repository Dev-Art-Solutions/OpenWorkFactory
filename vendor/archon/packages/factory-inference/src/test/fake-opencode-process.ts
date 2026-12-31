/**
 * A stand-in OpenCode server process for the process executor's tests. Usage:
 * `bun fake-opencode-process.ts <port> <mode>`. It speaks the subset of the
 * published server API the adapter uses and records the environment it was
 * started with into `env.json` in its working directory.
 *
 * Modes: `ok` finishes the session; `exit-early` exits 2 before listening;
 * `exit-mid` exits 3 after two events; `hang` streams one event and then
 * nothing, ignoring interrupts; `interruptible` streams nothing until
 * interrupted, then reports `session.execution.interrupted`.
 */
import { writeFileSync } from 'node:fs';

const [portArg, mode = 'ok'] = process.argv.slice(2);
const port = Number(portArg);

writeFileSync(
  'env.json',
  JSON.stringify({
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    OWF_PROVIDER_API_KEY: process.env.OWF_PROVIDER_API_KEY ? 'set' : 'unset',
    GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
    cwd: process.cwd(),
  })
);

if (mode === 'exit-early') process.exit(2);

const SESSION = 'ses_proc';
const encoder = new TextEncoder();
const listeners = new Set<(event: object) => void>();
const emit = (type: string, data: object = {}) => {
  for (const listener of listeners)
    listener({
      id: `evt_${type}`,
      created: Date.now(),
      type,
      data: { sessionID: SESSION, ...data },
    });
};

Bun.serve({
  port,
  hostname: '127.0.0.1',
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/api/info')
      return Response.json({
        version: '2.7.0',
        pid: process.pid,
        urls: [],
        paths: { tmp: '/tmp' },
      });
    if (req.method === 'POST' && path === '/api/session')
      return Response.json({ data: { id: SESSION } });
    if (path === '/api/event') {
      let send: ((event: object) => void) | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          send = event => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          listeners.add(send);
          // Flush headers at once, as the real server does with its first event.
          controller.enqueue(encoder.encode(': connected\n\n'));
        },
        cancel() {
          if (send) listeners.delete(send);
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (path.endsWith('/prompt')) {
      setTimeout(() => {
        emit('session.execution.started');
        if (mode === 'ok') {
          emit('session.text.ended', { assistantMessageID: 'msg_1', ordinal: 0, text: 'done' });
          emit('session.execution.succeeded');
        } else if (mode === 'exit-mid') {
          emit('session.text.delta', { assistantMessageID: 'msg_1', ordinal: 0, delta: 'wor' });
          setTimeout(() => process.exit(3), 20);
        } else if (mode === 'hang') {
          emit('session.text.delta', { assistantMessageID: 'msg_1', ordinal: 0, delta: '...' });
        }
      }, 10);
      return Response.json({ data: { id: 'msg_u', sessionID: SESSION, type: 'user' } });
    }
    if (path.endsWith('/interrupt')) {
      if (mode === 'interruptible')
        setTimeout(() => emit('session.execution.interrupted', { reason: 'user' }), 10);
      return Response.json({ interrupted: mode === 'interruptible' });
    }
    return new Response('not found', { status: 404 });
  },
});

// `hang` must survive SIGTERM so the test proves the executor escalates to SIGKILL.
if (mode === 'hang') process.on('SIGTERM', () => undefined);
