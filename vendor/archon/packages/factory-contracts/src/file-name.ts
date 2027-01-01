import { FactoryError } from './error';

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * Why `name` cannot be used as one file name inside a folder OWF writes (a delivery
 * folder, a worktree), or undefined when it can. A name is a single segment: no
 * `/` or `\`, no drive (`C:`), not `.` or `..`, no control characters, not a
 * Windows device name, not ending in a dot or a space, at most 255 characters.
 * Artifact names come from runs, so this is what stops a run writing outside the
 * folder it was given.
 */
export function fileNameProblem(name: string): string | undefined {
  if (typeof name !== 'string' || name.length === 0) return 'empty';
  if (name.length > 255) return 'longer than 255 characters';
  if (name === '.' || name === '..') return '"." and ".." are not file names';
  if (/[/\\]/.test(name)) return 'a path separator';
  if (name.includes(':')) return 'a ":" (drive or stream)';
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'a control character';
  if (WINDOWS_RESERVED.test(name)) return 'a Windows device name';
  if (/[. ]$/.test(name)) return 'ends in a dot or a space';
  return undefined;
}

/**
 * Why `name` cannot be an artifact's relative path inside a folder OWF writes, or
 * undefined. Artifact names may have folders (`reports/junit.xml`), written with `/`
 * only; every segment must be a safe file name (see `fileNameProblem`), so no `..`,
 * no absolute path, no drive and no backslash can take a write outside the folder.
 */
export function artifactPathProblem(name: string): string | undefined {
  if (typeof name !== 'string' || name.length === 0) return 'empty';
  if (name.length > 500) return 'longer than 500 characters';
  if (name.includes('\\')) return 'a backslash; use / between folders';
  if (name.startsWith('/')) return 'an absolute path';
  for (const segment of name.split('/')) {
    const problem = fileNameProblem(segment);
    if (problem !== undefined) return `segment ${JSON.stringify(segment)}: ${problem}`;
  }
  return undefined;
}

export function assertArtifactPath(name: string): void {
  const problem = artifactPathProblem(name);
  if (problem !== undefined)
    throw new FactoryError(
      'validation_failed',
      `unsafe artifact name ${JSON.stringify(name)}: ${problem}`,
      false,
      { name }
    );
}

export function assertFileName(name: string, what = 'file name'): void {
  const problem = fileNameProblem(name);
  if (problem !== undefined)
    throw new FactoryError(
      'validation_failed',
      `unsafe ${what} ${JSON.stringify(name)}: ${problem}`,
      false,
      { name }
    );
}
