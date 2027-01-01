// The UI under review: static files, served on the port the executor assigns.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const files = { '/': 'index.html', '/logo.svg': 'logo.svg' };
createServer((req, res) => {
  const file = files[req.url ?? ''];
  if (!file) {
    res.writeHead(404);
    res.end();
    return;
  }
  const type = file.endsWith('.svg') ? 'image/svg+xml' : 'text/html; charset=utf-8';
  res.writeHead(200, { 'content-type': type });
  res.end(readFileSync(new URL(`./${file}`, import.meta.url)));
}).listen(Number(process.env.OWF_QA_PORT), '127.0.0.1');
