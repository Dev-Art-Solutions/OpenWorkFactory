import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { buildPolicyHash } from '@archon/factory-adapters';
import { buildPolicySchema } from '@archon/factory-contracts';
import type { ExecutorEvent, ExecutorPort } from '@archon/factory-inference';
import { latestRunId, migrateFactoryStore, taskRepository } from '@archon/factory-store';
import { removeTempTree } from '@archon/paths/test-utils';
import { runFactoryCli } from './index';
import { type PilotConfig, parseReviewerAnswer, pilotForge, pilotWork } from './pilot';
import { findingSeveritySchema } from '@archon/factory-contracts';

setDefaultTimeout(60_000);

const dbs: SqliteAdapter[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) await db.close().catch(() => undefined);
  for (const r of roots.splice(0)) await removeTempTree(r);
});

const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...IDENTITY, ...args], { encoding: 'utf8' }).trim();

async function open(dir: string) {
  const db = new SqliteAdapter(join(dir, 'archon.db'));
  dbs.push(db);
  await migrateFactoryStore(db);
  return db;
}

async function owf(dir: string, ...argv: string[]) {
  const db = await open(dir);
  const out: string[] = [];
  const err: string[] = [];
  const code = await runFactoryCli(argv, {
    db,
    home: dir,
    out: l => out.push(l),
    err: l => err.push(l),
  });
  await db.close();
  return { code, out, err };
}

const POLICY = buildPolicySchema.parse({
  id: 'pilot-check',
  version: 1,
  steps: [
    {
      name: 'greeting',
      gate: 'G2',
      // The check a person approved: greet.ts must greet with "Hello".
      argv: [
        process.execPath,
        '-e',
        "process.exit(require('fs').readFileSync('greet.ts','utf8').includes('Hello') ? 0 : 1)",
      ],
      timeoutMs: 30_000,
      required: true,
    },
  ],
});

/** A home with one claimed task, a source repository and its sandbox forge. */
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'owf-pilot-'));
  roots.push(root);
  const home = join(root, 'home');
  mkdirSync(home);
  const source = join(root, 'source');
  mkdirSync(source);
  git(source, 'init', '-q', '-b', 'main');
  writeFileSync(join(source, 'greet.ts'), "export const greet = () => 'Helo';\n");
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'base');
  const sandbox = join(root, 'sandbox');
  const mainAt = await pilotForge(sandbox, source);

  expect((await owf(home, 'init', '--name', 'pilot')).code).toBe(0);
  expect((await owf(home, 'project', 'create', '--name', 'web')).code).toBe(0);
  const created = await owf(
    home,
    'task',
    'create',
    '--project',
    'web',
    '--title',
    'Fix the greeting typo',
    '--criterion',
    'greet() returns Hello',
    '--ready',
    '--json'
  );
  expect(created.code).toBe(0);
  const externalId = JSON.parse(created.out.join('\n')).externalId as string;
  expect((await owf(home, 'task', 'claim', externalId, '--owner', 'pilot')).code).toBe(0);

  const db = await open(home);
  const ws = JSON.parse(readFileSync(join(home, 'owf-workspace.json'), 'utf8'))
    .workspaceId as string;
  const found = await taskRepository(db, ws).getByExternalId('local', externalId);
  const runId = await latestRunId(db, ws, found?.task.id as string);
  const config: PilotConfig = {
    sandbox,
    profile: {
      id: 'local',
      type: 'ollama',
      endpoint: 'http://127.0.0.1:11434/v1',
      privacy: 'local-only',
      models: [{ id: 'm' }],
    },
    opencode: ['opencode', 'serve', '--port', '{port}'],
    buildPolicy: POLICY,
    approvedPolicyHash: buildPolicyHash(POLICY),
    specApprovedBy: 'user:owner',
    specs: {
      [externalId]: { inScope: ['greet.ts'], outOfScope: [], testImpact: 'the greeting check' },
    },
  };
  return { db, ws, home, sandbox, mainAt, task: found?.task, runId: runId as string, config };
}

/** An executor that runs `act` in the request's directory, then reports `text`. */
function acting(act: (dir: string) => void, text = 'done'): ExecutorPort {
  return {
    type: 'fake',
    async *execute(request) {
      act(request.directory);
      yield { type: 'started', sessionId: 's' } satisfies ExecutorEvent;
      yield { type: 'text', messageId: 'm', text };
      yield { type: 'succeeded' };
    },
  };
}

const approve = JSON.stringify({ decision: 'approve', summary: 'meets the spec', findings: [] });

function executors(developer: Array<(dir: string) => void>, reviewer: string[]) {
  const seen: { developer: string[]; reviewer: string[]; permissions: Record<string, unknown> } = {
    developer: [],
    reviewer: [],
    permissions: {},
  };
  let d = 0;
  let r = 0;
  return {
    seen,
    executor: (ws: { configPath: string }, purpose: 'developer' | 'reviewer'): ExecutorPort => {
      seen.permissions[purpose] = JSON.parse(readFileSync(ws.configPath, 'utf8')).permissions;
      const inner =
        purpose === 'developer'
          ? acting(developer[Math.min(d++, developer.length - 1)] ?? (() => undefined))
          : acting(() => undefined, reviewer[Math.min(r++, reviewer.length - 1)]);
      return {
        type: 'fake',
        async *execute(request) {
          seen[purpose].push(request.prompt);
          yield* inner.execute(request);
        },
      };
    },
  };
}

const fix = (dir: string) =>
  writeFileSync(join(dir, 'greet.ts'), "export const greet = () => 'Hello';\n");

describe('owf pilot', () => {
  test('a task passes G2 and G3, its branch is pushed, and it stops at approval', async () => {
    const s = await setup();
    const e = executors([fix], [approve]);
    const result = await pilotWork(
      { db: s.db, workspaceId: s.ws, home: s.home, executor: e.executor },
      s.task as never,
      s.runId,
      s.config
    );
    expect(result.outcome).toBe('awaiting_approval');
    expect(result.rounds.map(r => [r.build, r.review])).toEqual([['PASS', 'PASS']]);
    const origin = join(s.sandbox, 'origin.git');
    expect(git(origin, 'rev-parse', result.branch)).toBe(result.headSha as string);
    // Nothing merged: main is where the forge started.
    expect(git(origin, 'rev-parse', 'main')).toBe(s.mainAt);
    const proposal = JSON.parse(readFileSync(result.proposal as string, 'utf8'));
    expect(proposal).toMatchObject({ state: 'awaiting_approval', head: result.headSha });
    // The developer was told it has no shell; the reviewer saw the diff, not the developer's words.
    expect(e.seen.developer[0]).toContain('You have no shell');
    expect(e.seen.reviewer[0]).toContain("+export const greet = () => 'Hello';");
    expect(e.seen.reviewer[0]).toContain('greet() returns Hello');
    // The prompt offers exactly the severities the reviewer schema accepts.
    expect(e.seen.reviewer[0]).toContain(
      `"severity":${findingSeveritySchema.options.map(s => `"${s}"`).join('|')},`
    );
    // The developer edits but runs nothing; the reviewer neither edits nor runs.
    expect(e.seen.permissions.developer).toEqual([
      { action: 'edit', resource: '*', effect: 'allow' },
      { action: 'shell', resource: '*', effect: 'deny' },
    ]);
    expect(e.seen.permissions.reviewer).toEqual([
      { action: 'edit', resource: '*', effect: 'deny' },
      { action: 'shell', resource: '*', effect: 'deny' },
    ]);
  });

  test('main refuses a push: only a person merges', async () => {
    const s = await setup();
    const clone = join(s.sandbox, 'try');
    execFileSync('git', ['clone', '-q', join(s.sandbox, 'origin.git'), clone]);
    fix(clone);
    git(clone, 'commit', '-qam', 'direct');
    const push = spawnSync('git', ['-C', clone, 'push', 'origin', 'main'], { encoding: 'utf8' });
    expect(push.status).not.toBe(0);
    expect(push.stderr).toContain('main is protected');
  });

  test('a failed build goes back to the developer with its log, and the repair passes', async () => {
    const s = await setup();
    const e = executors(
      [dir => writeFileSync(join(dir, 'greet.ts'), "export const greet = () => 'Hi';\n"), fix],
      [approve]
    );
    const result = await pilotWork(
      { db: s.db, workspaceId: s.ws, home: s.home, executor: e.executor },
      s.task as never,
      s.runId,
      s.config
    );
    expect(result.rounds.map(r => [r.build, r.review])).toEqual([
      ['FAIL', null],
      ['PASS', 'PASS'],
    ]);
    expect(e.seen.developer[1]).toContain('The build gate failed');
    expect(e.seen.developer[1]).toContain('step greeting FAIL');
    expect(result.outcome).toBe('awaiting_approval');
  });

  test('a returned review goes back with its findings', async () => {
    const s = await setup();
    const blocker = JSON.stringify({
      decision: 'return',
      summary: 'wrong file touched',
      findings: [
        {
          severity: 'blocker',
          file: 'greet.ts',
          line: 1,
          evidence: "export const greet = () => 'Hello';",
          requirement: 'greet() returns Hello',
          rationale: 'pretend it is wrong',
          suggestion: 'fix it',
          verification: 'the check',
          uncertain: false,
        },
      ],
    });
    const e = executors(
      [fix, dir => writeFileSync(join(dir, 'greet.ts'), "export const greet = () => 'Hello!';\n")],
      [blocker, approve]
    );
    const result = await pilotWork(
      { db: s.db, workspaceId: s.ws, home: s.home, executor: e.executor },
      s.task as never,
      s.runId,
      s.config
    );
    expect(result.rounds.map(r => r.review)).toEqual(['FAIL', 'PASS']);
    expect(e.seen.developer[1]).toContain('[blocker] greet.ts:1 pretend it is wrong');
  });

  test('a reviewer answer that is not the schema blocks G3 and pushes nothing', async () => {
    const s = await setup();
    const e = executors([fix], ['Looks good to me!']);
    const result = await pilotWork(
      { db: s.db, workspaceId: s.ws, home: s.home, executor: e.executor },
      s.task as never,
      s.runId,
      s.config
    );
    expect(result.outcome).toBe('gates_failed');
    expect(result.rounds[0]).toMatchObject({
      build: 'PASS',
      review: 'BLOCKED',
      reviewerAnswer: 'Looks good to me!',
    });
    expect(
      spawnSync('git', [
        '-C',
        join(s.sandbox, 'origin.git'),
        'rev-parse',
        '--verify',
        result.branch,
      ]).status
    ).not.toBe(0);
    expect(existsSync(join(s.sandbox, 'proposals'))).toBe(true);
    expect(result.proposal).toBeUndefined();
  });

  test('a developer that changes nothing ends the task with no change', async () => {
    const s = await setup();
    const e = executors([() => undefined], [approve]);
    const result = await pilotWork(
      { db: s.db, workspaceId: s.ws, home: s.home, executor: e.executor },
      s.task as never,
      s.runId,
      s.config
    );
    expect(result.outcome).toBe('no_change');
    expect(e.seen.reviewer).toEqual([]);
  });

  test('only a local-only profile runs the pilot', async () => {
    const s = await setup();
    const e = executors([fix], [approve]);
    await expect(
      pilotWork(
        { db: s.db, workspaceId: s.ws, home: s.home, executor: e.executor },
        s.task as never,
        s.runId,
        {
          ...s.config,
          profile: {
            id: 'hosted',
            type: 'openai-compatible',
            endpoint: 'https://api.example.com/v1',
            privacy: 'approved-external',
            models: [{ id: 'm' }],
          },
        }
      )
    ).rejects.toThrow('local-only');
    expect(e.seen.developer).toEqual([]);
  });

  test('the reviewer answer is read out of a fence or prose', () => {
    expect(parseReviewerAnswer('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(() => parseReviewerAnswer('no json here')).toThrow('without a JSON object');
  });
});
