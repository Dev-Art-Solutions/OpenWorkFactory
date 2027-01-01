import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { migrateFactoryStore, SCHEMA_STEPS } from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  type DoctorCheck,
  type DoctorInput,
  type DoctorProbes,
  type DoctorReport,
  realDoctorProbes,
  renderDoctor,
  runDoctor,
} from './doctor';
import { runFactoryCli } from './index';

const dbs: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close().catch(() => undefined);
  for (const r of roots.splice(0)) await removeTempTree(r);
});

async function migrated() {
  const dir = mkdtempSync(join(tmpdir(), 'owf-doctor-'));
  roots.push(dir);
  const db = new SqliteAdapter(join(dir, 'archon.db'));
  dbs.push(db);
  await migrateFactoryStore(db);
  return { dir, db };
}

type Answer = { status: number; body: string } | null;

function probes(over: Partial<DoctorProbes> & { urls?: Record<string, Answer> } = {}) {
  const fetched: string[] = [];
  const ran: string[][] = [];
  const p: DoctorProbes = {
    run: async argv => {
      ran.push(argv);
      if (argv[0] === 'git') return { code: 0, stdout: 'git version 2.56.1\n' };
      if (argv[0] === 'docker') return { code: 0, stdout: '27.3.1\n' };
      return null;
    },
    get: async url => {
      fetched.push(url);
      if (over.urls && url in over.urls) return over.urls[url] ?? null;
      return url === 'http://127.0.0.1:11434/api/tags'
        ? { status: 200, body: '{"models":[{"name":"a"},{"name":"b"}]}' }
        : null;
    },
    writable: async () => true,
    installedPlugins: async () => [],
    platform: 'linux',
    bunVersion: '1.5.0',
    ...over,
  };
  return { p, fetched, ran };
}

function input(db: SqliteAdapter, over: Partial<DoctorInput> = {}): DoctorInput {
  return {
    home: '/owf',
    pinnedBun: '1.5.0',
    db,
    specKit: async () => ({ status: 'ok', pinned: '1.5.1', found: '1.5.1', install: 'uv tool …' }),
    env: {},
    ...over,
  };
}

const byId = (r: DoctorReport, id: string) => r.checks.find(c => c.id === id) as DoctorCheck;

describe('owf doctor', () => {
  test('a working machine: every check ok, with what was actually found', async () => {
    const { db } = await migrated();
    const { p, ran } = probes();
    const r = await runDoctor(input(db), p);
    expect(r.ok).toBe(true);
    expect(r.checks.map(c => [c.id, c.status])).toEqual([
      ['runtime', 'ok'],
      ['home', 'ok'],
      ['database', 'ok'],
      ['git', 'ok'],
      ['ollama', 'ok'],
      ['inferhub', 'unavailable'],
      ['spec-kit', 'ok'],
      ['docker', 'ok'],
      ['harness2', 'ok'],
      ['plugins', 'ok'],
    ]);
    expect(byId(r, 'plugins').detail).toBe('no Archon plugins installed');
    expect(byId(r, 'database').detail).toBe(
      `sqlite; ${SCHEMA_STEPS.length} schema steps applied; integrity ok`
    );
    expect(byId(r, 'ollama').detail).toBe('http://127.0.0.1:11434; 2 local models');
    expect(byId(r, 'git').detail).toBe('git 2.56.1');
    expect(byId(r, 'docker').detail).toBe('engine 27.3.1');
    expect(byId(r, 'spec-kit').detail).toBe('specify 1.5.1');
    expect(ran).toContainEqual(['docker', 'version', '--format', '{{.Server.Version}}']);
    const lines = renderDoctor(r);
    expect(lines.at(-1)).toBe('doctor: required checks pass');
    expect(lines).toContain(
      'unavailable inferhub: not configured; set OWF_INFERHUB_URL to a coordinator or node to check it'
    );
    for (const l of lines) expect(l).not.toMatch(/\u001b\[|\t/);
  });

  test('a required check that fails makes the report fail: wrong Bun, home not writable, schema behind', async () => {
    const { db } = await migrated();
    const wrongBun = await runDoctor(input(db), probes({ bunVersion: '1.3.0' }).p);
    expect(wrongBun.ok).toBe(false);
    expect(byId(wrongBun, 'runtime')).toMatchObject({
      status: 'wrong',
      detail: 'bun 1.3.0, pinned 1.5.0',
    });
    expect(renderDoctor(wrongBun)[0]).toStartWith(
      'FAIL runtime: bun 1.3.0, pinned 1.5.0; install bun 1.5.0'
    );
    expect(renderDoctor(wrongBun).at(-1)).toBe('doctor: a required check failed; see FAIL above');
    expect(
      byId(await runDoctor(input(db), probes({ bunVersion: undefined }).p), 'runtime').status
    ).toBe('missing');

    const ro = await runDoctor(input(db), probes({ writable: async () => false }).p);
    expect([ro.ok, byId(ro, 'home').status]).toEqual([false, 'unavailable']);

    const last = SCHEMA_STEPS.at(-1)?.id as string;
    await db.query('DELETE FROM owf_schema_steps WHERE id = $1', [last]);
    const behind = await runDoctor(input(db), probes().p);
    expect([behind.ok, byId(behind, 'database').detail]).toEqual([
      false,
      `sqlite; schema steps not applied: ${last}`,
    ]);

    const broken = await runDoctor(
      input(db, {
        db: { dialect: 'sqlite', query: async () => Promise.reject(new Error('disk I/O error')) },
      }),
      probes().p
    );
    expect(byId(broken, 'database')).toMatchObject({
      status: 'unavailable',
      detail: 'sqlite: disk I/O error',
    });
    const corrupt = await runDoctor(
      input(db, {
        db: {
          dialect: 'sqlite',
          query: async <T>(sql: string) =>
            ({
              rows: sql.includes('quick_check')
                ? [{ quick_check: 'row 3 missing from index' }]
                : SCHEMA_STEPS.map(s => ({ id: s.id })),
            }) as unknown as { rows: T[] },
        },
      }),
      probes().p
    );
    expect(byId(corrupt, 'database')).toMatchObject({
      status: 'wrong',
      detail: 'sqlite integrity check: row 3 missing from index',
    });
    const silent = await runDoctor(
      input(db, {
        db: {
          dialect: 'sqlite',
          query: async <T>(sql: string) =>
            ({
              rows: sql.includes('quick_check') ? [] : SCHEMA_STEPS.map(s => ({ id: s.id })),
            }) as unknown as {
              rows: T[];
            },
        },
      }),
      probes().p
    );
    expect(byId(silent, 'database').detail).toBe('sqlite integrity check: no answer');
  });

  test('optional capabilities that are absent are reported with what still works, and do not fail the report', async () => {
    const { db } = await migrated();
    const { p } = probes({
      run: async argv => (argv[0] === 'docker' ? { code: 1, stdout: '' } : null),
      urls: { 'http://127.0.0.1:11434/api/tags': null },
      platform: 'win32',
    });
    const r = await runDoctor(
      input(db, {
        specKit: async () => ({ status: 'missing', pinned: '1.5.1', install: 'uv tool install x' }),
      }),
      p
    );
    expect(r.ok).toBe(true);
    expect(byId(r, 'git')).toMatchObject({ status: 'missing', detail: 'git not found' });
    expect(byId(r, 'ollama')).toMatchObject({
      status: 'unavailable',
      detail: 'http://127.0.0.1:11434: no answer',
    });
    expect(byId(r, 'spec-kit')).toMatchObject({
      status: 'missing',
      detail: 'pinned 1.5.1, not installed',
      hint: 'install: uv tool install x; discover and import still read the feature files',
    });
    expect(byId(r, 'docker')).toMatchObject({
      status: 'unavailable',
      detail: 'docker CLI found, engine not answering',
    });
    expect(byId(r, 'harness2')).toMatchObject({
      status: 'unavailable',
      detail: 'win32: the pinned Harness2 needs Linux (fcntl)',
    });
    expect(renderDoctor(r)).toContain(
      'missing git: git not found; repository delivery and worktrees need git; folder delivery still works'
    );

    const noDocker = await runDoctor(input(db), probes({ run: async () => null }).p);
    expect(byId(noDocker, 'docker')).toMatchObject({
      status: 'missing',
      detail: 'docker not found',
    });
    const wrongSpec = await runDoctor(
      input(db, {
        specKit: async () => ({
          status: 'wrong_version',
          pinned: '1.5.1',
          found: '1.4.0',
          install: 'x',
        }),
      }),
      probes().p
    );
    expect(byId(wrongSpec, 'spec-kit')).toMatchObject({
      status: 'wrong',
      detail: 'pinned 1.5.1, found 1.4.0',
    });
    const badLock = await runDoctor(
      input(db, { specKit: async () => Promise.reject(new Error('lock file missing')) }),
      probes().p
    );
    expect(byId(badLock, 'spec-kit')).toMatchObject({
      status: 'unavailable',
      detail: 'lock file missing',
    });
  });

  test('model endpoints: configured URLs are probed, answers are read, and InferHub gets no credential', async () => {
    const { db } = await migrated();
    const { p, fetched } = probes({
      urls: {
        'http://10.0.0.5:11434/api/tags': { status: 200, body: '{"models":[]}' },
        'https://hub.example/v1/models': { status: 401, body: 'unauthorized' },
      },
    });
    const r = await runDoctor(
      input(db, {
        env: { OWF_OLLAMA_URL: 'http://10.0.0.5:11434/', OWF_INFERHUB_URL: 'https://hub.example/' },
      }),
      p
    );
    expect(fetched).toEqual(['http://10.0.0.5:11434/api/tags', 'https://hub.example/v1/models']);
    expect(byId(r, 'ollama')).toMatchObject({
      status: 'ok',
      detail: 'http://10.0.0.5:11434; 0 local models',
      hint: 'pull a model, e.g. ollama pull <model>',
    });
    expect(byId(r, 'inferhub')).toMatchObject({
      status: 'ok',
      detail: 'https://hub.example; reachable, needs a key (HTTP 401)',
    });

    const one = await runDoctor(
      input(db, { env: { OWF_INFERHUB_URL: 'https://hub.example' } }),
      probes({
        urls: {
          'http://127.0.0.1:11434/api/tags': { status: 200, body: '{"models":[{"name":"a"}]}' },
          'https://hub.example/v1/models': { status: 200, body: '{"data":[]}' },
        },
      }).p
    );
    expect(byId(one, 'ollama').detail).toBe('http://127.0.0.1:11434; 1 local model');
    expect(byId(one, 'ollama').hint).toBeUndefined();
    expect(byId(one, 'inferhub')).toMatchObject({
      status: 'ok',
      detail: 'https://hub.example; /v1/models answered',
    });

    const odd = await runDoctor(
      input(db, { env: { OWF_INFERHUB_URL: 'https://hub.example' } }),
      probes({
        urls: {
          'http://127.0.0.1:11434/api/tags': { status: 200, body: 'not json' },
          'https://hub.example/v1/models': { status: 502, body: '' },
        },
      }).p
    );
    expect(byId(odd, 'ollama')).toMatchObject({
      status: 'wrong',
      detail: 'http://127.0.0.1:11434 answered /api/tags without a model list',
    });
    expect(byId(odd, 'inferhub')).toMatchObject({
      status: 'unavailable',
      detail: 'https://hub.example: HTTP 502',
    });
    const down = await runDoctor(
      input(db),
      probes({ urls: { 'http://127.0.0.1:11434/api/tags': { status: 404, body: '' } } }).p
    );
    expect(byId(down, 'ollama').detail).toBe('http://127.0.0.1:11434: HTTP 404');
  });

  test('edge answers: git exiting non-zero, a model list missing from JSON, InferHub 403', async () => {
    const { db } = await migrated();
    const r = await runDoctor(
      input(db, { env: { OWF_INFERHUB_URL: 'https://hub.example' } }),
      probes({
        run: async argv => (argv[0] === 'git' ? { code: 1, stdout: 'git version 2.0.0' } : null),
        urls: {
          'http://127.0.0.1:11434/api/tags': { status: 200, body: '{"other":1}' },
          'https://hub.example/v1/models': { status: 403, body: '' },
        },
      }).p
    );
    expect(byId(r, 'git').status).toBe('missing');
    expect(byId(r, 'ollama').status).toBe('wrong');
    expect(byId(r, 'inferhub')).toMatchObject({
      status: 'ok',
      detail: 'https://hub.example; reachable, needs a key (HTTP 403)',
    });
  });

  test('an endpoint that carries credentials is neither probed nor printed', async () => {
    const { db } = await migrated();
    const { p, fetched } = probes();
    const r = await runDoctor(
      input(db, {
        env: {
          OWF_OLLAMA_URL: 'http://admin:hunter2@127.0.0.1:11434',
          OWF_INFERHUB_URL: 'https://hub.example/?api_key=sk-secret-123',
        },
      }),
      p
    );
    expect(fetched).toEqual([]);
    expect(byId(r, 'ollama')).toMatchObject({
      status: 'wrong',
      detail: 'OWF_OLLAMA_URL carries credentials; name the key in the profile auth.secret instead',
    });
    expect(byId(r, 'inferhub')).toMatchObject({
      status: 'wrong',
      detail: 'OWF_INFERHUB_URL has a query string; a key there would be printed and sent',
    });
    const text = `${renderDoctor(r).join('\n')}${JSON.stringify(r)}`;
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('sk-secret-123');
    expect(r.ok).toBe(true); // optional checks: reported, not fatal
    const odd = await runDoctor(
      input(db, { env: { OWF_OLLAMA_URL: 'not a url', OWF_INFERHUB_URL: 'ftp://hub.example' } }),
      probes().p
    );
    expect(byId(odd, 'ollama').detail).toBe('OWF_OLLAMA_URL is not a URL');
    expect(byId(odd, 'inferhub').detail).toBe('OWF_INFERHUB_URL must be http or https');
  });

  test('an installed plugin no one approved fails the report; an approved one passes', async () => {
    const { db } = await migrated();
    let asked = '';
    const p = probes({
      installedPlugins: async dir => {
        asked = dir;
        return ['acme/tool', 'coleam00/Archon/plugins/provider-x'];
      },
    }).p;
    const r = await runDoctor(input(db), p);
    expect(asked).toBe(join('/owf', 'plugins'));
    expect(r.ok).toBe(false);
    expect(byId(r, 'plugins')).toMatchObject({
      required: true,
      status: 'wrong',
      detail: 'not approved: acme/tool, coleam00/Archon/plugins/provider-x',
    });
    expect(renderDoctor(r)).toContain(
      'FAIL plugins: not approved: acme/tool, coleam00/Archon/plugins/provider-x; plugins are checksum-checked, not signed; remove each with scripts/owf plugin remove <id>, or list a reviewed id in OWF_APPROVED_PLUGINS'
    );
    const one = await runDoctor(input(db, { env: { OWF_APPROVED_PLUGINS: ' ACME/tool ,' } }), p);
    expect(one.ok).toBe(false);
    expect(byId(one, 'plugins').detail).toBe('not approved: coleam00/Archon/plugins/provider-x');
    const both = await runDoctor(
      input(db, {
        env: { OWF_APPROVED_PLUGINS: 'acme/tool,coleam00/archon/plugins/provider-x' },
      }),
      p
    );
    expect(both.ok).toBe(true);
    expect(byId(both, 'plugins')).toMatchObject({
      required: false,
      status: 'ok',
      detail: '2 approved: acme/tool, coleam00/Archon/plugins/provider-x',
    });
  });

  test('the real plugin probe reads receipts under installed/ only, never a pack tree', async () => {
    const { dir } = await migrated();
    const plugins = join(dir, 'plugins');
    const real = realDoctorProbes();
    expect(await real.installedPlugins(plugins)).toEqual([]);
    for (const at of [
      ['installed', 'acme', 'tool'],
      ['installed', 'acme', 'mono', 'plugins', 'x'],
      ['packs', 'acme', 'pack', 'abc123'],
    ]) {
      mkdirSync(join(plugins, ...at), { recursive: true });
      writeFileSync(join(plugins, ...at, 'receipt.json'), '{}');
    }
    mkdirSync(join(plugins, 'installed', 'acme', 'empty'), { recursive: true });
    writeFileSync(join(plugins, 'installed', 'receipt.json'), '{}');
    expect(await real.installedPlugins(plugins)).toEqual(['acme/mono/plugins/x', 'acme/tool']);
  });

  test('the real probes: a missing program is null, a closed port is null, writability is tried', async () => {
    const real = realDoctorProbes();
    expect(await real.run(['owf-doctor-no-such-program-xyz'])).toBeNull();
    const git = await real.run(['git', '--version']);
    expect(git?.code).toBe(0);
    expect(git?.stdout).toContain('git version');
    expect(await real.get('http://127.0.0.1:1/api/tags')).toBeNull();
    const { dir } = await migrated();
    expect(await real.writable(dir)).toBe(true);
    expect(await real.writable(join(dir, 'missing', 'deeper'))).toBe(false);
    expect(real.bunVersion).toBe(process.versions.bun);
  });

  test('owf doctor through the CLI: exit 0 when required checks pass, 1 when not; JSON report', async () => {
    const { dir, db } = await migrated();
    const out: string[] = [];
    const run = (p: DoctorProbes, ...argv: string[]) =>
      runFactoryCli(['doctor', ...argv], {
        db,
        home: dir,
        out: l => out.push(l),
        err: () => undefined,
        doctorProbes: p,
        doctorEnv: {},
      });
    expect(await run(probes().p, '--json')).toBe(0);
    const report = JSON.parse(out.join('\n'));
    expect(report.ok).toBe(true);
    expect(report.checks.find((c: { id: string }) => c.id === 'home').detail).toBe(dir);
    out.length = 0;
    expect(await run(probes({ writable: async () => false }).p)).toBe(1);
    expect(out).toContain(
      `FAIL home: ${dir} is not writable; set OWF_HOME to a folder you can write`
    );
    expect(await run(probes().p, 'extra')).toBe(2);
  });
});
