import type {
  PolicyDefinition,
  RoleDefinition,
  SkillDefinition,
  ToolName,
} from '@archon/factory-contracts';
import type { PublishResult, RoleRegistry } from './roles';

/**
 * Default role, skill and policy definitions (P06-01), following architecture
 * §6.1 (engineering) and §6.3 (research, content, data). Projects publish their
 * own versions on top; these are version 1.
 *
 * Every default role carries the baseline policy: no agent role merges, deploys,
 * pushes the default branch, approves, changes gate policy, manages secrets,
 * writes to production or spends money on its own. Those happen through gated
 * adapters after a human decision.
 */

const BASELINE: PolicyDefinition = {
  schemaVersion: 1,
  id: 'owf-baseline',
  version: 1,
  description:
    'No agent role merges, deploys, pushes the default branch, approves, changes gate policy, manages secrets, writes to production or spends on its own.',
  deniedTools: [],
  deniedOperations: [
    'merge',
    'deploy',
    'push_default_branch',
    'approve',
    'change_gate_policy',
    'manage_secrets',
    'production_write',
    'spend',
  ],
};

/** For independent verifiers: nothing that changes or runs the work under review. */
const VERIFIER: PolicyDefinition = {
  schemaVersion: 1,
  id: 'owf-independent-verifier',
  version: 1,
  description: 'An independent verifier reads and reports; it never edits, commits or pushes.',
  deniedTools: ['fs.write', 'git.commit', 'git.push_branch'],
  deniedOperations: [],
};

const skill = (id: string, description: string, requiredTools: ToolName[]): SkillDefinition => ({
  schemaVersion: 1,
  id,
  version: 1,
  description,
  instructionsRef: `pack:owf-roles/skills/${id}.md`,
  requiredTools,
});

export const DEFAULT_SKILLS: readonly SkillDefinition[] = [
  skill('refinement', 'Refine a ticket into a ready spec with acceptance criteria and risk.', [
    'task.read',
    'knowledge.search',
    'decision.ask',
  ]),
  skill('decomposition', 'Split an epic into atomic children with an explicit dependency DAG.', [
    'task.read',
    'task.create_child',
  ]),
  skill('implementation', 'Implement the smallest complete change and run the required checks.', [
    'fs.read',
    'fs.write',
    'git.commit',
    'test.run',
  ]),
  skill('code-review', 'Review a diff against base and head with structured findings.', [
    'git.read',
    'forge.pr.read',
    'forge.pr.review',
  ]),
  skill('regression-testing', 'Run the regression suite and report reproducible defects.', [
    'test.run',
    'artifact.write',
  ]),
  skill('source-verification', 'Check every claim against a cited, dated source.', [
    'web.search',
    'web.fetch',
    'artifact.write',
  ]),
];

const BASE = {
  schemaVersion: 1 as const,
  version: 1,
  skills: [] as RoleDefinition['skills'],
  policies: [{ id: 'owf-baseline', version: 1 }],
  deniedTools: [] as ToolName[],
  deniedOperations: [] as RoleDefinition['deniedOperations'],
  capabilities: [] as string[],
  artifactTypes: [] as string[],
  qualityCriteria: [] as string[],
  maxAttempts: 3,
  maxInstances: 4,
  readOnly: false,
  independencePolicy: { distinctFrom: [] as string[] },
};

type RoleInput = Partial<RoleDefinition> &
  Pick<RoleDefinition, 'id' | 'name' | 'domain' | 'description' | 'allowedTools' | 'modelPolicy'>;

/**
 * Each default role's retrieval budget (P06-02b): queries per context,
 * candidates per query, and the words it adds to the task's own query.
 */
const RETRIEVAL: Record<string, NonNullable<RoleDefinition['retrieval']>> = {
  po: { maxQueries: 3, maxCandidates: 20, focus: ['requirements', 'acceptance', 'scope'] },
  developer: { maxQueries: 2, maxCandidates: 20, focus: ['architecture', 'conventions'] },
  pr_reviewer: { maxQueries: 2, maxCandidates: 15, focus: ['conventions', 'review', 'security'] },
  qa: { maxQueries: 3, maxCandidates: 15, focus: ['tests', 'regression', 'acceptance'] },
  designer: { maxQueries: 2, maxCandidates: 10, focus: ['design', 'accessibility', 'ux'] },
  documentation: { maxQueries: 2, maxCandidates: 10, focus: ['documentation', 'glossary'] },
  devops: { maxQueries: 2, maxCandidates: 10, focus: ['deployment', 'pipeline', 'infrastructure'] },
  researcher: { maxQueries: 3, maxCandidates: 20, focus: ['sources', 'findings'] },
  fact_checker: { maxQueries: 2, maxCandidates: 20, focus: ['sources', 'claims', 'evidence'] },
  writer: { maxQueries: 2, maxCandidates: 10, focus: ['style', 'audience'] },
  editor: { maxQueries: 2, maxCandidates: 10, focus: ['style', 'glossary'] },
  analyst: { maxQueries: 2, maxCandidates: 15, focus: ['data', 'metrics'] },
};

const role = (input: RoleInput): RoleDefinition => ({
  ...BASE,
  instructionsRef: `pack:owf-roles/${input.domain}/${input.id}.md`,
  knowledgeScopes: ['project', 'company'],
  outputSchema: `schema:owf-roles/${input.id}.json`,
  ...(RETRIEVAL[input.id] ? { retrieval: RETRIEVAL[input.id] } : {}),
  ...input,
});

const local = { modelClass: 'medium' as const, providers: ['local'] };
const strong = { modelClass: 'large' as const, providers: ['local', 'approved'] };

export const ENGINEERING_ROLES: readonly RoleDefinition[] = [
  role({
    id: 'po',
    name: 'Product owner',
    domain: 'engineering',
    description:
      'Intake, decomposition, dependency DAG, refinement, acceptance criteria, risk and proposed model tier. Searches approved decisions first; asks only consequential questions.',
    allowedTools: [
      'task.read',
      'task.comment',
      'task.create_child',
      'decision.ask',
      'knowledge.search',
      'knowledge.propose',
    ],
    skills: [
      { id: 'refinement', version: 1 },
      { id: 'decomposition', version: 1 },
    ],
    modelPolicy: strong,
    artifactTypes: ['spec', 'decomposition'],
    qualityCriteria: ['every child has acceptance criteria', 'the dependency graph is acyclic'],
    maxInstances: 2,
  }),
  role({
    id: 'developer',
    name: 'Developer',
    domain: 'engineering',
    description:
      'Implements the approved spec in an isolated workspace, runs the required checks and reports evidence and risks.',
    allowedTools: [
      'fs.read',
      'fs.write',
      'git.read',
      'git.commit',
      'git.push_branch',
      'shell.exec',
      'test.run',
      'knowledge.search',
      'task.read',
      'artifact.write',
    ],
    skills: [{ id: 'implementation', version: 1 }],
    modelPolicy: strong,
    artifactTypes: ['patch', 'test-report'],
    qualityCriteria: ['build, lint and tests pass', 'no claim without evidence'],
    maxInstances: 8,
  }),
  role({
    id: 'pr_reviewer',
    name: 'PR reviewer',
    domain: 'engineering',
    description:
      'Independent, fresh-context review of the exact base and head; structured, grounded findings; never merges.',
    allowedTools: [
      'fs.read',
      'git.read',
      'forge.pr.read',
      'forge.pr.review',
      'knowledge.search',
      'task.read',
    ],
    skills: [{ id: 'code-review', version: 1 }],
    policies: [
      { id: 'owf-baseline', version: 1 },
      { id: 'owf-independent-verifier', version: 1 },
    ],
    modelPolicy: strong,
    readOnly: true,
    independencePolicy: { distinctFrom: ['developer'] },
    artifactTypes: ['review'],
    qualityCriteria: ['every finding cites file and line evidence'],
  }),
  role({
    id: 'qa',
    name: 'QA',
    domain: 'engineering',
    description:
      'Runs deterministic and browser tests on the verified head in a clean environment; reports reproducible defects.',
    allowedTools: [
      'fs.read',
      'git.read',
      'test.run',
      'browser.drive',
      'artifact.write',
      'task.read',
      'knowledge.search',
      'knowledge.propose',
    ],
    skills: [{ id: 'regression-testing', version: 1 }],
    policies: [
      { id: 'owf-baseline', version: 1 },
      { id: 'owf-independent-verifier', version: 1 },
    ],
    modelPolicy: local,
    independencePolicy: { distinctFrom: ['developer'] },
    artifactTypes: ['test-report', 'defect'],
  }),
  role({
    id: 'designer',
    name: 'Designer',
    domain: 'engineering',
    description: 'Design system and UX guidance; reviews implementations from screenshots.',
    allowedTools: [
      'fs.read',
      'design.capture',
      'artifact.write',
      'knowledge.search',
      'knowledge.propose',
      'task.read',
    ],
    modelPolicy: strong,
    independencePolicy: { distinctFrom: ['developer'] },
    artifactTypes: ['design-guidance', 'design-review'],
  }),
  role({
    id: 'documentation',
    name: 'Documentation',
    domain: 'engineering',
    description: 'Technical docs and user guides for implemented behaviour only.',
    allowedTools: [
      'fs.read',
      'fs.write',
      'git.read',
      'git.commit',
      'knowledge.search',
      'task.read',
      'artifact.write',
    ],
    modelPolicy: local,
    artifactTypes: ['docs'],
  }),
  role({
    id: 'devops',
    name: 'DevOps',
    domain: 'engineering',
    description:
      'Environment profiles, CI integration and deployment readiness; deploys only through adapters after approval.',
    allowedTools: [
      'fs.read',
      'git.read',
      'deploy.status',
      'task.read',
      'artifact.write',
      'knowledge.search',
    ],
    modelPolicy: local,
    artifactTypes: ['deployment-plan'],
    maxInstances: 2,
  }),
];

export const GENERIC_ROLES: readonly RoleDefinition[] = [
  role({
    id: 'researcher',
    name: 'Researcher',
    domain: 'research',
    description: 'Plans research and collects evidence with dated citations.',
    allowedTools: ['web.search', 'web.fetch', 'knowledge.search', 'artifact.write', 'task.read'],
    modelPolicy: strong,
    artifactTypes: ['research-notes'],
  }),
  role({
    id: 'fact_checker',
    name: 'Fact checker',
    domain: 'research',
    description: 'Independently verifies every claim against its source; never edits the report.',
    allowedTools: ['web.search', 'web.fetch', 'knowledge.search', 'artifact.write', 'task.read'],
    skills: [{ id: 'source-verification', version: 1 }],
    modelPolicy: strong,
    readOnly: true,
    independencePolicy: { distinctFrom: ['researcher', 'writer'] },
    artifactTypes: ['fact-check'],
  }),
  role({
    id: 'writer',
    name: 'Writer',
    domain: 'content',
    description: 'Writes to the brief, audience and tone.',
    allowedTools: ['knowledge.search', 'artifact.write', 'task.read'],
    modelPolicy: local,
    artifactTypes: ['draft'],
  }),
  role({
    id: 'editor',
    name: 'Editor',
    domain: 'content',
    description: 'Edits a draft for clarity and consistency.',
    allowedTools: ['knowledge.search', 'artifact.write', 'task.read'],
    modelPolicy: local,
    independencePolicy: { distinctFrom: ['writer'] },
    artifactTypes: ['edited-draft'],
  }),
  role({
    id: 'analyst',
    name: 'Data analyst',
    domain: 'data',
    description: 'Validates and analyses authorized data reproducibly.',
    allowedTools: ['fs.read', 'shell.exec', 'knowledge.search', 'artifact.write', 'task.read'],
    modelPolicy: strong,
    artifactTypes: ['analysis', 'dataset'],
  }),
];

export const DEFAULT_POLICIES: readonly PolicyDefinition[] = [BASELINE, VERIFIER];

/** Publish the default policies, skills and the chosen role set (idempotent). */
export async function installRoleDefaults(
  registry: RoleRegistry,
  sets: readonly ('engineering' | 'generic')[] = ['engineering', 'generic']
): Promise<Record<string, PublishResult>> {
  const results: Record<string, PublishResult> = {};
  for (const policy of DEFAULT_POLICIES)
    results[`policy:${policy.id}`] = await registry.publishPolicy(policy);
  for (const s of DEFAULT_SKILLS) results[`skill:${s.id}`] = await registry.publishSkill(s);
  const roles = [
    ...(sets.includes('engineering') ? ENGINEERING_ROLES : []),
    ...(sets.includes('generic') ? GENERIC_ROLES : []),
  ];
  for (const r of roles) results[`role:${r.id}`] = await registry.publishRole(r);
  return results;
}
