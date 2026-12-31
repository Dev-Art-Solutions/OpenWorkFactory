import { createHash } from 'node:crypto';
import {
  type AnalysisRecipe,
  type DataAcquisition,
  type DataAnalysis,
  type DataSourcePolicy,
  type DatasetSchema,
  FactoryError,
  canonicalJson,
  dataAcquisitionSchema,
  dataAnalysisSchema,
  dataSourcePolicySchema,
  datasetSchemaSchema,
} from '@archon/factory-contracts';

/**
 * The data pack: its workflow, and the checks that make a data result trustworthy.
 *
 *  - Acquisition reads only what the project's data source policy authorizes, checked before
 *    anything is read, and records the exact bytes' digest.
 *  - Validation checks the dataset against its schema: columns, required values, types.
 *  - Analysis is a declarative recipe, so an independent reviewer runs it again on the same
 *    bytes. The result must match the analyst's digest exactly; the reviewer must be another
 *    instance; the dataset must be the one acquired.
 *  - The report carries the provenance and license, the recipe, the result and how to
 *    reproduce it.
 */

export const DATA_WORKFLOW = {
  schemaVersion: 1,
  id: 'data-analysis',
  version: 1,
  domain: 'custom',
  description:
    'Acquire authorized data, validate it, analyse it reproducibly, have the result reproduced independently, and deliver the dataset and report after the user approves.',
  taskTypes: ['research', 'chore'],
  outputs: [
    { kind: 'dataset', description: 'The acquired dataset, with its acquisition record.' },
    {
      kind: 'analysis',
      description: 'The recipe, the result digest and the findings; the report.',
    },
    { kind: 'test-report', description: 'The independent reproduction.' },
  ],
  delivery: { kind: 'dataset', output: 'dataset' },
  requires: [],
  gates: [
    { id: 'authorized-source', description: 'Read only from authorized sources.', required: true },
    { id: 'data-validation', description: 'The dataset matches its schema.', required: true },
    {
      id: 'reproducibility',
      description: 'Another instance reran the recipe and got the same result.',
      required: true,
    },
  ],
  start: 'acquire',
  steps: [
    {
      id: 'acquire',
      role: { id: 'analyst', version: 1 },
      state: 'EXECUTING',
      tools: ['fs.read', 'artifact.write'],
      produces: ['dataset'],
      gates: ['authorized-source'],
      outcomes: { acquired: 'validate', denied: '@blocked' },
      budget: 3,
    },
    {
      id: 'validate',
      role: { id: 'analyst', version: 1 },
      state: 'VERIFYING',
      tools: ['fs.read', 'artifact.write'],
      gates: ['data-validation'],
      outcomes: { valid: 'analyse', invalid: 'acquire' },
    },
    {
      id: 'analyse',
      role: { id: 'analyst', version: 1 },
      state: 'VERIFYING',
      tools: ['fs.read', 'artifact.write'],
      produces: ['analysis'],
      outcomes: { analysed: 'review' },
      budget: 4,
    },
    {
      id: 'review',
      role: { id: 'qa', version: 1 },
      state: 'VERIFYING',
      tools: ['fs.read', 'artifact.write'],
      produces: ['test-report'],
      gates: ['reproducibility'],
      outcomes: { reproduced: 'approve', failed: 'analyse' },
    },
    {
      id: 'approve',
      role: { id: 'analyst', version: 1 },
      state: 'READY_FOR_USER',
      wait: { kind: 'human', state: 'WAITING_USER_REVIEW', resumeOn: 'approved' },
      outcomes: { approved: '@deliver', changes: 'analyse', rejected: '@blocked' },
    },
  ],
} as const;

const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

function parse<T>(
  schema: {
    safeParse(
      v: unknown
    ):
      | { success: true; data: T }
      | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
  },
  input: unknown,
  what: string
): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success)
    throw new FactoryError(
      'validation_failed',
      `invalid ${what}: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    );
  return parsed.data;
}

export function parseDataSourcePolicy(input: unknown): DataSourcePolicy {
  return parse(dataSourcePolicySchema, input, 'data source policy');
}

/** A file locator as plain segments, or undefined when it walks up, repeats or is relative. */
function fileSegments(locator: string): string[] | undefined {
  const parts = locator.replace(/\\/g, '/').split('/');
  const body = parts.slice(1, parts.at(-1) === '' ? -1 : undefined);
  if (parts[0] !== '' && !/^[A-Za-z]:$/.test(parts[0] ?? '')) return undefined;
  if (body.some(p => p === '' || p === '.' || p === '..')) return undefined;
  return parts;
}

/**
 * The source authorizing `locator`, or `policy_denied`. Files must be absolute, with no
 * `.`/`..` or empty segments; URLs must be http(s) with no credentials, compared after
 * normalization. A source ending in `/` covers what is under it; any other matches exactly.
 */
export function authorizeSource(policyInput: unknown, locator: string) {
  const policy = parseDataSourcePolicy(policyInput);
  const deny = (why: string) =>
    new FactoryError('policy_denied', `${locator} is not an authorized source: ${why}`, false, {
      locator,
      policy: `${policy.id}@${policy.version}`,
    });
  let normalized: string;
  let kind: 'file' | 'url';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(locator)) {
    let url: URL;
    try {
      url = new URL(locator);
    } catch {
      throw deny('not a valid URL');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:')
      throw deny(`${url.protocol} is not allowed`);
    if (url.username || url.password) throw deny('credentials in a URL are not allowed');
    normalized = url.href;
    kind = 'url';
  } else {
    const segments = fileSegments(locator);
    if (!segments) throw deny('a file locator must be absolute, without . or .. segments');
    normalized = segments.join('/');
    kind = 'file';
  }
  const source = policy.sources.find(s => {
    if (s.kind !== kind) return false;
    const allowed = kind === 'url' ? new URL(s.locator).href : s.locator.replace(/\\/g, '/');
    return allowed.endsWith('/')
      ? normalized.startsWith(allowed) && normalized !== allowed
      : normalized === allowed;
  });
  if (!source) throw deny(`no source of ${policy.id}@${policy.version} covers it`);
  return { source, policy, locator: normalized };
}

/** Read an authorized source, after authorizing it, and record exactly what was read. */
export async function acquireDataset(input: {
  policy: unknown;
  locator: string;
  read: (locator: string) => Promise<Uint8Array>;
  clock?: () => Date;
}): Promise<{ acquisition: DataAcquisition; bytes: Uint8Array }> {
  const { source, policy, locator } = authorizeSource(input.policy, input.locator);
  const bytes = await input.read(locator);
  const acquisition: DataAcquisition = {
    schemaVersion: 1,
    sourceId: source.id,
    locator,
    policy: { id: policy.id, version: policy.version },
    retrievedAt: (input.clock ?? (() => new Date()))().toISOString(),
    sha256: sha256(bytes),
    size: bytes.byteLength,
  };
  return { acquisition, bytes };
}

/** RFC 4180 CSV: quoted fields, doubled quotes, commas and line breaks inside quotes, CRLF or LF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (quoted) throw new FactoryError('validation_failed', 'the CSV ends inside a quoted field');
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export type DataValue = string | number | null;
export type DataRow = Record<string, DataValue>;

export type DataProblem =
  | { code: 'empty_dataset' }
  | { code: 'missing_column'; column: string }
  | { code: 'duplicate_column'; column: string }
  | { code: 'ragged_row'; row: number; cells: number; expected: number }
  | { code: 'missing_value'; row: number; column: string }
  | { code: 'bad_value'; row: number; column: string; value: string; type: string };

const NUMBER = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;
const isDate = (v: string) =>
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

/**
 * The data-validation gate: the dataset (CSV with a header) against its schema. Rows are
 * numbered from 1 after the header. Columns the schema does not name are kept as strings.
 */
export function validateDataset(
  bytes: Uint8Array,
  schemaInput: unknown
): { problems: DataProblem[]; rows: DataRow[] } {
  const schema: DatasetSchema = parse(datasetSchemaSchema, schemaInput, 'dataset schema');
  const [header, ...body] = parseCsv(new TextDecoder().decode(bytes));
  const problems: DataProblem[] = [];
  if (!header || body.length === 0) return { problems: [{ code: 'empty_dataset' }], rows: [] };
  const seen = new Set<string>();
  for (const name of header) {
    if (seen.has(name)) problems.push({ code: 'duplicate_column', column: name });
    seen.add(name);
  }
  for (const column of schema.columns)
    if (!seen.has(column.name)) problems.push({ code: 'missing_column', column: column.name });
  if (problems.length > 0) return { problems, rows: [] };
  const types = new Map(schema.columns.map(c => [c.name, c]));
  const rows: DataRow[] = [];
  body.forEach((cells, index) => {
    const n = index + 1;
    if (cells.length !== header.length) {
      problems.push({ code: 'ragged_row', row: n, cells: cells.length, expected: header.length });
      return;
    }
    const row: DataRow = {};
    header.forEach((name, i) => {
      const raw = cells[i] as string;
      const column = types.get(name);
      if (!column) {
        row[name] = raw;
        return;
      }
      if (raw === '') {
        if (column.required) problems.push({ code: 'missing_value', row: n, column: name });
        row[name] = null;
      } else if (column.type === 'number' && !NUMBER.test(raw))
        problems.push({ code: 'bad_value', row: n, column: name, value: raw, type: 'number' });
      else if (column.type === 'date' && !isDate(raw))
        problems.push({ code: 'bad_value', row: n, column: name, value: raw, type: 'date' });
      else row[name] = column.type === 'number' ? Number(raw) : raw;
    });
    rows.push(row);
  });
  return { problems, rows: problems.length > 0 ? [] : rows };
}

const compare = (a: DataValue, b: DataValue): number => {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a) < String(b) ? -1 : 1;
};

/**
 * Run a recipe: filters (all must hold), groups in order of first appearance, aggregates
 * over non-null values (`count` counts rows), then a stable sort. Deterministic: the same
 * rows and recipe give the same result, in the same order.
 */
export function runRecipe(rows: readonly DataRow[], recipe: AnalysisRecipe): DataRow[] {
  const kept = rows.filter(row =>
    recipe.filters.every(f => {
      const c = compare(row[f.column] ?? null, f.value);
      return { eq: c === 0, ne: c !== 0, gt: c > 0, gte: c >= 0, lt: c < 0, lte: c <= 0 }[f.op];
    })
  );
  const groups = new Map<string, DataRow[]>();
  for (const row of kept) {
    const key = JSON.stringify(recipe.groupBy.map(g => row[g] ?? null));
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const result = [...groups.values()].map(group => {
    const out: DataRow = {};
    for (const g of recipe.groupBy) out[g] = (group[0] as DataRow)[g] ?? null;
    for (const a of recipe.aggregates) {
      if (a.op === 'count') {
        out[a.as] = group.length;
        continue;
      }
      const values = group
        .map(r => r[a.column ?? ''])
        .filter((v): v is number => typeof v === 'number');
      if (values.length === 0) out[a.as] = null;
      else if (a.op === 'sum') out[a.as] = values.reduce((s, v) => s + v, 0);
      else if (a.op === 'mean') out[a.as] = values.reduce((s, v) => s + v, 0) / values.length;
      else if (a.op === 'min') out[a.as] = Math.min(...values);
      else out[a.as] = Math.max(...values);
    }
    return out;
  });
  return result.sort((x, y) => {
    for (const s of recipe.sort) {
      const c = compare(x[s.column] ?? null, y[s.column] ?? null);
      if (c !== 0) return s.desc ? -c : c;
    }
    return 0;
  });
}

/** The digest of a result: what an analysis claims and a reproduction must match. */
export function resultSha256(result: readonly DataRow[]): string {
  return sha256(canonicalJson(result));
}

export type ReproducibilityReason =
  | { code: 'not_independent' }
  | { code: 'dataset_mismatch'; recorded: string; actual: string }
  | { code: 'recipe_dataset_mismatch'; recipe: string; acquired: string }
  | { code: 'invalid_dataset'; problems: DataProblem[] }
  | { code: 'result_mismatch'; claimed: string; reproduced: string }
  | { code: 'finding_row_out_of_range'; finding: number; row: number; rows: number };

export interface ReproducibilityVerdict {
  status: 'PASS' | 'FAIL' | 'BLOCKED';
  reasons: ReproducibilityReason[];
  result: DataRow[];
  resultSha256: string | null;
}

/**
 * The reproducibility gate, run by the reviewer: BLOCKED when the analyst reviews their own
 * run; FAIL when the bytes are not the ones acquired, the recipe names another dataset, the
 * dataset is invalid, the rerun differs from the claimed result, or a finding names a row the
 * result lacks; PASS otherwise.
 */
export function checkReproducibility(input: {
  acquisition: unknown;
  bytes: Uint8Array;
  schema: unknown;
  analysis: unknown;
  analyst: string;
  reviewer: string;
}): ReproducibilityVerdict {
  const acquisition = parse(dataAcquisitionSchema, input.acquisition, 'data acquisition');
  const analysis: DataAnalysis = parse(dataAnalysisSchema, input.analysis, 'data analysis');
  if (input.analyst === input.reviewer)
    return {
      status: 'BLOCKED',
      reasons: [{ code: 'not_independent' }],
      result: [],
      resultSha256: null,
    };
  const reasons: ReproducibilityReason[] = [];
  const actual = sha256(input.bytes);
  if (actual !== acquisition.sha256)
    reasons.push({ code: 'dataset_mismatch', recorded: acquisition.sha256, actual });
  if (analysis.recipe.datasetSha256 !== acquisition.sha256)
    reasons.push({
      code: 'recipe_dataset_mismatch',
      recipe: analysis.recipe.datasetSha256,
      acquired: acquisition.sha256,
    });
  const { problems, rows } = validateDataset(input.bytes, input.schema);
  if (problems.length > 0) reasons.push({ code: 'invalid_dataset', problems });
  const result = runRecipe(rows, analysis.recipe);
  const reproduced = resultSha256(result);
  if (reproduced !== analysis.resultSha256)
    reasons.push({ code: 'result_mismatch', claimed: analysis.resultSha256, reproduced });
  analysis.findings.forEach((finding, i) => {
    for (const row of finding.rows)
      if (row >= result.length)
        reasons.push({ code: 'finding_row_out_of_range', finding: i, row, rows: result.length });
  });
  return {
    status: reasons.length > 0 ? 'FAIL' : 'PASS',
    reasons,
    result,
    resultSha256: reproduced,
  };
}

const cell = (v: DataValue) => (v === null ? '' : String(v).replace(/\|/g, '\\|'));

/** The data report: provenance and license, the recipe, the result, the findings, and how to reproduce it. */
export function renderDataReport(input: {
  title: string;
  acquisition: DataAcquisition;
  license: string;
  analysis: DataAnalysis;
  verdict: ReproducibilityVerdict;
}): string {
  if (input.verdict.status !== 'PASS' || input.verdict.resultSha256 !== input.analysis.resultSha256)
    throw new FactoryError(
      'validation_failed',
      'only an independently reproduced result is reported'
    );
  const { acquisition: a, analysis, verdict } = input;
  const columns = [...new Set(verdict.result.flatMap(r => Object.keys(r)))];
  const lines = [
    `# ${input.title}`,
    '',
    '## Findings',
    '',
    ...analysis.findings.map(f => `- ${f.text} (result rows ${f.rows.map(r => r + 1).join(', ')})`),
    '',
    '## Result',
    '',
    `| ${columns.join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    ...verdict.result.map(r => `| ${columns.map(c => cell(r[c] ?? null)).join(' | ')} |`),
    '',
    '## Data',
    '',
    `- Source: ${a.sourceId} (${a.locator}), under policy ${a.policy.id}@${a.policy.version}`,
    `- License: ${input.license}`,
    `- Retrieved: ${a.retrievedAt}`,
    `- Dataset sha256: ${a.sha256} (${a.size} bytes)`,
    '',
    '## Reproduce',
    '',
    'Run this recipe on the dataset above; the result must have the sha256 below.',
    '',
    '```json',
    JSON.stringify(analysis.recipe, null, 2),
    '```',
    '',
    `Result sha256: ${analysis.resultSha256}`,
    '',
  ];
  return lines.join('\n');
}
