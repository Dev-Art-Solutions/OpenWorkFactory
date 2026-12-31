// API and database integration: the app against a fresh database seeded from db/seed.sql.
import { readFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { handle } from '../app';
import { assert, check, finish } from './junit';

const dbPath = process.env.OWF_QA_DB;
const seedPath = process.env.OWF_QA_SEED;
assert(dbPath && seedPath, 'OWF_QA_DB and OWF_QA_SEED are set by the QA executor');
const db = new Database(dbPath, { create: true });
db.exec(readFileSync(seedPath, 'utf8'));
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: Number(process.env.OWF_QA_PORT),
  fetch: req => handle(db, req),
});
const base = `http://127.0.0.1:${server.port}`;
const call = (account: string, init: RequestInit = {}) =>
  fetch(`${base}/invoices`, {
    ...init,
    headers: { 'x-account': account, 'content-type': 'application/json' },
  });

await check('lists own invoices', async () => {
  const rows = (await (await call('alice')).json()) as { cents: number }[];
  assert(rows.length === 2, `alice has ${rows.length} invoices`);
});
await check("hides other accounts' invoices", async () => {
  const rows = (await (await call('bob')).json()) as { cents: number }[];
  assert(rows.length === 1 && rows[0].cents === 9900, `bob sees ${JSON.stringify(rows)}`);
});
await check('refuses an unknown account', async () => {
  const res = await call('mallory');
  assert(res.status === 403, `status ${res.status}`);
});
await check('creates an invoice', async () => {
  const res = await call('alice', { method: 'POST', body: JSON.stringify({ cents: 4200 }) });
  assert(res.status === 201, `status ${res.status}`);
  const count = db.query('SELECT COUNT(*) AS n FROM invoices WHERE account = ?').get('alice') as {
    n: number;
  };
  assert(count.n === 3, `alice has ${count.n} invoices in the database`);
});
await check('rejects a non-positive amount', async () => {
  const res = await call('alice', { method: 'POST', body: JSON.stringify({ cents: -500 }) });
  assert(res.status === 400, `expected 400 for -500 cents, got ${res.status}`);
});
server.stop(true);
db.close();
finish('api', 'qa-report/api.xml');
