import { extname } from 'node:path';
import { FactoryError } from '@archon/factory-contracts';
import { parse as parseYaml } from 'yaml';

/**
 * A pack file's content as data: JSON (`.json`) or YAML (`.yaml`, `.yml`). It is only
 * parsed here; `packRegistry` (factory-control) validates it before anything is published.
 */
export function parsePackDocument(name: string, text: string): unknown {
  const ext = extname(name).toLowerCase();
  try {
    if (ext === '.json') return JSON.parse(text);
    if (ext === '.yaml' || ext === '.yml') return parseYaml(text);
  } catch (error) {
    throw new FactoryError(
      'validation_failed',
      `${name} is not valid ${ext.slice(1).toUpperCase()}: ${(error as Error).message}`
    );
  }
  throw new FactoryError('validation_failed', `${name}: a pack is a .json, .yaml or .yml file`);
}
