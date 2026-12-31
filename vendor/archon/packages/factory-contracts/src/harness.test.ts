import { describe, expect, test } from 'bun:test';
import {
  checkHarnessResult,
  type HarnessManifest,
  type HarnessResult,
  harnessManifestSchema,
  harnessResultSchema,
} from './harness';
import { newId } from './ids';

const m: HarnessManifest = harnessManifestSchema.parse({
  protocolVersion: 1,
  experimentId: newId(),
  workspaceId: newId(),
  projectId: newId(),
  role: { id: 'writer', version: 2 },
  snapshot: { ref: 'snapshot://1', sha256: 'a'.repeat(64) },
  baselineRunIds: [newId()],
  editCategories: ['system_prompt'],
  caps: { k: 1, maxCostUsd: 2, timeoutMs: 1000 },
  evaluationSuiteRefs: ['suite://w'],
  modelSlotRef: 'slot://x',
  issuedAt: '2027-01-01T00:00:00.000Z',
});

const r: HarnessResult = harnessResultSchema.parse({
  protocolVersion: 1,
  experimentId: m.experimentId,
  status: 'completed',
  candidates: [
    {
      label: 'c1',
      parent: { id: 'writer', version: 2 },
      editCategories: ['system_prompt'],
      diffSha256: 'b'.repeat(64),
      treeSha256: 'c'.repeat(64),
      artifactRef: 'artifact://c1',
    },
  ],
  probes: [{ candidate: 'c1', runRef: 'run://1', delivered: true, metrics: {} }],
  metrics: { costUsd: 2, rollouts: 4 },
  reflection: '',
  recommendation: 'adopt',
  recommended: 'c1',
  errors: [],
});

const codes = (x: HarnessResult) => checkHarnessResult(m, x).map(p => p.code);

describe('harness protocol contract', () => {
  test('manifest refuses unversioned, unscoped or policy categories', () => {
    expect(harnessManifestSchema.safeParse({ ...m, protocolVersion: 2 }).success).toBe(false);
    for (const cat of [
      'permissions',
      'gates',
      'approvals',
      'guardrails',
      'trusted_commands',
      'quotas',
    ])
      expect(harnessManifestSchema.safeParse({ ...m, editCategories: [cat] }).success).toBe(false);
    expect(
      harnessManifestSchema.safeParse({ ...m, editCategories: ['skills', 'skills'] }).success
    ).toBe(false);
    expect(harnessManifestSchema.safeParse({ ...m, apiKey: 'sk-x' }).success).toBe(false);
    expect(harnessManifestSchema.safeParse({ ...m, caps: { ...m.caps, k: 9 } }).success).toBe(
      false
    );
    const { projectId: _p, ...unscoped } = m;
    expect(harnessManifestSchema.safeParse(unscoped).success).toBe(false);
  });

  test('a result must answer this manifest, at the caps, naming real candidates', () => {
    expect(codes(r)).toEqual([]);
    expect(
      codes({ ...r, candidates: [{ ...r.candidates[0]!, parent: { id: 'writer', version: 1 } }] })
    ).toEqual(['wrong_parent']);
    expect(
      codes({ ...r, candidates: [{ ...r.candidates[0]!, editCategories: ['skills'] }] })
    ).toEqual(['category_not_permitted']);
    expect(codes({ ...r, metrics: { costUsd: 2.01, rollouts: 4 } })).toEqual(['over_budget']);
    expect(codes({ ...r, metrics: { costUsd: 0, rollouts: 5 } })).toEqual(['over_budget']);
    expect(codes({ ...r, probes: [{ ...r.probes[0]!, candidate: 'c9' }] })).toEqual([
      'unknown_candidate',
    ]);
    expect(codes({ ...r, recommendation: 'none' })).toEqual(['recommendation_invalid']);
    expect(codes({ ...r, recommendation: 'reject', recommended: undefined })).toEqual([]);
    expect(codes({ ...r, status: 'failed' })).toEqual(['recommendation_invalid']);
    expect(codes({ ...r, experimentId: newId() })).toEqual(['experiment_mismatch']);
  });
});
