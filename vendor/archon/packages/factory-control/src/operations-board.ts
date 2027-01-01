import {
  FactoryError,
  isTransitionAllowed,
  TERMINAL_TASK_STATUSES,
  type Task,
  type TaskStatus,
} from '@archon/factory-contracts';
import { type FactoryDb, projectRepository, taskRepository } from '@archon/factory-store';
import { type ProjectStatus, projectControls } from './control';

/**
 * The operations board (P12-01a): the fleet or one project as stage columns, a task's detail
 * with everything that blocks it, and the controls an operator can use on it right now.
 *
 * It reads the same tables the scheduler, inbox and controls write, so it never disagrees
 * with them, and it changes nothing itself: retry, cancel, pause and resume stay the existing
 * commands (`retryTask`, `cancelTask`, `projectControls`), and each available control names
 * the command that performs it.
 *
 * Text output is built to be read by anyone, including with a screen reader: every line says
 * what it is in words (stage, status, priority, blocker kind), nothing is conveyed by colour
 * or symbols, and nothing depends on column alignment.
 */

export const BOARD_STAGES = [
  'intake',
  'ready',
  'running',
  'review',
  'delivery',
  'attention',
  'done',
] as const;
export type BoardStage = (typeof BOARD_STAGES)[number];

const STAGE_OF: Record<TaskStatus, BoardStage> = {
  DISCOVERED: 'intake',
  NEEDS_REFINEMENT: 'intake',
  REFINING: 'intake',
  WAITING_CLARIFICATION: 'intake',
  READY: 'ready',
  BLOCKED: 'attention',
  CLAIMED: 'running',
  EXECUTING: 'running',
  VERIFYING: 'running',
  RETRY_WAIT: 'running',
  CHANGES_REQUIRED: 'running',
  READY_FOR_USER: 'review',
  WAITING_USER_REVIEW: 'review',
  APPROVED: 'review',
  MERGE_PENDING: 'delivery',
  MERGED: 'delivery',
  DELIVERY_PENDING: 'delivery',
  DELIVERED: 'delivery',
  DEPLOY_PENDING: 'delivery',
  DEPLOYING: 'delivery',
  POST_DEPLOY_VERIFY: 'delivery',
  INCIDENT: 'attention',
  ROLLBACK_REQUIRED: 'attention',
  DONE: 'done',
  CANCELLED: 'done',
};

export const stageOf = (status: TaskStatus): BoardStage => STAGE_OF[status];

export interface BoardCard {
  taskId: string;
  externalId: string;
  title: string;
  projectId: string;
  projectName: string;
  status: TaskStatus;
  priority: Task['priority'];
  blockers: number;
}

export type BlockerKind = 'dependency' | 'decision' | 'wait' | 'project';

export interface Blocker {
  kind: BlockerKind;
  detail: string;
  ref: string;
}

export interface BoardControl {
  action: 'retry' | 'cancel' | 'pause_project' | 'resume_project';
  /** The existing command that performs it. */
  command: string;
}

export interface TaskDetail {
  task: Task;
  version: number;
  stage: BoardStage;
  project: ProjectStatus;
  runs: {
    id: string;
    status: string;
    attempt: number;
    workflowVersion: string;
    startedAt: string;
    finishedAt: string | null;
  }[];
  blockers: Blocker[];
  controls: BoardControl[];
}

export function operationsBoard(
  db: FactoryDb,
  workspaceId: string,
  options: { clock?: () => Date } = {}
) {
  const tasks = taskRepository(db, workspaceId);
  const projects = projectRepository(db, workspaceId);
  const controls = projectControls(db, workspaceId, options);

  async function blockersOf(task: Task, project: ProjectStatus): Promise<Blocker[]> {
    const out: Blocker[] = [];
    const deps = (
      await db.query<{ id: string; external_id: string; status: TaskStatus }>(
        `SELECT t.id, t.external_id, t.status FROM owf_task_dependencies d
         JOIN owf_tasks t ON t.workspace_id = d.workspace_id AND t.id = d.depends_on_task_id
         WHERE d.workspace_id = $1 AND d.task_id = $2 ORDER BY t.external_id`,
        [workspaceId, task.id]
      )
    ).rows;
    // The same rule as claiming: anything but DONE blocks (a cancelled dependency too).
    for (const d of deps)
      if (d.status !== 'DONE')
        out.push({
          kind: 'dependency',
          detail: `depends on ${d.external_id}, which is ${d.status}`,
          ref: d.id,
        });
    const decisions = (
      await db.query<{ id: string; type: string; question: string }>(
        `SELECT id, type, question FROM owf_decisions
         WHERE workspace_id = $1 AND task_id = $2 AND status = 'open' AND blocking_scope <> 'none' ORDER BY id`,
        [workspaceId, task.id]
      )
    ).rows;
    for (const d of decisions)
      out.push({ kind: 'decision', detail: `open ${d.type} decision: ${d.question}`, ref: d.id });
    const waits = (
      await db.query<{ id: string; kind: string; not_before: string | null }>(
        `SELECT id, kind, not_before FROM owf_run_waits WHERE workspace_id = $1 AND task_id = $2 AND state = 'waiting' ORDER BY id`,
        [workspaceId, task.id]
      )
    ).rows;
    for (const w of waits)
      out.push({
        kind: 'wait',
        detail: `run waiting on ${w.kind}${w.not_before ? ` until ${w.not_before}` : ''}`,
        ref: w.id,
      });
    if (project.state !== 'active')
      out.push({
        kind: 'project',
        detail: `project ${project.name} is ${project.state}${project.reason ? `: ${project.reason}` : ''}`,
        ref: project.projectId,
      });
    return out;
  }

  function controlsFor(task: Task, project: ProjectStatus): BoardControl[] {
    const out: BoardControl[] = [];
    if (isTransitionAllowed(task.status, 'READY'))
      out.push({ action: 'retry', command: `owf task retry ${task.externalId}` });
    if (!TERMINAL_TASK_STATUSES.includes(task.status))
      out.push({
        action: 'cancel',
        command: `owf task cancel ${task.externalId} --reason <why> --policy <id>`,
      });
    if (project.state === 'active' || project.state === 'draining')
      out.push({
        action: 'pause_project',
        command: `owf scheduler pause --project ${project.name} --reason <why>`,
      });
    else
      out.push({
        action: 'resume_project',
        command: `owf scheduler resume --project ${project.name}`,
      });
    return out;
  }

  return {
    /** Every project's state, and its tasks as stage columns (done tasks only when asked). */
    async board(filter: { projectId?: string; includeDone?: boolean } = {}) {
      if (filter.projectId && !(await projects.get(filter.projectId)))
        throw new FactoryError(
          'cross_scope_reference',
          `project ${filter.projectId} is not in this workspace`
        );
      const statuses = await controls.status(filter.projectId);
      const columns: Record<BoardStage, BoardCard[]> = {
        intake: [],
        ready: [],
        running: [],
        review: [],
        delivery: [],
        attention: [],
        done: [],
      };
      for (const p of statuses) {
        for (const { task } of await tasks.listByProject(p.projectId)) {
          const stage = stageOf(task.status);
          if (stage === 'done' && !filter.includeDone) continue;
          columns[stage].push({
            taskId: task.id,
            externalId: task.externalId,
            title: task.title,
            projectId: p.projectId,
            projectName: p.name,
            status: task.status,
            priority: task.priority,
            blockers: (await blockersOf(task, p)).length,
          });
        }
      }
      for (const stage of BOARD_STAGES)
        columns[stage].sort(
          (a, b) => a.priority.localeCompare(b.priority) || a.externalId.localeCompare(b.externalId)
        );
      return { projects: statuses, columns };
    },

    async detail(taskId: string): Promise<TaskDetail> {
      const found = await tasks.get(taskId);
      if (!found) throw new FactoryError('not_found', `task ${taskId} is not in this workspace`);
      const [project] = await controls.status(found.task.projectId);
      if (!project) throw new FactoryError('not_found', `project of task ${taskId} is missing`);
      const runs = (
        await db.query<{
          id: string;
          status: string;
          attempt: number;
          workflow_version: string;
          started_at: string;
          finished_at: string | null;
        }>(
          `SELECT id, status, attempt, workflow_version, started_at, finished_at FROM owf_task_runs
           WHERE workspace_id = $1 AND task_id = $2 ORDER BY started_at DESC, id LIMIT 10`,
          [workspaceId, taskId]
        )
      ).rows.map(r => ({
        id: r.id,
        status: r.status,
        attempt: Number(r.attempt),
        workflowVersion: r.workflow_version,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
      }));
      return {
        task: found.task,
        version: found.version,
        stage: stageOf(found.task.status),
        project,
        runs,
        blockers: await blockersOf(found.task, project),
        controls: controlsFor(found.task, project),
      };
    },
  };
}

/** Plain, labelled lines: no colour, no symbols, no reliance on alignment. */
export function renderBoard(
  view: Awaited<ReturnType<ReturnType<typeof operationsBoard>['board']>>
): string[] {
  const lines: string[] = [];
  for (const p of view.projects)
    lines.push(
      `Project ${p.name}: ${p.state}${p.reason ? ` (${p.reason})` : ''}; in flight ${p.inFlight}, ready ${p.ready}, waiting ${p.waiting}`
    );
  for (const stage of BOARD_STAGES) {
    const cards = view.columns[stage];
    if (stage === 'done' && cards.length === 0) continue;
    lines.push(`Stage ${stage}: ${cards.length} task${cards.length === 1 ? '' : 's'}`);
    for (const c of cards)
      lines.push(
        `  Task ${c.externalId} in ${c.projectName}: ${c.title}; status ${c.status}; priority ${c.priority}; blockers ${c.blockers}`
      );
  }
  return lines;
}

export function renderTaskDetail(d: TaskDetail): string[] {
  return [
    `Task ${d.task.externalId}: ${d.task.title}`,
    `Project ${d.project.name}: ${d.project.state}`,
    `Stage ${d.stage}; status ${d.task.status}; priority ${d.task.priority}; version ${d.version}`,
    `Runs: ${d.runs.length === 0 ? 'none' : ''}`.trimEnd(),
    ...d.runs.map(
      r =>
        `  Run ${r.id}: ${r.status}, attempt ${r.attempt}, workflow ${r.workflowVersion}, started ${r.startedAt}${r.finishedAt ? `, finished ${r.finishedAt}` : ''}`
    ),
    `Blockers: ${d.blockers.length === 0 ? 'none' : d.blockers.length}`,
    ...d.blockers.map(b => `  Blocker (${b.kind}): ${b.detail}`),
    'Controls:',
    ...d.controls.map(c => `  ${c.action.replace('_', ' ')}: ${c.command}`),
  ];
}
