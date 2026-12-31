import {
  type EngineeringGate,
  FactoryError,
  GATE_ROW_STATUS,
  type GateVerdict,
  canonicalJson,
  engineeringGateSchema,
  gateVerdictSchema,
  newId,
} from '@archon/factory-contracts';
import type { ArtifactRepository, FactoryDb } from '@archon/factory-store';

/**
 * Keep a gate result the factory computed itself, such as an independent review (G3) or the
 * documentation check (G6), as trusted evidence: a `gate-record` artifact of the run that binds
 * the result to its commit, and a row in `owf_gate_results` that points at it. Gates run by a
 * build policy (G2, G4) and the visual review (G5) write their own rows.
 */

export interface GateRecordInput {
  projectId: string;
  taskId: string;
  runId: string;
  gate: EngineeringGate;
  /** The row's name within the gate: the row id is `<gate>:<check>`. */
  check: string;
  status: GateVerdict;
  /** The exact commit the result is about. */
  commit: string;
  policyVersion: string;
  commandRef: string;
  /** The result as the check returned it, kept in the record. */
  result: unknown;
  /** Further artifacts of the same run the result rests on. */
  evidenceArtifactIds?: string[];
}

/** The body of a `gate-record` artifact. */
export interface GateRecord {
  schemaVersion: 1;
  kind: 'gate-record';
  gateId: string;
  status: GateVerdict;
  commit: string;
  executor: string;
  policyVersion: string;
  commandRef: string;
  recordedAt: string;
  result: unknown;
}

export function gateRecorder(
  db: FactoryDb,
  workspaceId: string,
  options: {
    artifacts: ArtifactRepository;
    executor: { name: string; version: string };
    clock?: () => Date;
  }
) {
  const clock = options.clock ?? (() => new Date());
  const executor = `${options.executor.name}@${options.executor.version}`;
  return {
    async record(input: GateRecordInput): Promise<{ rowId: string; recordArtifactId: string }> {
      const gate = engineeringGateSchema.parse(input.gate);
      const status = gateVerdictSchema.parse(input.status);
      if (!/^[0-9a-f]{40}$/.test(input.commit))
        throw new FactoryError('validation_failed', 'a gate result names a full commit SHA');
      if (!/^[A-Za-z0-9._-]{1,100}$/.test(input.check))
        throw new FactoryError(
          'validation_failed',
          `bad check name ${JSON.stringify(input.check)}`
        );
      for (const id of input.evidenceArtifactIds ?? []) {
        const artifact = await options.artifacts.get(id);
        if (!artifact || artifact.runId !== input.runId)
          throw new FactoryError(
            'not_found',
            `artifact ${id} is not an artifact of run ${input.runId}`
          );
      }
      const recordedAt = clock().toISOString();
      const gateId = `${gate}:${input.check}`;
      const body: GateRecord = {
        schemaVersion: 1,
        kind: 'gate-record',
        gateId,
        status,
        commit: input.commit,
        executor,
        policyVersion: input.policyVersion,
        commandRef: input.commandRef,
        recordedAt,
        result: input.result,
      };
      const record = await options.artifacts.save({
        projectId: input.projectId,
        taskId: input.taskId,
        runId: input.runId,
        type: 'gate-record',
        name: `${gateId.replace(':', '-')}.record.json`,
        mime: 'application/json',
        sensitivity: 'internal',
        createdBy: options.executor.name,
        retentionPolicy: '90d',
        bytes: new TextEncoder().encode(canonicalJson(body)),
      });
      const rowId = newId();
      await db.query(
        `INSERT INTO owf_gate_results (id, workspace_id, project_id, run_id, gate_id, status,
          trusted_executor, command_ref, evidence_refs, target_commit, policy_version, timestamp)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          rowId,
          workspaceId,
          input.projectId,
          input.runId,
          gateId,
          GATE_ROW_STATUS[status],
          executor,
          input.commandRef,
          JSON.stringify([record.id, ...(input.evidenceArtifactIds ?? [])]),
          input.commit,
          input.policyVersion,
          recordedAt,
        ]
      );
      return { rowId, recordArtifactId: record.id };
    },
  };
}
