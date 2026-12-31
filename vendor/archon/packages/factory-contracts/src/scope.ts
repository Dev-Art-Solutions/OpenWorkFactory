import { z } from 'zod';
import { idSchema } from './ids';

/** Every project-level record belongs to exactly one workspace and project. */
export const scopeSchema = z.strictObject({
  workspaceId: idSchema,
  projectId: idSchema,
});
export type Scope = z.infer<typeof scopeSchema>;

/** Thrown when a record references something in another workspace or project. */
export class CrossScopeError extends Error {
  readonly code = 'cross_scope_reference' as const;
  constructor(message: string) {
    super(message);
    this.name = 'CrossScopeError';
  }
}

/** Refuse a reference unless both sides share the workspace (and project, when both have one). */
export function assertSameScope(
  owner: { workspaceId: string; projectId?: string },
  referenced: { workspaceId: string; projectId?: string },
  what: string
): void {
  if (owner.workspaceId !== referenced.workspaceId) {
    throw new CrossScopeError(`${what} belongs to another workspace`);
  }
  if (owner.projectId && referenced.projectId && owner.projectId !== referenced.projectId) {
    throw new CrossScopeError(`${what} belongs to another project`);
  }
}
