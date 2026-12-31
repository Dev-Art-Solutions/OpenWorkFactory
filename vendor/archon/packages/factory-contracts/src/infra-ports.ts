import { z } from 'zod';
import type { InferenceRequest } from './agent';
import type { Deployment, PullRequestRef } from './evidence';
import { FactoryError } from './error';
import type { ArtifactAttachment } from './ports';
import type { StepUsage } from './run';

/**
 * Delivery, notification, deployment, forge and inference ports, the adapter
 * configuration every adapter instance is built from, and secret references.
 *
 * A configuration never holds a secret value. It names the secret (`env:NAME`
 * or `secret://<store>/<path>`), and the registry resolves it when it builds the
 * adapter. Plain config values that look like credentials are refused, so a
 * pasted token cannot end up stored as configuration.
 */

export const ADAPTER_KINDS = [
  'task_source',
  'knowledge',
  'delivery',
  'notification',
  'deployment',
  'forge',
  'inference',
] as const;
export type AdapterKind = (typeof ADAPTER_KINDS)[number];

/** `env:NAME` or `secret://store/path`; never the secret itself. */
export const secretRefSchema = z
  .string()
  .regex(
    /^(env:[A-Z_][A-Z0-9_]{0,127}|secret:\/\/[a-z0-9][a-z0-9-]{0,62}\/[A-Za-z0-9._/-]{1,256})$/,
    'must be env:NAME or secret://store/path'
  );
export type SecretRef = z.infer<typeof secretRefSchema>;

/**
 * Shapes of well-known credentials. Used to refuse a config value that is a
 * secret pasted in the wrong place; not a secret scanner.
 */
const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /^gh[pousr]_[A-Za-z0-9]{20,}$/,
  /^github_pat_[A-Za-z0-9_]{20,}$/,
  /^sk-[A-Za-z0-9_-]{16,}$/,
  /^xox[abprs]-[A-Za-z0-9-]{10,}$/,
  /^AKIA[0-9A-Z]{16}$/,
  /^AIza[0-9A-Za-z_-]{30,}$/,
  /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

/** True when `value` has the shape of a known credential. */
export function looksLikeCredential(value: string): boolean {
  return CREDENTIAL_PATTERNS.some(p => p.test(value.trim()));
}

const SECRET_KEY_NAMES = /(^|_)(token|secret|password|passwd|api_?key|private_?key|credential)s?$/i;

function walkConfig(value: unknown, path: string[], found: string[]): void {
  if (typeof value === 'string') {
    if (looksLikeCredential(value)) found.push(path.join('.') || '<root>');
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => walkConfig(v, [...path, String(i)], found));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_NAMES.test(k) && typeof v === 'string' && v.length > 0)
        found.push([...path, k].join('.'));
      else walkConfig(v, [...path, k], found);
    }
  }
}

export const adapterConfigSchema = z
  .strictObject({
    /** Instance id, unique in a workspace's configuration, e.g. `local-tasks`. */
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    kind: z.enum(ADAPTER_KINDS),
    /** Registered adapter type, e.g. `local`, `github`. */
    type: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    enabled: z.boolean().default(true),
    config: z.record(z.string(), z.unknown()).default({}),
    secrets: z
      .record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,62}$/), secretRefSchema)
      .default({}),
  })
  .superRefine((value, ctx) => {
    const found: string[] = [];
    walkConfig(value.config, [], found);
    for (const path of found) {
      ctx.addIssue({
        code: 'custom',
        path: ['config', ...path.split('.')],
        message: 'looks like a secret value; reference it under `secrets` instead',
      });
    }
  });
export type AdapterConfig = z.infer<typeof adapterConfigSchema>;
export type AdapterConfigInput = z.input<typeof adapterConfigSchema>;

// --- Delivery -----------------------------------------------------------------

export interface DeliveryInput {
  taskId: string;
  /** Where the delivery goes, adapter-specific: a folder, a branch, a channel. */
  target: string;
  artifacts: ArtifactAttachment[];
  /** Digest of the exact content approved for delivery (manifest or patch). */
  digest: string;
}
export interface DeliveryReceipt {
  deliveryId: string;
  location: string;
  digest: string;
}
export interface DeliveryPort {
  readonly type: string;
  deliver(input: DeliveryInput, idem: string): Promise<DeliveryReceipt>;
  status(deliveryId: string): Promise<'pending' | 'delivered' | 'failed'>;
}

// --- Notification -------------------------------------------------------------

export interface NotificationInput {
  recipient: string;
  subject: string;
  body: string;
  links: { label: string; url: string }[];
}
export interface NotificationPort {
  readonly type: string;
  notify(input: NotificationInput, idem: string): Promise<{ notificationId: string }>;
}

// --- Deployment ---------------------------------------------------------------

export interface DeploymentInput {
  taskId: string;
  environment: string;
  targetCommit: string;
  artifactDigest: string;
}
export interface PreflightResult {
  ok: boolean;
  checks: { name: string; ok: boolean; detail?: string }[];
}
export interface DeploymentProvider {
  readonly type: string;
  preflight(input: DeploymentInput): Promise<PreflightResult>;
  deploy(input: DeploymentInput, idem: string): Promise<{ operationId: string }>;
  getStatus(operationId: string): Promise<Deployment['status']>;
  rollback(
    input: DeploymentInput & { rollbackRef: string },
    idem: string
  ): Promise<{ operationId: string }>;
}

// --- Forge --------------------------------------------------------------------

export interface OpenPullRequestInput {
  taskId: string;
  repo: string;
  head: string;
  base: string;
  title: string;
  body: string;
}
export interface ForgePort {
  readonly type: string;
  openPullRequest(input: OpenPullRequestInput, idem: string): Promise<PullRequestRef>;
  getPullRequest(repo: string, number: number): Promise<PullRequestRef>;
}

// --- Inference ----------------------------------------------------------------

export interface InferenceMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}
export interface InferenceResult {
  text: string;
  usage: StepUsage;
  provider: string;
  model: string;
}
export interface InferencePort {
  readonly type: string;
  /** Refuses (`policy_denied`) a request whose privacy level this provider cannot honour. */
  complete(request: InferenceRequest, messages: InferenceMessage[]): Promise<InferenceResult>;
}

/** The interface each adapter kind must implement. */
export interface AdapterKindMap {
  task_source: import('./ports').TaskSourceAdapter;
  knowledge: import('./ports').KnowledgeProvider;
  delivery: DeliveryPort;
  notification: NotificationPort;
  deployment: DeploymentProvider;
  forge: ForgePort;
  inference: InferencePort;
}

export function invalidAdapterConfig(id: string, issues: string[]): FactoryError {
  return new FactoryError('validation_failed', `adapter ${id}: ${issues.join('; ')}`, false, {
    id,
    issues,
  });
}
