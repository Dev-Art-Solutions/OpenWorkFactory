import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import {
  FactoryError,
  HARNESS_EDIT_CATEGORIES,
  type HarnessEditCategory,
  type HarnessManifest,
} from '@archon/factory-contracts';

/**
 * Propose → probe → compose for one role harness, in disposable snapshots (P11-03a).
 *
 * A harness snapshot is a file map. Only these paths are editable, each in one category:
 *
 *   system_prompt.md            system_prompt
 *   memory/**                   memory
 *   tool_guidance/**            tool_guidance
 *   subagents/**                subagents
 *   skills/**                   skills
 *   scripts/**                  scripts
 *   plugins/**                  plugins
 *
 * Everything else — `role.json` (allowed and denied tools, operations, read-only flag,
 * capabilities), `policy/**`, and any path not listed — is locked. A candidate that adds,
 * changes or deletes a locked path, uses a category the manifest did not permit, leaves a
 * symlink or special file, or escapes the snapshot is rejected before it is ever probed.
 *
 * Every editor session gets its own copy in a fresh temporary directory, which is removed
 * afterwards whatever happens. The base is copied when the round starts (later changes to
 * the caller's object do not count), probes get copies too, and the copy is checked against
 * its digest at the end: no proposal or probe can change the baseline.
 *
 * Budget, after the upstream ledger: at most 4k rollouts. One baseline probe, k general and
 * k domain proposals, then up to k compositions, stopping early at the cost cap.
 */

export type HarnessFiles = Record<string, string>;

const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES = 500;

export function categoryOf(path: string): HarnessEditCategory | undefined {
  if (path === 'system_prompt.md') return 'system_prompt';
  const top = path.split('/')[0];
  if (
    path.includes('/') &&
    (HARNESS_EDIT_CATEGORIES as readonly string[]).includes(top ?? '') &&
    top !== 'system_prompt'
  )
    return top as HarnessEditCategory;
  return undefined;
}

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Digest of a whole tree: sorted `path\0sha256(content)` lines. */
export function treeDigest(files: HarnessFiles): string {
  return sha(
    Object.keys(files)
      .sort()
      .map(p => `${p}\0${sha(files[p] ?? '')}`)
      .join('\n')
  );
}

export interface HarnessChange {
  path: string;
  kind: 'added' | 'changed' | 'deleted';
  category?: HarnessEditCategory;
}

export function diffTrees(base: HarnessFiles, next: HarnessFiles): HarnessChange[] {
  const out: HarnessChange[] = [];
  for (const path of new Set([...Object.keys(base), ...Object.keys(next)])) {
    const kind = !(path in base)
      ? 'added'
      : !(path in next)
        ? 'deleted'
        : base[path] !== next[path]
          ? 'changed'
          : null;
    if (kind) out.push({ path, kind, category: categoryOf(path) });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function diffDigest(base: HarnessFiles, changes: HarnessChange[], next: HarnessFiles): string {
  return sha(
    changes
      .map(
        c =>
          `${c.kind}\0${c.path}\0${c.path in base ? sha(base[c.path] ?? '') : '-'}\0${c.path in next ? sha(next[c.path] ?? '') : '-'}`
      )
      .join('\n')
  );
}

export interface CandidateRejection {
  code: 'locked_path' | 'category_not_permitted' | 'not_a_regular_file' | 'too_large' | 'no_change';
  path?: string;
}

/** Why a proposed tree may not be probed; empty when it may. */
export function checkCandidate(
  base: HarnessFiles,
  next: HarnessFiles,
  permitted: readonly HarnessEditCategory[]
): CandidateRejection[] {
  const allowed = new Set<string>(permitted);
  const changes = diffTrees(base, next);
  if (changes.length === 0) return [{ code: 'no_change' }];
  const out: CandidateRejection[] = [];
  for (const c of changes) {
    if (!c.category) out.push({ code: 'locked_path', path: c.path });
    else if (!allowed.has(c.category)) out.push({ code: 'category_not_permitted', path: c.path });
  }
  return out;
}

function writeSnapshot(dir: string, files: HarnessFiles): void {
  for (const [path, content] of Object.entries(files)) {
    const target = join(dir, ...path.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
}

/** Read a snapshot back; anything that is not a regular file, or too big, is reported. */
function readSnapshot(dir: string): { files: HarnessFiles; problems: CandidateRejection[] } {
  const files: HarnessFiles = {};
  const problems: CandidateRejection[] = [];
  const walk = (at: string): void => {
    for (const name of readdirSync(at)) {
      const full = join(at, name);
      const rel = relative(dir, full).split(sep).join('/');
      const st = lstatSync(full);
      if (st.isDirectory()) walk(full);
      else if (!st.isFile()) problems.push({ code: 'not_a_regular_file', path: rel });
      else if (st.size > MAX_FILE_BYTES || Object.keys(files).length >= MAX_FILES)
        problems.push({ code: 'too_large', path: rel });
      else files[rel] = readFileSync(full, 'utf8');
    }
  };
  walk(dir);
  return { files, problems };
}

export interface ProposeInput {
  /** A disposable copy of the snapshot; edit files in place. */
  dir: string;
  dim: 'general' | 'domain';
  index: number;
  permitted: readonly HarnessEditCategory[];
  /** The baseline probe the proposal should improve on. */
  baseline: ProbeOutcome;
}

/** The editor: harness2's proposer in production, a scripted fake in tests. */
export interface HarnessEditorPort {
  propose(input: ProposeInput): Promise<void>;
}

export interface ProbeOutcome {
  runRef: string;
  delivered: boolean;
  metrics: Record<string, number>;
  costUsd: number;
}

/** The executor: one rollout of a harness on the experiment's (offline) task. */
export interface HarnessProbePort {
  probe(label: string, files: HarnessFiles): Promise<ProbeOutcome>;
}

export interface CandidateRecord {
  label: string;
  dim: 'general' | 'domain' | 'composed';
  status: 'probed' | 'rejected' | 'skipped_budget';
  files?: HarnessFiles;
  changes: HarnessChange[];
  rejections: CandidateRejection[];
  diffSha256?: string;
  treeSha256?: string;
  probe?: ProbeOutcome;
}

export interface CandidateRound {
  baseline: { treeSha256: string; probe: ProbeOutcome };
  candidates: CandidateRecord[];
  rollouts: number;
  costUsd: number;
}

const score = (p?: ProbeOutcome) =>
  p?.delivered ? (p.metrics.score ?? 0) : Number.NEGATIVE_INFINITY;

export async function runCandidateRound(
  manifest: Pick<HarnessManifest, 'editCategories' | 'caps'>,
  base: HarnessFiles,
  ports: { editor: HarnessEditorPort; probe: HarnessProbePort; tmpRoot?: string }
): Promise<CandidateRound> {
  const baseCopy: HarnessFiles = { ...base };
  const baseSha = treeDigest(baseCopy);
  for (const path of Object.keys(baseCopy))
    if (path.startsWith('/') || path.split('/').some(s => s === '..' || s === '' || s === '.'))
      throw new FactoryError('validation_failed', `harness snapshot path is not relative: ${path}`);
  const { k, maxCostUsd } = manifest.caps;
  const maxRollouts = 4 * k;
  let rollouts = 0;
  let costUsd = 0;
  const withinBudget = () => rollouts < maxRollouts && costUsd < maxCostUsd;
  const probe = async (label: string, files: HarnessFiles) => {
    rollouts += 1;
    const out = await ports.probe.probe(label, { ...files });
    costUsd += out.costUsd;
    return out;
  };

  const baselineProbe = await probe('baseline', baseCopy);
  const candidates: CandidateRecord[] = [];
  const record = async (
    label: string,
    dim: CandidateRecord['dim'],
    files: HarnessFiles,
    extra: CandidateRejection[] = []
  ) => {
    const changes = diffTrees(baseCopy, files);
    const rejections = [...extra, ...checkCandidate(baseCopy, files, manifest.editCategories)];
    const rec: CandidateRecord = { label, dim, status: 'rejected', changes, rejections };
    if (rejections.length === 0) {
      rec.files = files;
      rec.diffSha256 = diffDigest(baseCopy, changes, files);
      rec.treeSha256 = treeDigest(files);
      if (withinBudget()) {
        rec.probe = await probe(label, files);
        rec.status = 'probed';
      } else rec.status = 'skipped_budget';
    }
    candidates.push(rec);
  };

  for (const dim of ['general', 'domain'] as const) {
    for (let index = 1; index <= k; index += 1) {
      const dir = mkdtempSync(join(ports.tmpRoot ?? tmpdir(), 'owf-harness-'));
      try {
        writeSnapshot(dir, baseCopy);
        await ports.editor.propose({
          dir,
          dim,
          index,
          permitted: manifest.editCategories,
          baseline: baselineProbe,
        });
        const { files, problems } = readSnapshot(dir);
        await record(`${dim[0]}${index}`, dim, files, problems);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }

  // Compose: best probed proposals first; each changed path is taken from the best
  // candidate that changed it. Composition i starts from the i-th best proposal.
  const ranked = candidates
    .filter(c => c.status === 'probed' && score(c.probe) > score(baselineProbe))
    .sort((a, b) => score(b.probe) - score(a.probe) || a.label.localeCompare(b.label));
  for (let i = 0; i < Math.min(k, ranked.length); i += 1) {
    const order = [...ranked.slice(i), ...ranked.slice(0, i)];
    const files: HarnessFiles = { ...baseCopy };
    const taken = new Set<string>();
    for (const c of order)
      for (const ch of c.changes) {
        if (taken.has(ch.path)) continue;
        taken.add(ch.path);
        if (ch.kind === 'deleted') delete files[ch.path];
        else files[ch.path] = c.files?.[ch.path] ?? '';
      }
    const duplicate = candidates.some(c => c.treeSha256 === treeDigest(files));
    if (!duplicate) await record(`m${i + 1}`, 'composed', files);
  }

  if (treeDigest(baseCopy) !== baseSha)
    throw new FactoryError(
      'internal',
      'the base harness snapshot changed during a candidate round'
    );
  return { baseline: { treeSha256: baseSha, probe: baselineProbe }, candidates, rollouts, costUsd };
}
