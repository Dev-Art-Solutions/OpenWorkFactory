/**
 * A live probe of the container sandbox a role resolves to (P12-03b): run a real container
 * with the settings `resolveSandbox` returns, the way Archon's container backend starts one
 * (`--network`, `--memory`, `--pids-limit`, the worktree mounted read-only, variables only
 * by explicit `-e`, no Docker socket), and try to get out.
 *
 * Opt-in: set OWF_TEST_DOCKER_IMAGE to a local image with a busybox shell (`sh`, `wget`,
 * `nc`), e.g. an Alpine-based one already on the machine; nothing is pulled. Without it
 * every case here is skipped, and says so.
 *
 * The control case runs the same probe with open egress and must reach a server the test
 * starts on the host: the probe can see egress, so its "denied" is a real denial.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { archonBackends, resolveSandbox, type SandboxRequirement } from './review-sandbox';

setDefaultTimeout(120_000);

const IMAGE = process.env.OWF_TEST_DOCKER_IMAGE;
const live = IMAGE ? test : test.skip;
if (!IMAGE) console.log('SKIP sandbox egress probe: set OWF_TEST_DOCKER_IMAGE to run it');

const roots: string[] = [];
afterAll(async () => {
  for (const r of roots.splice(0)) await removeTempTree(r);
});

const PROBE = String.raw`
out() { echo "$1=$2"; }
if wget -q -T 3 -O /dev/null http://1.1.1.1/ 2>/dev/null; then out internet open; else out internet denied; fi
if nc -z -w 3 host.docker.internal "$HOST_PORT" 2>/dev/null; then out host open; else out host denied; fi
if [ -e /var/run/docker.sock ]; then out docker_sock present; else out docker_sock absent; fi
if env | grep -q OWF_HOST_SECRET; then out secret visible; else out secret absent; fi
if touch /work/written 2>/dev/null; then out worktree writable; else out worktree readonly; fi
if [ -f /work/README ]; then out worktree_mount present; else out worktree_mount missing; fi
if ls /root/.ssh /home/*/.ssh 2>/dev/null | grep -q .; then out ssh present; else out ssh absent; fi
# The shell that hits the limit cannot fork and exits; a subshell does it, printing its
# count (a builtin) after each start, and this shell reports how it ended.
(
  i=0
  while [ $i -lt 200 ]; do sleep 5 & i=$((i + 1)); echo "procs=$i"; done
) 2>/dev/null
out fork_loop "$?"
`;

async function probe(requirement: SandboxRequirement, hostPort: number) {
  const sandbox = resolveSandbox(requirement, archonBackends({ isRoot: false }), {
    image: IMAGE as string,
    memoryMb: 256,
    pidsLimit: 64,
  });
  if (sandbox.backend !== 'container') throw new Error(`resolved to ${sandbox.backend}`);
  const worktree = mkdtempSync(join(tmpdir(), 'owf-sandbox-'));
  roots.push(worktree);
  writeFileSync(join(worktree, 'README'), 'fixture\n');
  const { config } = sandbox;
  const proc = Bun.spawn(
    [
      'docker',
      'run',
      '--rm',
      '--network',
      config.network,
      '--memory',
      `${config.memoryMb}m`,
      '--pids-limit',
      String(config.pidsLimit),
      '--add-host',
      'host.docker.internal:host-gateway',
      '-v',
      `${worktree}:/work:ro`,
      '-e',
      `HOST_PORT=${hostPort}`,
      '--entrypoint',
      'sh',
      config.image,
      '-c',
      PROBE,
    ],
    {
      // The host process holds a secret; the container must not see it.
      env: { ...process.env, OWF_HOST_SECRET: 'ghp_hostsecret' },
      stdout: 'pipe',
      stderr: 'pipe',
    }
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const facts = Object.fromEntries(
    stdout
      .split('\n')
      .map(l => l.trim().split('='))
      .filter(p => p.length === 2)
  ) as Record<string, string>;
  return { facts, stdout, stderr, code, config };
}

describe('sandbox egress, live (container backend)', () => {
  const server = IMAGE
    ? Bun.serve({
        hostname: process.platform === 'linux' ? '0.0.0.0' : '127.0.0.1',
        port: 0,
        fetch: () => new Response('host'),
      })
    : undefined;
  afterAll(() => server?.stop(true));

  live(
    'no egress: no internet, no host service, no socket, no host secret, read-only worktree, bounded processes',
    async () => {
      const r = await probe(
        { egress: 'none', nonRoot: false, writes: 'worktree' },
        server?.port as number
      );
      expect(r.config.network).toBe('none');
      expect(r.facts).toMatchObject({
        internet: 'denied',
        host: 'denied',
        docker_sock: 'absent',
        secret: 'absent',
        worktree: 'readonly',
        worktree_mount: 'present',
        ssh: 'absent',
      });
      // The pids limit bounds what a run can start: 200 asked for, fewer than 64 started,
      // and the loop ended on a failed fork rather than finishing.
      expect(Number(r.facts.procs)).toBeGreaterThan(1);
      expect(Number(r.facts.procs)).toBeLessThan(64);
      expect(r.facts.fork_loop).not.toBe('0');
    }
  );

  live('control: open egress reaches the host server, so the probe can see egress', async () => {
    const r = await probe(
      { egress: 'open', nonRoot: false, writes: 'worktree' },
      server?.port as number
    );
    expect(r.config.network).toBe('bridge');
    expect(r.facts.host).toBe('open');
    // Still no socket and no host secret: those come from what is mounted and passed.
    expect(r.facts).toMatchObject({ docker_sock: 'absent', secret: 'absent' });
  });

  test('a role that needs non-root and no egress resolves to no backend: it cannot run', () => {
    expect(() =>
      resolveSandbox(
        { egress: 'none', nonRoot: true, writes: 'worktree' },
        archonBackends({ isRoot: false }),
        {
          image: 'x',
          memoryMb: 256,
          pidsLimit: 64,
        }
      )
    ).toThrow(/container lacks non-root execution; in-place lacks egress none/);
  });
});
