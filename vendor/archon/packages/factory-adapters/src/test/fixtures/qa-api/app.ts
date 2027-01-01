import type { Database } from 'bun:sqlite';

/** The sum of invoice amounts, in cents. */
export function total(cents: number[]): number {
  return cents.reduce((sum, c) => sum + c, 0);
}

/** Cents as a decimal amount. */
export function formatCents(cents: number): string {
  return (cents / 100).toFixed(2);
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** The invoices API: an account sees and creates only its own invoices. */
export async function handle(db: Database, req: Request): Promise<Response> {
  const account = req.headers.get('x-account') ?? '';
  const known = db.query('SELECT id FROM accounts WHERE id = ?').get(account);
  if (!known) return json(403, { error: 'unknown account' });
  const url = new URL(req.url);
  if (url.pathname !== '/invoices') return json(404, { error: 'not found' });
  if (req.method === 'GET') {
    const rows = db
      .query('SELECT id, cents FROM invoices WHERE account = ? ORDER BY id')
      .all(account);
    return json(200, rows);
  }
  if (req.method === 'POST') {
    const body = (await req.json()) as { cents?: unknown };
    const cents = body.cents;
    if (typeof cents !== 'number' || !Number.isInteger(cents) || cents <= 0)
      return json(400, { error: 'cents must be a positive integer' });
    const row = db
      .query('INSERT INTO invoices (account, cents) VALUES (?, ?) RETURNING id, cents')
      .get(account, cents);
    return json(201, row);
  }
  return json(405, { error: 'method not allowed' });
}
