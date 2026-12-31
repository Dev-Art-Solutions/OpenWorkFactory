import { afterEach, describe, expect, test } from 'bun:test';
import { FakeTaskSource } from '@archon/factory-adapters';
import { type Project, type Task, newId } from '@archon/factory-contracts';
import {
  dispatch,
  pollProject,
  readyQueue,
  reconcile,
  refinementQueue,
  runAdmission,
} from './index';
import { cleanupFixtures, factoryFixture } from './test-utils';

afterEach(cleanupFixtures);

/**
 * P03-GATE load: 1 000 tasks over 10 projects on a local SQLite file. Timings
 * are measured and printed for the evidence; there is no target to meet, only
 * correctness checks on the results.
 */

const WORKFLOWS = { engineering: { workflow: 'build', version: '1' } };

async function timed<T>(
  label: string,
  timings: Record<string, number>,
  fn: () => Promise<T>
): Promise<T> {
  const start = performance.now();
  const result = await fn();
  timings[label] = Math.round((performance.now() - start) * 10) / 10;
  return result;
}

describe('P03-GATE load', () => {
  test('1 000 tasks: intake, queue, refinement, dispatch and reconcile timings', async () => {
    const f = await factoryFixture('load');
    const timings: Record<string, number> = {};
    const projects: Project[] = [];
    for (let p = 0; p < 10; p++)
      projects.push(await f.project(`p${p}`, { maxActiveTasks: 3, priorityWeight: p % 3 }));
    const source = new FakeTaskSource({ source: 'local', pageSize: 100 });
    for (const [pi, project] of projects.entries()) {
      for (let i = 0; i < 100; i++) {
        const task: Task = {
          schemaVersion: 1,
          id: newId(),
          workspaceId: f.ws,
          projectId: project.id,
          sourceType: 'local',
          externalId: `P${pi}-${String(i).padStart(3, '0')}`,
          externalVersion: 'v1',
          title: `Task ${i}`,
          description: '',
          type: 'feature',
          priority: (['p0', 'p1', 'p2', 'p3'] as const)[i % 4],
          risk: 'low',
          acceptanceCriteria: [],
          dependencies: [],
          status: 'DISCOVERED',
          generation: 0,
          createdAt: '2026-12-31T00:00:00.000Z',
          updatedAt: '2026-12-31T00:00:00.000Z',
        };
        source.addTask(task);
      }
    }

    const reports = await timed('intake_1000_tasks_ms', timings, async () => {
      const out = [];
      for (const project of projects) {
        out.push(
          await pollProject(f.db, source, f.ws, project.id, {
            workflows: WORKFLOWS,
            clock: f.clock,
          })
        );
      }
      return out;
    });
    expect(reports.reduce((n, r) => n + r.items.length, 0)).toBe(1000);
    const again = await timed('intake_repoll_duplicates_ms', timings, async () => {
      let duplicates = 0;
      for (const project of projects) {
        duplicates += (
          await pollProject(f.db, source, f.ws, project.id, {
            workflows: WORKFLOWS,
            clock: f.clock,
          })
        ).duplicates;
      }
      return duplicates;
    });
    expect(again).toBe(1000);

    const refine = await timed('refinement_queue_1000_discovered_ms', timings, () =>
      refinementQueue(f.db, f.ws, { clock: f.clock })
    );
    expect(refine.entries.length).toBe(1000);

    await f.db.query(`UPDATE owf_tasks SET status = 'READY' WHERE workspace_id = $1`, [f.ws]);
    const queue = await timed('ready_queue_1000_ready_ms', timings, () =>
      readyQueue(f.db, f.ws, { clock: f.clock })
    );
    expect(queue.length).toBe(1000);
    expect(queue[0]?.priority).toBe('p0');

    const round = await timed('dispatch_round_20_slots_ms', timings, () =>
      dispatch(f.db, f.ws, {
        clock: f.clock,
        owner: 'load',
        leaseMs: 60 * 60_000,
        contextSnapshot: () => newId(),
        maxActiveRuns: 20,
      })
    );
    expect(round.started.length).toBe(20);
    // 10 projects × max 3 would allow 30; the global limit holds it at 20.
    expect(new Set(round.started.map(s => s.claim.projectId)).size).toBe(10);

    const pass = await timed('reconcile_pass_20_active_ms', timings, () =>
      reconcile(f.db, f.ws, { clock: f.clock })
    );
    expect(pass.timedOut).toEqual([]);
    const after = await timed('ready_queue_980_ready_ms', timings, () =>
      readyQueue(f.db, f.ws, { clock: f.clock })
    );
    expect(after.length).toBe(980);

    console.log(`P03-GATE load timings: ${JSON.stringify(timings)}`);
  });

  test('the same task cannot start twice, even when two starts race', async () => {
    const f = await factoryFixture('race');
    const web = await f.project('web');
    const id = await f.task(web.id);
    const admission = runAdmission(f.db, f.ws, { clock: f.clock });
    const attempt = (owner: string) =>
      admission.start({
        taskId: id,
        owner,
        expectedVersion: 1,
        leaseMs: 60_000,
        contextSnapshotId: newId(),
      });
    const results = await Promise.allSettled([attempt('a'), attempt('b'), attempt('c')]);
    expect(results.filter(r => r.status === 'fulfilled').length).toBe(1);
    const runs = await f.db.query('SELECT 1 FROM owf_task_runs WHERE task_id = $1', [id]);
    expect(runs.rows.length).toBe(1);
  });
});
