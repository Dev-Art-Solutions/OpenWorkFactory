import { createHash } from 'node:crypto';
import {
  type Artifact,
  FactoryError,
  type FinalEvidencePolicy,
  GATE_ROW_STATUS,
  type GateVerdict,
  canonicalJson,
  engineeringEvidenceSchema,
  finalEvidencePolicySchema,
} from '@archon/factory-contracts';
import type { ArtifactRepository, FactoryDb } from '@archon/factory-store';

/**
 * The final evidence gate (roles §6.2 step 7, gates §8). Before a change leaves the factory,
 * every check its approved policy requires must have a trusted result about the exact head,
 * and every artifact that result points at must still be what was recorded.
 *
 * For each required gate row id, the latest row about the head is taken, and it is rejected as:
 * - **missing:** no row at all for the run;
 * - **stale:** rows only about other commits (a later commit voided them);
 * - **untrusted_executor:** written by an executor the policy does not trust;
 * - **failed / not_passed / skip_not_allowed:** anything but PASS, or a skip the policy
 *   does not allow;
 * - **no_evidence:** no artifact, or none that binds the result to the head;
 * - **artifact_missing / artifact_tampered:** an artifact that is gone, belongs to another
 *   run, or whose bytes no longer match their digest;
 * - **evidence_mismatch:** a record that says another commit, gate, status or executor than
 *   its row, or a log whose digest is not the one its evidence recorded.
 *
 * Missing, stale or unfinished checks make the result BLOCKED: they can still be run. Anything
 * failed, untrusted or inconsistent makes it FAIL. PASS comes with a manifest of the head:
 * every required check, its artifacts and their digests, the known gaps and the privacy flags,
 * saved as a `final-manifest` artifact of the run.
 */

export type FinalEvidenceProblem =
  | { kind: 'missing'; gateId: string }
  | { kind: 'stale'; gateId: string; commits: string[] }
  | { kind: 'untrusted_executor'; gateId: string; executor: string }
  | { kind: 'failed'; gateId: string }
  | { kind: 'not_passed'; gateId: string; status: string }
  | { kind: 'skip_not_allowed'; gateId: string }
  | { kind: 'no_evidence'; gateId: string }
  | { kind: 'artifact_missing'; gateId: string; artifactId: string }
  | { kind: 'artifact_tampered'; gateId: string; artifactId: string }
  | { kind: 'evidence_mismatch'; gateId: string; artifactId: string; reason: string };

const BLOCKING_ONLY = new Set<FinalEvidenceProblem['kind']>(['missing', 'stale', 'not_passed']);

export interface ManifestArtifact {
  id: string;
  type: string;
  name: string;
  sha256: string;
  size: number;
  sensitivity: Artifact['sensitivity'];
}

export interface ManifestGate {
  gateId: string;
  status: string;
  executor: string;
  commandRef: string;
  policyVersion: string;
  timestamp: string;
  artifacts: ManifestArtifact[];
}

export interface FinalManifest {
  schemaVersion: 1;
  kind: 'final-evidence';
  taskId: string;
  runId: string;
  headSha: string;
  policy: string;
  gates: ManifestGate[];
  knownGaps: string[];
  privacy: { highestSensitivity: Artifact['sensitivity']; restrictedArtifacts: string[] };
}

export interface FinalEvidenceResult {
  status: GateVerdict;
  headSha: string;
  problems: FinalEvidenceProblem[];
  /** Present on PASS only. */
  manifest?: FinalManifest;
  manifestHash?: string;
  manifestArtifactId?: string;
}

interface GateRow {
  id: string;
  gate_id: string;
  status: string;
  trusted_executor: string;
  command_ref: string;
  evidence_refs: string;
  target_commit: string | null;
  policy_version: string;
  timestamp: string;
}

/** Artifact types that carry the commit their result is about. */
const BINDING_TYPES = new Set(['gate-evidence', 'gate-record', 'design-review']);
const SENSITIVITY = ['public', 'internal', 'confidential', 'restricted'] as const;

export function finalEvidencePolicyHash(policy: FinalEvidencePolicy): string {
  return createHash('sha256').update(canonicalJson(policy)).digest('hex');
}

function parseJson(bytes: Uint8Array): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return value !== null && typeof value === 'object'
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function finalEvidenceGate(
  db: FactoryDb,
  workspaceId: string,
  options: { artifacts: ArtifactRepository; createdBy?: string }
) {
  /** Why a binding artifact does not hold up its row, or null when it does. */
  function bindingProblem(
    artifact: Artifact,
    body: Record<string, unknown> | undefined,
    row: GateRow,
    headSha: string,
    loaded: Map<string, Artifact>
  ): string | null {
    if (!body) return 'not readable JSON';
    if (body.commit !== headSha) return `it is about ${String(body.commit)}`;
    if (artifact.type === 'gate-evidence') {
      const parsed = engineeringEvidenceSchema.safeParse(body);
      if (!parsed.success) return 'not an evidence record';
      const e = parsed.data;
      if (!row.gate_id.startsWith(`${e.gate}:`)) return `it is evidence for ${e.gate}`;
      if (GATE_ROW_STATUS[e.status] !== row.status) return `it says ${e.status}`;
      if (`${e.executor}@${e.executorVersion}` !== row.trusted_executor)
        return `it was run by ${e.executor}@${e.executorVersion}`;
      const log = e.artifactRef?.startsWith('artifact:') ? e.artifactRef.slice(9) : undefined;
      if (log !== undefined) {
        const logArtifact = loaded.get(log);
        if (!logArtifact) return 'its log is not part of the result';
        if (logArtifact.sha256 !== e.outputHash) return 'its log is not the output it recorded';
      }
    }
    if (artifact.type === 'gate-record') {
      if (body.gateId !== row.gate_id) return `it is a record of ${String(body.gateId)}`;
      if (body.status === undefined || GATE_ROW_STATUS[body.status as GateVerdict] !== row.status)
        return `it says ${String(body.status)}`;
      if (body.executor !== row.trusted_executor)
        return `it was recorded by ${String(body.executor)}`;
    }
    return null;
  }

  return {
    /**
     * What publishing (a ready PR, a delivery) must show first: the run's latest final
     * manifest, intact, about this exact head, with no gate result recorded after it. Throws
     * `gate_failed` otherwise, so nothing is marked ready on missing, stale or failed evidence.
     */
    async require(input: {
      projectId: string;
      taskId: string;
      runId: string;
      headSha: string;
    }): Promise<{ manifest: FinalManifest; manifestArtifactId: string; manifestHash: string }> {
      const manifests = (await options.artifacts.listByRun(input.runId)).filter(
        a =>
          a.type === 'final-manifest' &&
          a.taskId === input.taskId &&
          a.projectId === input.projectId
      );
      const latest = manifests[manifests.length - 1];
      if (!latest)
        throw new FactoryError('gate_failed', 'there is no passing final evidence for this run');
      let manifest: FinalManifest;
      try {
        manifest = JSON.parse(new TextDecoder().decode(await options.artifacts.read(latest.id)));
      } catch (error) {
        throw new FactoryError(
          'gate_failed',
          'the final evidence does not match its digest',
          false,
          {
            artifactId: latest.id,
            cause: error instanceof FactoryError ? error.code : String(error),
          }
        );
      }
      if (manifest.kind !== 'final-evidence' || manifest.runId !== input.runId)
        throw new FactoryError('gate_failed', "the final evidence is not this run's");
      if (manifest.headSha !== input.headSha)
        throw new FactoryError(
          'gate_failed',
          `the final evidence is about ${manifest.headSha}`,
          false,
          {
            evidence: manifest.headSha,
            head: input.headSha,
          }
        );
      const later = await db.query<{ gate_id: string }>(
        `SELECT gate_id FROM owf_gate_results
          WHERE workspace_id = $1 AND project_id = $2 AND run_id = $3 AND timestamp > $4`,
        [workspaceId, input.projectId, input.runId, latest.createdAt]
      );
      if (later.rows.length > 0)
        throw new FactoryError(
          'gate_failed',
          'gate results were recorded after the final evidence',
          false,
          {
            gates: [...new Set(later.rows.map(r => r.gate_id))].sort(),
          }
        );
      return { manifest, manifestArtifactId: latest.id, manifestHash: latest.sha256 };
    },

    async evaluate(input: {
      projectId: string;
      taskId: string;
      runId: string;
      /** The exact head the change would leave the factory at. */
      headSha: string;
      policy: unknown;
      /** sha256 of the approved policy (`finalEvidencePolicyHash`). */
      approvedPolicyHash: string;
      /** What is known not to be covered, carried into the manifest as is. */
      knownGaps?: string[];
    }): Promise<FinalEvidenceResult> {
      const policy = finalEvidencePolicySchema.parse(input.policy);
      if (finalEvidencePolicyHash(policy) !== input.approvedPolicyHash)
        throw new FactoryError(
          'policy_denied',
          'the final evidence policy is not the approved one'
        );
      if (!/^[0-9a-f]{40}$/.test(input.headSha))
        throw new FactoryError('validation_failed', 'the head must be a full commit SHA');
      const run = await db.query<{ id: string }>(
        `SELECT id FROM owf_task_runs
          WHERE workspace_id = $1 AND project_id = $2 AND task_id = $3 AND id = $4`,
        [workspaceId, input.projectId, input.taskId, input.runId]
      );
      if (run.rows.length === 0)
        throw new FactoryError(
          'not_found',
          `run ${input.runId} is not a run of task ${input.taskId}`
        );

      const { rows } = await db.query<GateRow>(
        `SELECT id, gate_id, status, trusted_executor, command_ref, evidence_refs, target_commit,
                policy_version, timestamp
           FROM owf_gate_results
          WHERE workspace_id = $1 AND project_id = $2 AND run_id = $3
          ORDER BY timestamp, id`,
        [workspaceId, input.projectId, input.runId]
      );

      const problems: FinalEvidenceProblem[] = [];
      const gates: ManifestGate[] = [];
      for (const required of policy.required) {
        const { gateId } = required;
        const all = rows.filter(r => r.gate_id === gateId);
        if (all.length === 0) {
          problems.push({ kind: 'missing', gateId });
          continue;
        }
        const atHead = all.filter(r => r.target_commit === input.headSha);
        if (atHead.length === 0) {
          const commits = [...new Set(all.map(r => r.target_commit ?? 'none'))];
          problems.push({ kind: 'stale', gateId, commits });
          continue;
        }
        const row = atHead[atHead.length - 1];
        const before = problems.length;
        if (!policy.trustedExecutors.includes(row.trusted_executor))
          problems.push({ kind: 'untrusted_executor', gateId, executor: row.trusted_executor });
        if (row.status === 'failed') problems.push({ kind: 'failed', gateId });
        else if (row.status === 'skipped' && !required.allowSkip)
          problems.push({ kind: 'skip_not_allowed', gateId });
        else if (row.status !== 'passed' && row.status !== 'skipped')
          problems.push({ kind: 'not_passed', gateId, status: row.status });

        let refs: unknown;
        try {
          refs = JSON.parse(row.evidence_refs);
        } catch {
          refs = undefined;
        }
        const ids = Array.isArray(refs)
          ? refs.filter((r): r is string => typeof r === 'string')
          : [];
        if (ids.length === 0) {
          problems.push({ kind: 'no_evidence', gateId });
          continue;
        }
        const loaded = new Map<string, Artifact>();
        const bodies = new Map<string, Uint8Array>();
        for (const artifactId of ids) {
          const artifact = await options.artifacts.get(artifactId);
          if (
            !artifact ||
            artifact.runId !== input.runId ||
            artifact.taskId !== input.taskId ||
            artifact.projectId !== input.projectId
          ) {
            problems.push({ kind: 'artifact_missing', gateId, artifactId });
            continue;
          }
          try {
            bodies.set(artifactId, await options.artifacts.read(artifactId));
            loaded.set(artifactId, artifact);
          } catch (error) {
            const code = error instanceof FactoryError ? error.code : undefined;
            if (code === 'validation_failed')
              problems.push({ kind: 'artifact_tampered', gateId, artifactId });
            else if (code === 'not_found')
              problems.push({ kind: 'artifact_missing', gateId, artifactId });
            else throw error;
          }
        }
        let bound = false;
        for (const [artifactId, artifact] of loaded) {
          if (!BINDING_TYPES.has(artifact.type)) continue;
          const reason = bindingProblem(
            artifact,
            parseJson(bodies.get(artifactId) ?? new Uint8Array()),
            row,
            input.headSha,
            loaded
          );
          if (reason === null) bound = true;
          else problems.push({ kind: 'evidence_mismatch', gateId, artifactId, reason });
        }
        if (!bound && problems.length === before) problems.push({ kind: 'no_evidence', gateId });
        gates.push({
          gateId,
          status: row.status,
          executor: row.trusted_executor,
          commandRef: row.command_ref,
          policyVersion: row.policy_version,
          timestamp: row.timestamp,
          artifacts: [...loaded.values()].map(a => ({
            id: a.id,
            type: a.type,
            name: a.name,
            sha256: a.sha256,
            size: a.size,
            sensitivity: a.sensitivity,
          })),
        });
      }

      const status: GateVerdict =
        problems.length === 0
          ? 'PASS'
          : problems.every(p => BLOCKING_ONLY.has(p.kind))
            ? 'BLOCKED'
            : 'FAIL';
      if (status !== 'PASS') return { status, headSha: input.headSha, problems };

      const all = gates.flatMap(g => g.artifacts);
      const highest = all.reduce(
        (top, a) =>
          SENSITIVITY.indexOf(a.sensitivity) > SENSITIVITY.indexOf(top) ? a.sensitivity : top,
        'public' as Artifact['sensitivity']
      );
      const manifest: FinalManifest = {
        schemaVersion: 1,
        kind: 'final-evidence',
        taskId: input.taskId,
        runId: input.runId,
        headSha: input.headSha,
        policy: `${policy.id}@${policy.version}`,
        gates,
        knownGaps: [...(input.knownGaps ?? [])],
        privacy: {
          highestSensitivity: highest,
          restrictedArtifacts: [
            ...new Set(
              all
                .filter(a => a.sensitivity === 'confidential' || a.sensitivity === 'restricted')
                .map(a => a.id)
            ),
          ].sort(),
        },
      };
      const bytes = new TextEncoder().encode(canonicalJson(manifest));
      const manifestHash = createHash('sha256').update(bytes).digest('hex');
      const saved = await options.artifacts.save({
        projectId: input.projectId,
        taskId: input.taskId,
        runId: input.runId,
        type: 'final-manifest',
        name: 'final-manifest.json',
        mime: 'application/json',
        sensitivity: highest === 'public' ? 'internal' : highest,
        createdBy: options.createdBy ?? 'owf-final-evidence',
        retentionPolicy: '90d',
        bytes,
      });
      return {
        status,
        headSha: input.headSha,
        problems,
        manifest,
        manifestHash,
        manifestArtifactId: saved.id,
      };
    },
  };
}
