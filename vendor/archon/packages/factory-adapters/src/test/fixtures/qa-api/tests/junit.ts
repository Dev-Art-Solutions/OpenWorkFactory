import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

type Case = { name: string; error?: string };
const cases: Case[] = [];

/** Run one named check; a thrown error is its failure. */
export async function check(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    cases.push({ name });
  } catch (error) {
    cases.push({ name, error: error instanceof Error ? error.message : String(error) });
  }
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Write the JUnit report and exit 1 when a check failed. */
export function finish(suite: string, path: string): never {
  const failures = cases.filter(c => c.error !== undefined).length;
  const body = cases
    .map(c =>
      c.error === undefined
        ? `  <testcase classname="${suite}" name="${esc(c.name)}"/>`
        : `  <testcase classname="${suite}" name="${esc(c.name)}">\n    <failure message="${esc(c.error)}"/>\n  </testcase>`
    )
    .join('\n');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${suite}" tests="${cases.length}" failures="${failures}">\n${body}\n</testsuite>\n`
  );
  for (const c of cases)
    console.log(
      `${c.error === undefined ? 'ok' : 'FAIL'} ${c.name}${c.error ? `: ${c.error}` : ''}`
    );
  process.exit(failures > 0 ? 1 : 0);
}
