import { createHash } from 'node:crypto';
import {
  type Change,
  type EngineeringSpec,
  FactoryError,
  type Finding,
  type GateVerdict,
  type Verdict,
  canonicalJson,
  changeSchema,
  engineeringSpecSchema,
  type ReviewerFinding,
  findingSchema,
  newId,
  reviewerOutputSchema,
  verdictSchema,
} from '@archon/factory-contracts';
import { type ReadOnlyTree, reviewTools } from './review-sandbox';
import type { ResolvedRole } from './roles';

/**
 * One independent review of a change (roles §6.1 PR Reviewer, §6.2 step 5; gate G3).
 *
 * The reviewer starts from a fresh context: the packet holds the exact diff between the
 * change's base and head, the approved spec, and the reviewer role's own knowledge, and
 * nothing else. There is no field for the developer's chat or summary, so it cannot be
 * used as proof. The reviewer reads the head through a read-only snapshot.
 *
 * Independence is checked before anything runs:
 * - the reviewer's role is read-only, is not the author's role, and declares independence
 *   from it (`independencePolicy.distinctFrom`);
 * - the reviewer runs in a different run, session and instance from the author.
 *
 * The reviewer answers with structured findings and a decision. The factory, not the
 * reviewer, binds them to the change and head, computes fingerprints and open blockers,
 * and refuses ungrounded blocking findings: a blocker cites a file and line at the head,
 * and quotes that line in its evidence.
 */

/** Who wrote the change: the run, session and role instance that may not review it. */
export interface ReviewAuthor {
  roleId: string;
  runId: string;
  sessionId: string;
  instanceId?: string;
}

/** The reviewer: a fresh session that sees only the packet. */
export interface ReviewAgent {
  runId: string;
  sessionId: string;
  instanceId?: string;
  review(packet: ReviewPacket, tools: ReturnType<typeof reviewTools>): Promise<unknown>;
}

/** Everything the reviewer is given. */
export interface ReviewPacket {
  change: Change;
  spec: EngineeringSpec;
  /** `git diff base..head` of the exact commits. */
  diff: string;
  /** Files the diff touches, as the diff says. */
  changedFiles: string[];
  role: {
    id: string;
    version: number;
    contentHash: string;
    description: string;
    qualityCriteria: string[];
    skills: { id: string; version: number; description: string; instructionsRef: string }[];
    policies: { id: string; version: number; description: string }[];
    tools: string[];
  };
  /** sha256 of the canonical packet without this field. */
  packetHash: string;
}

export interface ReviewResult {
  findings: Finding[];
  verdict: Verdict;
  /** G3: PASS on approval, FAIL on return, BLOCKED when it goes to planning or a human. */
  gate: { gate: 'G3'; status: GateVerdict };
  packetHash: string;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** The hash an approved spec is pinned by: its content without hash and approval stamp. */
export function specContentHash(spec: Omit<EngineeringSpec, 'contentHash'> | EngineeringSpec) {
  const { contentHash: _h, approvedBy: _b, approvedAt: _a, ...content } = spec as EngineeringSpec;
  return sha256(canonicalJson(content));
}

/** The files a unified diff touches (new-side path; old-side for a deletion). */
export function diffFiles(diff: string): string[] {
  const files = new Set<string>();
  for (const match of diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) files.add(match[2]);
  return [...files].sort();
}

const refuse = (message: string, details: Record<string, unknown>) =>
  new FactoryError('policy_denied', message, false, details);
const stale = (message: string, details: Record<string, unknown>) =>
  new FactoryError('conflict', message, false, details);

/**
 * Throws `policy_denied` unless `verifier` may check work by `authorRoleId`: another role that
 * declares its independence from the author (a reviewer, QA or designer is not the developer).
 */
export function assertIndependentRole(verifier: ResolvedRole, authorRoleId: string): void {
  const role = verifier.role;
  if (role.id === authorRoleId)
    throw refuse(`role ${role.id} wrote this change and cannot review it`, { roleId: role.id });
  if (!role.independencePolicy.distinctFrom.includes(authorRoleId))
    throw refuse(`role ${role.id} does not declare independence from ${authorRoleId}`, {
      roleId: role.id,
      author: authorRoleId,
    });
}

function checkIndependence(reviewer: ResolvedRole, author: ReviewAuthor, agent: ReviewAgent) {
  const role = reviewer.role;
  assertIndependentRole(reviewer, author.roleId);
  if (!role.readOnly)
    throw refuse(`role ${role.id} is not read-only for code`, { roleId: role.id });
  if (agent.runId === author.runId)
    throw refuse('the review must be a separate run', { runId: agent.runId });
  if (agent.sessionId === author.sessionId)
    throw refuse('the review must start from a fresh session', { sessionId: agent.sessionId });
  if (author.instanceId !== undefined && agent.instanceId === author.instanceId)
    throw refuse('the review must run on another role instance', {
      instanceId: agent.instanceId,
    });
}

/** Build the packet a fresh reviewer sees; refuses a stale or inconsistent change. */
export async function reviewPacket(input: {
  change: unknown;
  spec: unknown;
  reviewer: ResolvedRole;
  tree: ReadOnlyTree;
}): Promise<ReviewPacket> {
  const change = changeSchema.parse(input.change);
  const spec = engineeringSpecSchema.parse(input.spec);
  if (specContentHash(spec) !== spec.contentHash)
    throw stale('the spec does not match its own content hash', { specId: spec.id });
  if (change.specId !== spec.id || change.specHash !== spec.contentHash)
    throw stale('the change was built against another spec version', {
      specId: change.specId,
      specHash: change.specHash,
    });
  if (change.taskId !== spec.taskId)
    throw stale('the spec belongs to another task', { taskId: spec.taskId });
  if (input.tree.headSha !== change.headSha || input.tree.baseSha !== change.baseSha)
    throw stale('the snapshot is not the change base and head', {
      head: input.tree.headSha,
      base: input.tree.baseSha,
    });
  const diff = await input.tree.diff();
  const changedFiles = diffFiles(diff);
  const declared = change.files.map(f => f.path).sort();
  if (canonicalJson(declared) !== canonicalJson(changedFiles))
    throw stale('the change lists other files than its diff', { declared, changedFiles });
  const r = input.reviewer;
  const body = {
    change,
    spec,
    diff,
    changedFiles,
    role: {
      id: r.role.id,
      version: r.role.version,
      contentHash: r.binding.contentHash,
      description: r.role.description,
      qualityCriteria: [...r.role.qualityCriteria],
      skills: r.skills.map(s => ({
        id: s.id,
        version: s.version,
        description: s.description,
        instructionsRef: s.instructionsRef,
      })),
      policies: r.policies.map(p => ({ id: p.id, version: p.version, description: p.description })),
      tools: [...r.tools],
    },
  };
  return Object.freeze({ ...body, packetHash: sha256(canonicalJson(body)) });
}

/** A finding is grounded when it names a file at the head and quotes the line it cites. */
function grounding(f: ReviewerFinding, tree: ReadOnlyTree): string | null {
  if (f.file === undefined) return f.line === undefined ? null : 'a line needs its file';
  if (!tree.list().includes(f.file)) return `${f.file} is not in the reviewed head`;
  if (f.line === undefined) return null;
  const lines = tree.read(f.file).toString('utf8').split(/\r?\n/);
  const text = lines[f.line - 1];
  if (text === undefined) return `${f.file} has no line ${f.line}`;
  if (text.trim() !== '' && !f.evidence.includes(text.trim()))
    return `the evidence does not quote ${f.file}:${f.line}`;
  return null;
}

/**
 * Run one independent review. Throws `policy_denied` when the reviewer is not independent,
 * `conflict` when the change, spec or snapshot disagree, `validation_failed` when the
 * reviewer's answer is malformed or ungrounded, and `gate_failed` when the snapshot was
 * written to during the review.
 */
export async function runIndependentReview(input: {
  change: unknown;
  spec: unknown;
  reviewer: ResolvedRole;
  author: ReviewAuthor;
  agent: ReviewAgent;
  tree: ReadOnlyTree;
  clock?: () => Date;
}): Promise<ReviewResult> {
  checkIndependence(input.reviewer, input.author, input.agent);
  const packet = await reviewPacket(input);
  const tools = reviewTools(input.reviewer, input.tree);
  const raw = await input.agent.review(packet, tools);
  const drift = input.tree.verify?.();
  if (drift && !drift.intact)
    throw new FactoryError('gate_failed', 'the review snapshot changed during the review', false, {
      drift,
    });
  const parsed = reviewerOutputSchema.safeParse(raw);
  if (!parsed.success)
    throw new FactoryError('validation_failed', 'the reviewer answer is not structured', false, {
      issues: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`),
    });
  const output = parsed.data;
  const { change } = packet;
  const findings = output.findings.map((f, index) => {
    const blocking = f.severity === 'blocker' && !f.uncertain;
    const problem =
      blocking && (f.file === undefined || f.line === undefined)
        ? 'a blocker cites a file and line'
        : grounding(f, input.tree);
    if (problem !== null && blocking)
      throw new FactoryError(
        'validation_failed',
        `blocking finding ${index} is ungrounded`,
        false,
        {
          index,
          problem,
        }
      );
    if (problem !== null && f.file !== undefined && !input.tree.list().includes(f.file))
      throw new FactoryError('validation_failed', `finding ${index}: ${problem}`, false, { index });
    const record = {
      schemaVersion: 1,
      kind: 'finding',
      id: newId(),
      changeId: change.id,
      headSha: change.headSha,
      ...f,
      fingerprint: sha256(
        canonicalJson({ file: f.file ?? null, requirement: f.requirement.trim().toLowerCase() })
      ),
    };
    const checked = findingSchema.safeParse(record);
    if (!checked.success)
      throw new FactoryError('validation_failed', `finding ${index} is invalid`, false, {
        index,
        issues: checked.error.issues.map(i => `${i.path.join('.')}: ${i.message}`),
      });
    return checked.data;
  });
  const openBlockers = findings.filter(f => f.severity === 'blocker' && !f.uncertain).length;
  const verdict = verdictSchema.safeParse({
    schemaVersion: 1,
    kind: 'verdict',
    id: newId(),
    changeId: change.id,
    headSha: change.headSha,
    decision: output.decision,
    role: input.reviewer.role.id,
    findingIds: findings.map(f => f.id),
    defectIds: [],
    openBlockers,
    summary: output.summary,
    decidedAt: (input.clock?.() ?? new Date()).toISOString(),
  });
  if (!verdict.success)
    throw new FactoryError('validation_failed', 'the reviewer decision is not allowed', false, {
      issues: verdict.error.issues.map(i => `${i.path.join('.')}: ${i.message}`),
    });
  const status: GateVerdict =
    output.decision === 'approve' ? 'PASS' : output.decision === 'return' ? 'FAIL' : 'BLOCKED';
  return {
    findings,
    verdict: verdict.data,
    gate: { gate: 'G3', status },
    packetHash: packet.packetHash,
  };
}
