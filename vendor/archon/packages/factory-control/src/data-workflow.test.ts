import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LocalDeliveryAdapter } from '@archon/factory-adapters';
import { newId } from '@archon/factory-contracts';
import {
  LocalArtifactStore,
  artifactRepository,
  claimService,
  deliveryRepository,
} from '@archon/factory-store';
import {
  DATA_WORKFLOW,
  acquireDataset,
  authorizeSource,
  checkReproducibility,
  parseCsv,
  renderDataReport,
  resultSha256,
  runRecipe,
  validateDataset,
} from './data-workflow';
import { ENGINEERING_ROLES, GENERIC_ROLES } from './role-defaults';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';
import { validateGenericWorkflow } from './workflow-definition';

afterEach(cleanupFixtures);

const CSV = [
  'region,month,units,note',
  'north,2026-01-01,120,',
  'south,2026-01-01,80,"late, partial"',
  'north,2026-02-01,140,',
  'south,2026-02-01,95,"said ""final"""',
  'east,2026-02-01,30,',
].join('\r\n');
const SCHEMA = {
  schemaVersion: 1,
  columns: [
    { name: 'region', type: 'string' },
    { name: 'month', type: 'date' },
    { name: 'units', type: 'number' },
    { name: 'note', type: 'string', required: false },
  ],
};
const bytesOf = (text: string) => new TextEncoder().encode(text);
const clock = () => new Date('2026-12-31T12:00:00.000Z');

const recipeFor = (datasetSha256: string) => ({
  schemaVersion: 1 as const,
  datasetSha256,
  filters: [{ column: 'month', op: 'gte' as const, value: '2026-01-01' }],
  groupBy: ['region'],
  aggregates: [
    { op: 'sum' as const, column: 'units', as: 'total' },
    { op: 'count' as const, as: 'months' },
    { op: 'mean' as const, column: 'units', as: 'average' },
  ],
  sort: [{ column: 'total', desc: true }],
});

async function sandbox(name: string) {
  const f = await factoryFixture(name);
  const root = join(f.path, '..');
  const data = join(root, 'data', 'sales');
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, 'units.csv'), CSV);
  mkdirSync(join(root, 'data', 'sales-private'), { recursive: true });
  writeFileSync(join(root, 'data', 'sales-private', 'salaries.csv'), 'name,salary\r\na,1\r\n');
  const policy = {
    schemaVersion: 1,
    id: 'sales-data',
    version: 2,
    sources: [
      {
        id: 'sales',
        kind: 'file',
        locator: `${join(root, 'data', 'sales')}/`,
        license: 'internal use',
      },
      {
        id: 'stats',
        kind: 'url',
        locator: 'https://stats.example.org/open/',
        license: 'CC BY 4.0',
      },
      { id: 'one', kind: 'url', locator: 'https://data.example.com/sales.csv', license: 'CC0' },
    ],
  };
  const reads: string[] = [];
  const read = async (locator: string) => {
    reads.push(locator);
    return new Uint8Array(readFileSync(locator));
  };
  return { f, root, policy, reads, read, file: join(data, 'units.csv') };
}

describe('data pack', () => {
  test('the workflow validates with no git, forge or deploy', () => {
    const roles = [...ENGINEERING_ROLES, ...GENERIC_ROLES];
    expect(
      validateGenericWorkflow(DATA_WORKFLOW, { roles, capabilities: new Set(['delivery']) })
    ).toEqual([]);
    expect(
      DATA_WORKFLOW.steps
        .flatMap(s => ('tools' in s ? [...s.tools] : []) as string[])
        .some(t => /^(git|forge|deploy|shell|web)\./.test(t))
    ).toBe(false);
    // The reproduction is acted by another role than the analysis.
    expect(DATA_WORKFLOW.steps.find(s => s.id === 'review')?.role.id).toBe('qa');
  });

  test('disallowed sources are refused before anything is read', async () => {
    const s = await sandbox('data-deny');
    const deny = (locator: string, why: string, policy: unknown = s.policy) =>
      failsWith(acquireDataset({ policy, locator, read: s.read, clock }), 'policy_denied').then(
        e => {
          expect(e.message).toContain(why);
        }
      );
    const sales = join(s.root, 'data', 'sales');
    // A sibling whose name starts like the authorized folder is not under it.
    await deny(join(s.root, 'data', 'sales-private', 'salaries.csv'), 'no source');
    // Walking up out of the folder, or relative paths.
    await deny(`${sales}/../sales-private/salaries.csv`, 'without . or ..');
    await deny(`${sales}/./units.csv`, 'without . or ..');
    await deny('data/sales/units.csv', 'must be absolute');
    await deny(`${sales}//units.csv`, 'without . or ..');
    // The folder itself is not a file under it.
    await deny(`${sales}/`, 'no source');
    // URLs: another host, a path that normalizes out of the prefix, credentials, other schemes.
    await deny('https://evil.example.org/open/x.csv', 'no source');
    await deny('https://stats.example.org/open/../private/x.csv', 'no source');
    await deny('https://user:pw@stats.example.org/open/x.csv', 'credentials');
    await deny('ftp://stats.example.org/open/x.csv', 'ftp: is not allowed');
    await deny('https://data.example.com/sales.csv.bak', 'no source');
    await deny('http://stats.example.org/open/x.csv', 'no source');
    // Nothing is authorized by an empty policy.
    await deny(s.file, 'no source', { ...s.policy, sources: [] });
    expect(s.reads).toEqual([]);

    // A source of one kind never authorizes the other.
    const mixed = {
      ...s.policy,
      sources: [{ id: 'm', kind: 'file', locator: 'https://mirror.example.org/', license: 'x' }],
    };
    await deny('https://mirror.example.org/a.csv', 'no source', mixed);
    // The reader gets the normalized locator, and the record names it.
    const seen: string[] = [];
    const fake = async (l: string) => {
      seen.push(l);
      return bytesOf('a\n1\n');
    };
    const got = await acquireDataset({
      policy: s.policy,
      locator: 'https://STATS.example.org/open/a.csv',
      read: fake,
      clock,
    });
    expect(seen).toEqual(['https://stats.example.org/open/a.csv']);
    expect(got.acquisition).toMatchObject({
      sourceId: 'stats',
      locator: 'https://stats.example.org/open/a.csv',
      retrievedAt: '2026-12-31T12:00:00.000Z',
    });
    // What is authorized: exact URL, under a URL prefix (normalized), under the file folder.
    expect(authorizeSource(s.policy, 'https://data.example.com/sales.csv').source.id).toBe('one');
    expect(authorizeSource(s.policy, 'https://STATS.example.org/open/a/b.csv').locator).toBe(
      'https://stats.example.org/open/a/b.csv'
    );
    expect(authorizeSource(s.policy, s.file).source.id).toBe('sales');
    expect(() =>
      authorizeSource({ ...s.policy, sources: [s.policy.sources[0], s.policy.sources[0]] }, s.file)
    ).toThrow(/source ids are unique/);
  });

  test('validation: columns, required values, types; CSV quoting', () => {
    expect(parseCsv('a,b\r\n"x, y","say ""hi"""\n"multi\nline",2')).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"'],
      ['multi\nline', '2'],
    ]);
    expect(() => parseCsv('a\n"open')).toThrow(/quoted field/);
    // A quote inside an unquoted field is a character.
    expect(parseCsv('x,ab"c')).toEqual([['x', 'ab"c']]);
    const ok = validateDataset(bytesOf(CSV), SCHEMA);
    expect(ok.problems).toEqual([]);
    expect(ok.rows[1]).toEqual({
      region: 'south',
      month: '2026-01-01',
      units: 80,
      note: 'late, partial',
    });
    expect(ok.rows[0]?.note).toBeNull();

    const bad = [
      'region,month,units,note,extra',
      'north,2026-02-30,12x,,keep',
      ',2026-01-01,5,,',
      'west,2026-01-01',
      'east,2026-03-01,007,,',
      'west,2026-01-01,1,,keep,more',
    ].join('\n');
    expect(validateDataset(bytesOf(bad), SCHEMA).problems).toEqual([
      { code: 'bad_value', row: 1, column: 'month', value: '2026-02-30', type: 'date' },
      { code: 'bad_value', row: 1, column: 'units', value: '12x', type: 'number' },
      { code: 'missing_value', row: 2, column: 'region' },
      { code: 'ragged_row', row: 3, cells: 2, expected: 5 },
      { code: 'bad_value', row: 4, column: 'units', value: '007', type: 'number' },
      { code: 'ragged_row', row: 5, cells: 6, expected: 5 },
    ]);
    expect(validateDataset(bytesOf(bad), SCHEMA).rows).toEqual([]);
    expect(validateDataset(bytesOf('region,region,month,units,note\n'), SCHEMA).problems).toEqual([
      { code: 'empty_dataset' },
    ]);
    expect(
      validateDataset(bytesOf('region,region,month\nx,y,2026-13-01\n'), SCHEMA).problems
    ).toEqual([
      { code: 'duplicate_column', column: 'region' },
      { code: 'missing_column', column: 'units' },
      { code: 'missing_column', column: 'note' },
    ]);
  });

  test('reproducibility: an independent rerun matches the claim exactly, or the gate fails', async () => {
    const s = await sandbox('data-repro');
    const { acquisition, bytes } = await acquireDataset({
      policy: s.policy,
      locator: s.file,
      read: s.read,
      clock,
    });
    expect(acquisition).toMatchObject({
      sourceId: 'sales',
      policy: { id: 'sales-data', version: 2 },
      size: bytes.byteLength,
    });
    const recipe = recipeFor(acquisition.sha256);
    const { rows } = validateDataset(bytes, SCHEMA);
    const result = runRecipe(rows, recipe);
    expect(result).toEqual([
      { region: 'north', total: 260, months: 2, average: 130 },
      { region: 'south', total: 175, months: 2, average: 87.5 },
      { region: 'east', total: 30, months: 1, average: 30 },
    ]);
    // Deterministic: the same rows give the same digest; so does a second acquisition.
    expect(resultSha256(runRecipe(rows, recipe))).toBe(resultSha256(result));
    const again = await acquireDataset({ policy: s.policy, locator: s.file, read: s.read, clock });
    expect(again.acquisition.sha256).toBe(acquisition.sha256);

    const analysis = {
      schemaVersion: 1 as const,
      recipe,
      resultSha256: resultSha256(result),
      findings: [{ text: 'North sold the most units.', rows: [0] }],
    };
    const base = {
      acquisition,
      bytes,
      schema: SCHEMA,
      analysis,
      analyst: 'analyst#1',
      reviewer: 'qa#1',
    };
    const pass = checkReproducibility(base);
    expect(pass).toMatchObject({ status: 'PASS', reasons: [], resultSha256: resultSha256(result) });
    expect(pass.result).toEqual(result);

    expect(checkReproducibility({ ...base, reviewer: 'analyst#1' })).toMatchObject({
      status: 'BLOCKED',
      reasons: [{ code: 'not_independent' }],
    });
    // The analyst's claimed digest is not what the recipe gives.
    const wrong = { ...analysis, resultSha256: 'a'.repeat(64) };
    expect(checkReproducibility({ ...base, analysis: wrong }).reasons).toEqual([
      { code: 'result_mismatch', claimed: 'a'.repeat(64), reproduced: resultSha256(result) },
    ]);
    // The bytes changed after acquisition (one value edited): both the dataset and the result differ.
    const tampered = bytesOf(CSV.replace('north,2026-02-01,140', 'north,2026-02-01,141'));
    expect(checkReproducibility({ ...base, bytes: tampered }).reasons.map(r => r.code)).toEqual([
      'dataset_mismatch',
      'result_mismatch',
    ]);
    // A recipe for another dataset, an invalid dataset, a finding about a row that does not exist.
    const other = {
      ...analysis,
      recipe: recipeFor('b'.repeat(64)),
      findings: [{ text: 'x', rows: [3] }],
    };
    expect(checkReproducibility({ ...base, analysis: other }).reasons).toEqual([
      { code: 'recipe_dataset_mismatch', recipe: 'b'.repeat(64), acquired: acquisition.sha256 },
      { code: 'finding_row_out_of_range', finding: 0, row: 3, rows: 3 },
    ]);
    const invalid = bytesOf(CSV.replace('120', 'many'));
    const v = checkReproducibility({ ...base, bytes: invalid });
    expect(v.status).toBe('FAIL');
    expect(v.reasons[1]).toMatchObject({
      code: 'invalid_dataset',
      problems: [{ code: 'bad_value', row: 1 }],
    });
    // Only a reproduced result is reported.
    await failsWith(
      Promise.resolve().then(() =>
        renderDataReport({
          title: 'x',
          acquisition,
          license: 'internal use',
          analysis,
          verdict: { ...pass, status: 'FAIL' },
        })
      ),
      'validation_failed'
    );
    await failsWith(
      Promise.resolve().then(() =>
        renderDataReport({
          title: 'x',
          acquisition,
          license: 'internal use',
          analysis: wrong,
          verdict: pass,
        })
      ),
      'validation_failed'
    );
  });

  test('recipe semantics: filters, nulls, min/max, sort ties keep order', () => {
    const rows = [
      { k: 'a', v: 3 },
      { k: 'b', v: null },
      { k: 'a', v: 1 },
      { k: 'c', v: 3 },
    ];
    const base = {
      schemaVersion: 1 as const,
      datasetSha256: 'c'.repeat(64),
      filters: [] as { column: string; op: 'ne'; value: string }[],
      groupBy: ['k'],
      aggregates: [
        { op: 'min' as const, column: 'v', as: 'min' },
        { op: 'max' as const, column: 'v', as: 'max' },
        { op: 'sum' as const, column: 'v', as: 'sum' },
      ],
      sort: [{ column: 'max', desc: false }],
    };
    expect(runRecipe(rows, base)).toEqual([
      { k: 'b', min: null, max: null, sum: null },
      { k: 'a', min: 1, max: 3, sum: 4 },
      { k: 'c', min: 3, max: 3, sum: 3 },
    ]);
    const filtered = { ...base, filters: [{ column: 'k', op: 'ne' as const, value: 'a' }] };
    expect(runRecipe(rows, filtered).map(r => r.k)).toEqual(['b', 'c']);
    const ops = (op: 'eq' | 'gt' | 'gte' | 'lt' | 'lte', value: number) =>
      runRecipe(rows, {
        ...base,
        groupBy: [],
        filters: [{ column: 'v', op, value } as never],
        aggregates: [{ op: 'count', as: 'n' }],
      })[0]?.n;
    expect([ops('eq', 3), ops('gt', 1), ops('gte', 1), ops('lt', 3), ops('lte', 3)]).toEqual([
      2, 2, 3, 2, 4,
    ]);
    // A mean is over the non-null values only.
    const mean = runRecipe(rows, {
      ...base,
      groupBy: [],
      sort: [],
      aggregates: [{ op: 'mean', column: 'v', as: 'm' }],
    });
    expect(mean).toEqual([{ m: 7 / 3 }]);
  });

  test('end to end: dataset and reproducible report delivered locally after approval', async () => {
    const s = await sandbox('data-e2e');
    const project = await s.f.project('sales', { workflowProfile: 'custom' });
    const taskId = await s.f.task(project.id);
    const { acquisition, bytes } = await acquireDataset({
      policy: s.policy,
      locator: s.file,
      read: s.read,
      clock,
    });
    const { rows } = validateDataset(bytes, SCHEMA);
    const recipe = recipeFor(acquisition.sha256);
    const result = runRecipe(rows, recipe);
    const analysis = {
      schemaVersion: 1 as const,
      recipe,
      resultSha256: resultSha256(result),
      findings: [{ text: 'North sold the most units.', rows: [0] }],
    };
    const verdict = checkReproducibility({
      acquisition,
      bytes,
      schema: SCHEMA,
      analysis,
      analyst: 'analyst#1',
      reviewer: 'qa#1',
    });
    const report = renderDataReport({
      title: 'Units by region',
      acquisition,
      license: 'internal use',
      analysis,
      verdict,
    });
    expect(report).toContain('| north | 260 | 2 | 130 |');
    expect(report).toContain(`Dataset sha256: ${acquisition.sha256}`);
    expect(report).toContain('License: internal use');
    expect(report).toContain(`Result sha256: ${analysis.resultSha256}`);
    expect(report).toContain('- North sold the most units. (result rows 1)');

    const store = await LocalArtifactStore.open(join(s.root, 'artifacts'), { maxBytes: 1_000_000 });
    const claim = await claimService(s.f.db, s.f.ws, { clock: s.f.clock }).claim({
      taskId,
      owner: 'analyst#1',
      expectedVersion: 1,
      leaseMs: 60_000,
      workflowVersion: 'data-analysis@1',
      contextSnapshotId: newId(),
    });
    const repo = artifactRepository(s.f.db, store, s.f.ws, { clock: s.f.clock });
    const save = (name: string, mime: string, content: Uint8Array) =>
      repo.save({
        projectId: project.id,
        taskId,
        runId: claim.runId,
        type: 'output',
        name,
        mime,
        sensitivity: 'internal',
        createdBy: 'analyst#1',
        retentionPolicy: 'forever',
        bytes: content,
      });
    const saved = [
      await save('units.csv', 'text/csv', bytes),
      await save(
        'acquisition.json',
        'application/json',
        bytesOf(`${JSON.stringify(acquisition, null, 2)}\n`)
      ),
      await save('report.md', 'text/markdown', bytesOf(report)),
    ];
    const delivery = new LocalDeliveryAdapter(s.f.db, s.f.ws, { store, clock: s.f.clock });
    const { digest } = await delivery.manifest(taskId);
    const input = {
      taskId,
      target: `folder:${join(s.root, 'out')}`,
      artifacts: saved.map(a => ({
        artifactId: a.id,
        name: a.name,
        mime: a.mime,
        sha256: a.sha256,
        size: a.size,
      })),
      digest,
    };
    await failsWith(delivery.deliver(input, 'data-deliver-1'), 'policy_denied');
    await deliveryRepository(s.f.db, s.f.ws, { clock: s.f.clock }).approve(taskId, digest, 'owner');
    const dest = (await delivery.deliver(input, 'data-deliver-1')).location.slice('folder:'.length);
    expect(readdirSync(dest).sort()).toEqual([
      'acquisition.json',
      'manifest.json',
      'report.md',
      'units.csv',
    ]);
    // The delivered dataset reproduces the reported result.
    const delivered = new Uint8Array(readFileSync(join(dest, 'units.csv')));
    const deliveredAcq = JSON.parse(readFileSync(join(dest, 'acquisition.json'), 'utf8'));
    expect(
      checkReproducibility({
        acquisition: deliveredAcq,
        bytes: delivered,
        schema: SCHEMA,
        analysis,
        analyst: 'analyst#1',
        reviewer: 'user',
      }).status
    ).toBe('PASS');
  });
});
