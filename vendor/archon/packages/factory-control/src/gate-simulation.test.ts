import { afterEach, describe, expect, test } from 'bun:test';
import { FactoryError, newId } from '@archon/factory-contracts';
import { type Claim, type FactoryDb, claimService, transitionTask } from '@archon/factory-store';
import {
  type Admission,
  cancelTask,
  decisionInbox,
  dispatch,
  projectControls,
  reconcile,
  runAdmission,
  waitKindFor,
  waitService,
} from './index';
import { cleanupFixtures, factoryFixture } from './test-utils';

afterEach(cleanupFixtures);

/**
 * P03-GATE simulation: 5 projects, 40 tasks, at most 6 active runs and 2 mocked
 * inference slots. Workers are scripted per task: plain work, a PO clarification,
 * a CI wait, a crash mid-step, a cancellation while running. One project's tasks
 * all wait on an answer that comes late. The scheduler process is restarted at
 * tick 5 (a fresh connection and fresh service objects) while work is parked.
 */

const MINUTE = 60_000;

/** Inference slots held only while a model call runs; a call needs a live claim. */
class MockInferencePool {
  active = 0;
  peak = 0;
  calls = 0;
  private waiters: (() => void)[] = [];
  constructor(
    private readonly slots: number,
    private readonly fence: (claim: Claim) => Promise<void>
  ) {}
  async call<T>(claim: Claim, work: () => Promise<T>): Promise<T> {
    await this.fence(claim); // a cancelled or expired worker gets no model call
    while (this.active >= this.slots) await new Promise<void>(r => this.waiters.push(r));
    this.active++;
    this.calls++;
    this.peak = Math.max(this.peak, this.active);
    try {
      return await work();
    } finally {
      this.active--;
      this.waiters.shift()?.();
    }
  }
}

type Script = 'work' | 'po' | 'ci' | 'crash' | 'cancel' | 'late-po';

interface Worker {
  admission: Admission;
  script: Script;
  stepDone: boolean;
}

describe('P03-GATE: durable intake, scheduler and decisions', () => {
  test('5 projects, 40 tasks, 2 inference slots: everything progresses exactly once', async () => {
    const f = await factoryFixture('gate');
    let db: FactoryDb = f.db;
    const names = ['shop', 'blog', 'api', 'docs', 'ops'];
    const projects = [];
    for (const name of names) projects.push(await f.project(name, { maxActiveTasks: 2 }));
    const [shop, blog, api, docs, ops] = projects as [
      (typeof projects)[0],
      (typeof projects)[0],
      (typeof projects)[0],
      (typeof projects)[0],
      (typeof projects)[0],
    ];

    // 8 tasks per project; outside ops, tasks 2 and 3 depend on task 1.
    const scripts = new Map<string, Script>();
    const projectOf = new Map<string, string>();
    const depsOf = new Map<string, string[]>();
    for (const p of projects) {
      const ids: string[] = [];
      for (let i = 0; i < 8; i++) {
        f.advance(1000);
        const dependencies = (i === 1 || i === 2) && p.id !== ops.id ? [ids[0] as string] : [];
        const id = await f.task(p.id, { dependencies, priority: i === 7 ? 'p3' : 'p2' });
        ids.push(id);
        projectOf.set(id, p.id);
        depsOf.set(id, dependencies);
        let script: Script = 'work';
        if (p.id === ops.id)
          script = 'late-po'; // the blocked project
        else if (i === 3) script = 'po';
        else if (i === 4) script = 'ci';
        scripts.set(id, script);
      }
      if (p.id === shop.id) scripts.set(ids[5] as string, 'crash');
      if (p.id === blog.id) scripts.set(ids[6] as string, 'cancel');
    }
    expect(scripts.size).toBe(40);

    const services = () => ({
      admission: runAdmission(db, f.ws, { clock: f.clock, maxActiveRuns: 6 }),
      claims: claimService(db, f.ws, { clock: f.clock }),
      waits: waitService(db, f.ws, { clock: f.clock }),
      inbox: decisionInbox(db, f.ws, { clock: f.clock }),
      controls: projectControls(db, f.ws, { clock: f.clock }),
    });
    let svc = services();
    const pool = new MockInferencePool(2, async claim => {
      await svc.claims.fencedWrite(claim, async () => undefined);
    });

    const workers = new Map<string, Worker>();
    const starts: {
      taskId: string;
      runId: string;
      attempt: number;
      resumed: boolean;
      tick: number;
    }[] = [];
    const doneAt = new Map<string, number>();
    const ciWaits = new Map<string, number>(); // taskId → tick it waited
    const asked = new Map<string, { groupId: string; tick: number; late: boolean }>();
    const answerLog: { groupId: string; woken: string[]; askers: string[] }[] = [];
    const deniedLate: string[] = [];
    let maxActiveRuns = 0;
    let maxWaitingWhileOthersRan = 0;
    let crashed: Admission | undefined;
    let lateChecked = false;
    let restartWaiting = -1;
    let cancelled: Admission | undefined;
    let opsAnsweredAt = -1;

    const version = async (taskId: string) =>
      (await db.query<{ version: number }>('SELECT version FROM owf_tasks WHERE id = $1', [taskId]))
        .rows[0]?.version ?? 0;
    const status = async (taskId: string) =>
      (await db.query<{ status: string }>('SELECT status FROM owf_tasks WHERE id = $1', [taskId]))
        .rows[0]?.status;

    for (let tick = 0; tick < 200; tick++) {
      if (tick === 5) {
        // The scheduler process restarts mid-flight, with runs waiting and leases
        // live: new connection, new service objects, nothing kept in memory.
        restartWaiting = (await svc.waits.list('waiting')).length;
        db = f.reopen();
        svc = services();
      }
      await reconcile(db, f.ws, {
        clock: f.clock,
        runTimeoutMs: 6 * 60 * MINUTE,
        retryBaseMs: MINUTE,
      });

      const round = await dispatch(db, f.ws, {
        clock: f.clock,
        owner: `worker-t${tick}`,
        leaseMs: 5 * MINUTE,
        contextSnapshot: () => newId(),
        maxActiveRuns: 6,
      });
      for (const started of round.started) {
        const id = started.claim.taskId;
        // Dependencies are DONE at every start.
        for (const dep of depsOf.get(id) ?? []) expect(await status(dep)).toBe('DONE');
        // Never two live runs of one task.
        expect(workers.has(id)).toBe(false);
        const run = await db.query<{ attempt: number }>(
          'SELECT attempt FROM owf_task_runs WHERE id = $1',
          [started.claim.runId]
        );
        starts.push({
          taskId: id,
          runId: started.claim.runId,
          attempt: run.rows[0]?.attempt ?? 0,
          resumed: Boolean(started.resumed),
          tick,
        });
        await transitionTask(
          db,
          f.ws,
          {
            taskId: id,
            expectedVersion: started.claim.taskVersion,
            to: 'EXECUTING',
            claim: started.claim,
          },
          { clock: f.clock }
        );
        workers.set(id, {
          admission: started,
          script: scripts.get(id) ?? 'work',
          stepDone: Boolean(started.resumed),
        });
      }
      maxActiveRuns = Math.max(maxActiveRuns, workers.size);
      // Waiting work does not stop other work: runs are active while others wait.
      if (workers.size > 0) {
        const waitingNow = (await svc.waits.list('waiting')).length;
        maxWaitingWhileOthersRan = Math.max(maxWaitingWhileOthersRan, waitingNow);
      }

      // Workers act concurrently; model calls contend for the 2 inference slots.
      await Promise.all(
        [...workers.entries()].map(async ([id, w]) => {
          const claim = w.admission.claim;
          if (w.script === 'crash' && !crashed) {
            crashed = w.admission; // dies mid-step: no renewal, no writes
            workers.delete(id);
            return;
          }
          if (w.script === 'cancel' && !cancelled) {
            cancelled = w.admission;
            workers.delete(id);
            await cancelTask(
              db,
              f.ws,
              {
                taskId: id,
                expectedVersion: await version(id),
                by: 'operator',
                reason: 'cancelled',
                policy: 'policy://cancel/v1',
              },
              { clock: f.clock }
            );
            return;
          }
          if ((w.script === 'po' || w.script === 'late-po') && !w.stepDone) {
            const { groupId } = await svc.inbox.ask({
              taskId: id,
              requestedBy: claim.owner,
              type: 'clarification',
              question:
                w.script === 'late-po'
                  ? 'Which region does ops deploy to?'
                  : `Copy tone for ${id}?`,
              options: [
                { id: 'a', label: 'A' },
                { id: 'b', label: 'B' },
              ],
            });
            const decision = (await svc.inbox.get(groupId))?.impact.find(m => m.taskId === id)
              ?.decisionId as string;
            await svc.waits.park(claim, {
              kind: waitKindFor('clarification'),
              wakeKey: decision,
              checkpointRef: `ckpt://${id}/asked`,
            });
            asked.set(id, { groupId, tick, late: w.script === 'late-po' });
            workers.delete(id);
            return;
          }
          if (w.script === 'ci' && !w.stepDone) {
            await pool.call(claim, async () => 'patch');
            await svc.waits.park(claim, {
              kind: 'ci',
              wakeKey: `ci:${id}`,
              checkpointRef: `ckpt://${id}/pushed`,
            });
            ciWaits.set(id, tick);
            workers.delete(id);
            return;
          }
          // Ordinary step: one model call, then hand over to verification.
          await pool.call(claim, async () => {
            await new Promise(r => setTimeout(r, 1));
            return 'done';
          });
          await transitionTask(
            db,
            f.ws,
            { taskId: id, expectedVersion: await version(id), to: 'VERIFYING', claim },
            { clock: f.clock }
          );
          await svc.admission.release(claim);
          // Gates come in later milestones: verification passes at once here.
          await db.query(`UPDATE owf_tasks SET status = 'DONE' WHERE id = $1`, [id]);
          doneAt.set(id, tick);
          workers.delete(id);
        })
      );

      // External events: CI finishes 2 ticks after the push; the operator answers
      // ordinary questions 3 ticks after they are asked, the ops question late.
      for (const [id, at] of ciWaits) {
        if (tick - at >= 2) {
          await svc.waits.wake({ kind: 'ci', wakeKey: `ci:${id}` }, 'ci');
          ciWaits.delete(id);
        }
      }
      const otherProjectsDone = [...scripts.keys()]
        .filter(id => projectOf.get(id) !== ops.id && scripts.get(id) !== 'cancel')
        .every(id => doneAt.has(id));
      for (const group of new Set([...asked.values()].map(a => a.groupId))) {
        const entries = [...asked.entries()].filter(([, a]) => a.groupId === group);
        const late = entries.some(([, a]) => a.late);
        const oldest = Math.min(...entries.map(([, a]) => a.tick));
        // The ops answer comes only once every ops task is stuck behind it and the
        // other projects are done.
        const due = late ? otherProjectsDone && entries.length === 8 : tick - oldest >= 3;
        if (!due) continue;
        const item = await svc.inbox.get(group);
        if (!item) continue;
        const result = await svc.inbox.answer(group, {
          answer: 'a',
          expectedRevision: item.revision,
          principal: { id: 'operator@example.test', authenticated: true },
        });
        answerLog.push({
          groupId: group,
          woken: result.resumed.woken.map(w => w.taskId).sort(),
          askers: item.impact.map(m => m.taskId).sort(),
        });
        if (late) opsAnsweredAt = tick;
        for (const [id] of entries) asked.delete(id);
      }

      // The crashed worker comes back after its lease expired and tries to write.
      if (
        !lateChecked &&
        crashed &&
        starts.some(s => s.taskId === crashed?.claim.taskId && s.attempt === 2)
      ) {
        lateChecked = true;
        for (const attempt of [
          () => svc.claims.fencedWrite(crashed?.claim as Claim, async () => 'late'),
          () => pool.call(crashed?.claim as Claim, async () => 'late'),
        ]) {
          try {
            await attempt();
          } catch (error) {
            if (error instanceof FactoryError) deniedLate.push(error.code);
          }
        }
      }

      // Live workers renew; the clock moves a minute.
      for (const w of workers.values()) {
        w.admission = {
          ...w.admission,
          claim: await svc.claims.renew(w.admission.claim, 5 * MINUTE),
        };
      }
      f.advance(MINUTE);
      if ([...scripts.keys()].every(id => doneAt.has(id) || scripts.get(id) === 'cancel')) break;
    }

    // No starvation: every task but the cancelled one finished.
    const unfinished = [...scripts.keys()].filter(
      id => !doneAt.has(id) && scripts.get(id) !== 'cancel'
    );
    expect(unfinished).toEqual([]);
    // The same task never started twice at once; only the crashed task needed a second attempt,
    // and every run that waited was resumed exactly once.
    const byTask = new Map<string, typeof starts>();
    for (const s of starts) byTask.set(s.taskId, [...(byTask.get(s.taskId) ?? []), s]);
    for (const [id, list] of byTask) {
      const fresh = list.filter(s => !s.resumed);
      const script = scripts.get(id);
      expect(fresh.length).toBe(script === 'crash' ? 2 : 1);
      const waited = script === 'po' || script === 'ci' || script === 'late-po';
      expect(list.filter(s => s.resumed).length).toBe(waited ? 1 : 0);
      if (waited) expect(new Set(list.map(s => s.runId)).size).toBe(1);
    }
    // Crash mid-step: retried once as attempt 2; the old worker is refused everywhere.
    const crashStarts = [...byTask.values()].flat().filter(s => scripts.get(s.taskId) === 'crash');
    expect(crashStarts.map(s => s.attempt)).toEqual([1, 2]);
    expect(deniedLate).toEqual(['stale_fencing_token', 'stale_fencing_token']);
    // Cancel: the task is CANCELLED and its worker can make no further tool or model call.
    const cancelledId = cancelled?.claim.taskId as string;
    expect(await status(cancelledId)).toBe('CANCELLED');
    let cancelledCall: string | undefined;
    try {
      await pool.call(cancelled?.claim as Claim, async () => 'tool');
    } catch (error) {
      cancelledCall = (error as FactoryError).code;
    }
    expect(cancelledCall).toBe('lease_lost');
    // Answers woke exactly the tasks that asked them.
    expect(answerLog.length).toBeGreaterThan(0);
    for (const entry of answerLog) expect(entry.woken).toEqual(entry.askers);
    // The blocked project (all 8 tasks behind one question) did not block the others:
    // every other project finished before its answer came.
    const opsTasks = [...scripts.keys()].filter(id => projectOf.get(id) === ops.id);
    expect(opsAnsweredAt).toBeGreaterThan(-1);
    for (const id of scripts.keys()) {
      if (projectOf.get(id) !== ops.id && scripts.get(id) !== 'cancel') {
        expect(doneAt.get(id) as number).toBeLessThanOrEqual(opsAnsweredAt);
      }
    }
    expect(opsTasks.every(id => (doneAt.get(id) as number) >= opsAnsweredAt)).toBe(true);
    // The 8 ops questions were one inbox item (same question, same project).
    expect(answerLog.filter(e => e.askers.some(id => projectOf.get(id) === ops.id)).length).toBe(1);
    // Inference: never more than 2 calls at once, and runs were not tied to slots.
    expect(pool.peak).toBe(2);
    expect(maxActiveRuns).toBeGreaterThan(2);
    expect(maxWaitingWhileOthersRan).toBeGreaterThan(0);
    // The restart happened with work parked, and that work still finished once.
    expect(restartWaiting).toBeGreaterThan(0);
    // The waits never held capacity: nothing is held now.
    expect(await svc.admission.activeSlots()).toEqual([]);

    console.log(
      `P03-GATE simulation: ${starts.length} starts (${starts.filter(s => s.resumed).length} resumed), ` +
        `${pool.calls} model calls, peak inference ${pool.peak}, peak active runs ${maxActiveRuns}, ` +
        `answers ${answerLog.length}, ops answered at tick ${opsAnsweredAt}, ` +
        `restart at tick 5 with ${restartWaiting} waits parked, ` +
        `last task done at tick ${Math.max(...doneAt.values())}`
    );
    void api;
    void docs;
  });
});
