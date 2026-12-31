import { z } from 'zod';
import { externalIdSchema, idSchema, schemaVersionSchema, timestampSchema } from './ids';

/** Task states, from the task state machine (architecture §4.2). */
export const TASK_STATUSES = [
  'DISCOVERED',
  'NEEDS_REFINEMENT',
  'REFINING',
  'WAITING_CLARIFICATION',
  'READY',
  'BLOCKED',
  'CLAIMED',
  'EXECUTING',
  'VERIFYING',
  'RETRY_WAIT',
  'CHANGES_REQUIRED',
  'READY_FOR_USER',
  'WAITING_USER_REVIEW',
  'APPROVED',
  'MERGE_PENDING',
  'MERGED',
  'DELIVERY_PENDING',
  'DELIVERED',
  'DEPLOY_PENDING',
  'DEPLOYING',
  'POST_DEPLOY_VERIFY',
  'DONE',
  'INCIDENT',
  'ROLLBACK_REQUIRED',
  'CANCELLED',
] as const;
export const taskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

/** States no transition leaves. */
export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ['DONE', 'CANCELLED'];

export const riskSchema = z.enum(['low', 'medium', 'high', 'critical']);
export type Risk = z.infer<typeof riskSchema>;

export const prioritySchema = z.enum(['p0', 'p1', 'p2', 'p3']);
export type Priority = z.infer<typeof prioritySchema>;

export const taskTypeSchema = z.enum(['feature', 'bug', 'chore', 'research', 'content', 'epic']);
export type TaskType = z.infer<typeof taskTypeSchema>;

export const taskSourceTypeSchema = z.enum([
  'github',
  'local',
  'linear',
  'jira',
  'manual',
  'atelier',
]);
export type TaskSourceType = z.infer<typeof taskSourceTypeSchema>;

export const taskSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  id: idSchema,
  workspaceId: idSchema,
  projectId: idSchema,
  sourceType: taskSourceTypeSchema,
  externalId: externalIdSchema,
  externalVersion: z.string().min(1).max(256),
  parentEpicId: idSchema.optional(),
  title: z.string().min(1).max(500),
  description: z.string().max(100_000),
  type: taskTypeSchema,
  priority: prioritySchema,
  risk: riskSchema,
  acceptanceCriteria: z.array(z.string().min(1)),
  /** Ids of tasks in the same project this task depends on. */
  dependencies: z.array(idSchema),
  status: taskStatusSchema,
  /** Increments when the task's content changes; stale work and approvals carry the old value. */
  generation: z.number().int().min(0),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type Task = z.infer<typeof taskSchema>;

/** The unique identity of a task in its source: (workspace, source, externalId). */
export function taskSourceKey(
  task: Pick<Task, 'workspaceId' | 'sourceType' | 'externalId'>
): string {
  return `${task.workspaceId}\u0000${task.sourceType}\u0000${task.externalId}`;
}
