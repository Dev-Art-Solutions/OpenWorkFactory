import { z } from 'zod';
import { idSchema, refSchema, schemaVersionSchema, timestampSchema } from './ids';
import { riskSchema } from './task';

/**
 * The typed records the engineering workflow passes between its stages (roles §6.2,
 * gates §8). Each is bound to an exact revision: a record about another head is stale.
 */

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'must be a sha256 hex digest');
const gitShaSchema = z.string().regex(/^[0-9a-f]{40}$/, 'must be a 40-character git SHA');
/** A path inside the repository: relative, no `..`, no drive or root. */
const repoPathSchema = z
  .string()
  .min(1)
  .max(1000)
  .refine(
    v => !v.startsWith('/') && !/^[A-Za-z]:/.test(v) && !v.split(/[\\/]/).includes('..'),
    'must be a relative path inside the repository'
  );

export const ENGINEERING_RECORD_KINDS = [
  'spec',
  'change',
  'finding',
  'defect',
  'verdict',
  'evidence',
] as const;
export type EngineeringRecordKind = (typeof ENGINEERING_RECORD_KINDS)[number];

/** The approved specification a change is built against, pinned by hash. */
export const engineeringSpecSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  kind: z.literal('spec'),
  id: idSchema,
  taskId: idSchema,
  version: z.number().int().min(1),
  goal: z.string().min(1).max(4000),
  acceptance: z.array(z.string().min(1).max(2000)).min(1).max(50),
  inScope: z.array(z.string().min(1).max(500)).max(100),
  outOfScope: z.array(z.string().min(1).max(500)).max(100),
  risk: riskSchema,
  testImpact: z.string().min(1).max(4000),
  /** Human-answered decisions the spec relies on. */
  decisionRefs: z.array(idSchema).max(100),
  /** sha256 of the canonical spec content; a change built against another hash is stale. */
  contentHash: sha256Schema,
  approvedBy: z.string().min(1),
  approvedAt: timestampSchema,
});
export type EngineeringSpec = z.infer<typeof engineeringSpecSchema>;

/** One proposed change: a branch at an exact base and head, built against one spec version. */
export const changeSchema = z
  .strictObject({
    schemaVersion: schemaVersionSchema,
    kind: z.literal('change'),
    id: idSchema,
    taskId: idSchema,
    runId: idSchema,
    repo: z.string().min(1).max(500),
    branch: z.string().min(1).max(255),
    baseSha: gitShaSchema,
    headSha: gitShaSchema,
    specId: idSchema,
    specHash: sha256Schema,
    /** Where the change is proposed (a PR or a local review bundle); absent before it is. */
    proposalRef: refSchema.optional(),
    files: z
      .array(
        z.strictObject({
          path: repoPathSchema,
          status: z.enum(['added', 'modified', 'deleted', 'renamed']),
        })
      )
      .max(5000),
    createdAt: timestampSchema,
  })
  .refine(c => c.baseSha !== c.headSha, {
    message: 'a change must move its branch past its base',
    path: ['headSha'],
  })
  .refine(c => new Set(c.files.map(f => f.path)).size === c.files.length, {
    message: 'each file is listed once',
    path: ['files'],
  });
export type Change = z.infer<typeof changeSchema>;

export const findingSeveritySchema = z.enum(['blocker', 'major', 'minor', 'info']);
export type FindingSeverity = z.infer<typeof findingSeveritySchema>;

/** A reviewer's finding, grounded in the exact diff it read (roles §6.1, PR Reviewer). */
export const findingSchema = z
  .strictObject({
    schemaVersion: schemaVersionSchema,
    kind: z.literal('finding'),
    id: idSchema,
    changeId: idSchema,
    /** The head the reviewer read; a finding about another head is stale. */
    headSha: gitShaSchema,
    severity: findingSeveritySchema,
    file: repoPathSchema.optional(),
    line: z.number().int().min(1).optional(),
    /** What in the diff shows it: quoted code, a command and its output. */
    evidence: z.string().min(1).max(8000),
    /** The spec line, convention or rule it breaks. */
    requirement: z.string().min(1).max(2000),
    rationale: z.string().min(1).max(4000),
    suggestion: z.string().max(4000),
    /** How a fix is shown to hold. */
    verification: z.string().min(1).max(2000),
    /** The reviewer is not sure; an uncertain finding never blocks. */
    uncertain: z.boolean(),
    /** Stable across rounds for the same problem, so a repeat is recognised. */
    fingerprint: sha256Schema,
  })
  .refine(f => f.line === undefined || f.file !== undefined, {
    message: 'a line needs its file',
    path: ['line'],
  })
  .refine(f => !(f.uncertain && f.severity === 'blocker'), {
    message: 'an uncertain finding cannot block',
    path: ['severity'],
  });
export type Finding = z.infer<typeof findingSchema>;

/** A QA or design defect, reproducible on an exact head (roles §6.1, QA). */
export const defectSchema = z.strictObject({
  schemaVersion: schemaVersionSchema,
  kind: z.literal('defect'),
  id: idSchema,
  changeId: idSchema,
  headSha: gitShaSchema,
  source: z.enum(['qa', 'design']),
  severity: findingSeveritySchema,
  title: z.string().min(1).max(500),
  steps: z.array(z.string().min(1).max(2000)).min(1).max(50),
  expected: z.string().min(1).max(4000),
  actual: z.string().min(1).max(4000),
  environment: z.string().min(1).max(1000),
  evidenceRefs: z.array(refSchema).min(1).max(50),
  fingerprint: sha256Schema,
});
export type Defect = z.infer<typeof defectSchema>;

/**
 * A stage's decision on a change: approve it, return it to the developer with what was
 * found, send it back to planning, or ask a human. Approval with an open blocker is refused.
 */
export const verdictSchema = z
  .strictObject({
    schemaVersion: schemaVersionSchema,
    kind: z.literal('verdict'),
    id: idSchema,
    changeId: idSchema,
    headSha: gitShaSchema,
    decision: z.enum(['approve', 'return', 'replan', 'ask']),
    /** The role that decided; never the developer of the change. */
    role: z.string().min(1),
    findingIds: z.array(idSchema).max(500),
    defectIds: z.array(idSchema).max(500),
    /** Blocking findings and defects still open when the verdict was given. */
    openBlockers: z.number().int().min(0),
    summary: z.string().min(1).max(4000),
    decidedAt: timestampSchema,
  })
  .refine(v => !(v.decision === 'approve' && v.openBlockers > 0), {
    message: 'a change with open blockers cannot be approved',
    path: ['decision'],
  })
  .refine(v => v.role !== 'developer', {
    message: 'the developer does not judge its own change',
    path: ['role'],
  })
  .refine(v => v.decision !== 'return' || v.findingIds.length + v.defectIds.length > 0, {
    message: 'a return names what was found',
    path: ['findingIds'],
  });
export type Verdict = z.infer<typeof verdictSchema>;

/** Default engineering gates (gates §8). */
export const ENGINEERING_GATES = [
  'G0',
  'G1',
  'G2',
  'G3',
  'G4',
  'G5',
  'G6',
  'G7',
  'G8',
  'G9',
  'G10',
  'G11',
] as const;
export const engineeringGateSchema = z.enum(ENGINEERING_GATES);
export type EngineeringGate = z.infer<typeof engineeringGateSchema>;

/** Gate result (gates §8). Only PASS, or an authorized skip, satisfies a required gate. */
export const gateVerdictSchema = z.enum([
  'PASS',
  'FAIL',
  'BLOCKED',
  'SKIPPED_BY_POLICY',
  'NOT_RUN',
]);
export type GateVerdict = z.infer<typeof gateVerdictSchema>;

/** One gate's evidence from a trusted executor, bound to an exact commit and policy. */
export const engineeringEvidenceSchema = z
  .strictObject({
    schemaVersion: schemaVersionSchema,
    kind: z.literal('evidence'),
    id: idSchema,
    taskId: idSchema,
    gate: engineeringGateSchema,
    status: gateVerdictSchema,
    commit: gitShaSchema,
    /** Who ran it: a trusted executor, never the agent being checked. */
    executor: z.string().min(1),
    executorVersion: z.string().min(1),
    policyVersion: z.string().min(1),
    command: z.string().min(1).max(4000),
    /**
     * The real exit code; absent when nothing ran (NOT_RUN, SKIPPED_BY_POLICY), or when the
     * process was killed by a signal (then `signal` names it and the gate is BLOCKED).
     */
    exitCode: z.number().int().optional(),
    signal: z.string().min(1).max(32).optional(),
    startedAt: timestampSchema,
    finishedAt: timestampSchema,
    outputHash: sha256Schema,
    artifactRef: refSchema.optional(),
    /** For SKIPPED_BY_POLICY: the policy that allows the skip. */
    skipPolicy: refSchema.optional(),
  })
  .refine(e => e.finishedAt >= e.startedAt, {
    message: 'finishedAt is before startedAt',
    path: ['finishedAt'],
  })
  .refine(
    e =>
      (e.status === 'NOT_RUN' || e.status === 'SKIPPED_BY_POLICY') ===
      (e.exitCode === undefined && e.signal === undefined),
    {
      message: 'a gate that ran records its exit code or signal; one that did not records neither',
      path: ['exitCode'],
    }
  )
  .refine(e => e.signal === undefined || (e.exitCode === undefined && e.status === 'BLOCKED'), {
    message: 'a process killed by a signal has no exit code and blocks its gate',
    path: ['signal'],
  })
  .refine(e => e.status !== 'PASS' || e.exitCode === 0, {
    message: 'PASS needs exit code 0',
    path: ['status'],
  })
  .refine(e => (e.status === 'SKIPPED_BY_POLICY') === (e.skipPolicy !== undefined), {
    message: 'a skip names its policy, and only a skip does',
    path: ['skipPolicy'],
  });
export type EngineeringEvidence = z.infer<typeof engineeringEvidenceSchema>;

export const engineeringRecordSchema = z.union([
  engineeringSpecSchema,
  changeSchema,
  findingSchema,
  defectSchema,
  verdictSchema,
  engineeringEvidenceSchema,
]);
export type EngineeringRecord = z.infer<typeof engineeringRecordSchema>;

/**
 * A workflow pack's stage graph as OWF reads it (`scripts/smoke/pack-flow.ts`): Archon's
 * `pack graph` with each binding's start `limit` and each event binding's `wake`.
 */
const packFlowFromSchema = z.union([
  z.strictObject({ stage: z.string().min(1), outcome: z.string().min(1) }),
  z.strictObject({
    stage: z.string().min(1),
    settled: z.enum(['answered', 'withdrawn', 'any']),
    option: z.union([z.string().min(1), z.array(z.string().min(1))]).optional(),
  }),
]);
export const packFlowSchema = z.strictObject({
  pack: z.string().min(1),
  stages: z.array(
    z.strictObject({
      workflow: z.string().min(1),
      inFlow: z.boolean(),
      observes: z.boolean(),
      asks: z.boolean(),
      waits: z.boolean(),
      roles: z.array(z.string().min(1)),
      outcomes: z.array(z.string().min(1)),
      ends: z.array(z.string().min(1)),
    })
  ),
  entries: z.array(
    z.strictObject({
      binding: z.string().min(1),
      kind: z.enum(['timer', 'event', 'fire']),
      stage: z.string().min(1),
    })
  ),
  settings: z.array(z.strictObject({ name: z.string().min(1), default: z.string().nullable() })),
  wakes: z.array(
    z.strictObject({
      binding: z.string().min(1),
      stage: z.string().min(1),
      wait: z.string().min(1),
    })
  ),
  arrows: z.array(
    z.strictObject({
      binding: z.string().min(1),
      from: packFlowFromSchema,
      to: z.string().min(1),
      /** It starts on other items linked to the run's item, not on that item. */
      linked: z.boolean(),
      limit: z
        .strictObject({ starts: z.number().int().min(1), resetOn: z.string().min(1).nullable() })
        .nullable(),
    })
  ),
});
export type PackFlow = z.infer<typeof packFlowSchema>;
export type PackFlowArrow = PackFlow['arrows'][number];

const policyPathSchema = z
  .string()
  .min(1)
  .max(500)
  .refine(
    v => !v.startsWith('/') && !/^[A-Za-z]:/.test(v) && !v.split(/[\\/]/).includes('..'),
    'must be a relative path inside the repository'
  );

/**
 * A project's trusted build policy (gate G2): the exact commands its build, lint and unit
 * steps run, as argument vectors (no shell), approved by a human and pinned by hash. An
 * agent cannot change it: the runner refuses any policy whose hash is not the approved one.
 */
export const buildPolicySchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    version: z.number().int().min(1),
    steps: z
      .array(
        z.strictObject({
          name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
          gate: engineeringGateSchema,
          /** Program and arguments, run without a shell in the run's worktree. */
          argv: z.array(z.string().min(1).max(4000)).min(1).max(100),
          timeoutMs: z
            .number()
            .int()
            .min(1000)
            .max(6 * 60 * 60 * 1000),
          /** A failing required step fails the gate and stops the steps after it. */
          required: z.boolean(),
          /** Report files the step writes (JUnit, coverage), relative to the worktree. */
          reports: z.array(policyPathSchema).max(20).default([]),
        })
      )
      .min(1)
      .max(20),
    /** Variables passed to every step besides the runner's minimal environment. */
    env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string().max(4000)).default({}),
  })
  .refine(p => new Set(p.steps.map(s => s.name)).size === p.steps.length, {
    message: 'step names are unique',
    path: ['steps'],
  });
export type BuildPolicy = z.infer<typeof buildPolicySchema>;

/** One finding as a reviewer states it; the factory binds and fingerprints it. */
export const reviewerFindingSchema = z.strictObject({
  severity: findingSeveritySchema,
  file: z.string().min(1).optional(),
  line: z.number().int().min(1).optional(),
  evidence: z.string().min(1).max(8000),
  requirement: z.string().min(1).max(2000),
  rationale: z.string().min(1).max(4000),
  suggestion: z.string().max(4000),
  verification: z.string().min(1).max(2000),
  uncertain: z.boolean(),
});

/** What a reviewer returns. Identity, binding and counts are the factory's to fill. */
export const reviewerOutputSchema = z.strictObject({
  findings: z.array(reviewerFindingSchema).max(500),
  decision: z.enum(['approve', 'return', 'replan', 'ask']),
  summary: z.string().min(1).max(4000),
});
export type ReviewerFinding = z.infer<typeof reviewerFindingSchema>;
export type ReviewerOutput = z.infer<typeof reviewerOutputSchema>;

/** What a project's tests cover (roles §6.1 QA: the product capability and test inventory). */
export const QA_TEST_KINDS = [
  'normal',
  'error',
  'permission',
  'isolation',
  'accessibility',
  'mobile',
] as const;
export type QaTestKind = (typeof QA_TEST_KINDS)[number];

const inventoryIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/, 'lowercase id');

export const qaInventorySchema = z
  .strictObject({
    schemaVersion: schemaVersionSchema,
    projectId: idSchema,
    version: z.number().int().min(1),
    /** The configured regression: each suite is one step of the project's QA policy. */
    suites: z
      .array(
        z.strictObject({
          id: inventoryIdSchema,
          kind: z.enum(['unit', 'api', 'db', 'browser', 'other']),
          /** The QA policy step that runs it. */
          step: z.string().min(1).max(100),
          /** Its JUnit report, relative to the repository. */
          report: repoPathSchema,
        })
      )
      .min(1)
      .max(50),
    capabilities: z
      .array(
        z.strictObject({
          id: inventoryIdSchema,
          description: z.string().min(1).max(1000),
          risk: z.enum(['low', 'medium', 'high']),
          /** The kinds of test this capability needs. */
          needs: z.array(z.enum(QA_TEST_KINDS)).min(1),
          tests: z
            .array(
              z.strictObject({
                suite: inventoryIdSchema,
                /** The test's name as its report gives it. */
                name: z.string().min(1).max(500),
                kind: z.enum(QA_TEST_KINDS),
              })
            )
            .max(500),
        })
      )
      .min(1)
      .max(500),
  })
  .superRefine((inv, ctx) => {
    const suites = new Set(inv.suites.map(s => s.id));
    if (suites.size !== inv.suites.length)
      ctx.addIssue({ code: 'custom', message: 'suite ids repeat', path: ['suites'] });
    const caps = new Set(inv.capabilities.map(c => c.id));
    if (caps.size !== inv.capabilities.length)
      ctx.addIssue({ code: 'custom', message: 'capability ids repeat', path: ['capabilities'] });
    inv.capabilities.forEach((cap, i) => {
      for (const test of cap.tests)
        if (!suites.has(test.suite))
          ctx.addIssue({
            code: 'custom',
            message: `test ${test.name} names an unknown suite ${test.suite}`,
            path: ['capabilities', i, 'tests'],
          });
    });
  });
export type QaInventory = z.infer<typeof qaInventorySchema>;

const tokenNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/, 'lowercase token name');
const tokenMap = <T extends z.ZodType>(value: T) =>
  z.record(tokenNameSchema, value).refine(m => Object.keys(m).length <= 200, 'at most 200 tokens');

/** A machine-checkable design rule: a contrast floor, a touch-target floor, or breakpoints. */
export const designCheckSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('min-contrast'),
    ratio: z.number().min(1).max(21),
    foreground: tokenNameSchema,
    background: tokenNameSchema,
  }),
  z.strictObject({ kind: z.literal('min-target'), px: z.number().int().min(1).max(200) }),
  z.strictObject({
    kind: z.literal('breakpoints'),
    widths: z.array(z.number().int().min(200).max(4000)).min(1).max(10),
  }),
]);
export type DesignCheck = z.infer<typeof designCheckSchema>;

/**
 * A project's design system and UX guidance (roles §6.1 Designer), derived from an approved
 * brief (the spec, pinned by hash). It is stored as project knowledge and counts only once a
 * human approves it.
 */
export const designGuidanceSchema = z
  .strictObject({
    schemaVersion: schemaVersionSchema,
    kind: z.literal('design-guidance'),
    projectId: idSchema,
    version: z.number().int().min(1),
    brief: z.strictObject({ specId: idSchema, specHash: sha256Schema }),
    tokens: z.strictObject({
      color: tokenMap(z.string().regex(/^#[0-9a-f]{6}$/, 'a #rrggbb colour')),
      space: tokenMap(z.number().min(0).max(512)),
      radius: tokenMap(z.number().min(0).max(256)),
      font: tokenMap(
        z.strictObject({
          family: z.string().min(1).max(200),
          sizePx: z.number().min(6).max(200),
          weight: z.number().int().min(100).max(900),
          lineHeight: z.number().min(0.8).max(3),
        })
      ),
    }),
    rules: z
      .array(
        z.strictObject({
          id: z.string().regex(/^[a-z][a-z0-9-]{0,60}$/),
          area: z.enum(['components', 'accessibility', 'navigation', 'responsive', 'flows']),
          text: z.string().min(1).max(2000),
          check: designCheckSchema.optional(),
        })
      )
      .min(1)
      .max(200),
    examples: z.array(z.string().min(1).max(2000)).max(50),
  })
  .superRefine((g, ctx) => {
    if (new Set(g.rules.map(r => r.id)).size !== g.rules.length)
      ctx.addIssue({ code: 'custom', message: 'rule ids repeat', path: ['rules'] });
    g.rules.forEach((rule, i) => {
      if (rule.check?.kind !== 'min-contrast') return;
      for (const side of ['foreground', 'background'] as const)
        if (!(rule.check[side] in g.tokens.color))
          ctx.addIssue({
            code: 'custom',
            message: `rule ${rule.id} names an unknown colour ${rule.check[side]}`,
            path: ['rules', i, 'check', side],
          });
    });
  });
export type DesignGuidance = z.infer<typeof designGuidanceSchema>;

/**
 * The final evidence policy (roles §6.2 step 7, gates §8): which trusted checks a change needs
 * before it leaves the factory, by gate row id (`G2:build`, `G3:review`, `G6:docs`...), and
 * which executors are trusted to have run them. A skip satisfies a check only where the
 * policy says so.
 */
export const finalEvidencePolicySchema = z
  .strictObject({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
    version: z.number().int().min(1),
    /** `name@version` of each executor whose rows count. */
    trustedExecutors: z.array(z.string().min(1).max(200)).min(1).max(50),
    required: z
      .array(
        z.strictObject({
          gateId: z.string().regex(/^G(?:[0-9]|1[01]):[A-Za-z0-9._-]{1,100}$/),
          allowSkip: z.boolean().optional(),
        })
      )
      .min(1)
      .max(100),
  })
  .superRefine((policy, ctx) => {
    const seen = new Set<string>();
    policy.required.forEach((r, i) => {
      if (seen.has(r.gateId))
        ctx.addIssue({
          code: 'custom',
          message: `${r.gateId} is listed twice`,
          path: ['required', i],
        });
      seen.add(r.gateId);
    });
  });
export type FinalEvidencePolicy = z.infer<typeof finalEvidencePolicySchema>;

/** How a gate verdict is stored in `owf_gate_results.status`. */
export const GATE_ROW_STATUS = {
  PASS: 'passed',
  FAIL: 'failed',
  BLOCKED: 'error',
  SKIPPED_BY_POLICY: 'skipped',
  NOT_RUN: 'pending',
} as const satisfies Record<GateVerdict, string>;
