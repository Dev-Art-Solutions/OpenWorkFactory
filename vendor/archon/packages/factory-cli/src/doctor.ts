/**
 * `owf doctor`: what this machine can actually do, found by trying it, never assumed.
 *
 * Every check runs a real probe (a version command, an HTTP request to a configured
 * endpoint, a query against the open database) and reports what came back. A check
 * is `required` when the factory cannot run without it (runtime, home, database);
 * the others are capabilities that turn features on, and their absence is reported
 * with what still works. Nothing is installed, started or changed, and no
 * credential is sent: an endpoint that answers 401 is reported as reachable and
 * needing its `auth.secret`.
 */
import { execFile } from 'node:child_process';
import { readdir, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { SCHEMA_STEPS } from '@archon/factory-store';

export type CheckStatus = 'ok' | 'missing' | 'wrong' | 'unavailable';

export interface DoctorCheck {
  id: string;
  required: boolean;
  status: CheckStatus;
  detail: string;
  /** What to do about it, or what still works without it. */
  hint?: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

export interface CommandResult {
  code: number;
  stdout: string;
}

export interface DoctorProbes {
  /** Run a program; resolve `null` when it cannot be started (not installed). */
  run(argv: string[]): Promise<CommandResult | null>;
  /** GET a URL; resolve `null` on a network failure or timeout. */
  get(url: string): Promise<{ status: number; body: string } | null>;
  /** Can a file be written in this directory? */
  writable(dir: string): Promise<boolean>;
  /** Ids (`owner/repo[/path]`) of the Archon plugins installed under `pluginsDir`. */
  installedPlugins(pluginsDir: string): Promise<string[]>;
  platform: string;
  bunVersion: string | undefined;
}

export interface DoctorInput {
  home: string;
  /** The Bun version pinned in vendor/archon/package.json `engines.bun`. */
  pinnedBun: string | undefined;
  db: {
    dialect: 'postgres' | 'sqlite';
    query<T>(sql: string): Promise<{ rows: readonly T[] }>;
  };
  /** The pinned Spec Kit CLI's state, as `owf speckit status` finds it (`checkSpecKitCli`). */
  specKit(): Promise<{
    status: 'ok' | 'missing' | 'wrong_version';
    pinned: string;
    found?: string;
    install: string;
  }>;
  env: Record<string, string | undefined>;
}

const DEFAULT_OLLAMA = 'http://127.0.0.1:11434';

/**
 * Why an endpoint from the environment is not probed, or undefined. A URL that carries
 * credentials (user info, or a query string that may hold a key) is neither requested
 * nor printed: the doctor's output must never repeat a secret.
 */
function endpointProblem(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'is not a URL';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'must be http or https';
  if (url.username || url.password)
    return 'carries credentials; name the key in the profile auth.secret instead';
  if (url.search) return 'has a query string; a key there would be printed and sent';
  return undefined;
}

function firstVersion(text: string): string | undefined {
  return /\d+\.\d+(?:\.\d+)?/.exec(text)?.[0];
}

export async function runDoctor(input: DoctorInput, probes: DoctorProbes): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const add = (c: DoctorCheck) => checks.push(c);

  // Runtime: the pinned Bun, exactly.
  const bun = probes.bunVersion;
  add(
    !bun
      ? { id: 'runtime', required: true, status: 'missing', detail: 'not running under Bun' }
      : input.pinnedBun && bun !== input.pinnedBun
        ? {
            id: 'runtime',
            required: true,
            status: 'wrong',
            detail: `bun ${bun}, pinned ${input.pinnedBun}`,
            hint: `install bun ${input.pinnedBun}, then bash scripts/bootstrap-archon.sh`,
          }
        : { id: 'runtime', required: true, status: 'ok', detail: `bun ${bun}` }
  );

  // Home: writable.
  add(
    (await probes.writable(input.home))
      ? { id: 'home', required: true, status: 'ok', detail: input.home }
      : {
          id: 'home',
          required: true,
          status: 'unavailable',
          detail: `${input.home} is not writable`,
          hint: 'set OWF_HOME to a folder you can write',
        }
  );

  // Database: reachable, schema current, and on SQLite intact.
  try {
    const applied = new Set(
      (await input.db.query<{ id: string }>('SELECT id FROM owf_schema_steps')).rows.map(r => r.id)
    );
    const missing = SCHEMA_STEPS.filter(s => !applied.has(s.id)).map(s => s.id);
    let integrity = '';
    if (input.db.dialect === 'sqlite') {
      const rows = (
        await input.db.query<{ quick_check: string }>('SELECT quick_check FROM pragma_quick_check')
      ).rows;
      // An empty answer proves nothing, so it is not reported as intact.
      integrity = rows.map(r => r.quick_check).join(', ') || 'no answer';
    }
    add(
      missing.length > 0
        ? {
            id: 'database',
            required: true,
            status: 'wrong',
            detail: `${input.db.dialect}; schema steps not applied: ${missing.join(', ')}`,
          }
        : integrity !== '' && integrity !== 'ok'
          ? {
              id: 'database',
              required: true,
              status: 'wrong',
              detail: `sqlite integrity check: ${integrity}`,
              hint: 'restore the latest backup of archon.db',
            }
          : {
              id: 'database',
              required: true,
              status: 'ok',
              detail: `${input.db.dialect}; ${SCHEMA_STEPS.length} schema steps applied${integrity ? '; integrity ok' : ''}`,
            }
    );
  } catch (error) {
    add({
      id: 'database',
      required: true,
      status: 'unavailable',
      detail: `${input.db.dialect}: ${(error as Error).message}`,
    });
  }

  // Git: delivery to a repository and worktrees need it.
  const git = await probes.run(['git', '--version']);
  add(
    git && git.code === 0
      ? {
          id: 'git',
          required: false,
          status: 'ok',
          detail: `git ${firstVersion(git.stdout) ?? '?'}`,
        }
      : {
          id: 'git',
          required: false,
          status: 'missing',
          detail: 'git not found',
          hint: 'repository delivery and worktrees need git; folder delivery still works',
        }
  );

  // Ollama: local models. Probed at the configured URL, loopback by default.
  const ollamaUrl = (input.env.OWF_OLLAMA_URL ?? DEFAULT_OLLAMA).replace(/\/+$/, '');
  const ollamaBad = endpointProblem(ollamaUrl);
  const tags = ollamaBad ? null : await probes.get(`${ollamaUrl}/api/tags`);
  if (ollamaBad) {
    add({ id: 'ollama', required: false, status: 'wrong', detail: `OWF_OLLAMA_URL ${ollamaBad}` });
  } else if (tags && tags.status === 200) {
    let count: number | undefined;
    try {
      const models = (JSON.parse(tags.body) as { models?: unknown[] }).models;
      count = Array.isArray(models) ? models.length : undefined;
    } catch {
      count = undefined;
    }
    add(
      count === undefined
        ? {
            id: 'ollama',
            required: false,
            status: 'wrong',
            detail: `${ollamaUrl} answered /api/tags without a model list`,
          }
        : {
            id: 'ollama',
            required: false,
            status: 'ok',
            detail: `${ollamaUrl}; ${count} local model${count === 1 ? '' : 's'}`,
            ...(count === 0 ? { hint: 'pull a model, e.g. ollama pull <model>' } : {}),
          }
    );
  } else {
    add({
      id: 'ollama',
      required: false,
      status: 'unavailable',
      detail: `${ollamaUrl}: ${tags ? `HTTP ${tags.status}` : 'no answer'}`,
      hint: 'start Ollama or set OWF_OLLAMA_URL; the fake provider and InferHub still work',
    });
  }

  // InferHub: only when configured; never sends a credential.
  const hub = input.env.OWF_INFERHUB_URL?.replace(/\/+$/, '');
  if (!hub) {
    add({
      id: 'inferhub',
      required: false,
      status: 'unavailable',
      detail: 'not configured',
      hint: 'set OWF_INFERHUB_URL to a coordinator or node to check it',
    });
  } else if (endpointProblem(hub)) {
    add({
      id: 'inferhub',
      required: false,
      status: 'wrong',
      detail: `OWF_INFERHUB_URL ${endpointProblem(hub)}`,
    });
  } else {
    const models = await probes.get(`${hub}/v1/models`);
    add(
      models && models.status === 200
        ? { id: 'inferhub', required: false, status: 'ok', detail: `${hub}; /v1/models answered` }
        : models && (models.status === 401 || models.status === 403)
          ? {
              id: 'inferhub',
              required: false,
              status: 'ok',
              detail: `${hub}; reachable, needs a key (HTTP ${models.status})`,
              hint: 'name the key in the profile auth.secret; doctor never sends one',
            }
          : {
              id: 'inferhub',
              required: false,
              status: 'unavailable',
              detail: `${hub}: ${models ? `HTTP ${models.status}` : 'no answer'}`,
            }
    );
  }

  // Spec Kit: the pinned CLI, checked the way `owf speckit status` does.
  try {
    const st = await input.specKit();
    add(
      st.status === 'ok'
        ? {
            id: 'spec-kit',
            required: false,
            status: 'ok',
            detail: `specify ${st.found ?? st.pinned}`,
          }
        : {
            id: 'spec-kit',
            required: false,
            status: st.status === 'missing' ? 'missing' : 'wrong',
            detail: `pinned ${st.pinned}${st.found ? `, found ${st.found}` : ', not installed'}`,
            hint: `install: ${st.install}; discover and import still read the feature files`,
          }
    );
  } catch (error) {
    add({
      id: 'spec-kit',
      required: false,
      status: 'unavailable',
      detail: (error as Error).message,
    });
  }

  // Docker: disposable QA and the harness demo container.
  const docker = await probes.run(['docker', 'version', '--format', '{{.Server.Version}}']);
  add(
    docker && docker.code === 0 && docker.stdout.trim() !== ''
      ? { id: 'docker', required: false, status: 'ok', detail: `engine ${docker.stdout.trim()}` }
      : {
          id: 'docker',
          required: false,
          status: docker ? 'unavailable' : 'missing',
          detail: docker ? 'docker CLI found, engine not answering' : 'docker not found',
          hint: 'Compose install and container QA need Docker; local commands still work',
        }
  );

  // Harness2 sidecar: the pinned framework imports fcntl, so it runs on Linux only.
  add(
    probes.platform === 'linux'
      ? {
          id: 'harness2',
          required: false,
          status: 'ok',
          detail: 'linux; build it with bash scripts/harness2-env.sh',
        }
      : {
          id: 'harness2',
          required: false,
          status: 'unavailable',
          detail: `${probes.platform}: the pinned Harness2 needs Linux (fcntl)`,
          hint: 'run it in WSL or a Linux container; baseline roles still run',
        }
  );

  // Plugins: Archon installs plugins checked against their own release's checksums, which
  // proves the download, not the author. OWF runs no plugin a person has not approved.
  const installed = await probes.installedPlugins(join(input.home, 'plugins'));
  const approved = new Set(
    (input.env.OWF_APPROVED_PLUGINS ?? '')
      .split(',')
      .map(id => id.trim().toLowerCase())
      .filter(Boolean)
  );
  const unapproved = installed.filter(id => !approved.has(id.toLowerCase()));
  add(
    unapproved.length > 0
      ? {
          id: 'plugins',
          required: true,
          status: 'wrong',
          detail: `not approved: ${unapproved.join(', ')}`,
          hint: 'plugins are checksum-checked, not signed; remove each with scripts/owf plugin remove <id>, or list a reviewed id in OWF_APPROVED_PLUGINS',
        }
      : {
          id: 'plugins',
          required: false,
          status: 'ok',
          detail:
            installed.length === 0
              ? 'no Archon plugins installed'
              : `${installed.length} approved: ${installed.join(', ')}`,
        }
  );

  return { ok: checks.every(c => !c.required || c.status === 'ok'), checks };
}

export function renderDoctor(report: DoctorReport): string[] {
  const lines = report.checks.map(c => {
    const label = c.status === 'ok' ? 'ok' : c.required ? 'FAIL' : c.status;
    return `${label} ${c.id}: ${c.detail}${c.hint ? `; ${c.hint}` : ''}`;
  });
  lines.push(
    report.ok ? 'doctor: required checks pass' : 'doctor: a required check failed; see FAIL above'
  );
  return lines;
}

/** The probes `owf doctor` runs for real: bounded in time, nothing installed or started. */
export function realDoctorProbes(): DoctorProbes {
  return {
    run: argv =>
      new Promise(done => {
        const [bin, ...args] = argv as [string, ...string[]];
        execFile(bin, args, { timeout: 15_000, windowsHide: true }, (error, stdout) => {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (code === 'ENOENT' || code === 'EACCES') done(null);
          else done({ code: error ? 1 : 0, stdout: String(stdout) });
        });
      }),
    get: async url => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(3_000), redirect: 'manual' });
        return { status: res.status, body: await res.text() };
      } catch {
        return null;
      }
    },
    writable: async dir => {
      const probe = join(dir, `.owf-doctor-${process.pid}`);
      try {
        await writeFile(probe, '');
        await rm(probe, { force: true });
        return true;
      } catch {
        return false;
      }
    },
    installedPlugins: async pluginsDir => {
      const root = join(pluginsDir, 'installed');
      let files: string[];
      try {
        files = await readdir(root, { recursive: true });
      } catch {
        return [];
      }
      return files
        .filter(f => f === 'receipt.json' || f.endsWith(`${sep}receipt.json`))
        .map(f =>
          relative(root, join(root, f, '..'))
            .split(sep)
            .join('/')
        )
        .filter(id => id !== '')
        .sort();
    },
    platform: process.platform,
    bunVersion: process.versions.bun,
  };
}
