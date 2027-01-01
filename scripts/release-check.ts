#!/usr/bin/env bun
/**
 * Release artifact checks (P12-06): what must be true of the repository before the
 * owner can decide on a release. It reads files only: nothing is tagged, built,
 * published or fetched.
 *
 *   bun scripts/release-check.ts [--root <repo>]
 *
 * Checks:
 * - version: `OWF_VERSION` in factory-cli/src/version.ts is semver and CHANGELOG.md
 *   has a `## [<version>]` section.
 * - release files: LICENSE, notices, security, contributing, changelog, quickstart,
 *   capability matrix, upgrade and upstream-update procedures exist and are not empty.
 * - notices: every upstream in upstreams.lock.json has its license file and is named
 *   in THIRD_PARTY_NOTICES.md with its license; every pinned external tool (Spec Kit,
 *   OpenCode) is named there too.
 * - links: every relative link in README.md, the root docs and docs/ (except the
 *   implementation plan's history) points at a file that exists.
 * - quickstart: every `bash scripts/<file>` and `bun scripts/<file>` in README.md and
 *   docs/setup/quickstart.md names a script that exists.
 * - capability matrix: every row has a known status, and cites evidence files that exist.
 *
 * Exit 0 when every check passes, 1 when one fails (each failure is printed).
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

export const MATRIX_STATUSES = [
  'verified live',
  'verified locally',
  'contract only',
  'pending',
  'blocked',
] as const;

export const RELEASE_FILES = [
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'SECURITY.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  'README.md',
  'docs/setup/quickstart.md',
  'docs/capability-matrix.md',
  'docs/operations/upgrade.md',
  'docs/operations/upstream-updates.md',
];

const VERSION_FILE = 'vendor/archon/packages/factory-cli/src/version.ts';
const OPENCODE_FILE = 'vendor/archon/packages/factory-inference/src/opencode.ts';
const SPEC_KIT_LOCK = 'integrations/spec-kit/spec-kit.lock.json';

export interface CheckResult {
  name: string;
  failures: string[];
}

function read(root: string, path: string): string | undefined {
  const full = join(root, path);
  return existsSync(full) ? readFileSync(full, 'utf8') : undefined;
}

export function checkVersion(root: string): CheckResult {
  const failures: string[] = [];
  const source = read(root, VERSION_FILE);
  const version = source?.match(/export const OWF_VERSION = '([^']+)'/)?.[1];
  if (!version) failures.push(`${VERSION_FILE}: no OWF_VERSION`);
  else {
    if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version))
      failures.push(`OWF_VERSION ${version} is not semver`);
    const changelog = read(root, 'CHANGELOG.md') ?? '';
    const escaped = version.replace(/\./g, '\\.');
    if (!new RegExp(`^## \\[${escaped}\\]`, 'm').test(changelog))
      failures.push(`CHANGELOG.md has no "## [${version}]" section`);
  }
  return { name: `version${version ? ` ${version}` : ''}`, failures };
}

export function checkReleaseFiles(root: string): CheckResult {
  const failures = RELEASE_FILES.filter(f => !(read(root, f) ?? '').trim()).map(
    f => `${f} is missing or empty`
  );
  return { name: 'release files', failures };
}

export function checkNotices(root: string): CheckResult {
  const failures: string[] = [];
  const notices = read(root, 'THIRD_PARTY_NOTICES.md') ?? '';
  const lock = JSON.parse(read(root, 'upstreams.lock.json') ?? '{"upstreams":[]}') as {
    upstreams: { id: string; license: string; localPath: string }[];
  };
  if (lock.upstreams.length === 0) failures.push('upstreams.lock.json lists no upstream');
  for (const u of lock.upstreams) {
    const hasLicense = ['LICENSE', 'LICENSE.md', 'LICENSE.txt'].some(f =>
      existsSync(join(root, u.localPath, f))
    );
    if (!hasLicense) failures.push(`${u.localPath}: no LICENSE file`);
    if (!notices.includes(`${u.localPath}/LICENSE`))
      failures.push(`THIRD_PARTY_NOTICES.md does not point at ${u.localPath}/LICENSE`);
    if (!notices.includes(u.license))
      failures.push(`THIRD_PARTY_NOTICES.md does not name ${u.id}'s license ${u.license}`);
  }
  if (existsSync(join(root, SPEC_KIT_LOCK)) && !notices.includes(SPEC_KIT_LOCK))
    failures.push(`THIRD_PARTY_NOTICES.md does not name the Spec Kit pin ${SPEC_KIT_LOCK}`);
  const opencode = read(root, OPENCODE_FILE)?.match(/version: '([^']+)'/)?.[1];
  if (opencode && !(notices.includes('OpenCode') && notices.includes(opencode)))
    failures.push(`THIRD_PARTY_NOTICES.md does not name the pinned OpenCode ${opencode}`);
  return { name: 'notices', failures };
}

function markdownFiles(root: string): string[] {
  const files = [
    'README.md',
    'SECURITY.md',
    'CONTRIBUTING.md',
    'CHANGELOG.md',
    'THIRD_PARTY_NOTICES.md',
  ].filter(f => existsSync(join(root, f)));
  const walk = (dir: string) => {
    const full = join(root, dir);
    if (!existsSync(full)) return;
    for (const entry of readdirSync(full)) {
      const path = `${dir}/${entry}`;
      // The implementation plan's cards and evidence are history, linked by id.
      if (path === 'docs/implementation') continue;
      if (statSync(join(root, path)).isDirectory()) walk(path);
      else if (entry.endsWith('.md')) files.push(path);
    }
  };
  walk('docs');
  return files;
}

export function checkLinks(root: string): CheckResult {
  const failures: string[] = [];
  for (const file of markdownFiles(root)) {
    const text = (read(root, file) ?? '').replace(/```[\s\S]*?```/g, '');
    for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1] as string;
      if (/^[a-z]+:/i.test(target) || target.startsWith('#')) continue;
      const path = decodeURIComponent(target.split('#')[0] as string);
      const resolved = resolve(join(root, dirname(file)), path);
      if (!existsSync(resolved))
        failures.push(`${file}: link to ${target} (${relative(root, resolved)}) does not exist`);
    }
  }
  return { name: 'links', failures };
}

export function checkQuickstart(root: string): CheckResult {
  const failures: string[] = [];
  for (const file of ['README.md', 'docs/setup/quickstart.md']) {
    const text = read(root, file) ?? '';
    for (const match of text.matchAll(/\b(?:bash|bun) (scripts\/[A-Za-z0-9_./-]+)/g)) {
      const script = match[1] as string;
      if (!existsSync(join(root, script))) failures.push(`${file}: ${script} does not exist`);
    }
  }
  return { name: 'quickstart commands', failures };
}

export function checkCapabilityMatrix(root: string): CheckResult {
  const failures: string[] = [];
  const text = read(root, 'docs/capability-matrix.md') ?? '';
  // Rows of the tables whose header starts with "Capability"; other tables are prose.
  const body: string[][] = [];
  let header: string | undefined;
  for (const line of text.split('\n')) {
    if (!line.startsWith('|')) {
      header = undefined;
      continue;
    }
    if (/^\|\s*-/.test(line)) continue;
    const cells = line
      .split('|')
      .slice(1, -1)
      .map(c => c.trim());
    if (header === undefined) header = cells[0];
    else if (header === 'Capability') body.push(cells);
  }
  if (body.length === 0) failures.push('docs/capability-matrix.md has no capability rows');
  for (const row of body) {
    const [capability, status, , evidence] = row;
    if (!MATRIX_STATUSES.includes(status as (typeof MATRIX_STATUSES)[number]))
      failures.push(`capability "${capability}": unknown status "${status}"`);
    const cited = [...(evidence ?? '').matchAll(/\b(P\d{2}-(?:\d{2}[a-z]?|GATE))\b/g)].map(
      m => m[1]
    );
    if (cited.length === 0) failures.push(`capability "${capability}": no evidence cited`);
    for (const id of cited)
      if (!existsSync(join(root, 'docs/implementation/evidence', `${id}.md`)))
        failures.push(`capability "${capability}": evidence ${id} does not exist`);
  }
  return { name: `capability matrix (${body.length} rows)`, failures };
}

export function runReleaseChecks(root: string): CheckResult[] {
  return [
    checkVersion(root),
    checkReleaseFiles(root),
    checkNotices(root),
    checkLinks(root),
    checkQuickstart(root),
    checkCapabilityMatrix(root),
  ];
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--root');
  const root = resolve(at >= 0 ? (args[at + 1] ?? '.') : join(import.meta.dir, '..'));
  const results = runReleaseChecks(root);
  for (const r of results) {
    console.log(`${r.failures.length === 0 ? 'PASS' : 'FAIL'} ${r.name}`);
    for (const f of r.failures) console.log(`    ${f}`);
  }
  process.exit(results.every(r => r.failures.length === 0) ? 0 : 1);
}
