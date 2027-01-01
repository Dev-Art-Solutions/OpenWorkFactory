/**
 * The OpenWorkFactory version and what it is built from. `OWF_VERSION` is the one
 * place the version is written; `scripts/release-check.ts` requires CHANGELOG.md
 * to have a section for it. The Archon engine keeps its own upstream version
 * (vendor/archon/package.json), which OWF never changes.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SCHEMA_STEPS } from '@archon/factory-store';

export const OWF_VERSION = '0.1.0';

export interface UpstreamPin {
  id: string;
  commitSha: string;
  license: string;
}

export interface VersionInfo {
  owf: string;
  /** The Archon engine's own version, from vendor/archon/package.json. */
  engine?: string;
  /** Bun running this process. */
  runtime: string;
  /** Schema steps this build applies (additive only). */
  schemaSteps: number;
  latestSchemaStep: string;
  /** The pinned source snapshots, when upstreams.lock.json is present (not in the image). */
  upstreams: UpstreamPin[];
}

/** From src/: vendor/archon is three levels up, the repository root five. */
const ARCHON_ROOT = resolve(import.meta.dir, '../../..');
const REPO_ROOT = resolve(ARCHON_ROOT, '../..');

function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

export function versionInfo(
  paths: { archonPackage?: string; upstreamsLock?: string } = {}
): VersionInfo {
  const pkg = readJson<{ version?: string }>(
    paths.archonPackage ?? resolve(ARCHON_ROOT, 'package.json')
  );
  const lock = readJson<{ upstreams?: UpstreamPin[] }>(
    paths.upstreamsLock ?? resolve(REPO_ROOT, 'upstreams.lock.json')
  );
  return {
    owf: OWF_VERSION,
    ...(pkg?.version ? { engine: pkg.version } : {}),
    runtime: Bun.version,
    schemaSteps: SCHEMA_STEPS.length,
    latestSchemaStep: SCHEMA_STEPS[SCHEMA_STEPS.length - 1]?.id ?? '',
    upstreams: (lock?.upstreams ?? []).map(u => ({
      id: u.id,
      commitSha: u.commitSha,
      license: u.license,
    })),
  };
}

export function renderVersion(info: VersionInfo): string[] {
  return [
    `OpenWorkFactory ${info.owf}`,
    `  engine     Archon ${info.engine ?? 'unknown'}`,
    `  runtime    Bun ${info.runtime}`,
    `  schema     ${info.schemaSteps} steps, latest ${info.latestSchemaStep}`,
    ...info.upstreams.map(u => `  upstream   ${u.id} ${u.commitSha.slice(0, 12)} (${u.license})`),
  ];
}
