#!/usr/bin/env bun
/**
 * Supply chain report for the OpenWorkFactory build (P12-03b): a CycloneDX SBOM, a license
 * check and, when given an advisory feed, the vulnerabilities that apply to what is installed.
 *
 *   bun scripts/supply-chain-report.ts --root vendor/archon
 *     [--sbom out.cdx.json] [--report out.md] [--audit audit.json]
 *
 * - Components come from the lockfile (`bun.lock`): every package, version and integrity hash.
 * - Licenses come from each installed package's own package.json (isolated layout under
 *   `node_modules/.bun`, or hoisted under `node_modules`); a package not installed is `unknown`.
 * - "Factory runtime" is the dependency closure of the `factory-*` workspaces: the code OWF adds
 *   and everything it loads. The rest is Archon's web UI, docs site, providers and dev tools.
 * - `--audit` takes `bun audit --json` output. That feed lists advisories by package name, not by
 *   installed version, so each advisory is matched here against the versions actually locked.
 *
 * Exit 1 when a package in the factory runtime carries a denied license (strong copyleft,
 * source-available or no license); advisories are reported, never silently fixed: the pinned
 * upstream is changed only by a reviewed upgrade.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface LockPackage {
  key: string;
  name: string;
  version: string;
  integrity?: string;
  deps: string[];
  workspace?: string;
}

export interface Advisory {
  id?: number | string;
  url?: string;
  title?: string;
  severity?: string;
  vulnerable_versions?: string;
}

export const DENIED_LICENSE = /^(AGPL|GPL|SSPL|BUSL|Commons-Clause|UNLICENSED$)/i;
const SEVERITIES = ['critical', 'high', 'moderate', 'low'] as const;

export function parseLock(text: string): {
  packages: Map<string, LockPackage>;
  factoryRoots: string[];
} {
  const lock = Bun.JSONC.parse(text) as {
    workspaces: Record<string, { name?: string } & Record<string, unknown>>;
    packages: Record<string, unknown[]>;
  };
  const depNames = (o: Record<string, unknown> | undefined) =>
    ['dependencies', 'optionalDependencies', 'peerDependencies'].flatMap(k =>
      Object.keys((o?.[k] as Record<string, string> | undefined) ?? {})
    );
  const packages = new Map<string, LockPackage>();
  for (const [key, entry] of Object.entries(lock.packages)) {
    const spec = String(entry[0]);
    const at = spec.lastIndexOf('@');
    const name = spec.slice(0, at);
    const version = spec.slice(at + 1);
    if (version.startsWith('workspace:')) {
      const dir = version.slice('workspace:'.length);
      packages.set(key, {
        key,
        name,
        version: 'workspace',
        deps: depNames(lock.workspaces[dir]),
        workspace: dir,
      });
      continue;
    }
    const meta = (entry[2] ?? {}) as Record<string, unknown>;
    const integrity = typeof entry[3] === 'string' ? entry[3] : undefined;
    packages.set(key, { key, name, version, integrity, deps: depNames(meta) });
  }
  const factoryRoots = [...packages.values()]
    .filter(p => p.workspace && /(^|\/)factory-[^/]+$/.test(p.workspace))
    .map(p => p.key);
  return { packages, factoryRoots };
}

/** The lock key `name` resolves to from `from`: the nearest `from/…/name` override, else hoisted. */
function resolve(
  packages: Map<string, LockPackage>,
  from: string,
  name: string
): string | undefined {
  const parts = from.split('/');
  for (let i = parts.length; i > 0; i--) {
    const key = `${parts.slice(0, i).join('/')}/${name}`;
    if (packages.has(key)) return key;
  }
  return packages.has(name) ? name : undefined;
}

export function closure(packages: Map<string, LockPackage>, roots: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length) {
    const key = stack.pop() as string;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const dep of packages.get(key)?.deps ?? []) {
      const next = resolve(packages, key, dep);
      if (next && !seen.has(next)) stack.push(next);
    }
  }
  return seen;
}

export function licenseOf(root: string, pkg: LockPackage): string {
  const isolated = join(root, 'node_modules', '.bun');
  const candidates: string[] = [];
  if (existsSync(isolated)) {
    const prefix = `${pkg.name.replace('/', '+')}@${pkg.version}`;
    for (const dir of new Bun.Glob(`${prefix}*`).scanSync({ cwd: isolated, onlyFiles: false }))
      if (dir === prefix || dir.startsWith(`${prefix}+`))
        candidates.push(join(isolated, dir, 'node_modules', pkg.name, 'package.json'));
  }
  candidates.push(join(root, 'node_modules', pkg.name, 'package.json'));
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const json = JSON.parse(readFileSync(file, 'utf8')) as {
      version?: string;
      license?: string | { type?: string };
      licenses?: { type?: string }[];
    };
    if (json.version !== pkg.version) continue;
    const license =
      typeof json.license === 'string'
        ? json.license
        : (json.license?.type ?? json.licenses?.map(l => l.type).join(' OR '));
    return license?.trim() || 'unknown';
  }
  return 'not-installed';
}

/**
 * Is every alternative of an SPDX expression denied? `MIT OR GPL-3.0` is fine, `GPL-3.0` is not.
 * `unknown` and `not-installed` are never denied here: they go to review instead.
 */
export function licenseDenied(expr: string): boolean {
  const alternatives = expr.replace(/[()]/g, '').split(/\s+OR\s+/i);
  return alternatives.every(alt =>
    alt.split(/\s+AND\s+/i).some(term => DENIED_LICENSE.test(term.trim()))
  );
}

function hexOf(integrity: string): { alg: string; content: string } | undefined {
  const m = /^(sha512|sha384|sha256|sha1)-(.+)$/.exec(integrity);
  if (!m) return undefined;
  const alg = { sha512: 'SHA-512', sha384: 'SHA-384', sha256: 'SHA-256', sha1: 'SHA-1' }[
    m[1]
  ] as string;
  return { alg, content: Buffer.from(m[2], 'base64').toString('hex') };
}

export interface Finding {
  name: string;
  version: string;
  factoryRuntime: boolean;
  advisory: Advisory;
}

export function matchAdvisories(
  packages: Map<string, LockPackage>,
  runtime: Set<string>,
  audit: Record<string, Advisory[]>
): Finding[] {
  const findings: Finding[] = [];
  const byName = new Map<string, LockPackage[]>();
  for (const p of packages.values())
    if (!p.workspace) byName.set(p.name, [...(byName.get(p.name) ?? []), p]);
  for (const [name, advisories] of Object.entries(audit)) {
    const installed = byName.get(name) ?? [];
    for (const advisory of advisories) {
      const range = advisory.vulnerable_versions;
      if (!range) continue;
      const hits = new Map<string, boolean>();
      for (const p of installed)
        if (Bun.semver.satisfies(p.version, range))
          hits.set(p.version, (hits.get(p.version) ?? false) || runtime.has(p.key));
      for (const [version, factoryRuntime] of hits)
        findings.push({ name, version, factoryRuntime, advisory });
    }
  }
  const rank = (s?: string) => {
    const i = SEVERITIES.indexOf((s ?? 'low') as (typeof SEVERITIES)[number]);
    return i < 0 ? SEVERITIES.length : i;
  };
  return findings.sort(
    (a, b) =>
      Number(b.factoryRuntime) - Number(a.factoryRuntime) ||
      rank(a.advisory.severity) - rank(b.advisory.severity) ||
      a.name.localeCompare(b.name)
  );
}

function args(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (!flag?.startsWith('--') || argv[i + 1] === undefined)
      throw new Error(`bad argument: ${flag}`);
    out[flag.slice(2)] = argv[i + 1] as string;
  }
  return out;
}

if (import.meta.main) {
  let opts: Record<string, string>;
  try {
    opts = args(process.argv.slice(2));
  } catch (error) {
    console.error(`supply-chain: ${(error as Error).message}`);
    process.exit(2);
  }
  const root = opts.root ?? 'vendor/archon';
  const { packages, factoryRoots } = parseLock(readFileSync(join(root, 'bun.lock'), 'utf8'));
  if (factoryRoots.length === 0) {
    console.error('supply-chain: no factory-* workspaces in the lockfile');
    process.exit(2);
  }
  const runtime = closure(packages, factoryRoots);
  const external = [...packages.values()].filter(p => !p.workspace);
  const licenses = new Map(external.map(p => [p.key, licenseOf(root, p)]));

  const denied = external.filter(
    p => runtime.has(p.key) && licenseDenied(licenses.get(p.key) as string)
  );
  const deniedElsewhere = external.filter(
    p => !runtime.has(p.key) && licenseDenied(licenses.get(p.key) as string)
  );
  // A license a person must read: none declared, or a pointer to a file instead of an SPDX id.
  const review = external.filter(p => {
    const l = licenses.get(p.key) as string;
    return runtime.has(p.key) && (l === 'unknown' || /^SEE LICENSE/i.test(l));
  });
  const notInstalled = external.filter(p => licenses.get(p.key) === 'not-installed');

  if (opts.sbom) {
    const bom = {
      bomFormat: 'CycloneDX',
      specVersion: '1.5',
      version: 1,
      metadata: {
        component: { type: 'application', name: 'openworkfactory', 'bom-ref': 'openworkfactory' },
        tools: [{ name: 'scripts/supply-chain-report.ts' }],
      },
      components: external
        .map(p => {
          const hash = p.integrity ? hexOf(p.integrity) : undefined;
          const license = licenses.get(p.key) as string;
          return {
            type: 'library',
            'bom-ref': `pkg:npm/${p.name}@${p.version}#${p.key}`,
            name: p.name,
            version: p.version,
            purl: `pkg:npm/${p.name.replace(/^@/, '%40')}@${p.version}`,
            scope: runtime.has(p.key) ? 'required' : 'optional',
            ...(hash ? { hashes: [hash] } : {}),
            ...(license === 'unknown' ||
            license === 'not-installed' ||
            /^SEE LICENSE/i.test(license)
              ? {}
              : { licenses: [{ expression: license }] }),
            properties: [{ name: 'owf:factory-runtime', value: String(runtime.has(p.key)) }],
          };
        })
        .sort((a, b) => a['bom-ref'].localeCompare(b['bom-ref'])),
    };
    writeFileSync(opts.sbom, `${JSON.stringify(bom, null, 2)}\n`);
  }

  let findings: Finding[] | undefined;
  if (opts.audit)
    findings = matchAdvisories(packages, runtime, JSON.parse(readFileSync(opts.audit, 'utf8')));

  const runtimeExternal = external.filter(p => runtime.has(p.key));
  const tally = new Map<string, number>();
  for (const p of runtimeExternal) {
    const l = licenses.get(p.key) as string;
    tally.set(l, (tally.get(l) ?? 0) + 1);
  }
  const lines: string[] = [
    '# Supply chain report',
    '',
    `Components: ${external.length} locked packages, ${runtimeExternal.length} in the factory runtime (the closure of the factory-* workspaces).`,
    '',
    '## Licenses (factory runtime)',
    '',
    '| License | Packages |',
    '| --- | --- |',
    ...[...tally.entries()].sort((a, b) => b[1] - a[1]).map(([l, n]) => `| ${l} | ${n} |`),
    '',
    `Denied in the factory runtime: ${denied.length ? denied.map(p => `${p.name}@${p.version} (${licenses.get(p.key)})`).join(', ') : 'none'}.`,
    `Denied outside it: ${deniedElsewhere.length ? deniedElsewhere.map(p => `${p.name}@${p.version} (${licenses.get(p.key)})`).join(', ') : 'none'}.`,
    `To review by hand (factory runtime, no SPDX license): ${review.length ? review.map(p => `${p.name}@${p.version} (${licenses.get(p.key)})`).join(', ') : 'none'}.`,
    `Not installed on this platform, license not read: ${notInstalled.length} (platform-specific binaries).`,
  ];
  if (findings) {
    const count = (rt: boolean) =>
      SEVERITIES.map(
        s =>
          `${s} ${findings?.filter(f => f.factoryRuntime === rt && f.advisory.severity === s).length}`
      ).join(', ');
    lines.push(
      '',
      '## Vulnerabilities (advisories matched to locked versions)',
      '',
      `Factory runtime: ${count(true)}.`,
      `Elsewhere (web UI, docs, providers, dev tools): ${count(false)}.`,
      '',
      '| Package | Version | Severity | Factory runtime | Advisory |',
      '| --- | --- | --- | --- | --- |',
      ...findings
        .filter(
          f =>
            f.factoryRuntime || f.advisory.severity === 'critical' || f.advisory.severity === 'high'
        )
        .map(
          f =>
            `| ${f.name} | ${f.version} | ${f.advisory.severity ?? '?'} | ${f.factoryRuntime ? 'yes' : 'no'} | [${(f.advisory.title ?? '').replace(/\|/g, '\\|')}](${f.advisory.url ?? ''}) |`
        ),
      '',
      'Moderate and low advisories outside the factory runtime are counted above, not listed.'
    );
  }
  const report = `${lines.join('\n')}\n`;
  if (opts.report) writeFileSync(opts.report, report);
  else process.stdout.write(report);

  if (denied.length) {
    console.error(
      `supply-chain: denied license in the factory runtime: ${denied.map(p => p.name).join(', ')}`
    );
    process.exit(1);
  }
}
