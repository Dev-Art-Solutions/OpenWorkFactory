import { describe, expect, test } from 'bun:test';
import { ENGINEERING_ROLES, GENERIC_ROLES } from './role-defaults';
import {
  type GenericWorkflowProblem,
  checkGenericWorkflow,
  validateGenericWorkflow,
} from './workflow-definition';
import { failsWith } from './test-utils';

const roles = [...ENGINEERING_ROLES, ...GENERIC_ROLES];
const env = { roles, capabilities: new Set(['web', 'delivery', 'notification']) };

/** A research workflow: no repository, no branch, no pull request. */
const research = () => ({
  schemaVersion: 1,
  id: 'market-research',
  version: 1,
  domain: 'research',
  description: 'Research a market question with dated, verified citations.',
  taskTypes: ['research'],
  outputs: [
    { kind: 'research-notes', description: 'Findings with dated citations.' },
    { kind: 'fact-check', description: 'Each claim checked against its source.' },
  ],
  delivery: { kind: 'document', output: 'research-notes' },
  requires: ['web'],
  gates: [
    { id: 'citations', description: 'Every claim cites a dated source.', required: true },
    { id: 'fact-check', description: 'An independent check of every claim.', required: true },
  ],
  start: 'collect',
  steps: [
    {
      id: 'collect',
      role: { id: 'researcher', version: 1 },
      state: 'EXECUTING',
      tools: ['web.search', 'web.fetch'],
      produces: ['research-notes'],
      gates: ['citations'],
      wait: { kind: 'human', state: 'WAITING_CLARIFICATION', resumeOn: 'answered' },
      outcomes: { ready: 'verify', answered: 'collect', stuck: '@blocked' },
      budget: 3,
    },
    {
      id: 'verify',
      role: { id: 'fact_checker', version: 1 },
      state: 'VERIFYING',
      tools: ['web.fetch'],
      produces: ['fact-check'],
      gates: ['fact-check'],
      outcomes: { verified: '@deliver', disputed: 'collect' },
    },
  ],
});

const codes = (problems: GenericWorkflowProblem[]) => problems.map(p => p.code).sort();

describe('generic workflow definitions', () => {
  test('a research workflow without Git validates and parses', () => {
    expect(validateGenericWorkflow(research(), env)).toEqual([]);
    const def = checkGenericWorkflow(research(), env);
    expect(def.delivery).toEqual({ kind: 'document', output: 'research-notes' });
    // Nothing in it needs a repository or a forge.
    expect(env.capabilities.has('git')).toBe(false);
  });

  test('a custom workflow may combine roles of several domains; a data workflow delivers a dataset', () => {
    const custom = {
      ...research(),
      id: 'briefing',
      domain: 'custom',
      outputs: [...research().outputs, { kind: 'draft', description: 'The briefing text.' }],
      delivery: { kind: 'document', output: 'draft' },
      start: 'write',
      steps: [
        {
          id: 'write',
          role: { id: 'writer', version: 1 },
          state: 'EXECUTING',
          produces: ['draft'],
          gates: ['citations'],
          outcomes: { done: 'verify' },
        },
        { ...research().steps[1], outcomes: { verified: '@deliver', disputed: 'write' } },
      ],
    };
    // write ↔ verify with no budget and no human: unbounded, until a budget bounds it.
    expect(codes(validateGenericWorkflow(custom, env))).toEqual(['unbounded_loop']);
    custom.steps[0] = { ...custom.steps[0], budget: 2 } as (typeof custom.steps)[0];
    expect(validateGenericWorkflow(custom, env)).toEqual([]);

    const data = {
      schemaVersion: 1,
      id: 'monthly-metrics',
      version: 2,
      domain: 'data',
      description: 'Validate and analyse the monthly metrics export.',
      taskTypes: ['chore'],
      outputs: [{ kind: 'dataset', description: 'The validated dataset.' }],
      delivery: { kind: 'dataset', output: 'dataset' },
      gates: [],
      start: 'analyse',
      steps: [
        {
          id: 'analyse',
          role: { id: 'analyst', version: 1 },
          state: 'EXECUTING',
          tools: ['fs.read', 'shell.exec'],
          produces: ['dataset'],
          outcomes: { done: '@deliver' },
        },
      ],
    };
    expect(validateGenericWorkflow(data, env)).toEqual([]);
  });

  test('an invalid graph reports every problem', () => {
    const broken = {
      ...research(),
      start: 'collect',
      steps: [
        // A wait that nothing resumes, a gate and an output nobody declared, a dangling target.
        {
          ...research().steps[0],
          wait: { kind: 'event', state: 'RETRY_WAIT', resumeOn: 'woken' },
          gates: ['citations', 'plagiarism'],
          produces: ['research-notes', 'slides'],
          outcomes: { ready: 'verify', retry: 'nowhere' },
          budget: undefined,
        },
        // Back to collect, with no budget anywhere on the loop.
        { ...research().steps[1], gates: [], outcomes: { disputed: 'collect' } },
        // Not reachable from the start.
        {
          ...research().steps[1],
          id: 'orphan',
          gates: ['fact-check'],
          outcomes: { verified: '@done' },
        },
      ],
    };
    const problems = validateGenericWorkflow(broken, env);
    expect(codes(problems)).toEqual([
      'dead_wait',
      'no_finish',
      'role_cannot_produce',
      'unbounded_loop',
      'unknown_gate',
      'unknown_output',
      'unknown_target',
      'unreachable_step',
    ]);
    expect(problems).toContainEqual({ code: 'unbounded_loop', steps: ['collect', 'verify'] });
    expect(problems).toContainEqual({ code: 'unreachable_step', step: 'orphan' });
    expect(problems).toContainEqual({
      code: 'unknown_target',
      step: 'collect',
      outcome: 'retry',
      target: 'nowhere',
    });
    expect(problems).toContainEqual({ code: 'dead_wait', step: 'collect', resumeOn: 'woken' });
    expect(() => checkGenericWorkflow(broken, env)).toThrow('8 problem(s)');
  });

  test('roles, tools, domains and outputs are checked against the registry', () => {
    const def = research();
    def.steps[0] = {
      ...def.steps[0],
      role: { id: 'researcher', version: 2 },
    } as (typeof def.steps)[0];
    def.steps[1] = {
      ...def.steps[1],
      role: { id: 'developer', version: 1 },
      tools: ['shell.exec', 'deploy.status'],
    } as (typeof def.steps)[1];
    const problems = validateGenericWorkflow(def, env);
    expect(problems).toContainEqual({
      code: 'unknown_role',
      step: 'collect',
      role: 'researcher@2',
    });
    expect(problems).toContainEqual({
      code: 'role_domain',
      step: 'verify',
      role: 'developer@1',
      domain: 'engineering',
    });
    expect(problems).toContainEqual({
      code: 'tool_not_allowed',
      step: 'verify',
      role: 'developer@1',
      tool: 'deploy.status',
    });
    expect(problems).not.toContainEqual(expect.objectContaining({ tool: 'shell.exec' }));
    expect(problems).toContainEqual({
      code: 'role_cannot_produce',
      step: 'verify',
      role: 'developer@1',
      output: 'fact-check',
    });
    // A tool the role denies is not allowed, even when listed as allowed.
    const denying = roles.map(r =>
      r.id === 'fact_checker' ? { ...r, deniedTools: ['web.fetch' as const] } : r
    );
    expect(validateGenericWorkflow(research(), { ...env, roles: denying })).toContainEqual({
      code: 'tool_not_allowed',
      step: 'verify',
      role: 'fact_checker@1',
      tool: 'web.fetch',
    });
  });

  test('state moves, waits, gates, delivery and capabilities', () => {
    // A move the task state machine does not allow, and a wait it cannot enter from there.
    const moves = research();
    // DONE is terminal: nothing leaves it, not even into a wait; nothing returns to DISCOVERED.
    moves.steps[0] = { ...moves.steps[0], state: 'DONE' } as (typeof moves.steps)[0];
    moves.steps[1] = { ...moves.steps[1], state: 'DISCOVERED' } as (typeof moves.steps)[1];
    expect(validateGenericWorkflow(moves, env)).toEqual([
      {
        code: 'unreachable_transition',
        step: 'collect',
        outcome: 'ready',
        fromState: 'DONE',
        toState: 'DISCOVERED',
      },
      {
        code: 'unreachable_transition',
        step: 'collect',
        outcome: 'wait:human',
        fromState: 'DONE',
        toState: 'WAITING_CLARIFICATION',
      },
    ]);

    // A required gate nobody runs; delivering with nothing to deliver; a missing capability.
    const loose = {
      ...research(),
      gates: [...research().gates, { id: 'legal', description: 'Legal review.', required: true }],
      delivery: { kind: 'none' },
      requires: ['web', 'browser'],
    };
    expect(codes(validateGenericWorkflow(loose, env))).toEqual([
      'missing_capability',
      'nothing_to_deliver',
      'unjudged_gate',
    ]);
    // An optional gate nobody runs is fine.
    const optional = {
      ...research(),
      gates: [...research().gates, { id: 'tone', description: 'Tone review.', required: false }],
    };
    expect(validateGenericWorkflow(optional, env)).toEqual([]);

    // A pull request needs git and a forge; a delivery names its output, produced on the way.
    const pr = { ...research(), delivery: { kind: 'pull_request', output: 'research-notes' } };
    expect(validateGenericWorkflow(pr, env)).toEqual([
      { code: 'missing_capability', capability: 'git' },
      { code: 'missing_capability', capability: 'forge' },
    ]);
    expect(
      validateGenericWorkflow(pr, {
        ...env,
        capabilities: new Set([...env.capabilities, 'git', 'forge']),
      })
    ).toEqual([]);
    expect(
      codes(validateGenericWorkflow({ ...research(), delivery: { kind: 'document' } }, env))
    ).toEqual(['delivery_without_output']);
    expect(
      validateGenericWorkflow(
        { ...research(), delivery: { kind: 'document', output: 'memo' } },
        env
      )
    ).toEqual([{ code: 'unknown_output', step: null, output: 'memo' }]);
    const unproduced = research();
    unproduced.steps[0] = { ...unproduced.steps[0], produces: [] } as (typeof unproduced.steps)[0];
    expect(validateGenericWorkflow(unproduced, env)).toEqual([
      { code: 'undelivered_output', output: 'research-notes' },
    ]);
  });

  test('loops: a human answer bounds a wait loop, an event does not; only a real end finishes', () => {
    const waiting = research();
    waiting.steps[0] = { ...waiting.steps[0], budget: undefined } as (typeof waiting.steps)[0];
    waiting.steps[1] = {
      ...waiting.steps[1],
      outcomes: { verified: '@deliver', disputed: '@blocked' },
    } as (typeof waiting.steps)[1];
    // collect → collect on a human's answer: bounded by the human.
    expect(validateGenericWorkflow(waiting, env)).toEqual([]);
    // The same loop on an event: nothing bounds it.
    waiting.steps[0] = {
      ...waiting.steps[0],
      wait: { kind: 'event', state: 'RETRY_WAIT', resumeOn: 'answered' },
    } as (typeof waiting.steps)[0];
    expect(validateGenericWorkflow(waiting, env)).toEqual([
      { code: 'unbounded_loop', steps: ['collect'] },
    ]);
    // Only @blocked ahead: the workflow can never finish.
    const stuck = research();
    stuck.steps[1] = {
      ...stuck.steps[1],
      outcomes: { verified: '@blocked', disputed: 'collect' },
    } as (typeof stuck.steps)[1];
    expect(validateGenericWorkflow(stuck, env)).toEqual([{ code: 'no_finish' }]);
  });

  test('a role that cannot write artifacts cannot produce one, even of its own type', () => {
    const silent = roles.map(r =>
      r.id === 'researcher'
        ? { ...r, allowedTools: r.allowedTools.filter(t => t !== 'artifact.write') }
        : r
    );
    expect(validateGenericWorkflow(research(), { ...env, roles: silent })).toEqual([
      {
        code: 'role_cannot_produce',
        step: 'collect',
        role: 'researcher@1',
        output: 'research-notes',
      },
    ]);
  });

  test('ids are unique, the start exists, the shape is strict', async () => {
    const dup = {
      ...research(),
      outputs: [...research().outputs, research().outputs[0]],
      gates: [...research().gates, research().gates[0]],
      steps: [...research().steps, research().steps[1]],
    };
    expect(codes(validateGenericWorkflow(dup, env))).toEqual([
      'duplicate_id',
      'duplicate_id',
      'duplicate_id',
    ]);
    expect(codes(validateGenericWorkflow({ ...research(), start: 'nope' }, env))).toEqual([
      'undelivered_output',
      'unknown_start',
      'unreachable_step',
      'unreachable_step',
    ]);
    for (const bad of [
      { ...research(), taskTypes: [] },
      { ...research(), domain: 'marketing' },
      {
        ...research(),
        steps: [{ ...research().steps[0], wait: { kind: 'human', state: 'DONE', resumeOn: 'x' } }],
      },
      { ...research(), steps: [{ ...research().steps[0], tools: ['rm -rf'] }] },
      { ...research(), extra: true },
    ])
      await failsWith(
        Promise.resolve().then(() => validateGenericWorkflow(bad, env)),
        'validation_failed'
      );
  });
});
