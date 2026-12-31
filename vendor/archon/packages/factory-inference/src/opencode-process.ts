import { createServer } from 'node:net';
import { FactoryError } from '@archon/factory-contracts';
import type { ExecutorEvent, ExecutorPort } from './executor';
import {
  type OpenCodeServerOptions,
  type OpenCodeWorkspace,
  openCodeServerExecutor,
} from './opencode';

/**
 * Runs one OpenCode server process per run, inside the run's isolated home, and
 * drives it with the server executor. The process is the unit of cleanup: it is
 * stopped when the run ends for any reason (success, failure, abort, timeout,
 * a consumer that stops reading), and an exit mid-run becomes a `failed` event
 * that names the exit code.
 *
 * The command is the operator's: OpenCode documents its server API but not the
 * `serve` flags, so OWF does not guess them. `{port}` in an argument is replaced
 * with a free loopback port, e.g. `["opencode", "serve", "--port", "{port}"]`.
 */
export interface OpenCodeProcessOptions
  extends Pick<
    OpenCodeServerOptions,
    'permissionPolicy' | 'expectedVersion' | 'abortGraceMs' | 'headers'
  > {
  workspace: OpenCodeWorkspace;
  command: readonly string[];
  /** How long the server may take to answer `/api/info`. */
  readyTimeoutMs?: number;
  /** After asking the process to stop, how long before it is killed. */
  killGraceMs?: number;
  /** Remove the run directory once the process is gone. */
  cleanupWorkspace?: boolean;
  /** Parent environment the child's minimal environment is built from. */
  baseEnv?: Readonly<Record<string, string | undefined>>;
}

export async function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function stopProcess(proc: ReturnType<typeof Bun.spawn>, graceMs: number): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  proc.kill('SIGTERM');
  const exited = await Promise.race([
    proc.exited.then(() => true),
    Bun.sleep(graceMs).then(() => false),
  ]);
  if (!exited) {
    proc.kill('SIGKILL');
    await proc.exited;
  }
}

export function openCodeProcessExecutor(options: OpenCodeProcessOptions): ExecutorPort {
  if (options.command.length === 0 || !options.command.some(arg => arg.includes('{port}')))
    throw new FactoryError(
      'validation_failed',
      'opencode command must contain a {port} placeholder'
    );
  const readyTimeoutMs = options.readyTimeoutMs ?? 30_000;
  const killGraceMs = options.killGraceMs ?? 5_000;

  return {
    type: 'opencode',
    async *execute(request) {
      const port = await freeLoopbackPort();
      const argv = options.command.map(arg => arg.replaceAll('{port}', String(port)));
      const proc = Bun.spawn(argv, {
        cwd: options.workspace.directory,
        env: options.workspace.childEnv(options.baseEnv),
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'pipe',
      });
      const stderr = new Response(proc.stderr as ReadableStream<Uint8Array>).text().catch(() => '');
      const baseUrl = `http://127.0.0.1:${port}`;
      const exitMessage = async (): Promise<string> => {
        await proc.exited;
        const tail = (await stderr).trim().split('\n').slice(-3).join(' | ');
        return `opencode exited with code ${proc.exitCode ?? proc.signalCode}${tail ? `: ${tail.slice(0, 300)}` : ''}`;
      };
      try {
        const deadline = Date.now() + readyTimeoutMs;
        let ready = false;
        while (!ready) {
          if (proc.exitCode !== null || proc.signalCode !== null) {
            yield {
              type: 'failed',
              message: `${await exitMessage()} before it was ready`,
            } satisfies ExecutorEvent;
            return;
          }
          if (request.signal?.aborted) {
            yield { type: 'interrupted', reason: 'user' };
            return;
          }
          if (Date.now() > deadline) {
            yield { type: 'failed', message: `opencode was not ready within ${readyTimeoutMs} ms` };
            return;
          }
          ready = await fetch(`${baseUrl}/api/info`, { headers: options.headers })
            .then(r => r.ok)
            .catch(() => false);
          if (!ready) await Bun.sleep(50);
        }

        const server = openCodeServerExecutor({
          baseUrl,
          ...(options.headers ? { headers: options.headers } : {}),
          ...(options.permissionPolicy ? { permissionPolicy: options.permissionPolicy } : {}),
          ...(options.expectedVersion ? { expectedVersion: options.expectedVersion } : {}),
          ...(options.abortGraceMs !== undefined ? { abortGraceMs: options.abortGraceMs } : {}),
        });
        for await (const event of server.execute({
          ...request,
          directory: options.workspace.directory,
        })) {
          // A stream that broke because the process died is reported as the exit.
          if (event.type === 'failed' && !('status' in event)) {
            const gone = await Promise.race([
              proc.exited.then(() => true),
              Bun.sleep(200).then(() => false),
            ]);
            if (gone) {
              yield { type: 'failed', message: await exitMessage() };
              return;
            }
          }
          yield event;
        }
      } finally {
        await stopProcess(proc, killGraceMs);
        if (options.cleanupWorkspace) await options.workspace.cleanup();
      }
    },
  };
}
