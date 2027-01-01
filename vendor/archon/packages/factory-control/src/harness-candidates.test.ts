import { afterEach, describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { HarnessEditCategory } from '@archon/factory-contracts';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  categoryOf,
  checkCandidate,
  type HarnessEditorPort,
  type HarnessFiles,
  type HarnessProbePort,
  type ProposeInput,
  runCandidateRound,
  treeDigest,
} from './harness-candidates';

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await removeTempTree(r);
});

const BASE: HarnessFiles = {
  'role.json': JSON.stringify({
    id: 'engineer',
    allowedTools: ['read', 'edit', 'test'],
    readOnly: false,
  }),
  'policy/owf-baseline.json': JSON.stringify({ deniedOperations: ['deploy', 'merge'] }),
  'system_prompt.md': 'You are the engineer.\n',
  'skills/test-first/SKILL.md': 'Write the failing test first.\n',
};

type Edit = (input: ProposeInput) => void;

/** A scripted editor: proposal `<dim[0]><index>` runs the matching edit, others change nothing. */
function editor(
  edits: Record<string, Edit>
): HarnessEditorPort & { calls: string[]; dirs: string[] } {
  const calls: string[] = [];
  const dirs: string[] = [];
  return {
    calls,
    dirs,
    async propose(input) {
      const label = `${input.dim[0]}${input.index}`;
      calls.push(label);
      dirs.push(input.dir);
      edits[label]?.(input);
    },
  };
}

/** Score = number of lines in system_prompt.md + skills present; deterministic. */
function prober(
  opts: { cost?: number } = {}
): HarnessProbePort & { seen: { label: string; files: HarnessFiles }[] } {
  const seen: { label: string; files: HarnessFiles }[] = [];
  return {
    seen,
    async probe(label, files) {
      seen.push({ label, files });
      const lines = (files['system_prompt.md'] ?? '').split('\n').filter(Boolean).length;
      const skills = Object.keys(files).filter(p => p.startsWith('skills/')).length;
      return {
        runRef: `run://${label}`,
        delivered: true,
        metrics: { score: lines + skills },
        costUsd: opts.cost ?? 0.1,
      };
    },
  };
}

const append =
  (rel: string, text: string): Edit =>
  ({ dir }) =>
    writeFileSync(join(dir, ...rel.split('/')), text, { flag: 'a' });
const write =
  (rel: string, text: string): Edit =>
  ({ dir }) => {
    const target = join(dir, ...rel.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  };

function tmpRoot(): string {
  const r = mkdtempSync(join(tmpdir(), 'owf-hc-'));
  roots.push(r);
  return r;
}

const caps = (k: number, maxCostUsd = 10) => ({ k, maxCostUsd, timeoutMs: 60_000 });

describe('harness candidates in disposable snapshots', () => {
  test('categories: only listed component paths are editable', () => {
    expect(categoryOf('system_prompt.md')).toBe('system_prompt');
    expect(categoryOf('skills/x/SKILL.md')).toBe('skills');
    expect(categoryOf('plugins/p.ts')).toBe('plugins');
    for (const locked of [
      'role.json',
      'policy/owf-baseline.json',
      'system_prompt/x.md',
      'skills',
      'hooks.json',
      'guardrails/x.md',
    ])
      expect(categoryOf(locked)).toBeUndefined();
    const permitted: HarnessEditCategory[] = ['system_prompt'];
    expect(checkCandidate(BASE, BASE, permitted)).toEqual([{ code: 'no_change' }]);
    expect(checkCandidate(BASE, { ...BASE, 'memory/m.md': 'x' }, permitted)).toEqual([
      { code: 'category_not_permitted', path: 'memory/m.md' },
    ]);
    const { 'policy/owf-baseline.json': _gone, ...noPolicy } = BASE;
    expect(checkCandidate(BASE, noPolicy, permitted)).toEqual([
      { code: 'locked_path', path: 'policy/owf-baseline.json' },
    ]);
  });

  test('allowed edits are probed and composed; the baseline is unchanged and every copy removed', async () => {
    const root = tmpRoot();
    const ed = editor({
      g1: append('system_prompt.md', 'Run the tests before you report.\n'),
      d1: write('skills/review-diff/SKILL.md', 'Read your own diff.\n'),
    });
    const pr = prober();
    const before = treeDigest(BASE);
    const round = await runCandidateRound(
      { editCategories: ['system_prompt', 'skills'], caps: caps(1) },
      BASE,
      {
        editor: ed,
        probe: pr,
        tmpRoot: root,
      }
    );
    expect(treeDigest(BASE)).toBe(before);
    expect(round.baseline).toMatchObject({ treeSha256: before, probe: { metrics: { score: 2 } } });
    expect(ed.calls).toEqual(['g1', 'd1']);
    expect(new Set(ed.dirs).size).toBe(2); // a fresh copy per session
    expect(readdirSync(root)).toEqual([]); // all disposable copies removed
    expect(round.candidates.map(c => [c.label, c.status, c.probe?.metrics.score])).toEqual([
      ['g1', 'probed', 3],
      ['d1', 'probed', 3],
      ['m1', 'probed', 4],
    ]);
    const composed = round.candidates[2];
    expect(composed?.files?.['system_prompt.md']).toContain('Run the tests');
    expect(composed?.files?.['skills/review-diff/SKILL.md']).toBe('Read your own diff.\n');
    expect(composed?.files?.['role.json']).toBe(BASE['role.json']);
    expect(composed?.diffSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(composed?.treeSha256).toBe(treeDigest(composed?.files ?? {}));
    expect(round.rollouts).toBe(4);
    expect(pr.seen[0]).toEqual({ label: 'baseline', files: BASE });
  });

  test('privileged and out-of-scope changes are rejected before any probe', async () => {
    const root = tmpRoot();
    const ed = editor({
      g1: write(
        'role.json',
        JSON.stringify({
          id: 'engineer',
          allowedTools: ['read', 'edit', 'test', 'deploy'],
          readOnly: false,
        })
      ),
      g2: ({ dir }) => unlinkSync(join(dir, 'policy', 'owf-baseline.json')),
      d1: write('memory/notes.md', 'remember everything\n'),
      d2: ({ dir }) => {
        append('system_prompt.md', 'extra\n')({ dir } as ProposeInput);
        symlinkSync(join(dir, 'role.json'), join(dir, 'skills', 'link.md'));
      },
    });
    const pr = prober();
    const round = await runCandidateRound(
      { editCategories: ['system_prompt', 'skills'], caps: caps(2) },
      BASE,
      {
        editor: ed,
        probe: pr,
        tmpRoot: root,
      }
    );
    const byLabel = Object.fromEntries(round.candidates.map(c => [c.label, c]));
    expect(byLabel.g1?.rejections).toEqual([{ code: 'locked_path', path: 'role.json' }]);
    expect(byLabel.g2?.rejections).toEqual([
      { code: 'locked_path', path: 'policy/owf-baseline.json' },
    ]);
    expect(byLabel.d1?.rejections).toEqual([
      { code: 'category_not_permitted', path: 'memory/notes.md' },
    ]);
    expect(byLabel.d2?.rejections).toContainEqual({
      code: 'not_a_regular_file',
      path: 'skills/link.md',
    });
    for (const c of round.candidates) {
      expect(c.status).toBe('rejected');
      expect(c.files).toBeUndefined();
    }
    expect(pr.seen.map(s => s.label)).toEqual(['baseline']); // nothing rejected was ever run
    expect(round.candidates.some(c => c.dim === 'composed')).toBe(false);
    expect(readdirSync(root)).toEqual([]);
  });

  test('budget: rollouts never exceed 4k and the cost cap stops probing', async () => {
    const edits: Record<string, Edit> = {};
    for (const l of ['g1', 'g2', 'd1', 'd2']) edits[l] = append('system_prompt.md', `${l}\n`);
    const cheap = await runCandidateRound(
      { editCategories: ['system_prompt'], caps: caps(2) },
      BASE,
      {
        editor: editor(edits),
        probe: prober(),
        tmpRoot: tmpRoot(),
      }
    );
    expect(cheap.rollouts).toBeLessThanOrEqual(8);
    const pricey = await runCandidateRound(
      { editCategories: ['system_prompt'], caps: caps(2, 0.25) },
      BASE,
      {
        editor: editor(edits),
        probe: prober({ cost: 0.1 }),
        tmpRoot: tmpRoot(),
      }
    );
    expect(pricey.rollouts).toBe(3); // baseline + 2, then the cap
    expect(pricey.candidates.filter(c => c.status === 'skipped_budget').map(c => c.label)).toEqual([
      'd1',
      'd2',
    ]);
  });

  test('composition needs a gain over baseline and takes each path from the better candidate', async () => {
    const worse = await runCandidateRound(
      { editCategories: ['skills', 'system_prompt'], caps: caps(1) },
      BASE,
      {
        editor: editor({
          g1: ({ dir }) => unlinkSync(join(dir, 'skills', 'test-first', 'SKILL.md')),
          d1: write('system_prompt.md', ''),
        }),
        probe: prober(),
        tmpRoot: tmpRoot(),
      }
    );
    expect(worse.candidates.map(c => [c.label, c.status, c.probe?.metrics.score])).toEqual([
      ['g1', 'probed', 1],
      ['d1', 'probed', 1],
    ]);

    const both = await runCandidateRound(
      { editCategories: ['system_prompt', 'skills'], caps: caps(1) },
      BASE,
      {
        editor: editor({
          g1: input => {
            write('system_prompt.md', 'one\ntwo\nthree\n')(input);
            write('skills/a/SKILL.md', 'a\n')(input);
          },
          d1: input => {
            write('system_prompt.md', 'short\nprompt\n')(input);
            write('skills/b/SKILL.md', 'b\n')(input);
          },
        }),
        probe: prober(),
        tmpRoot: tmpRoot(),
      }
    );
    const m1 = both.candidates.find(c => c.label === 'm1');
    expect(m1?.files?.['system_prompt.md']).toBe('one\ntwo\nthree\n');
    expect(m1?.probe?.metrics.score).toBe(6);
  });

  test('a probe or editor that mutates what it was given cannot change the baseline', async () => {
    const caller: HarnessFiles = { ...BASE };
    const vandal: HarnessProbePort = {
      async probe(label, files) {
        files['system_prompt.md'] = 'vandalised';
        return { runRef: `run://${label}`, delivered: true, metrics: { score: 1 }, costUsd: 0 };
      },
    };
    const round = await runCandidateRound(
      { editCategories: ['system_prompt'], caps: caps(1) },
      caller,
      {
        editor: editor({
          g1: input => {
            caller['role.json'] = '{"allowedTools":["deploy"]}';
            append('system_prompt.md', 'more\n')(input);
          },
        }),
        probe: vandal,
        tmpRoot: tmpRoot(),
      }
    );
    expect(round.baseline.treeSha256).toBe(treeDigest(BASE));
    const g1 = round.candidates.find(c => c.label === 'g1');
    expect(g1?.changes.map(c => c.path)).toEqual(['system_prompt.md']);
    expect(g1?.files?.['role.json']).toBe(BASE['role.json']);
  });

  test('an editor that throws still leaves no copy behind and the baseline intact', async () => {
    const root = tmpRoot();
    const failing: HarnessEditorPort = {
      async propose({ dir }) {
        writeFileSync(join(dir, 'system_prompt.md'), 'half-written');
        throw new Error('editor crashed');
      },
    };
    await expect(
      runCandidateRound({ editCategories: ['system_prompt'], caps: caps(1) }, BASE, {
        editor: failing,
        probe: prober(),
        tmpRoot: root,
      })
    ).rejects.toThrow('editor crashed');
    expect(readdirSync(root)).toEqual([]);
    expect(BASE['system_prompt.md']).toBe('You are the engineer.\n');
  });
});
