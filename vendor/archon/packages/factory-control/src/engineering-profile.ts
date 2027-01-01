import type { EngineeringProfile } from './engineering-graph';

/**
 * OWF's reading of the vendored `archon-software-factory` pack (roles §6.2). Validated
 * against the pack's real graph by `engineering-graph.test.ts`; when the pack changes,
 * `scripts/pack-flow.sh --check` fails until the fixture and this profile agree again.
 */
export const SOFTWARE_FACTORY_PROFILE: EngineeringProfile = {
  pack: 'archon-software-factory',
  aliases: {
    '@judge': 'po',
    '@link': 'po',
    '@planner': 'po',
    '@manager': 'po',
    '@reporter': 'documentation',
    '@builder': 'developer',
    '@simplifier': 'developer',
    '@reviewer': 'pr_reviewer',
    '@verdict': 'pr_reviewer',
    '@test-checker': 'qa',
    '@product-reviewer': 'designer',
    '@host': 'devops',
    '@lander': 'devops',
    // The pack's land gate may land a change on policy; OWF asks a human for the exact
    // revision instead (gate G8), so the alias acts as no agent role.
    '@land-gate': null,
  },
  stages: {
    order: { state: 'DISCOVERED', produces: [] },
    triage: { state: 'REFINING', askState: 'WAITING_CLARIFICATION', produces: [] },
    split: { state: 'REFINING', askState: 'WAITING_CLARIFICATION', produces: [] },
    link: { state: 'REFINING', askState: 'WAITING_CLARIFICATION', produces: [] },
    plan: {
      state: 'REFINING',
      askState: 'WAITING_CLARIFICATION',
      outcomes: { planned: 'READY', stop: 'BLOCKED', dropped: 'CANCELLED' },
      produces: ['spec'],
    },
    'stage-build': {
      state: 'EXECUTING',
      askState: 'BLOCKED',
      produces: ['change', 'evidence'],
    },
    'stage-check': {
      state: 'VERIFYING',
      askState: 'BLOCKED',
      aliases: { '@judge': 'pr_reviewer' },
      outcomes: { return: 'CHANGES_REQUIRED' },
      produces: ['finding', 'defect', 'verdict'],
    },
    'stage-host': {
      state: 'VERIFYING',
      askState: 'BLOCKED',
      waitState: 'VERIFYING',
      aliases: { '@judge': 'devops' },
      outcomes: { ready: 'READY_FOR_USER', return: 'CHANGES_REQUIRED' },
      produces: ['evidence', 'verdict'],
    },
    catchup: { state: 'VERIFYING', waitState: 'VERIFYING', produces: ['evidence'] },
    landgate: {
      state: 'WAITING_USER_REVIEW',
      askState: 'WAITING_USER_REVIEW',
      outcomes: { land: 'APPROVED', merged: 'APPROVED' },
      produces: ['verdict'],
    },
    land: {
      state: 'MERGE_PENDING',
      askState: 'BLOCKED',
      waitState: 'MERGE_PENDING',
      outcomes: {
        landed: 'MERGED',
        returned: 'CHANGES_REQUIRED',
        behind: 'CHANGES_REQUIRED',
        moved: 'CHANGES_REQUIRED',
      },
      produces: ['evidence'],
    },
    discoveries: { state: 'MERGED', produces: [] },
    close: {
      state: 'BLOCKED',
      outcomes: { dropped: 'CANCELLED', reshape: 'CANCELLED', already_holds: 'DONE' },
      produces: ['evidence'],
    },
  },
  outside: [
    // Acts on the backlog, not on a task.
    'drain',
    // Observe a task without moving it.
    'complexity',
    'cut-review',
    'landed',
    'remaining',
    'order-done',
    // Reviews someone else's pull request.
    'inspect',
  ],
  followUps: {
    'plan-after-remaining': 'the next change of a landed item is a new task',
    'plan-after-remaining-answers': 'the next change of a landed item is a new task',
    'landgate-after-order-done': 'the combined change of a finished work order is its own task',
  },
  // The pack bounds these loops in its own scripts, which its graph does not show; OWF
  // counts them itself (roles §6.2: 3 per stage unless the pack says fewer).
  budgets: {
    // "the stage takes it once since the item was last planned" (pack.yaml).
    'stage-build-after-check-narrowed': 1,
    'stage-build-after-host-behind': 3,
    'stage-build-after-host-regenerate': 3,
    'stage-build-after-land': 3,
    'stage-build-after-land-behind': 3,
    'catchup-after-land-moved': 3,
  },
  repairCycleBudget: 8,
  settings: { land_gate: 'shadow' },
};
