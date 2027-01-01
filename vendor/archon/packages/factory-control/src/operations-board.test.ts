import { afterEach, describe, expect, test } from 'bun:test';
import { newId, type Task, type TaskStatus } from '@archon/factory-contracts';
import { claimService, decisionRepository, taskRepository } from '@archon/factory-store';
import { cancelTask, projectControls, retryTask } from './index';
import {
  BOARD_STAGES,
  operationsBoard,
  renderBoard,
  renderTaskDetail,
  stageOf,
} from './operations-board';
import { cleanupFixtures, factoryFixture, failsWith } from './test-utils';

afterEach(cleanupFixtures);

async function setup() {
  const f = await factoryFixture('board');
  const alpha = await f.project('alpha');
  const beta = await f.project('beta');
  let seq = 0;
  const task = async (projectId: string, status: TaskStatus, over: Partial<Task> = {}) => {
    const id = newId();
    const stamp = f.clock().toISOString();
    seq++;
    await taskRepository(f.db, f.ws).create({
      schemaVersion: 1,
      id,
      workspaceId: f.ws,
      projectId,
      sourceType: 'local',
      externalId: `T-${seq}`,
      externalVersion: '1',
      title: `Task ${seq}`,
      description: '',
      type: 'feature',
      priority: 'p2',
      risk: 'low',
      acceptanceCriteria: [],
      dependencies: [],
      status,
      generation: 0,
      createdAt: stamp,
      updatedAt: stamp,
      ...over,
    });
    return id;
  };
  const board = operationsBoard(f.db, f.ws, { clock: f.clock });
  return { ...f, alpha, beta, task, board };
}

describe('operations board', () => {
  test('every task status maps to one stage', () => {
    const statuses: TaskStatus[] = [
      'DISCOVERED',
      'READY',
      'EXECUTING',
      'WAITING_USER_REVIEW',
      'DEPLOYING',
      'INCIDENT',
      'BLOCKED',
      'DONE',
      'CANCELLED',
    ];
    expect(statuses.map(stageOf)).toEqual([
      'intake',
      'ready',
      'running',
      'review',
      'delivery',
      'attention',
      'attention',
      'done',
      'done',
    ]);
    expect(BOARD_STAGES).toHaveLength(7);
  });

  test('fleet and project boards: stages, priorities, blockers; done only when asked', async () => {
    const s = await setup();
    const dep = await s.task(s.alpha.id, 'EXECUTING', { priority: 'p1' });
    await s.task(s.alpha.id, 'READY', { dependencies: [dep] });
    await s.task(s.alpha.id, 'DONE');
    await s.task(s.beta.id, 'INCIDENT', { priority: 'p0' });
    const fleet = await s.board.board();
    expect(fleet.projects.map(p => [p.name, p.state])).toEqual([
      ['alpha', 'active'],
      ['beta', 'active'],
    ]);
    expect(fleet.columns.running.map(c => c.externalId)).toEqual(['T-1']);
    expect(fleet.columns.ready.map(c => [c.externalId, c.blockers])).toEqual([['T-2', 1]]);
    expect(fleet.columns.attention.map(c => [c.externalId, c.projectName, c.priority])).toEqual([
      ['T-4', 'beta', 'p0'],
    ]);
    expect(fleet.columns.done).toEqual([]);
    expect(
      (await s.board.board({ includeDone: true })).columns.done.map(c => c.externalId)
    ).toEqual(['T-3']);
    // Within a stage, higher priority first, then by id.
    await s.task(s.beta.id, 'READY', { priority: 'p0' });
    expect((await s.board.board()).columns.ready.map(c => c.externalId)).toEqual(['T-5', 'T-2']);
    const alphaOnly = await s.board.board({ projectId: s.alpha.id });
    expect(alphaOnly.columns.attention).toEqual([]);
    await failsWith(s.board.board({ projectId: newId() }), 'cross_scope_reference');
  });

  test('task detail lists dependency, decision, wait and project blockers with the controls that apply', async () => {
    const s = await setup();
    const t = await s.task(s.alpha.id, 'READY');
    const claim = await claimService(s.db, s.ws, { clock: s.clock }).claim({
      taskId: t,
      owner: 'worker',
      expectedVersion: 1,
      leaseMs: 600_000,
      workflowVersion: 'build@1',
      contextSnapshotId: newId(),
    });
    // A dependency added after the claim (for example by a re-import).
    const dep = await s.task(s.alpha.id, 'EXECUTING');
    await s.db.query(
      'INSERT INTO owf_task_dependencies (workspace_id, project_id, task_id, depends_on_task_id) VALUES ($1, $2, $3, $4)',
      [s.ws, s.alpha.id, t, dep]
    );
    await decisionRepository(s.db, s.ws, { clock: s.clock }).request(t, {
      type: 'clarification',
      question: 'Which database?',
      options: [{ id: 'pg', label: 'Postgres' }],
    });
    // An answered decision no longer blocks.
    const old = await decisionRepository(s.db, s.ws, { clock: s.clock }).request(t, {
      type: 'choice',
      question: 'Old question?',
      options: [{ id: 'a', label: 'A' }],
    });
    await s.db.query(
      "UPDATE owf_decisions SET status = 'answered', answer = 'a', resolved_by = 'owner', resolved_at = $2 WHERE id = $1",
      [old.id, s.clock().toISOString()]
    );
    await s.db.query(
      `INSERT INTO owf_run_waits (id, workspace_id, project_id, task_id, run_id, kind, wake_key, state, created_at)
       VALUES ($1, $2, $3, $4, $5, 'ci', 'ci:1', 'waiting', $6)`,
      [newId(), s.ws, s.alpha.id, t, claim.runId, s.clock().toISOString()]
    );
    await projectControls(s.db, s.ws, { clock: s.clock }).pause(
      s.alpha.id,
      'owner',
      'release freeze'
    );

    const d = await s.board.detail(t);
    expect(d.stage).toBe('running');
    expect(d.runs).toHaveLength(1);
    expect(d.blockers.map(b => b.kind)).toEqual(['dependency', 'decision', 'wait', 'project']);
    expect(d.blockers[0]?.detail).toBe('depends on T-2, which is EXECUTING');
    expect(d.blockers[3]?.detail).toBe('project alpha is paused: release freeze');
    expect(d.controls.map(c => c.action)).toEqual(['cancel', 'resume_project']);

    const lines = renderTaskDetail(d);
    expect(lines).toContain('  Blocker (decision): open clarification decision: Which database?');
    expect(lines).toContain('  resume project: owf scheduler resume --project alpha');
    // Once the wait is woken it no longer blocks.
    await s.db.query(
      "UPDATE owf_run_waits SET state = 'woken', woken_by = 'ci', woken_at = $2 WHERE task_id = $1",
      [t, s.clock().toISOString()]
    );
    expect((await s.board.detail(t)).blockers.map(b => b.kind)).toEqual([
      'dependency',
      'decision',
      'project',
    ]);
    await failsWith(s.board.detail(newId()), 'not_found');
  });

  test('pause, retry and cancel through the existing controls show up on the board', async () => {
    const s = await setup();
    const waiting = await s.task(s.alpha.id, 'RETRY_WAIT');
    const ready = await s.task(s.alpha.id, 'READY');
    let d = await s.board.detail(waiting);
    expect(d.controls.map(c => c.action)).toEqual(['retry', 'cancel', 'pause_project']);
    expect(d.controls[0]?.command).toBe('owf task retry T-1');

    const controls = projectControls(s.db, s.ws, { clock: s.clock });
    await controls.pause(s.alpha.id, 'owner', 'freeze');
    expect((await s.board.board()).projects[0]).toMatchObject({
      name: 'alpha',
      state: 'paused',
      reason: 'freeze',
    });
    await controls.resume(s.alpha.id, 'owner');

    await retryTask(s.db, s.ws, waiting, d.version, { clock: s.clock });
    d = await s.board.detail(waiting);
    expect([d.task.status, d.stage]).toEqual(['READY', 'ready']);
    expect(d.controls.map(c => c.action)).not.toContain('retry'); // already READY

    const r = await s.board.detail(ready);
    await cancelTask(
      s.db,
      s.ws,
      {
        taskId: ready,
        expectedVersion: r.version,
        by: 'owner',
        reason: 'obsolete',
        policy: 'policy://cancel/v1',
      },
      { clock: s.clock }
    );
    const after = await s.board.detail(ready);
    expect([after.task.status, after.stage]).toEqual(['CANCELLED', 'done']);
    expect(after.controls.map(c => c.action)).toEqual(['pause_project']);
    expect((await s.board.board()).columns.ready.map(c => c.externalId)).toEqual(['T-1']);
  });

  test('accessible text: labelled lines, words not symbols, no colour codes', async () => {
    const s = await setup();
    await s.task(s.alpha.id, 'READY', { title: 'Add login' });
    await s.task(s.alpha.id, 'BLOCKED');
    const lines = renderBoard(await s.board.board());
    expect(lines[0]).toBe('Project alpha: active; in flight 0, ready 1, waiting 1');
    expect(lines).toContain('Stage ready: 1 task');
    expect(lines).toContain('Stage attention: 1 task');
    expect(lines).toContain(
      '  Task T-1 in alpha: Add login; status READY; priority p2; blockers 0'
    );
    for (const line of lines) {
      expect(line).not.toMatch(/\u001b\[/); // no ANSI colour
      expect(line).not.toMatch(/\t/); // no reliance on column alignment
      expect(line).toMatch(/^(Project|Stage|  Task) /); // every line says what it is
    }
    const detail = renderTaskDetail(
      await s.board.detail((await s.board.board()).columns.ready[0]?.taskId ?? '')
    );
    for (const line of detail) expect(line).not.toMatch(/\u001b\[|\t/);
  });
});
