import type {
  FactoryErrorCode,
  KnowledgeCapabilities,
  KnowledgeProvider,
  TaskSourceAdapter,
  TaskSourceCapabilities,
} from '@archon/factory-contracts';

/**
 * How OWF's task-source and knowledge ports map onto Atelier's MCP tools (P05-01).
 *
 * Every tool named here exists in `test/fixtures/atelier-mcp-contract.json`, which
 * records the Atelier commit it was read from. Nothing here was verified against a
 * live server: `ATELIER_LIVE_VERIFICATION` stays `pending` until P05-06.
 */

export const ATELIER_SOURCE = 'atelier';
export const ATELIER_LIVE_VERIFICATION = 'pending' as const;

/** The OAuth scopes OWF asks for. Everything else is refused at configuration time. */
export const ATELIER_ALLOWED_SCOPES = ['mcp:read', 'mcp:write'] as const;
/** Scopes OWF never requests: admin, secrets, spend, connections and platform reach. */
export const ATELIER_FORBIDDEN_SCOPES = [
  'mcp:admin',
  'mcp:secrets',
  'mcp:spend',
  'mcp:connections',
  'mcp:platform',
] as const;
/** Tool risks OWF may call. `destructive`, `secret` and `spend` are never called. */
export const ATELIER_ALLOWED_RISKS = ['read', 'write'] as const;

/**
 * - `supported`: one tool call does what the port method promises.
 * - `partial`: the tool does it with a documented gap (filtering, field loss, limits).
 * - `emulated`: no native feature; OWF builds it from other tools, decided in the card named.
 * - `unsupported`: no tool can do it; the capability flag is off.
 */
export type AtelierSupport = 'supported' | 'partial' | 'emulated' | 'unsupported';

export interface AtelierOperation {
  support: AtelierSupport;
  /** Atelier MCP tools the operation calls, in call order. Empty when unsupported. */
  tools: readonly string[];
  notes: string;
  /** The card that implements or decides it. */
  card: string;
}

type TaskSourceMethod = Exclude<keyof TaskSourceAdapter, 'source' | 'capabilities'>;
type KnowledgeMethod = Exclude<keyof KnowledgeProvider, 'source' | 'capabilities'>;

export const ATELIER_TASK_SOURCE_MAP = {
  listProjects: {
    support: 'supported',
    tools: ['atelier_projects_list'],
    notes:
      'limit ≤ 100 with an opaque cursor; newest first by id; no updated-since filter, so a sync pages to the last known id.',
    card: 'P05-03a',
  },
  listTasks: {
    support: 'partial',
    tools: ['atelier_tasks_list', 'atelier_tasks_get'],
    notes:
      'tasks_list pages the whole organization (no projectId filter) and its projection omits blockedByTaskIds, tags and milestone; the adapter filters by project and reads each task in full with tasks_get. tasks_workload_get filters by project but has no cursor.',
    card: 'P05-03a',
  },
  getTask: {
    support: 'supported',
    tools: ['atelier_tasks_get'],
    notes: 'Full document. SourceRef.version is the task updatedAt timestamp.',
    card: 'P05-03a',
  },
  claimTask: {
    support: 'unsupported',
    tools: [],
    notes:
      'Atelier tasks have no claim or lease field, and comments carry no compare-and-set, so a claim marker would not be atomic: two claimants could both post one. atomicClaim is off and OWF claims locally (architecture §4.3).',
    card: 'P05-03b',
  },
  updateTask: {
    support: 'partial',
    tools: ['atelier_tasks_update'],
    notes:
      'expectedUpdatedAt is a real compare-and-set (409 CONFLICT on mismatch); a patch the task already holds is taken as done. status goes through the binding statusMap to a project column; priority maps p0→urgent, p1→high, p2→medium, p3→low; risk and acceptanceCriteria have no Atelier field. Atelier truncates titles over 300 and descriptions over 20 000 characters silently, so OWF refuses them.',
    card: 'P05-03b',
  },
  createChildTask: {
    support: 'unsupported',
    tools: [],
    notes:
      'tasks_create has no parent or epic link; blockedByTaskIds expresses order, not containment. The epics capability is off.',
    card: 'P05-03b',
  },
  requestDecision: {
    support: 'emulated',
    tools: ['atelier_comments_create'],
    notes:
      'A question is a task comment that people can read, ending in a marker; mentions notify the binding people. Atelier has no question or approval object. The Atelier idempotency key is derived per (key, task), so one inbox group asked on several tasks is one comment each.',
    card: 'P05-05a',
  },
  listDecisions: {
    support: 'emulated',
    tools: ['atelier_comments_list'],
    notes:
      'An answer is a later comment starting with "/owf " by a configured answerer (Atelier authenticates the author; OWF decides whose answer counts), never by OWF itself. comments_list returns at most 500 comments oldest first with no cursor, so past 500 comments the newest are unreachable.',
    card: 'P05-05a',
  },
  attachArtifact: {
    support: 'emulated',
    tools: ['atelier_comments_create'],
    notes:
      "A task comment naming the artifact, its size and sha256, and the OWF console link when configured. atelier_attachments_link only links files already in Atelier's File Manager (/uploads/ paths), uploading needs an admin-scoped tool and downloading is secret-risk, so none of them is used and the bytes stay in OWF.",
    card: 'P05-05b',
  },
  releaseClaim: {
    support: 'unsupported',
    tools: [],
    notes: 'No claim is taken in Atelier, so none is released there; OWF releases its local claim.',
    card: 'P05-03b',
  },
} as const satisfies Record<TaskSourceMethod, AtelierOperation>;

export const ATELIER_KNOWLEDGE_MAP = {
  search: {
    support: 'partial',
    tools: ['atelier_documents_list', 'atelier_documents_get'],
    notes:
      'documents_list takes only limit and cursor: no text search and no project filter. OWF reads up to a bounded number of the project documents (content cached by updatedAt) and ranks them lexically itself.',
    card: 'P05-04',
  },
  get: {
    support: 'supported',
    tools: ['atelier_documents_get'],
    notes:
      'Current revision only: document_versions_list lists snapshots without content and no tool reads one, so another revision is a version_conflict and the versions capability is off. Atelier documents carry no approval status: provenance.approval is "recorded" only for an OWF ledger decision on the exact content, otherwise "none", and approvedOnly excludes them.',
    card: 'P05-04',
  },
  propose: {
    support: 'partial',
    tools: ['atelier_documents_create'],
    notes:
      'Creates a private richtext document in the bound project for a person to review; proposing never approves.',
    card: 'P05-04',
  },
} as const satisfies Record<KnowledgeMethod, AtelierOperation>;

/** Operations outside the two ports that M05 still has to decide. */
export const ATELIER_OTHER_OPERATIONS = {
  identity: {
    support: 'supported',
    tools: ['atelier_capabilities_get', 'atelier_me_get'],
    notes:
      'Returns the user, the one organization the token is bound to, its role, the OAuth client and granted scopes, and the callable tools.',
    card: 'P05-02',
  },
  registration: {
    support: 'unsupported',
    tools: [],
    notes:
      'Atelier has no agent or integration registration API. OWF runs in exclusive-owner mode with a token an administrator issues; it never mints its own tokens.',
    card: 'P05-02',
  },
  events: {
    support: 'unsupported',
    tools: [],
    notes:
      'No webhook or event stream for tasks. Changes are found by polling project_activity_list and notifications_list (the token owner only).',
    card: 'P05-05b',
  },
  statusSync: {
    support: 'partial',
    tools: ['atelier_tasks_update'],
    notes:
      "OWF status changes the binding maps (by default review and done) are written through the outbox with the same CAS write as updateTask, against the Atelier version OWF last saw; a person's change in between is a version_conflict kept for an operator, never overwritten.",
    card: 'P05-05b',
  },
  pullRequestNotes: {
    support: 'emulated',
    tools: ['atelier_comments_create', 'atelier_comments_list'],
    notes:
      "A pull request's state is shown on the task as a comment per state, marked with the observation time; a repeated or older update posts nothing. Atelier has no pull request object.",
    card: 'P05-GATE',
  },
  notifications: {
    support: 'partial',
    tools: ['atelier_notifications_list', 'atelier_notifications_mark_read'],
    notes:
      "Only the token owner\u2019s own notifications. A mention of OWF's user on a task is a hint to read that task's questions now; polling stays the source of truth, since the listing has no project and nothing guarantees a mention.",
    card: 'P05-05b',
  },
} as const satisfies Record<string, AtelierOperation>;

/**
 * Tools OWF must never call, with the reason. They are in the fixture so the
 * conformance test can prove none of them slipped into a mapping.
 */
export const ATELIER_REFUSED_TOOLS = {
  atelier_organizations_list: 'needs mcp:admin',
  atelier_tasks_delete: 'destructive',
  atelier_tasks_reorder: 'writes without compare-and-set',
  atelier_comments_delete: 'destructive',
  atelier_comments_update: 'rewrites a human-visible record',
  atelier_attachments_unlink: 'destructive',
  atelier_attachments_download: 'secret risk; needs mcp:secrets',
  atelier_me_tokens_create: 'OWF never mints credentials',
  atelier_me_tokens_revoke: 'destructive',
} as const;

/** The flags the adapter reports. They follow the maps above; the test enforces it. */
export const ATELIER_TASK_SOURCE_CAPABILITIES: TaskSourceCapabilities = {
  atomicClaim: false,
  events: false,
  decisions: true,
  attachments: true,
  epics: false,
  writeBack: true,
};

export const ATELIER_KNOWLEDGE_CAPABILITIES: KnowledgeCapabilities = {
  search: true,
  versions: false,
  propose: true,
};

/** Port methods that write to Atelier; a read-only connection turns them off. */
export const ATELIER_WRITE_METHODS = [
  'claimTask',
  'releaseClaim',
  'updateTask',
  'createChildTask',
  'requestDecision',
  'attachArtifact',
  'propose',
] as const;

/** Methods a task source cannot work without: no capability flag can turn them off. */
export const ATELIER_CORE_METHODS = ['listProjects', 'listTasks', 'getTask'] as const;

/** Atelier `structuredContent.error.code` → OWF error code. */
export const ATELIER_ERROR_CODES = {
  NOT_FOUND: 'not_found',
  VALIDATION_ERROR: 'validation_failed',
  CONFLICT: 'version_conflict',
  FORBIDDEN: 'forbidden',
  INSUFFICIENT_SCOPE: 'forbidden',
  UNAUTHENTICATED: 'forbidden',
  CONFIRMATION_REQUIRED: 'policy_denied',
  IDEMPOTENCY_CONFLICT: 'conflict',
  IDEMPOTENCY_IN_PROGRESS: 'retryable',
  IDEMPOTENCY_RESULT_UNAVAILABLE: 'internal',
  RATE_LIMITED: 'retryable',
  INTERNAL_ERROR: 'internal',
  NOT_IMPLEMENTED: 'missing_capability',
  UPSTREAM_ERROR: 'source_unavailable',
} as const satisfies Record<string, FactoryErrorCode>;

/** Atelier ids are 24-hex document ids; idempotency keys are 8–200 characters. */
export const ATELIER_ID_PATTERN = /^[a-fA-F0-9]{24}$/;
export const ATELIER_IDEMPOTENCY_KEY = { min: 8, max: 200 } as const;
export const ATELIER_PRIORITY = { p0: 'urgent', p1: 'high', p2: 'medium', p3: 'low' } as const;

/** Every tool any mapping calls. */
export function atelierMappedTools(): string[] {
  const all = [
    ...Object.values(ATELIER_TASK_SOURCE_MAP),
    ...Object.values(ATELIER_KNOWLEDGE_MAP),
    ...Object.values(ATELIER_OTHER_OPERATIONS),
  ].flatMap(op => [...op.tools]);
  return [...new Set(all)].sort();
}
