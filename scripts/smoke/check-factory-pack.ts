/**
 * Check a `archon pack graph --json` read of the factory pack against its manifest.
 * Usage: bun scripts/smoke/check-factory-pack.ts <graph.json> <archon-plugin.json> <archon-version>
 * Prints one "ok"/"FAIL" line per check; exits 1 when any fails.
 */
import { readFileSync } from 'node:fs';

const [graphFile, manifestFile, archonVersion] = process.argv.slice(2);
if (!graphFile || !manifestFile || !archonVersion) {
  console.error('usage: check-factory-pack.ts <graph.json> <archon-plugin.json> <archon-version>');
  process.exit(2);
}
const graph = JSON.parse(readFileSync(graphFile, 'utf8'));
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));

let failures = 0;
const check = (name: string, ok: boolean, detail = ''): void => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failures++;
};

const parse = (v: string): number[] => v.replace(/^[^0-9]*/, '').split('.').map(n => Number.parseInt(n, 10) || 0);
const atLeast = (have: string, want: string): boolean => {
  const [a, b] = [parse(have), parse(want)];
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
};
const range = String(manifest.compatibility?.archon ?? '');
const minimum = /^>=\s*(\S+)$/.exec(range)?.[1];
check('manifest kind is workflow-pack', manifest.kind === 'workflow-pack', manifest.kind);
check(`archon ${archonVersion} satisfies ${range}`, !!minimum && atLeast(archonVersion, minimum));

const entrypoints = Object.keys(manifest.entrypoints ?? {});
const stageWorkflows = new Set<string>((graph.stages ?? []).map((s: { workflow?: string; name?: string }) => s.workflow ?? s.name));
const missing = entrypoints.filter(e => !stageWorkflows.has(e));
check(`all ${entrypoints.length} entrypoints load as stages`, missing.length === 0 && graph.stages?.length === entrypoints.length,
  missing.length ? `missing: ${missing.join(', ')}` : `${graph.stages?.length} stages`);
check('no workflow discovery errors', (graph.discoveryErrors ?? []).length === 0,
  JSON.stringify(graph.discoveryErrors ?? []).slice(0, 200));
check('pack document has no problems', (graph.document?.problems ?? []).length === 0,
  JSON.stringify(graph.document?.problems ?? []).slice(0, 200));

process.exit(failures === 0 ? 0 : 1);
