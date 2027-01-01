import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseProfile } from './profile';

/** The profile examples in docs/setup/quickstart.md must parse as written. */
describe('quickstart profile examples', () => {
  const doc = readFileSync(
    resolve(import.meta.dir, '../../../../../docs/setup/quickstart.md'),
    'utf8'
  ).replace(/\r\n/g, '\n'); // a Windows checkout may have CRLF
  const blocks = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map(m => JSON.parse(m[1] as string));

  test('there are examples for Ollama and InferHub, and each one parses', () => {
    expect(blocks.map(b => b.type)).toEqual(['ollama', 'inferhub-coordinator']);
    for (const block of blocks) expect(() => parseProfile(block)).not.toThrow();
  });

  test('the InferHub example names its key by reference and carries no credential', () => {
    const hub = parseProfile(blocks[1]);
    expect(hub.auth?.secret).toBe('env:INFERHUB_API_KEY');
    expect(JSON.stringify(blocks[1])).not.toMatch(/Bearer|sk-|password/i);
  });

  test('the node variant the guide describes parses too', () => {
    expect(() =>
      parseProfile({
        ...blocks[1],
        type: 'inferhub-node',
        endpoint: 'http://192.168.1.20:8080',
        tls: { allowPlaintextPrivate: true },
      })
    ).not.toThrow();
  });
});
