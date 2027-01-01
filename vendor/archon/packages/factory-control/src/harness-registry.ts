import { createHash } from 'node:crypto';
import { FactoryError, newId } from '@archon/factory-contracts';
import { type FactoryDb, type FactoryQuery, projectRepository } from '@archon/factory-store';
import { diffTrees, type HarnessFiles, treeDigest } from './harness-candidates';

/**
 * The Harness2 version registry (P11-04): scoped candidates, evidence, lessons and the
 * promotion history of each project's role harness.
 *
 * Versions are separate per (project, role). Version 1 is the registered baseline; every
 * candidate names the version it was derived from, which must be the active one, and must
 * leave every locked path of that parent untouched (the P11-03a rule, checked again here).
 *
 * Nothing is promoted by evaluation alone. Promotion needs, on the exact tree digest:
 *   1. an evaluation that recommends this candidate (`better`, `adopt`);
 *   2. a passing security review by a configured security reviewer;
 *   3. an approval by a configured approver;
 * and neither reviewer nor approver may be whoever proposed it. A candidate whose parent is
 * no longer active cannot be promoted (`stale_approval`). Rollback re-activates the parent
 * and is recorded like a promotion.
 *
 * Every call names its project, and a candidate is only reachable through the project it
 * was recorded for: another project, or a project of another workspace, gets
 * `cross_scope_reference` and learns nothing about it.
 *
 * Lessons are stored as proposals with provenance, de-duplicated by normalised content, and
 * checked for conflicts with earlier lessons on the same topic. They are handed to the
 * scoped knowledge provider for review; this registry never writes authoritative knowledge.
 */

export interface HarnessPromotionPolicy {
  approvers: readonly string[];
  securityReviewers: readonly string[];
}

export interface HarnessEvaluationSummary {
  verdict: 'better' | 'not_better' | 'worse' | 'gate_failed' | 'skipped_budget';
  meanGain?: number;
  recommendation: 'adopt' | 'reject' | 'none';
  recommended?: string;
  evidenceRefs: string[];
}

export type HarnessCandidateStatus =
  | 'proposed'
  | 'approved'
  | 'promoted'
  | 'rejected'
  | 'rolled_back';

export interface HarnessVersion {
  id: string;
  projectId: string;
  roleId: string;
  roleVersion: number;
  harnessVersion: number;
  parentHarnessVersion: number | null;
  experimentId: string;
  label: string;
  treeSha256: string;
  diffSha256: string;
  files: HarnessFiles;
  evaluation: HarnessEvaluationSummary | null;
  proposedBy: string;
  status: HarnessCandidateStatus;
  securityReview: { reviewer: string; result: 'pass' | 'fail'; notes: string; at: string } | null;
  approval: { approver: string; treeSha256: string; at: string } | null;
}

export interface LessonInput {
  topic: string;
  text: string;
  provenance: { experimentId: string; candidateLabel: string; evidenceRefs: string[] };
}

export interface LessonProposal {
  id: string;
  topic: string;
  text: string;
  status: 'proposed' | 'conflict';
  conflictsWith?: string[];
  provenance: LessonInput['provenance'];
}

interface CandidateRow {
  id: string;
  project_id: string;
  role_id: string;
  role_version: number;
  harness_version: number;
  parent_harness_version: number | null;
  experiment_id: string;
  label: string;
  tree_sha256: string;
  diff_sha256: string;
  files: string;
  evaluation: string;
  proposed_by: string;
  status: HarnessCandidateStatus;
  security_review: string | null;
  approval: string | null;
}

const sha = (t: string) => createHash('sha256').update(t).digest('hex');
const normalise = (t: string) => t.toLowerCase().replace(/\s+/g, ' ').trim();

function toVersion(r: CandidateRow): HarnessVersion {
  return {
    id: r.id,
    projectId: r.project_id,
    roleId: r.role_id,
    roleVersion: Number(r.role_version),
    harnessVersion: Number(r.harness_version),
    parentHarnessVersion:
      r.parent_harness_version === null ? null : Number(r.parent_harness_version),
    experimentId: r.experiment_id,
    label: r.label,
    treeSha256: r.tree_sha256,
    diffSha256: r.diff_sha256,
    files: JSON.parse(r.files) as HarnessFiles,
    evaluation: JSON.parse(r.evaluation) as HarnessEvaluationSummary | null,
    proposedBy: r.proposed_by,
    status: r.status,
    securityReview: r.security_review ? JSON.parse(r.security_review) : null,
    approval: r.approval ? JSON.parse(r.approval) : null,
  };
}

const deny = (message: string, details?: Record<string, unknown>) =>
  new FactoryError('policy_denied', message, false, details);

export function harnessRegistry(
  db: FactoryDb,
  workspaceId: string,
  options: { policy: HarnessPromotionPolicy; clock?: () => Date }
) {
  const now = () => (options.clock ?? (() => new Date()))().toISOString();
  const projects = projectRepository(db, workspaceId);
  const q0: FactoryQuery = (sql, params) => db.query(sql, params);

  async function requireProject(projectId: string): Promise<void> {
    if (!(await projects.get(projectId)))
      throw new FactoryError(
        'cross_scope_reference',
        `project ${projectId} is not in this workspace`
      );
  }

  /** Callers check the project first, outside any transaction. */
  async function candidate(
    q: FactoryQuery,
    projectId: string,
    id: string
  ): Promise<HarnessVersion> {
    const row = (
      await q<CandidateRow>(
        'SELECT * FROM owf_harness_candidates WHERE workspace_id = $1 AND project_id = $2 AND id = $3',
        [workspaceId, projectId, id]
      )
    ).rows[0];
    if (!row)
      throw new FactoryError(
        'cross_scope_reference',
        `harness candidate ${id} is not in project ${projectId}`
      );
    return toVersion(row);
  }

  async function activeVersion(
    q: FactoryQuery,
    projectId: string,
    roleId: string
  ): Promise<number | null> {
    const row = (
      await q<{ harness_version: number | null }>(
        `SELECT harness_version FROM owf_harness_promotions
         WHERE workspace_id = $1 AND project_id = $2 AND role_id = $3 ORDER BY seq DESC LIMIT 1`,
        [workspaceId, projectId, roleId]
      )
    ).rows[0];
    return row?.harness_version === undefined || row.harness_version === null
      ? null
      : Number(row.harness_version);
  }

  async function byVersion(
    q: FactoryQuery,
    projectId: string,
    roleId: string,
    version: number
  ): Promise<HarnessVersion> {
    const row = (
      await q<CandidateRow>(
        'SELECT * FROM owf_harness_candidates WHERE workspace_id = $1 AND project_id = $2 AND role_id = $3 AND harness_version = $4',
        [workspaceId, projectId, roleId, version]
      )
    ).rows[0];
    if (!row)
      throw new FactoryError('not_found', `harness v${version} of ${roleId} is not recorded`);
    return toVersion(row);
  }

  async function recordPromotion(
    q: FactoryQuery,
    p: {
      projectId: string;
      roleId: string;
      action: string;
      version: number;
      candidateId: string;
      actor: string;
      reason: string;
    }
  ): Promise<void> {
    const seq = (
      await q<{ seq: number | null }>(
        'SELECT MAX(seq) AS seq FROM owf_harness_promotions WHERE workspace_id = $1 AND project_id = $2 AND role_id = $3',
        [workspaceId, p.projectId, p.roleId]
      )
    ).rows[0]?.seq;
    await q(
      `INSERT INTO owf_harness_promotions (id, workspace_id, project_id, role_id, seq, action, harness_version, candidate_id, actor, reason, at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        newId(),
        workspaceId,
        p.projectId,
        p.roleId,
        Number(seq ?? 0) + 1,
        p.action,
        p.version,
        p.candidateId,
        p.actor,
        p.reason,
        now(),
      ]
    );
  }

  async function insertCandidate(
    q: FactoryQuery,
    v: Omit<HarnessVersion, 'id' | 'securityReview' | 'approval'>
  ): Promise<string> {
    const id = newId();
    const at = now();
    await q(
      `INSERT INTO owf_harness_candidates (id, workspace_id, project_id, role_id, role_version, harness_version,
         parent_harness_version, experiment_id, label, tree_sha256, diff_sha256, files, evaluation, proposed_by,
         status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $16)`,
      [
        id,
        workspaceId,
        v.projectId,
        v.roleId,
        v.roleVersion,
        v.harnessVersion,
        v.parentHarnessVersion,
        v.experimentId,
        v.label,
        v.treeSha256,
        v.diffSha256,
        JSON.stringify(v.files),
        JSON.stringify(v.evaluation),
        v.proposedBy,
        v.status,
        at,
      ]
    );
    return id;
  }

  async function setStatus(
    q: FactoryQuery,
    id: string,
    status: HarnessCandidateStatus,
    extra: Record<string, string> = {}
  ) {
    const cols = Object.keys(extra);
    await q(
      `UPDATE owf_harness_candidates SET status = $1, updated_at = $2${cols.map((c, i) => `, ${c} = $${i + 4}`).join('')}
       WHERE workspace_id = $3 AND id = $${cols.length + 4}`,
      [status, now(), workspaceId, ...cols.map(c => extra[c]), id]
    );
  }

  return {
    /** Version 1 of a project's role harness: the baseline, active from the start. */
    async registerBaseline(input: {
      projectId: string;
      roleId: string;
      roleVersion: number;
      files: HarnessFiles;
      by: string;
    }) {
      await requireProject(input.projectId);
      return db.withTransaction(async q => {
        if ((await activeVersion(q, input.projectId, input.roleId)) !== null)
          throw new FactoryError(
            'conflict',
            `${input.roleId} already has a harness in project ${input.projectId}`
          );
        const treeSha256 = treeDigest(input.files);
        const id = await insertCandidate(q, {
          projectId: input.projectId,
          roleId: input.roleId,
          roleVersion: input.roleVersion,
          harnessVersion: 1,
          parentHarnessVersion: null,
          experimentId: 'baseline',
          label: 'baseline',
          treeSha256,
          diffSha256: sha(''),
          files: input.files,
          evaluation: null,
          proposedBy: input.by,
          status: 'promoted',
        });
        await recordPromotion(q, {
          ...input,
          action: 'baseline',
          version: 1,
          candidateId: id,
          actor: input.by,
          reason: 'baseline',
        });
        return { id, harnessVersion: 1, treeSha256 };
      });
    },

    /** Store a candidate with its evaluation evidence; it is only `proposed`. */
    async recordCandidate(input: {
      projectId: string;
      roleId: string;
      roleVersion: number;
      parentHarnessVersion: number;
      experimentId: string;
      label: string;
      files: HarnessFiles;
      treeSha256: string;
      evaluation: HarnessEvaluationSummary;
      proposedBy: string;
    }) {
      await requireProject(input.projectId);
      if (treeDigest(input.files) !== input.treeSha256)
        throw new FactoryError(
          'validation_failed',
          'candidate files do not match their tree digest'
        );
      return db.withTransaction(async q => {
        const active = await activeVersion(q, input.projectId, input.roleId);
        if (active === null)
          throw new FactoryError('dependency_not_ready', `${input.roleId} has no baseline harness`);
        if (active !== input.parentHarnessVersion)
          throw new FactoryError(
            'version_conflict',
            `candidate derives from v${input.parentHarnessVersion}; v${active} is active`
          );
        const parent = await byVersion(q, input.projectId, input.roleId, active);
        const changes = diffTrees(parent.files, input.files);
        const locked = changes.filter(c => !c.category).map(c => c.path);
        if (locked.length > 0)
          throw deny('a harness candidate may not change locked paths', { paths: locked });
        if (changes.length === 0)
          throw new FactoryError('validation_failed', 'the candidate changes nothing');
        const max = (
          await q<{ v: number | null }>(
            'SELECT MAX(harness_version) AS v FROM owf_harness_candidates WHERE workspace_id = $1 AND project_id = $2 AND role_id = $3',
            [workspaceId, input.projectId, input.roleId]
          )
        ).rows[0]?.v;
        const harnessVersion = Number(max ?? 0) + 1;
        const diffSha256 = sha(
          changes.map(c => `${c.kind}\0${c.path}\0${sha(input.files[c.path] ?? '')}`).join('\n')
        );
        const id = await insertCandidate(q, {
          ...input,
          harnessVersion,
          diffSha256,
          status: 'proposed',
        });
        return { id, harnessVersion, diffSha256 };
      });
    },

    async get(projectId: string, id: string): Promise<HarnessVersion> {
      await requireProject(projectId);
      return candidate(q0, projectId, id);
    },

    /** Security review of the exact tree. A failing review rejects the candidate. */
    async securityReview(
      projectId: string,
      id: string,
      input: { reviewer: string; result: 'pass' | 'fail'; notes: string; treeSha256: string }
    ) {
      await requireProject(projectId);
      return db.withTransaction(async q => {
        const c = await candidate(q, projectId, id);
        if (!options.policy.securityReviewers.includes(input.reviewer))
          throw deny(`${input.reviewer} is not a harness security reviewer`);
        if (input.reviewer === c.proposedBy)
          throw deny('the proposer may not review their own harness candidate');
        if (c.status !== 'proposed')
          throw new FactoryError('invalid_transition', `candidate is ${c.status}`);
        if (input.treeSha256 !== c.treeSha256)
          throw new FactoryError('stale_approval', 'the review is for another tree');
        const review = JSON.stringify({
          reviewer: input.reviewer,
          result: input.result,
          notes: input.notes,
          at: now(),
        });
        await setStatus(q, id, input.result === 'pass' ? 'proposed' : 'rejected', {
          security_review: review,
        });
      });
    },

    /** Approval of the exact tree, after a passing security review and an adopt recommendation. */
    async approve(projectId: string, id: string, input: { approver: string; treeSha256: string }) {
      await requireProject(projectId);
      return db.withTransaction(async q => {
        const c = await candidate(q, projectId, id);
        if (!options.policy.approvers.includes(input.approver))
          throw deny(`${input.approver} may not approve harness promotions`);
        if (input.approver === c.proposedBy)
          throw deny('the proposer may not approve their own harness candidate');
        if (c.status !== 'proposed')
          throw new FactoryError('invalid_transition', `candidate is ${c.status}`);
        if (input.treeSha256 !== c.treeSha256)
          throw new FactoryError('stale_approval', 'the approval is for another tree');
        const e = c.evaluation;
        if (
          !e ||
          e.verdict !== 'better' ||
          e.recommendation !== 'adopt' ||
          e.recommended !== c.label
        )
          throw new FactoryError('gate_failed', 'the evaluation does not recommend this candidate');
        if (c.securityReview?.result !== 'pass')
          throw new FactoryError('gate_failed', 'no passing security review');
        await setStatus(q, id, 'approved', {
          approval: JSON.stringify({
            approver: input.approver,
            treeSha256: c.treeSha256,
            at: now(),
          }),
        });
      });
    },

    /** Make an approved candidate the active harness; its parent must still be active. */
    async promote(projectId: string, id: string, actor: string) {
      await requireProject(projectId);
      return db.withTransaction(async q => {
        const c = await candidate(q, projectId, id);
        if (
          c.status !== 'approved' ||
          c.approval?.treeSha256 !== c.treeSha256 ||
          c.securityReview?.result !== 'pass'
        )
          throw new FactoryError(
            'gate_failed',
            `candidate is ${c.status}; promotion needs approval and a passing security review`
          );
        const active = await activeVersion(q, projectId, c.roleId);
        if (active !== c.parentHarnessVersion)
          throw new FactoryError(
            'stale_approval',
            `candidate derives from v${c.parentHarnessVersion}; v${active} is active now`
          );
        await recordPromotion(q, {
          projectId,
          roleId: c.roleId,
          action: 'promote',
          version: c.harnessVersion,
          candidateId: c.id,
          actor,
          reason: `approved by ${c.approval.approver}`,
        });
        await setStatus(q, id, 'promoted');
        return { harnessVersion: c.harnessVersion };
      });
    },

    /** Re-activate the parent of the active harness. */
    async rollback(projectId: string, roleId: string, actor: string, reason: string) {
      await requireProject(projectId);
      return db.withTransaction(async q => {
        const active = await activeVersion(q, projectId, roleId);
        if (active === null)
          throw new FactoryError('not_found', `${roleId} has no harness in project ${projectId}`);
        const current = await byVersion(q, projectId, roleId, active);
        if (current.parentHarnessVersion === null)
          throw new FactoryError('invalid_transition', 'the baseline has nothing to roll back to');
        await recordPromotion(q, {
          projectId,
          roleId,
          action: 'rollback',
          version: current.parentHarnessVersion,
          candidateId: current.id,
          actor,
          reason,
        });
        await setStatus(q, current.id, 'rolled_back');
        return { harnessVersion: current.parentHarnessVersion };
      });
    },

    async active(projectId: string, roleId: string): Promise<HarnessVersion | null> {
      await requireProject(projectId);
      const v = await activeVersion(q0, projectId, roleId);
      return v === null ? null : byVersion(q0, projectId, roleId, v);
    },

    async history(projectId: string, roleId: string) {
      await requireProject(projectId);
      return (
        await db.query<{
          seq: number;
          action: string;
          harness_version: number;
          actor: string;
          reason: string;
        }>(
          `SELECT seq, action, harness_version, actor, reason FROM owf_harness_promotions
           WHERE workspace_id = $1 AND project_id = $2 AND role_id = $3 ORDER BY seq`,
          [workspaceId, projectId, roleId]
        )
      ).rows.map(r => ({
        seq: Number(r.seq),
        action: r.action,
        harnessVersion: Number(r.harness_version),
        actor: r.actor,
        reason: r.reason,
      }));
    },

    /**
     * Store lessons as proposals for the scoped knowledge provider. A lesson already stored
     * (same normalised text) is skipped; one that disagrees with an earlier lesson on the
     * same topic is stored as `conflict` and names it.
     */
    async proposeLessons(projectId: string, roleId: string, lessons: readonly LessonInput[]) {
      await requireProject(projectId);
      return db.withTransaction(async q => {
        const proposed: LessonProposal[] = [];
        let duplicates = 0;
        for (const l of lessons) {
          if (
            !l.topic.trim() ||
            !l.text.trim() ||
            !l.provenance.experimentId ||
            l.provenance.evidenceRefs.length === 0
          )
            throw new FactoryError(
              'validation_failed',
              'a lesson needs a topic, text, an experiment and evidence'
            );
          const contentSha = sha(`${normalise(l.topic)}\n${normalise(l.text)}`);
          const existing = (
            await q<{ id: string; lesson: string; content_sha256: string }>(
              'SELECT id, lesson, content_sha256 FROM owf_harness_lessons WHERE workspace_id = $1 AND project_id = $2 AND role_id = $3',
              [workspaceId, projectId, roleId]
            )
          ).rows;
          if (existing.some(e => e.content_sha256 === contentSha)) {
            duplicates += 1;
            continue;
          }
          const conflicts = existing
            .filter(
              e =>
                normalise((JSON.parse(e.lesson) as { topic: string }).topic) === normalise(l.topic)
            )
            .map(e => e.id);
          const id = newId();
          const status: LessonProposal['status'] = conflicts.length > 0 ? 'conflict' : 'proposed';
          await q(
            `INSERT INTO owf_harness_lessons (id, workspace_id, project_id, role_id, content_sha256, lesson, provenance, status, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              id,
              workspaceId,
              projectId,
              roleId,
              contentSha,
              JSON.stringify({ topic: l.topic, text: l.text }),
              JSON.stringify(l.provenance),
              status,
              now(),
            ]
          );
          proposed.push({
            id,
            topic: l.topic,
            text: l.text,
            status,
            provenance: l.provenance,
            ...(conflicts.length > 0 ? { conflictsWith: conflicts } : {}),
          });
        }
        return { proposed, duplicates };
      });
    },

    async lessons(projectId: string, roleId: string): Promise<LessonProposal[]> {
      await requireProject(projectId);
      return (
        await db.query<{
          id: string;
          lesson: string;
          provenance: string;
          status: LessonProposal['status'];
        }>(
          'SELECT id, lesson, provenance, status FROM owf_harness_lessons WHERE workspace_id = $1 AND project_id = $2 AND role_id = $3 ORDER BY created_at, id',
          [workspaceId, projectId, roleId]
        )
      ).rows.map(r => ({
        id: r.id,
        ...(JSON.parse(r.lesson) as { topic: string; text: string }),
        status: r.status,
        provenance: JSON.parse(r.provenance),
      }));
    },
  };
}
