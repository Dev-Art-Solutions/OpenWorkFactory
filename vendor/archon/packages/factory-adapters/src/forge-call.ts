import { FactoryError } from '@archon/factory-contracts';
import {
  type ForgeRequest,
  type ForgeResponse,
  forgeResponseSchema,
  temporaryErrorKinds,
} from '@archon/forge';
import type { ForgeGrant } from './forge-access';

/** How the factory talks to a forge: one request, with the credential it was granted. */
export interface ForgeClient {
  dispatch(request: ForgeRequest, grant: ForgeGrant): Promise<unknown>;
}

export type ForgeResult = Extract<ForgeResponse, { ok: true }>['result'];

/**
 * One forge call, its answer checked against the upstream response contract. Null when
 * the outcome is unknown: the call threw, the answer is malformed or for another operation
 * id, the forge says `outcome_unknown`, or it timed out, died or failed for now. A forge
 * refusal is thrown: `conflict` as such, anything else `source_unavailable`. Each caller
 * takes only the answer of its own operation; any other is a lost answer.
 */
export async function forgeCall(
  forge: ForgeClient,
  request: ForgeRequest,
  grant: ForgeGrant
): Promise<ForgeResult | null> {
  let raw: unknown;
  try {
    raw = await forge.dispatch(request, grant);
  } catch {
    return null;
  }
  const parsed = forgeResponseSchema.safeParse(raw);
  if (!parsed.success || parsed.data.operationId !== request.operationId) return null;
  const response = parsed.data;
  if (response.ok) return response.result;
  const { error, mutation } = response;
  if (
    mutation?.outcome === 'outcome_unknown' ||
    error.kind === 'timeout' ||
    error.kind === 'process_failed' ||
    error.kind === 'invalid_response' ||
    (temporaryErrorKinds as readonly string[]).includes(error.kind)
  )
    return null;
  throw new FactoryError(
    error.kind === 'conflict' ? 'conflict' : 'source_unavailable',
    `the forge refused ${request.op}: ${error.message}`,
    false,
    { op: request.op, kind: error.kind }
  );
}

/** The error for an answer that was lost: the caller may repeat the call. */
export const lostForgeAnswer = (op: string) =>
  new FactoryError('retryable', `the forge did not say whether ${op} was applied`, true, { op });
