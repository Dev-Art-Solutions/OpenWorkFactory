import { CrossScopeError, assertSameScope } from './scope';
import type { Artifact } from './evidence';
import type { InferenceRequest } from './agent';
import type { Task } from './task';
import type { TaskRun } from './run';

/**
 * Check that a record's foreign references stay inside its own workspace and
 * project. Callers pass the referenced records they loaded; any mismatch throws
 * {@link CrossScopeError}.
 */
export function assertArtifactInScope(artifact: Artifact, task: Task, run: TaskRun): void {
  assertSameScope(artifact, task, 'artifact task');
  if (artifact.taskId !== task.id) throw new CrossScopeError('artifact names another task');
  if (artifact.runId !== run.id || run.taskId !== task.id) {
    throw new CrossScopeError('artifact run belongs to another task');
  }
}

export function assertTaskReferencesInScope(task: Task, related: readonly Task[]): void {
  for (const other of related) {
    assertSameScope(task, other, `task ${other.id}`);
  }
}

export function assertInferenceInScope(request: InferenceRequest, task: Task): void {
  assertSameScope(request, task, 'inference request task');
}
