/**
 * The contract every TaskSourceAdapter must meet, as a reusable test suite.
 * `describeTaskSourceContract(name, make)` registers the cases; `make` returns a
 * fresh adapter seeded with the fixture tasks (see `fixtures/source-tasks.json`)
 * plus the scope they live in. Run it for every adapter: fakes, local, remote.
 */
import { describe, expect, test } from 'bun:test';
import {
  FactoryError,
  type FactoryErrorCode,
  type Scope,
  type SourceRef,
  type TaskSourceAdapter,
  type TaskStatus,
  taskSourceCapabilitiesSchema,
} from '@archon/factory-contracts';
import { guardTaskSource } from '../guard';
import fixture from './fixtures/source-tasks.json';

export { fixture };

export interface ContractSubject {
  adapter: TaskSourceAdapter;
  scope: Scope;
  /** Refs of the fixture tasks, by fixture external id. */
  refs: Record<string, SourceRef>;
  /**
   * The status the adapter reports for a fixture task it lists; defaults to the
   * fixture's. A source that does not run OWF's lifecycle (Atelier) reports every
   * new task as DISCOVERED.
   */
  initialStatus?: TaskStatus;
}

/** The source's external id of a fixture task: its ref's, or the fixture id itself. */
const sourceId = (subject: ContractSubject, fixtureId: string) =>
  subject.refs[fixtureId]?.externalId ?? fixtureId;

export async function failsWith(
  promise: Promise<unknown>,
  code: FactoryErrorCode
): Promise<FactoryError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FactoryError);
    expect((error as FactoryError).code).toBe(code);
    return error as FactoryError;
  }
  throw new Error(`expected ${code}, but it succeeded`);
}

const claim = (runId: string, fence = 1) => ({
  runId,
  fence,
  expiresAt: '2999-01-01T00:00:00.000Z',
});

export function describeTaskSourceContract(
  name: string,
  make: () => Promise<ContractSubject>
): void {
  describe(`TaskSourceAdapter contract: ${name}`, () => {
    test('capabilities are a complete boolean set', async () => {
      const { adapter } = await make();
      expect(taskSourceCapabilitiesSchema.safeParse(await adapter.capabilities()).success).toBe(
        true
      );
    });

    test('lists the fixture tasks of the scope only, and reads each one', async () => {
      const subject = await make();
      const { adapter, scope, refs } = subject;
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await adapter.listTasks(scope, cursor);
        seen.push(...page.items.map(t => t.externalId));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen.sort()).toEqual(fixture.tasks.map(t => sourceId(subject, t.externalId)).sort());
      // Another project's tasks never appear: an empty page, or a refusal.
      const other = await adapter
        .listTasks({ ...scope, projectId: '0193f5a0-0000-7000-8000-0000000000ff' })
        .catch((error: unknown) => error);
      if (other instanceof FactoryError) expect(other.code).toBe('cross_scope_reference');
      else expect(other).toEqual({ items: [] });
      const task = await adapter.getTask(refs['WEB-1'] as SourceRef);
      expect(task).toMatchObject({
        externalId: sourceId(subject, 'WEB-1'),
        title: 'Add login form',
        status: subject.initialStatus ?? 'READY',
      });
    });

    test('an unknown task is not_found', async () => {
      const { adapter } = await make();
      await failsWith(
        adapter.getTask({ source: adapter.source, externalId: 'NOPE-404' }),
        'not_found'
      );
    });

    test('writes are idempotent per key; a reused key with other input is a conflict', async () => {
      const { adapter, refs } = await make();
      if (!(await adapter.capabilities()).writeBack) return;
      const ref = refs['WEB-1'] as SourceRef;
      const version = ref.version ?? '1';
      const first = await adapter.updateTask(ref, { title: 'Login form v2' }, version, 'upd-1');
      const again = await adapter.updateTask(ref, { title: 'Login form v2' }, version, 'upd-1');
      expect(again).toEqual(first);
      await failsWith(
        adapter.updateTask(ref, { title: 'Something else' }, version, 'upd-1'),
        'conflict'
      );
      expect((await adapter.getTask(ref)).title).toBe('Login form v2');
    });

    test('a stale expected version is rejected', async () => {
      const { adapter, refs } = await make();
      if (!(await adapter.capabilities()).writeBack) return;
      await failsWith(
        adapter.updateTask(refs['WEB-2'] as SourceRef, { title: 'x' }, '999', 'stale-1'),
        'version_conflict'
      );
    });

    test('a task claimed by one run cannot be claimed by another', async () => {
      const { adapter, refs } = await make();
      if (!(await adapter.capabilities()).atomicClaim) return;
      const ref = refs['WEB-2'] as SourceRef;
      await adapter.claimTask(ref, claim('run-a'), 'c-a');
      await failsWith(adapter.claimTask(ref, claim('run-b', 2), 'c-b'), 'conflict');
      await adapter.releaseClaim(ref, claim('run-a'), 'r-a');
      await adapter.claimTask(ref, claim('run-b', 2), 'c-b2');
    });

    test('the guard refuses every method whose capability is off', async () => {
      const { adapter, refs } = await make();
      const caps = await adapter.capabilities();
      const guarded = guardTaskSource(adapter);
      const ref = refs['WEB-3'] as SourceRef;
      const calls: [keyof typeof caps, () => Promise<unknown>][] = [
        [
          'epics',
          () =>
            guarded.createChildTask(
              ref,
              { title: 'child', type: 'feature', priority: 'p2', risk: 'low' },
              'k-child'
            ),
        ],
        [
          'decisions',
          () =>
            guarded.requestDecision(
              ref,
              { type: 'clarification', question: 'Which PSP?', options: [] },
              'k-dec'
            ),
        ],
        ['decisions', () => guarded.listDecisions(ref)],
        [
          'attachments',
          () =>
            guarded.attachArtifact(
              ref,
              {
                artifactId: 'a1',
                name: 'spec.md',
                mime: 'text/markdown',
                sha256: 'a'.repeat(64),
                size: 1,
              },
              'k-att'
            ),
        ],
        ['atomicClaim', () => guarded.claimTask(ref, claim('run-z'), 'k-claim')],
        ['writeBack', () => guarded.updateTask(ref, { title: 'y' }, '1', 'k-upd')],
      ];
      for (const [capability, call] of calls) {
        if (caps[capability]) continue;
        const error = await failsWith(call(), 'missing_capability');
        expect(error.details).toMatchObject({ capability, source: adapter.source });
      }
    });
  });
}
