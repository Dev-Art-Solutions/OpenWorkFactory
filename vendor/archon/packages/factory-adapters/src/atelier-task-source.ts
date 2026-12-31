import { createHash } from 'node:crypto';
import {
  type ArtifactAttachment,
  type DecisionInput,
  type DecisionRequest,
  FactoryError,
  type NewTaskInput,
  type Page,
  type PrivacyPolicy,
  type Priority,
  type Project,
  type PullRequestRef,
  type Risk,
  type Scope,
  type SourceClaim,
  type SourceRef,
  type Task,
  type TaskPatch,
  type TaskSourceAdapter,
  type TaskSourceCapabilities,
  type TaskStatus,
  type TaskType,
  artifactAttachmentSchema,
  decisionInputSchema,
  pullRequestRefSchema,
  taskPatchSchema,
  taskStatusSchema,
  privacyPolicySchema,
  riskSchema,
  taskTypeSchema,
} from '@archon/factory-contracts';
import { z } from 'zod';
import { ATELIER_ID_PATTERN, ATELIER_PRIORITY, ATELIER_SOURCE } from './atelier-capabilities';
import { type AtelierSession, connectAtelier } from './atelier-identity';
import { AtelierMcpClient } from './atelier-mcp';
import { type IdempotencyLedger, InMemoryIdempotencyLedger } from './idempotency';
import type { AdapterDefinition } from './registry';

/**
 * Atelier as an OWF task source: intake (P05-03a).
 *
 * What Atelier offers (contract fixture, commit dd2d321): `tasks_list` pages the
 * whole organization subtree newest first by id, with no project filter and a
 * projection without `blockedByTaskIds`; `tasks_get` returns the full task.
 *
 * Intake commits a cursor per page and deduplicates by `externalId@version`, so a
 * task rejected because its dependency was not ingested yet would stay rejected
 * until it changes. Newest-first paging delivers dependencies last. The adapter
 * therefore reads one project's tasks in full at the start of a pass, orders them
 * dependencies first, and serves that snapshot in pages; a cursor names the pass
 * and the offset. A cursor from a pass this process no longer holds starts a new
 * pass, which the inbox makes harmless.
 *
 * Mapping:
 * - OWF task id: a UUID derived from (workspace, organization, Atelier task id), so
 *   a dependency names its task before either is stored.
 * - externalId: the Atelier task id; externalVersion: its `updatedAt`.
 * - priority: urgent→p0, high→p1, medium→p2, low→p3 (absent → p2).
 * - dependencies: `blockedByTaskIds` in the same project that are not completed.
 *   A completed or missing blocker does not block, as in Atelier's own workload
 *   rule. A task blocked by an open task of another project is held back.
 * - acceptanceCriteria: the checklist item titles.
 * - type and risk: Atelier has neither; the project binding sets them.
 * - Completed tasks (the project's last status by order, or `done`) are not
 *   offered unless the binding includes them.
 *
 * Writes (P05-03b): `updateTask` is a compare-and-set on Atelier's `updatedAt`
 * (`tasks_update` with `expectedUpdatedAt`; a mismatch is 409 CONFLICT). Before
 * writing, and again after a CONFLICT, the adapter re-reads the task: if it
 * already holds every value of the patch, the write is taken as done (a retry
 * whose first attempt landed but whose answer was lost), otherwise it is a
 * `version_conflict` and nothing is written. Atelier truncates long titles and
 * descriptions silently, so the adapter refuses them instead. Status goes through
 * the binding's `statusMap`; risk and acceptance criteria have no Atelier field.
 *
 * Not offered: claims (`atomicClaim` off; Atelier has no claim field and its
 * comments carry no compare-and-set, so a marker would not be atomic; OWF claims
 * locally, architecture §4.3) and children (`epics` off; no parent link).
 * Decisions (P05-05a): a question is a task comment ending in a marker; answers
 * are later `/owf` comments by configured answerers (see `listDecisions`).
 * Attachments arrive in P05-05b.
 */

export interface AtelierProjectBinding {
  /** The OWF project id. */
  projectId: string;
  /** The Atelier project id (24 hex). */
  atelierProjectId: string;
  workflowProfile: string;
  privacyPolicy: PrivacyPolicy;
  priorityWeight?: number;
  maxActiveTasks?: number;
  taskType?: TaskType;
  risk?: Risk;
  includeCompleted?: boolean;
  /** OWF status → Atelier status key of this project. A status not mapped cannot be written. */
  statusMap?: Partial<Record<TaskStatus, string>>;
  /** Atelier users mentioned on every question of this project, so they are notified. */
  decisionMentions?: string[];
}

export interface AtelierTaskSourceOptions {
  client: AtelierMcpClient;
  session: AtelierSession;
  workspaceId: string;
  projects: readonly AtelierProjectBinding[];
  /** Tasks per intake page; defaults to 50. Atelier pages are read at 100. */
  pageSize?: number;
  /**
   * Atelier user id → OWF principal id of the people whose answers count. Atelier
   * authenticates who wrote a comment; this list decides whose comment is an answer.
   */
  answerers?: Readonly<Record<string, string>>;
  /** Replays writes by idempotency key; defaults to one in memory. Pass a durable one in production. */
  ledger?: IdempotencyLedger;
  /**
   * Where people open an OWF artifact, e.g. `https://owf.example/console`. A link
   * comment then names `<base>/workspaces/<workspace>/artifacts/<id>`; OWF's
   * console decides who may open it. Without it the comment names the artifact
   * by id and hash only.
   */
  artifactLinkBase?: string;
}

/** What this card implements; the session can only turn these off further. */
const IMPLEMENTED: TaskSourceCapabilities = {
  atomicClaim: false,
  events: false,
  decisions: true,
  attachments: true,
  epics: false,
  writeBack: true,
};

const PRIORITY: Record<string, Priority> = { urgent: 'p0', high: 'p1', medium: 'p2', low: 'p3' };
const ATELIER_PAGE = 100;

const listItemSchema = z.looseObject({
  _id: z.string(),
  orgId: z.string().optional(),
  projectId: z.string().optional(),
  status: z.string().optional(),
  updatedAt: z.string().optional(),
});
const listSchema = z.object({ items: z.array(listItemSchema), nextCursor: z.string().optional() });
const statusSchema = z.looseObject({ key: z.string(), order: z.number().optional() });
const projectItemSchema = z.looseObject({
  _id: z.string(),
  name: z.string().min(1),
  orgId: z.string().optional(),
  taskStatuses: z.array(statusSchema).optional(),
});
const taskSchema = z.looseObject({
  _id: z.string(),
  orgId: z.string().optional(),
  projectId: z.string(),
  title: z.string().min(1),
  description: z.string().optional().nullable(),
  priority: z.string().optional().nullable(),
  status: z.string().optional(),
  blockedByTaskIds: z.array(z.string()).optional().nullable(),
  checklist: z
    .array(z.looseObject({ title: z.string() }))
    .optional()
    .nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
type AtelierTask = z.infer<typeof taskSchema>;

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new FactoryError('source_unavailable', `Atelier ${what} has an unexpected shape`, false, {
      source: ATELIER_SOURCE,
      issues: result.error.issues.slice(0, 5).map(i => i.path.join('.')),
    });
  }
  return result.data;
}

/** A UUID (version 8, RFC 9562 custom) derived from the parts; equal parts, equal id. */
export function atelierStableId(...parts: string[]): string {
  const h = createHash('sha256').update(parts.join('\u0000')).digest('hex');
  const variant = ((Number.parseInt(h[16] as string, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The question id of one decision request on one task: stable for (workspace, key, task). */
export function atelierQuestionId(workspaceId: string, idem: string, taskId: string): string {
  return createHash('sha256')
    .update(`${workspaceId}\u0000decision\u0000${idem}\u0000${taskId}`)
    .digest('hex')
    .slice(0, 24);
}

/** The DecisionRequest id `listDecisions` gives the question asked on `taskId` with `idem`. */
export function atelierDecisionId(workspaceId: string, idem: string, taskId: string): string {
  return decisionIdFromQid(workspaceId, atelierQuestionId(workspaceId, idem, taskId));
}

function decisionIdFromQid(workspaceId: string, qid: string): string {
  return atelierStableId(ATELIER_SOURCE, 'decision', workspaceId, qid);
}

const DECISION_TYPES = [
  'clarification',
  'approval',
  'choice',
  'risk_acceptance',
  'scope_change',
] as const;

/** Read back a question comment OWF wrote; anything else is not a question. */
function parseQuestion(body: string):
  | {
      qid: string;
      type: (typeof DECISION_TYPES)[number];
      question: string;
      options: { id: string; label: string }[];
      recommendation: string;
      consequence: string;
    }
  | undefined {
  const marker = /\[owf-decision:([0-9a-f]{24})\]\s*$/.exec(body.trim());
  const header = /^OWF needs a decision \(([a-z_]+)\)\./.exec(body.trim());
  const type = DECISION_TYPES.find(t => t === header?.[1]);
  if (!marker || !type) return undefined;
  const lines = body.trim().split('\n').slice(1, -1);
  const section = (name: string) => lines.findIndex(l => l.startsWith(`${name}:`));
  const ends = ['Options:', 'Recommendation:', 'Consequence:', 'Answer with'];
  const until = (from: number) => {
    let end = lines.length;
    for (let i = from + 1; i < lines.length; i++) {
      if (ends.some(e => (lines[i] as string).startsWith(e))) {
        end = i;
        break;
      }
    }
    return end;
  };
  const q = section('Question');
  if (q < 0) return undefined;
  const question = [
    (lines[q] as string).slice('Question: '.length),
    ...lines.slice(q + 1, until(q)),
  ]
    .join('\n')
    .trim();
  const o = section('Options');
  const options =
    o < 0
      ? []
      : lines
          .slice(o + 1, until(o))
          .map(l => /^- ([^:]+): (.+)$/.exec(l))
          .filter((m): m is RegExpExecArray => m !== null)
          .map(m => ({ id: m[1] as string, label: m[2] as string }));
  const single = (name: string) => {
    const at = section(name);
    return at < 0
      ? ''
      : [(lines[at] as string).slice(name.length + 2), ...lines.slice(at + 1, until(at))]
          .join('\n')
          .trim();
  };
  return {
    qid: marker[1] as string,
    type,
    question,
    options,
    recommendation: single('Recommendation'),
    consequence: single('Consequence'),
  };
}

function toIso(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new FactoryError('source_unavailable', `Atelier timestamp ${value} is not a date`, false);
  }
  return date.toISOString();
}

interface Pass {
  projectId: string;
  tasks: Task[];
  held: { externalId: string; reason: string }[];
}

export class AtelierTaskSource implements TaskSourceAdapter {
  readonly source = ATELIER_SOURCE;
  private readonly client: AtelierMcpClient;
  private readonly session: AtelierSession;
  private readonly workspaceId: string;
  private readonly bindings: Map<string, AtelierProjectBinding>;
  private readonly byAtelierId: Map<string, AtelierProjectBinding>;
  private readonly pageSize: number;
  private readonly passes = new Map<string, Pass>();
  /** Atelier task id → the full task at the version last read; skips unchanged `tasks_get`s. */
  private readonly cache = new Map<string, AtelierTask>();
  private passCounter = 0;
  private readonly ledger: IdempotencyLedger;
  private readonly answerers: Readonly<Record<string, string>>;
  private readonly artifactLinkBase: string | undefined;
  /** Answer comments the last `listDecisions` of each task did not accept, with the reason. */
  readonly ignoredAnswers = new Map<string, { commentId: string; reason: string }[]>();
  /** Tasks the last pass of each project held back, with the reason. */
  readonly held = new Map<string, { externalId: string; reason: string }[]>();

  constructor(options: AtelierTaskSourceOptions) {
    this.client = options.client;
    this.session = options.session;
    this.workspaceId = options.workspaceId;
    this.pageSize = Math.max(1, Math.min(500, options.pageSize ?? 50));
    this.ledger = options.ledger ?? new InMemoryIdempotencyLedger();
    this.answerers = options.answerers ?? {};
    this.artifactLinkBase = artifactLinkBase(options.artifactLinkBase);
    this.bindings = new Map();
    this.byAtelierId = new Map();
    for (const binding of options.projects) {
      if (!ATELIER_ID_PATTERN.test(binding.atelierProjectId)) {
        throw new FactoryError(
          'validation_failed',
          `Atelier project id ${binding.atelierProjectId} is not a 24-hex id`,
          false
        );
      }
      if (this.bindings.has(binding.projectId) || this.byAtelierId.has(binding.atelierProjectId)) {
        throw new FactoryError(
          'duplicate_external_identity',
          `Atelier project ${binding.atelierProjectId} or OWF project ${binding.projectId} is bound twice`,
          false
        );
      }
      this.bindings.set(binding.projectId, binding);
      this.byAtelierId.set(binding.atelierProjectId, binding);
    }
  }

  async capabilities(): Promise<TaskSourceCapabilities> {
    const caps = { ...this.session.taskSource };
    for (const key of Object.keys(caps) as (keyof TaskSourceCapabilities)[]) {
      caps[key] = caps[key] && IMPLEMENTED[key];
    }
    return caps;
  }

  /** Bound projects only, from this organization only; other projects are not OWF's. */
  async listProjects(cursor?: string): Promise<Page<Project>> {
    const page = parse(
      listSchema,
      await this.client.callTool('atelier_projects_list', {
        limit: ATELIER_PAGE,
        ...(cursor ? { cursor } : {}),
      }),
      'project page'
    );
    const items: Project[] = [];
    for (const raw of page.items) {
      const project = parse(projectItemSchema, raw, 'project');
      const binding = this.byAtelierId.get(project._id);
      if (!binding || !this.ownOrg(project.orgId)) continue;
      items.push(this.toProject(binding, project.name));
    }
    return { items, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
  }

  async listTasks(scope: Scope, cursor?: string): Promise<Page<Task>> {
    const binding = this.binding(scope);
    let passId = cursor?.split(':')[0];
    let offset = Number(cursor?.split(':')[1] ?? 0);
    let pass = passId ? this.passes.get(passId) : undefined;
    if (
      !pass ||
      pass.projectId !== binding.projectId ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    ) {
      pass = await this.readPass(binding);
      passId = `p${++this.passCounter}`;
      offset = 0;
      for (const [id, old] of this.passes) {
        if (old.projectId === binding.projectId) this.passes.delete(id);
      }
      this.passes.set(passId, pass);
    }
    const items = pass.tasks.slice(offset, offset + this.pageSize);
    const next = offset + items.length;
    if (next >= pass.tasks.length) {
      this.passes.delete(passId as string);
      return { items: structuredClone(items) };
    }
    return { items: structuredClone(items), nextCursor: `${passId}:${next}` };
  }

  async getTask(ref: SourceRef): Promise<Task> {
    if (ref.source !== ATELIER_SOURCE || !ATELIER_ID_PATTERN.test(ref.externalId)) {
      throw new FactoryError('not_found', `${ref.source} ${ref.externalId} is not an Atelier task`);
    }
    const task = await this.fetchTask(ref.externalId);
    this.cache.set(task._id, task);
    const binding = this.byAtelierId.get(task.projectId);
    if (!binding || !this.ownOrg(task.orgId)) {
      throw new FactoryError(
        'cross_scope_reference',
        `Atelier task ${ref.externalId} is outside the projects bound to this workspace`,
        false,
        { source: ATELIER_SOURCE, externalId: ref.externalId }
      );
    }
    const statuses = new Map<string, Set<string>>();
    const blockers = await this.classifyBlockers(binding, [task], new Map(), statuses);
    return this.toTask(binding, task, blockers);
  }

  claimTask(_ref: SourceRef, _claim: SourceClaim, _idem: string): Promise<{ version: string }> {
    return this.notYet('atomicClaim');
  }
  async updateTask(
    ref: SourceRef,
    patch: TaskPatch,
    expectedVersion: string,
    idem: string
  ): Promise<Task> {
    const parsed = taskPatchSchema.safeParse(patch);
    if (!parsed.success) {
      throw new FactoryError('validation_failed', 'invalid task patch', false, {
        issues: parsed.error.issues.map(i => i.message),
      });
    }
    return this.ledger.run(
      `atelier:update:${ref.externalId}`,
      idem,
      { patch: parsed.data, expectedVersion },
      () => this.writeTask(ref, parsed.data, expectedVersion)
    );
  }

  private async writeTask(
    ref: SourceRef,
    patch: TaskPatch,
    expectedVersion: string
  ): Promise<Task> {
    if (ref.source !== ATELIER_SOURCE || !ATELIER_ID_PATTERN.test(ref.externalId)) {
      throw new FactoryError('not_found', `${ref.source} ${ref.externalId} is not an Atelier task`);
    }
    const current = await this.fetchTask(ref.externalId);
    const binding = this.byAtelierId.get(current.projectId);
    if (!binding || !this.ownOrg(current.orgId)) {
      throw new FactoryError(
        'cross_scope_reference',
        `Atelier task ${ref.externalId} is outside the projects bound to this workspace`,
        false,
        { source: ATELIER_SOURCE, externalId: ref.externalId }
      );
    }
    const fields = this.atelierPatch(binding, patch);
    const matches = (task: AtelierTask) =>
      Object.entries(fields).every(
        ([key, value]) => (task as Record<string, unknown>)[key] === value
      );
    const expected = this.version(expectedVersion);

    if (toIso(current.updatedAt) !== expected) {
      if (matches(current)) return this.getTask(ref); // an earlier attempt already landed
      throw this.conflict(ref, expected, current.updatedAt);
    }
    try {
      await this.client.callTool('atelier_tasks_update', {
        id: ref.externalId,
        expectedUpdatedAt: expected,
        patch: fields,
      });
    } catch (error) {
      if (!(error instanceof FactoryError && error.code === 'version_conflict')) throw error;
      const after = await this.fetchTask(ref.externalId);
      this.cache.set(after._id, after);
      if (matches(after)) return this.getTask(ref);
      throw this.conflict(ref, expected, after.updatedAt);
    }
    return this.getTask(ref);
  }

  private version(value: string): string {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new FactoryError(
        'validation_failed',
        `expected version ${value} is not an Atelier timestamp`
      );
    }
    return date.toISOString();
  }

  private conflict(ref: SourceRef, expected: string, actual: string): FactoryError {
    return new FactoryError(
      'version_conflict',
      `Atelier task ${ref.externalId} changed after version ${expected}`,
      false,
      { source: ATELIER_SOURCE, externalId: ref.externalId, expected, actual: toIso(actual) }
    );
  }

  /** The Atelier fields of an OWF patch; refuses what Atelier cannot hold or would truncate. */
  private atelierPatch(binding: AtelierProjectBinding, patch: TaskPatch): Record<string, string> {
    const unsupported = (['risk', 'acceptanceCriteria'] as const).filter(
      f => patch[f] !== undefined
    );
    if (unsupported.length > 0) {
      throw new FactoryError(
        'missing_capability',
        `Atelier tasks have no ${unsupported.join(' or ')} field`,
        false,
        { source: ATELIER_SOURCE, capability: 'writeBack', fields: unsupported }
      );
    }
    const fields: Record<string, string> = {};
    if (patch.title !== undefined) {
      const title = patch.title.trim();
      if (title.length === 0 || title.length > 300) {
        throw new FactoryError(
          'validation_failed',
          'an Atelier task title is 1–300 characters',
          false,
          {
            length: title.length,
          }
        );
      }
      fields.title = title;
    }
    if (patch.description !== undefined) {
      const description = patch.description.trim();
      if (description.length > 20_000) {
        throw new FactoryError(
          'validation_failed',
          'an Atelier task description is at most 20 000 characters',
          false,
          { length: description.length }
        );
      }
      fields.description = description;
    }
    if (patch.priority !== undefined) fields.priority = ATELIER_PRIORITY[patch.priority];
    if (patch.status !== undefined) {
      const key = binding.statusMap?.[patch.status];
      if (!key) {
        throw new FactoryError(
          'validation_failed',
          `no Atelier status is mapped for ${patch.status} in project ${binding.atelierProjectId}`,
          false,
          { status: patch.status }
        );
      }
      fields.status = key;
    }
    return fields;
  }

  createChildTask(_epic: SourceRef, _input: NewTaskInput, _idem: string): Promise<SourceRef> {
    return this.notYet('epics');
  }
  /**
   * Ask on the task as a comment (P05-05a). The comment is readable by people and
   * ends with a marker naming the question; mentions notify the binding's people.
   */
  async requestDecision(ref: SourceRef, input: DecisionInput, idem: string): Promise<SourceRef> {
    const parsed = decisionInputSchema.parse(input);
    return this.ledger.run(`atelier:decision:${ref.externalId}`, idem, parsed, async () => {
      const { task, binding } = await this.scopedTask(ref);
      const qid = atelierQuestionId(this.workspaceId, idem, task._id);
      const lines = [
        `OWF needs a decision (${parsed.type}).`,
        `Question: ${parsed.question}`,
        ...(parsed.options.length > 0
          ? ['Options:', ...parsed.options.map(o => `- ${o.id}: ${o.label}`)]
          : []),
        ...(parsed.recommendation ? [`Recommendation: ${parsed.recommendation}`] : []),
        ...(parsed.consequence ? [`Consequence: ${parsed.consequence}`] : []),
        `Answer with a comment that starts with "/owf " and ${
          parsed.options.length > 0 ? 'an option id' : 'your answer'
        }; to answer this question when several are open, start with "/owf #${qid.slice(0, 8)} ".`,
        `[owf-decision:${qid}]`,
      ];
      const created = parse(
        z.looseObject({ id: z.string() }),
        await this.client.callTool('atelier_comments_create', {
          targetType: 'task',
          targetId: task._id,
          projectId: task.projectId,
          body: lines.join('\n'),
          ...(binding.decisionMentions?.length ? { mentions: binding.decisionMentions } : {}),
          idempotencyKey: `owf-${qid}`,
        }),
        'created comment'
      );
      return { source: ATELIER_SOURCE, externalId: created.id, version: qid };
    });
  }

  /**
   * The task's questions with their answers. An answer is a later comment that
   * starts with `/owf `, written by a configured answerer (never by OWF's own
   * user); it answers the question it names with `#<id>`, otherwise the latest
   * question still open before it. With options, it must name an option id or
   * label. Comments that do not qualify are listed in `ignoredAnswers`.
   */
  async listDecisions(ref: SourceRef, _cursor?: string): Promise<Page<DecisionRequest>> {
    const { task } = await this.scopedTask(ref);
    const listed = { comments: await this.listComments(task) };
    const agent = this.session.identity.userId;
    const org = this.session.identity.organizationId;
    const questions: { qid: string; commentId: string; decision: DecisionRequest }[] = [];
    const ignored: { commentId: string; reason: string }[] = [];
    for (const comment of listed.comments) {
      if (comment.authorId === agent) {
        const question = parseQuestion(comment.body);
        if (!question) continue;
        questions.push({
          qid: question.qid,
          commentId: comment.id,
          decision: {
            schemaVersion: 1,
            id: decisionIdFromQid(this.workspaceId, question.qid),
            taskId: atelierStableId(ATELIER_SOURCE, this.workspaceId, org, task._id),
            // The source does not know OWF's run; the inbox keeps the real one.
            runId: atelierStableId(ATELIER_SOURCE, 'run', this.workspaceId, question.qid),
            type: question.type,
            question: question.question,
            options: question.options,
            recommendation: question.recommendation,
            consequence: question.consequence,
            blockingScope: 'task',
            status: 'open',
            decisionVersion: 1,
            evidenceRefs: [`atelier:comment:${comment.id}`],
          },
        });
        continue;
      }
      const text = comment.body.trim();
      if (!/^\/owf\s/i.test(text)) continue;
      const principal = Object.hasOwn(this.answerers, comment.authorId)
        ? this.answerers[comment.authorId]
        : undefined;
      if (!principal) {
        ignored.push({ commentId: comment.id, reason: 'not an answerer' });
        continue;
      }
      let rest = text.replace(/^\/owf\s+/i, '');
      const named = /^#([0-9a-f]{6,24})\s+/i.exec(rest);
      const open = questions.filter(q => q.decision.status === 'open');
      const target = named
        ? open.find(q => q.qid.startsWith((named[1] as string).toLowerCase()))
        : open.at(-1);
      if (named) rest = rest.slice(named[0].length);
      if (!target) {
        ignored.push({ commentId: comment.id, reason: 'no open question to answer' });
        continue;
      }
      let answer = rest.trim();
      const options = target.decision.options;
      if (options.length > 0) {
        const lower = answer.toLowerCase();
        const option = options.find(
          o => o.id.toLowerCase() === lower || o.label.toLowerCase() === lower
        );
        if (!option) {
          ignored.push({ commentId: comment.id, reason: 'not one of the options' });
          continue;
        }
        answer = option.id;
      }
      if (!answer) {
        ignored.push({ commentId: comment.id, reason: 'empty answer' });
        continue;
      }
      target.decision = {
        ...target.decision,
        status: 'answered',
        resolvedBy: principal,
        resolvedAt: toIso(comment.createdAt),
        answer: answer.slice(0, 10_000),
        evidenceRefs: [...target.decision.evidenceRefs, `atelier:comment:${comment.id}`],
      };
    }
    this.ignoredAnswers.set(task._id, ignored);
    return { items: questions.map(q => q.decision) };
  }

  private async scopedTask(
    ref: SourceRef
  ): Promise<{ task: AtelierTask; binding: AtelierProjectBinding }> {
    if (ref.source !== ATELIER_SOURCE || !ATELIER_ID_PATTERN.test(ref.externalId)) {
      throw new FactoryError('not_found', `${ref.source} ${ref.externalId} is not an Atelier task`);
    }
    const task = await this.fetchTask(ref.externalId);
    const binding = this.byAtelierId.get(task.projectId);
    if (!binding || !this.ownOrg(task.orgId)) {
      throw new FactoryError(
        'cross_scope_reference',
        `Atelier task ${ref.externalId} is outside the projects bound to this workspace`,
        false,
        { source: ATELIER_SOURCE, externalId: ref.externalId }
      );
    }
    return { task, binding };
  }

  /**
   * Link an OWF artifact to the task as a comment (P05-05b). Atelier's own
   * attachment link only accepts files already in its File Manager, and uploading
   * needs an admin tool, so the artifact stays in OWF: the comment names it, its
   * size and hash, and the console link when one is configured. The bytes never
   * leave OWF.
   */
  async attachArtifact(
    ref: SourceRef,
    artifact: ArtifactAttachment,
    idem: string
  ): Promise<SourceRef> {
    const parsed = artifactAttachmentSchema.parse(artifact);
    return this.ledger.run(`atelier:artifact:${ref.externalId}`, idem, parsed, async () => {
      const { task } = await this.scopedTask(ref);
      const key = createHash('sha256')
        .update(`${this.workspaceId}\u0000artifact\u0000${idem}\u0000${task._id}`)
        .digest('hex')
        .slice(0, 40);
      const lines = [
        `OWF artifact: ${oneLine(parsed.name)} (${oneLine(parsed.mime)}, ${parsed.size} bytes)`,
        `sha256: ${parsed.sha256}`,
        ...(this.artifactLinkBase
          ? [
              `${this.artifactLinkBase}/workspaces/${encodeURIComponent(this.workspaceId)}/artifacts/${encodeURIComponent(parsed.artifactId)}`,
            ]
          : []),
        `[owf-artifact:${oneLine(parsed.artifactId)}]`,
      ];
      const created = parse(
        z.looseObject({ id: z.string() }),
        await this.client.callTool('atelier_comments_create', {
          targetType: 'task',
          targetId: task._id,
          projectId: task.projectId,
          body: lines.join('\n'),
          idempotencyKey: `owf-${key}`,
        }),
        'created comment'
      );
      return { source: ATELIER_SOURCE, externalId: created.id, version: parsed.sha256 };
    });
  }
  /**
   * Show a pull request's state on the task (P05-GATE), as a comment per state:
   * repository and number, state, review, CI, head and the link. An Atelier
   * extension, not a task-source port method: the delivery adapter that opens
   * the PR calls it.
   *
   * - An update observed no later than one already shown for that PR posts
   *   nothing, so out-of-order delivery never makes an old state the newest line.
   * - An update whose state equals the newest one shown posts nothing either, so
   *   a repeated delivery is harmless. A replay of the same call is also deduplicated
   *   by Atelier: the key is derived from the state and the observation time.
   */
  async notePullRequest(
    ref: SourceRef,
    pr: PullRequestRef,
    observedAt: string
  ): Promise<{ posted: boolean; commentId?: string }> {
    const parsed = pullRequestRefSchema.parse(pr);
    const observed = new Date(observedAt);
    if (Number.isNaN(observed.getTime())) {
      throw new FactoryError('validation_failed', 'observedAt is not a timestamp');
    }
    const { task } = await this.scopedTask(ref);
    const prKey = `${parsed.repo}#${parsed.number}`;
    const agent = this.session.identity.userId;
    const state = createHash('sha256')
      .update(
        JSON.stringify([
          parsed.state,
          parsed.reviewStatus,
          parsed.ciStatus,
          parsed.headSha,
          parsed.mergeSha ?? '',
          parsed.url,
        ])
      )
      .digest('hex')
      .slice(0, 12);
    const shown = (await this.listComments(task))
      .filter(c => c.authorId === agent)
      .map(c => parsePrMarker(c.body))
      .filter((m): m is PrMarker => m?.pr === prKey)
      .sort((a, b) => a.observedAt - b.observedAt);
    const newest = shown.at(-1);
    if (newest && (newest.observedAt >= observed.getTime() || newest.state === state)) {
      return { posted: false };
    }
    const key = createHash('sha256')
      .update(
        JSON.stringify([this.workspaceId, 'pr', task._id, prKey, state, observed.toISOString()])
      )
      .digest('hex')
      .slice(0, 40);
    const lines = [
      `OWF pull request ${prKey}: ${parsed.state}, review ${parsed.reviewStatus.replace('_', ' ')}, CI ${parsed.ciStatus}`,
      `head ${parsed.headSha.slice(0, 12)}${parsed.mergeSha ? `, merged as ${parsed.mergeSha.slice(0, 12)}` : ''}`,
      parsed.url,
      `[owf-pr:${prKey}@${observed.toISOString()} ${state}]`,
    ];
    const created = parse(
      z.looseObject({ id: z.string() }),
      await this.client.callTool('atelier_comments_create', {
        targetType: 'task',
        targetId: task._id,
        projectId: task.projectId,
        body: lines.join('\n'),
        idempotencyKey: `owf-${key}`,
      }),
      'created comment'
    );
    return { posted: true, commentId: created.id };
  }

  private async listComments(
    task: AtelierTask
  ): Promise<{ id: string; authorId: string; body: string; createdAt: string }[]> {
    return parse(
      z.object({
        comments: z.array(
          z.looseObject({
            id: z.string(),
            authorId: z.string(),
            body: z.string(),
            createdAt: z.string(),
          })
        ),
      }),
      await this.client.callTool('atelier_comments_list', {
        targetType: 'task',
        targetId: task._id,
        projectId: task.projectId,
        limit: 500,
      }),
      'comment list'
    ).comments;
  }

  releaseClaim(_ref: SourceRef, _claim: SourceClaim, _idem: string): Promise<void> {
    return this.notYet('atomicClaim');
  }

  private notYet(capability: keyof TaskSourceCapabilities): Promise<never> {
    return Promise.reject(
      new FactoryError('missing_capability', `atelier does not support ${capability}`, false, {
        capability,
        source: ATELIER_SOURCE,
      })
    );
  }

  private ownOrg(orgId: string | undefined): boolean {
    // Listing reaches the organization's subtree; a child organization is another tenant.
    return orgId === undefined || orgId === this.session.identity.organizationId;
  }

  private binding(scope: Scope): AtelierProjectBinding {
    const binding = this.bindings.get(scope.projectId);
    if (scope.workspaceId !== this.workspaceId || !binding) {
      throw new FactoryError(
        'cross_scope_reference',
        'that workspace or project is not bound to this Atelier source',
        false,
        { source: ATELIER_SOURCE, ...scope }
      );
    }
    return binding;
  }

  private toProject(binding: AtelierProjectBinding, name: string): Project {
    return {
      schemaVersion: 1,
      id: binding.projectId,
      workspaceId: this.workspaceId,
      name: name.slice(0, 200),
      sourceRef: `atelier:project:${binding.atelierProjectId}`,
      repositoryRefs: [],
      knowledgeRefs: [],
      workflowProfile: binding.workflowProfile,
      priorityWeight: binding.priorityWeight ?? 100,
      maxActiveTasks: binding.maxActiveTasks ?? 1,
      enabled: true,
      privacyPolicy: binding.privacyPolicy,
    };
  }

  /** The status keys that mean "completed" in one project: its last status by order, and `done`. */
  private async projectStatuses(
    atelierProjectId: string,
    memo: Map<string, Set<string>>
  ): Promise<Set<string>> {
    const known = memo.get(atelierProjectId);
    if (known) return known;
    let cursor: string | undefined;
    do {
      const page = parse(
        listSchema,
        await this.client.callTool('atelier_projects_list', {
          limit: ATELIER_PAGE,
          ...(cursor ? { cursor } : {}),
        }),
        'project page'
      );
      for (const raw of page.items) {
        const project = parse(projectItemSchema, raw, 'project');
        const ordered = [...(project.taskStatuses ?? [])].sort(
          (a, b) => (a.order ?? 0) - (b.order ?? 0)
        );
        const done = new Set(['done']);
        const last = ordered.at(-1)?.key;
        if (last) done.add(last);
        memo.set(project._id, done);
      }
      cursor = memo.has(atelierProjectId) ? undefined : page.nextCursor;
    } while (cursor);
    const found = memo.get(atelierProjectId);
    if (!found) {
      throw new FactoryError(
        'not_found',
        `Atelier project ${atelierProjectId} is not visible`,
        false,
        {
          source: ATELIER_SOURCE,
        }
      );
    }
    return found;
  }

  private async fetchTask(id: string): Promise<AtelierTask> {
    return parse(taskSchema, await this.client.callTool('atelier_tasks_get', { id }), 'task');
  }

  /**
   * What each blocker of these tasks means: an open task of the same project is a
   * dependency; a completed or missing one does not block; an open task of another
   * project, or of another organization, holds the blocked task back.
   */
  private async classifyBlockers(
    binding: AtelierProjectBinding,
    tasks: readonly AtelierTask[],
    inPass: ReadonlyMap<string, AtelierTask>,
    statuses: Map<string, Set<string>>
  ): Promise<Map<string, 'dependency' | 'ignore' | 'hold'>> {
    const result = new Map<string, 'dependency' | 'ignore' | 'hold'>();
    for (const id of new Set(tasks.flatMap(t => t.blockedByTaskIds ?? []))) {
      let blocker = inPass.get(id);
      if (!blocker) {
        try {
          blocker = await this.fetchTask(id);
        } catch (error) {
          if (error instanceof FactoryError && error.code === 'not_found') {
            result.set(id, 'ignore');
            continue;
          }
          throw error;
        }
      }
      let completed: Set<string>;
      try {
        completed = await this.projectStatuses(blocker.projectId, statuses);
      } catch (error) {
        if (!(error instanceof FactoryError && error.code === 'not_found')) throw error;
        completed = new Set(['done']);
      }
      if (completed.has(blocker.status ?? '')) result.set(id, 'ignore');
      else if (blocker.projectId === binding.atelierProjectId && this.ownOrg(blocker.orgId)) {
        result.set(id, 'dependency');
      } else result.set(id, 'hold');
    }
    return result;
  }

  /** Read one project's open tasks in full and order them dependencies first. */
  private async readPass(binding: AtelierProjectBinding): Promise<Pass> {
    const statuses = new Map<string, Set<string>>();
    const completed = await this.projectStatuses(binding.atelierProjectId, statuses);
    const seen = new Set<string>();
    const listed: { id: string; updatedAt?: string }[] = [];
    let cursor: string | undefined;
    do {
      const page = parse(
        listSchema,
        await this.client.callTool('atelier_tasks_list', {
          limit: ATELIER_PAGE,
          ...(cursor ? { cursor } : {}),
        }),
        'task page'
      );
      for (const item of page.items) {
        if (item.projectId !== binding.atelierProjectId || !this.ownOrg(item.orgId)) continue;
        if (seen.has(item._id)) continue; // a task met twice in one pass is one task
        seen.add(item._id);
        listed.push({ id: item._id, ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}) });
      }
      cursor = page.nextCursor;
    } while (cursor);

    const full = new Map<string, AtelierTask>();
    for (const { id, updatedAt } of listed) {
      const cached = this.cache.get(id);
      const task =
        cached && updatedAt !== undefined && cached.updatedAt === updatedAt
          ? cached
          : await this.fetchTask(id);
      this.cache.set(id, task);
      full.set(id, task);
    }
    const open = [...full.values()].filter(
      t => binding.includeCompleted || !completed.has(t.status ?? '')
    );
    const blockers = await this.classifyBlockers(binding, open, full, statuses);

    const held: Pass['held'] = [];
    const kept = new Map<string, AtelierTask>();
    for (const task of open) {
      const outside = (task.blockedByTaskIds ?? []).find(b => blockers.get(b) === 'hold');
      if (outside)
        held.push({
          externalId: task._id,
          reason: `blocked by open task ${outside} outside this project`,
        });
      else kept.set(task._id, task);
    }
    // A task whose in-project blocker is held back, or not offered, is held back too.
    let changed = true;
    while (changed) {
      changed = false;
      for (const [id, task] of [...kept]) {
        const missing = (task.blockedByTaskIds ?? []).find(
          b => blockers.get(b) === 'dependency' && !kept.has(b)
        );
        if (missing) {
          kept.delete(id);
          held.push({ externalId: id, reason: `blocked by held task ${missing}` });
          changed = true;
        }
      }
    }
    this.held.set(binding.projectId, held);
    const tasks = [...kept.values()].map(t => this.toTask(binding, t, blockers));
    return { projectId: binding.projectId, tasks: dependencyOrder(tasks), held };
  }

  private toTask(
    binding: AtelierProjectBinding,
    task: AtelierTask,
    blockers: ReadonlyMap<string, 'dependency' | 'ignore' | 'hold'>
  ): Task {
    const org = this.session.identity.organizationId;
    const dependencies = (task.blockedByTaskIds ?? [])
      .filter(b => b !== task._id && blockers.get(b) === 'dependency')
      .map(b => atelierStableId(ATELIER_SOURCE, this.workspaceId, org, b));
    return {
      schemaVersion: 1,
      id: atelierStableId(ATELIER_SOURCE, this.workspaceId, org, task._id),
      workspaceId: this.workspaceId,
      projectId: binding.projectId,
      sourceType: 'atelier',
      externalId: task._id,
      externalVersion: toIso(task.updatedAt),
      title: task.title.slice(0, 500),
      description: (task.description ?? '').slice(0, 100_000),
      type: binding.taskType ?? 'feature',
      priority: PRIORITY[task.priority ?? ''] ?? 'p2',
      risk: binding.risk ?? 'medium',
      acceptanceCriteria: (task.checklist ?? []).map(c => c.title.trim()).filter(Boolean),
      dependencies: [...new Set(dependencies)],
      status: 'DISCOVERED',
      generation: 0,
      createdAt: toIso(task.createdAt),
      updatedAt: toIso(task.updatedAt),
    };
  }
}

/** Dependencies first; ties keep their input order. A cycle is placed as met. */
function dependencyOrder(tasks: Task[]): Task[] {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const state = new Map<string, 'visiting' | 'done'>();
  const out: Task[] = [];
  const visit = (task: Task): void => {
    if (state.has(task.id)) return;
    state.set(task.id, 'visiting');
    for (const dep of task.dependencies) {
      const found = byId.get(dep);
      if (found) visit(found);
    }
    state.set(task.id, 'done');
    out.push(task);
  };
  for (const task of [...tasks].sort((a, b) => a.externalId.localeCompare(b.externalId)))
    visit(task);
  return out;
}

// ---------------------------------------------------------------- registry

const bindingSchema = z.strictObject({
  projectId: z.string().min(1),
  atelierProjectId: z.string().regex(ATELIER_ID_PATTERN),
  workflowProfile: z.string().min(1),
  privacyPolicy: privacyPolicySchema,
  priorityWeight: z.number().int().min(0).max(1000).optional(),
  maxActiveTasks: z.number().int().min(1).max(1000).optional(),
  taskType: taskTypeSchema.optional(),
  risk: riskSchema.optional(),
  includeCompleted: z.boolean().optional(),
  statusMap: z.partialRecord(taskStatusSchema, z.string().min(1).max(100)).optional(),
});

export const atelierTaskSourceConfigSchema = z.strictObject({
  endpoint: z.url(),
  workspaceId: z.string().min(1),
  organizationId: z.string().regex(ATELIER_ID_PATTERN),
  write: z.boolean().default(false),
  pageSize: z.number().int().min(1).max(500).optional(),
  timeoutMs: z.number().int().min(1000).max(300_000).optional(),
  projects: z.array(bindingSchema).min(1),
  /** Atelier user id → OWF principal id of the people whose `/owf` answers count. */
  answerers: z.record(z.string().regex(ATELIER_ID_PATTERN), z.string().min(1).max(200)).optional(),
  artifactLinkBase: z.url().optional(),
});
export type AtelierTaskSourceConfig = z.infer<typeof atelierTaskSourceConfigSchema>;

/**
 * The `task_source` / `atelier` adapter type. Creating it verifies the token
 * (exclusive-owner mode, P05-02) before any task is read.
 */
export function atelierTaskSourceDefinition(
  options: { fetch?: typeof fetch } = {}
): AdapterDefinition<'task_source', AtelierTaskSourceConfig> {
  return {
    kind: 'task_source',
    type: ATELIER_SOURCE,
    configSchema: atelierTaskSourceConfigSchema,
    requiredSecrets: ['token'],
    async create(config, secrets) {
      const client = new AtelierMcpClient({
        endpoint: config.endpoint,
        token: secrets.token as string,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}),
      });
      const session = await connectAtelier(client, {
        organizationId: config.organizationId,
        write: config.write,
      });
      return new AtelierTaskSource({
        client,
        session,
        workspaceId: config.workspaceId,
        projects: config.projects,
        ...(config.pageSize ? { pageSize: config.pageSize } : {}),
        ...(config.answerers ? { answerers: config.answerers } : {}),
        ...(config.artifactLinkBase ? { artifactLinkBase: config.artifactLinkBase } : {}),
      });
    },
  };
}

/** One line of at most 300 characters, so a name cannot forge further comment lines. */
function oneLine(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .trim()
    .slice(0, 300);
}

/** An https base URL (http only for loopback), without query, fragment or credentials. */
export function artifactLinkBase(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new FactoryError('validation_failed', 'artifactLinkBase is not a URL');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new FactoryError(
      'validation_failed',
      'artifactLinkBase must be an https URL without credentials, query or fragment'
    );
  }
  return url.toString().replace(/\/+$/, '');
}

interface PrMarker {
  pr: string;
  observedAt: number;
  state: string;
}

/** `[owf-pr:<repo>#<n>@<iso> <state>]` on the last line of one of OWF's own comments. */
function parsePrMarker(body: string): PrMarker | undefined {
  const last = body.trimEnd().split('\n').at(-1) ?? '';
  const match = /^\[owf-pr:([^\s@\]]+#\d+)@(\S+) ([0-9a-f]{12})\]$/.exec(last);
  if (!match) return undefined;
  const at = new Date(match[2] as string).getTime();
  return Number.isNaN(at)
    ? undefined
    : { pr: match[1] as string, observedAt: at, state: match[3] as string };
}
