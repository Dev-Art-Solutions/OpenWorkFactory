/**
 * Seed an isolated Archon home with Archon's own deterministic test provider
 * (vendor/archon/packages/provider-contract/src/fixtures/test-provider), installed
 * the way `archon plugin add` lays it out: an executable in <home>/plugins and a
 * provider receipt under <home>/plugins/installed/<id>/receipt.json.
 *
 * The provider echoes each prompt back and needs no credential, so a workflow
 * can run a real `prompt:` node with no API key and no network. Test fixture only:
 * the receipt names a local file, not a release.
 *
 * Usage: bun scripts/smoke/seed-test-provider.ts <archon-home>
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { descriptor } from '../../vendor/archon/packages/provider-contract/src/fixtures/test-provider/main';
import { providerReceiptSchema } from '../../vendor/archon/packages/plugin-manifest/src/index';
import { receiptPath } from '../../vendor/archon/packages/plugin-manifest/src/store';

const RECEIPT_ID = 'owf-fixture/test-provider';
const EXECUTABLE = `archon-provider-${descriptor.id}`;

const home = process.argv[2];
if (!home) {
  console.error('usage: bun scripts/smoke/seed-test-provider.ts <archon-home>');
  process.exit(2);
}
const pluginsDir = join(resolve(home), 'plugins');
await mkdir(pluginsDir, { recursive: true });

const fixture = resolve(
  import.meta.dir,
  '../../vendor/archon/packages/provider-contract/src/fixtures/test-provider/main.ts'
);
const fileName = process.platform === 'win32' ? `${EXECUTABLE}.exe` : EXECUTABLE;
const outfile = join(pluginsDir, fileName);
const build = Bun.spawnSync(
  [process.execPath, 'build', '--compile', fixture, '--outfile', outfile],
  { stdout: 'pipe', stderr: 'pipe' }
);
if (build.exitCode !== 0) {
  console.error(`bun build --compile failed:\n${build.stderr.toString()}`);
  process.exit(1);
}

const sha256 = createHash('sha256')
  .update(await readFile(outfile))
  .digest('hex');
const receipt = providerReceiptSchema.parse({
  schemaVersion: 1,
  id: RECEIPT_ID,
  manifest: {
    schemaVersion: 1,
    kind: 'provider',
    name: descriptor.id,
    description: 'Archon deterministic test provider (OWF smoke fixture)',
    executable: EXECUTABLE,
  },
  tag: 'fixture',
  commit: '0'.repeat(40),
  installedAt: new Date().toISOString(),
  files: [{ path: fileName, sha256 }],
  descriptor,
});
const target = receiptPath(pluginsDir, RECEIPT_ID);
await mkdir(join(target, '..'), { recursive: true });
await writeFile(target, `${JSON.stringify(receipt, null, 2)}\n`);
console.log(`seeded ${descriptor.id} -> ${outfile}`);
