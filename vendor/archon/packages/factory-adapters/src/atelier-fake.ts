/**
 * An in-process stand-in for Atelier's MCP server, built from the contract
 * fixture. It answers stateless JSON-RPC `tools/call` POSTs the way Atelier's
 * server does: bearer auth (401 `unauthorized` / `invalid_token`), tool results
 * as `structuredContent`, tool errors as `isError` with `structuredContent.error`
 * (INSUFFICIENT_SCOPE, then FORBIDDEN for a tool the role cannot reach), a tool
 * missing from the fixture as a JSON-RPC error, and required arguments checked
 * against the fixture's input schema. It is a fixture, not Atelier:
 * behaviour beyond the recorded contract belongs to the handlers a test passes.
 */
import contract from './test/fixtures/atelier-mcp-contract.json';

export interface FakeAtelierIdentity {
  userId: string;
  organizationId: string;
  roleSlug: string;
  clientId: string;
  scopes: string[];
}

export type FakeToolHandler = (args: Record<string, unknown>) => unknown | Promise<unknown>;

/** Thrown by a handler to answer with an Atelier tool error. */
export class FakeAtelierToolError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export interface FakeAtelierOptions {
  token: string;
  identity: FakeAtelierIdentity;
  /** Tools the token may call; defaults to every fixture tool its scopes reach. */
  tools?: string[];
  impersonating?: boolean;
  handlers?: Record<string, FakeToolHandler>;
}

export interface FakeAtelierCall {
  name: string;
  args: Record<string, unknown>;
  authorization: string | null;
}

interface FixtureTool {
  name: string;
  oauthScopes: string[];
  inputSchema: { required?: string[] };
}
const FIXTURE = new Map(
  (contract.tools as unknown as FixtureTool[]).map(tool => [tool.name, tool])
);

export interface FakeAtelier {
  url: string;
  calls: FakeAtelierCall[];
  /** Next N requests answer 429 with Retry-After. */
  rateLimit(count: number, retryAfterSeconds?: number): void;
  setToken(token: string): void;
  /** While true, every request fails at the connection (the socket is closed). */
  setOffline(offline: boolean): void;
  setIdentity(identity: Partial<FakeAtelierIdentity>): void;
  stop(): Promise<void>;
}

export function startFakeAtelier(options: FakeAtelierOptions): FakeAtelier {
  let token = options.token;
  const identity = { ...options.identity };
  const calls: FakeAtelierCall[] = [];
  let limited = 0;
  let offline = false;
  let retryAfter = 60;

  const reachable = () =>
    options.tools ??
    [...FIXTURE.values()]
      .filter(tool => tool.oauthScopes.every(scope => identity.scopes.includes(scope)))
      .map(tool => tool.name);

  const builtin: Record<string, FakeToolHandler> = {
    atelier_capabilities_get: () => ({
      user: { id: identity.userId, name: 'OWF agent', email: 'agent@example.invalid' },
      organization: { id: identity.organizationId, name: 'Example', slug: 'example' },
      role: { slug: identity.roleSlug, name: identity.roleSlug },
      oauth: { clientId: identity.clientId, scopes: identity.scopes },
      tools: reachable(),
    }),
    atelier_me_get: () => ({
      id: identity.userId,
      role: identity.roleSlug,
      organizationId: identity.organizationId,
      isSuperAdmin: false,
      impersonating: Boolean(options.impersonating),
    }),
  };

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (offline) return new Response(null, { status: 503 });
      if (limited > 0) {
        limited--;
        return json(429, { error: 'rate_limited' }, { 'retry-after': String(retryAfter) });
      }
      const authorization = request.headers.get('authorization');
      if (!authorization) return json(401, { error: 'unauthorized' });
      if (authorization !== `Bearer ${token}`) return json(401, { error: 'invalid_token' });

      const message = (await request.json()) as {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      const id = message.id ?? null;
      if (message.method !== 'tools/call' || typeof message.params?.name !== 'string') {
        return json(200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'Method not found' },
        });
      }
      const name = message.params.name;
      const args = message.params.arguments ?? {};
      calls.push({ name, args, authorization });

      const tool = FIXTURE.get(name);
      if (!tool) {
        return json(200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${name}` },
        });
      }
      const toolError = (code: string, text: string) =>
        json(200, {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `${code}: ${text}` }],
            structuredContent: { error: { code, message: text, requestId: `req-${calls.length}` } },
          },
        });
      // Atelier checks scopes, then whether the role, plan and features reach the tool.
      if (!tool.oauthScopes.every(scope => identity.scopes.includes(scope))) {
        return toolError(
          'INSUFFICIENT_SCOPE',
          `This action requires: ${tool.oauthScopes.join(' ')}.`
        );
      }
      if (!reachable().includes(name)) {
        return toolError(
          'FORBIDDEN',
          'This capability is not available to the current role, plan, feature set or resource policy.'
        );
      }
      for (const field of tool.inputSchema.required ?? []) {
        if (args[field] === undefined)
          return toolError('VALIDATION_ERROR', `${field} is required.`);
      }
      const handler = options.handlers?.[name] ?? builtin[name];
      if (!handler) return toolError('NOT_IMPLEMENTED', `${name} has no fake handler`);
      try {
        const value = await handler(args);
        const structured: Record<string, unknown> =
          value && typeof value === 'object' && !Array.isArray(value)
            ? { ...(value as Record<string, unknown>) }
            : { value };
        if (options.impersonating) {
          structured._atelierExecutionContext = {
            impersonating: true,
            organizationId: identity.organizationId,
            organizationName: 'Example',
          };
        }
        return json(200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(value) }],
            structuredContent: structured,
          },
        });
      } catch (error) {
        if (error instanceof FakeAtelierToolError) return toolError(error.code, error.message);
        return toolError('INTERNAL_ERROR', 'Internal error');
      }
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    calls,
    rateLimit(count, seconds = 60) {
      limited = count;
      retryAfter = seconds;
    },
    setToken(value) {
      token = value;
    },
    setOffline(value) {
      offline = value;
    },
    setIdentity(patch) {
      Object.assign(identity, patch);
    },
    async stop() {
      await server.stop(true);
    },
  };
}

// ------------------------------------------------------------------ data model

export interface FakeAtelierProject {
  _id: string;
  name: string;
  orgId: string;
  taskStatuses: { key: string; label: string; order: number }[];
}

export interface FakeAtelierTask {
  _id: string;
  orgId: string;
  projectId: string;
  title: string;
  description?: string;
  priority?: 'low' | 'medium' | 'high' | 'urgent';
  status: string;
  blockedByTaskIds?: string[];
  checklist?: { id: string; title: string; completed: boolean }[];
  createdAt: string;
  updatedAt: string;
}

export interface FakeAtelierDocument {
  _id: string;
  title: string;
  type: 'richtext' | 'sheet';
  ownerId: string;
  visibility: 'private' | 'team' | 'org';
  projectId: string | null;
  version: number;
  content: { json?: unknown; html?: string } | Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface FakeAtelierNotification {
  _id: string;
  type: 'mention';
  text: string;
  fromName: string;
  targetType: 'task' | 'project';
  targetId: string;
  read: boolean;
  createdAt: string;
}

export interface FakeAtelierComment {
  id: string;
  targetType: 'task' | 'project';
  targetId: string;
  projectId: string;
  authorId: string;
  authorName: string;
  body: string;
  mentions: string[];
  createdAt: string;
  editedAt: string | null;
}

/** A 24-hex id that sorts with `n`, like a document id created n-th. */
export function fakeAtelierId(n: number): string {
  return n.toString(16).padStart(24, '0');
}

export const FAKE_ATELIER_STATUSES = [
  { key: 'todo', label: 'To do', order: 0 },
  { key: 'in_progress', label: 'In progress', order: 1 },
  { key: 'review', label: 'Review', order: 2 },
  { key: 'shipped', label: 'Shipped', order: 3 },
];

/** Task fields `tasks_list` returns (Atelier's read-domain projection, fixture commit). */
const TASK_LIST_FIELDS = [
  '_id',
  'projectId',
  'title',
  'description',
  'assigneeId',
  'dueDate',
  'priority',
  'status',
  'order',
  'orgId',
  'createdAt',
  'updatedAt',
] as const;
const PROJECT_LIST_FIELDS = [
  '_id',
  'name',
  'orgId',
  'taskStatuses',
  'createdAt',
  'updatedAt',
] as const;

function pick<T extends object>(value: T, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => fields.includes(key))
  ) as Record<string, unknown>;
}

/**
 * Projects and tasks served the way Atelier's read domains serve them: newest
 * first by id, `limit` 1–100 (default 25), the cursor is the last id of a page,
 * `nextCursor` only when more remain, list items carry only the projected fields.
 */
export function fakeAtelierWorld(
  projects: FakeAtelierProject[],
  tasks: FakeAtelierTask[],
  documents: FakeAtelierDocument[] = [],
  /** The Atelier user the token belongs to: the author of comments created through MCP. */
  agentUserId = 'owf-agent'
): {
  projects: FakeAtelierProject[];
  tasks: FakeAtelierTask[];
  documents: FakeAtelierDocument[];
  comments: FakeAtelierComment[];
  /** The token owner's notifications: Atelier writes one per mention by someone else. */
  notifications: FakeAtelierNotification[];
  /** A comment a person writes in Atelier's UI. */
  comment(taskId: string, authorId: string, body: string, mentions?: string[]): FakeAtelierComment;
  handlers: Record<string, FakeToolHandler>;
  /** Successful `tasks_update` calls so far. */
  writes: () => number;
} {
  let updateCount = 0;
  const page = <T extends { _id: string }>(
    rows: T[],
    args: Record<string, unknown>,
    fields: readonly string[]
  ) => {
    const limit = Math.max(1, Math.min(100, Number(args.limit ?? 25)));
    const cursor = typeof args.cursor === 'string' ? args.cursor : undefined;
    if (cursor !== undefined && !/^[a-f0-9]{24}$/.test(cursor)) {
      throw new FakeAtelierToolError('VALIDATION_ERROR', 'Invalid cursor.');
    }
    const sorted = [...rows]
      .filter(row => cursor === undefined || row._id < cursor)
      .sort((a, b) => (a._id < b._id ? 1 : -1));
    const items = sorted.slice(0, limit);
    return {
      items: items.map(row => pick(row, fields)),
      ...(sorted.length > limit ? { nextCursor: items.at(-1)?._id } : {}),
    };
  };
  const serializeDoc = (doc: FakeAtelierDocument, withContent: boolean) => ({
    id: doc._id,
    title: doc.title,
    type: doc.type,
    ownerId: doc.ownerId,
    visibility: doc.visibility,
    teamIds: [],
    sharedUserIds: [],
    projectId: doc.projectId,
    version: doc.version,
    shareEnabled: false,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    updatedBy: doc.ownerId,
    ...(withContent ? { content: doc.content } : {}),
  });
  const createdByKey = new Map<string, { input: string; result: unknown }>();
  let nextDoc = 0xd000;
  const comments: FakeAtelierComment[] = [];
  let nextComment = 0xe000;
  const notifications: FakeAtelierNotification[] = [];
  let nextNotification = 0xf000;
  let commentClock = Date.UTC(2026, 11, 31, 9, 0);
  const addComment = (taskId: string, authorId: string, body: string, mentions: string[] = []) => {
    const task = tasks.find(t => t._id === taskId);
    if (!task) throw new FakeAtelierToolError('NOT_FOUND', 'Task not found.');
    commentClock += 1000;
    const comment: FakeAtelierComment = {
      id: fakeAtelierId(nextComment++),
      targetType: 'task',
      targetId: taskId,
      projectId: task.projectId,
      authorId,
      authorName: authorId === agentUserId ? 'OWF agent' : 'Person',
      body: body.trim().slice(0, 20_000),
      mentions,
      createdAt: new Date(commentClock).toISOString(),
      editedAt: null,
    };
    comments.push(comment);
    // Atelier's createComment: a notification per mentioned user other than the author.
    if (mentions.includes(agentUserId) && authorId !== agentUserId) {
      notifications.push({
        _id: fakeAtelierId(nextNotification++),
        type: 'mention',
        text: comment.body.length > 80 ? `${comment.body.slice(0, 80)}…` : comment.body,
        fromName: comment.authorName,
        targetType: 'task',
        targetId: taskId,
        read: false,
        createdAt: comment.createdAt,
      });
    }
    return comment;
  };
  const idempotent = (key: string, request: unknown, run: () => unknown) => {
    const fingerprint = JSON.stringify(request);
    const seen = createdByKey.get(key);
    if (seen) {
      if (seen.input !== fingerprint) {
        throw new FakeAtelierToolError(
          'IDEMPOTENCY_CONFLICT',
          'The key was used for another request.'
        );
      }
      return seen.result;
    }
    const result = run();
    createdByKey.set(key, { input: fingerprint, result });
    return result;
  };
  return {
    projects,
    tasks,
    documents,
    comments,
    notifications,
    comment: (taskId, authorId, body, mentions) => addComment(taskId, authorId, body, mentions),
    handlers: {
      // Atelier's generic read domain, own user only: newest first, read and unread.
      atelier_notifications_list: args =>
        page(notifications, args, [
          '_id',
          'type',
          'text',
          'fromName',
          'link',
          'targetType',
          'targetId',
          'read',
          'readAt',
          'createdAt',
        ]),
      atelier_notifications_mark_read: args => {
        const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
        if (args.all !== true && ids.length === 0) {
          throw new FakeAtelierToolError(
            'VALIDATION_ERROR',
            'ids are required unless all is true.'
          );
        }
        let markedRead = 0;
        for (const n of notifications) {
          if ((args.all === true || ids.includes(n._id)) && !n.read) {
            n.read = true;
            markedRead++;
          }
        }
        return { markedRead };
      },
      // Atelier's listComments: oldest first, limit 1–500 (default 100), `{comments}`.
      atelier_comments_list: args => {
        const limit = Math.max(1, Math.min(500, Number(args.limit ?? 100)));
        return {
          comments: comments
            .filter(c => c.targetType === args.targetType && c.targetId === args.targetId)
            .slice(0, limit)
            .map(c => ({
              ...c,
              canEdit: c.authorId === agentUserId,
              canDelete: c.authorId === agentUserId,
            })),
        };
      },
      atelier_comments_create: args => {
        const { idempotencyKey, ...request } = args;
        return idempotent(String(idempotencyKey), { tool: 'comments_create', ...request }, () => {
          if (args.targetType !== 'task') {
            throw new FakeAtelierToolError(
              'VALIDATION_ERROR',
              'The fake supports task comments only.'
            );
          }
          const body = String(args.body ?? '').trim();
          if (!body) throw new FakeAtelierToolError('VALIDATION_ERROR', 'Comment cannot be empty.');
          const mentions = Array.isArray(args.mentions) ? args.mentions.map(String) : [];
          return { ...addComment(String(args.targetId), agentUserId, body, mentions) };
        });
      },
      // Atelier's listDocuments: newest first, no content, `{documents, nextCursor: id | null}`.
      atelier_documents_list: args => {
        const limit = Math.max(1, Math.min(100, Number(args.limit ?? 25)));
        const cursor = typeof args.cursor === 'string' ? args.cursor : undefined;
        const sorted = [...documents]
          .filter(d => cursor === undefined || d._id < cursor)
          .sort((a, b) => (a._id < b._id ? 1 : -1));
        const page = sorted.slice(0, limit);
        return {
          documents: page.map(d => serializeDoc(d, false)),
          nextCursor: sorted.length > limit ? (page.at(-1)?._id ?? null) : null,
        };
      },
      atelier_documents_get: args => {
        const doc = documents.find(d => d._id === args.id);
        if (!doc) throw new FakeAtelierToolError('NOT_FOUND', 'Document not found.');
        return serializeDoc(doc, true);
      },
      // createDocument behind Atelier's idempotency wrapper (same key + input → same result).
      atelier_documents_create: args => {
        const key = String(args.idempotencyKey);
        const { idempotencyKey: _key, ...request } = args;
        const fingerprint = JSON.stringify(request);
        const seen = createdByKey.get(key);
        if (seen) {
          if (seen.input !== fingerprint) {
            throw new FakeAtelierToolError(
              'IDEMPOTENCY_CONFLICT',
              'The key was used for another request.'
            );
          }
          return seen.result;
        }
        const now = new Date().toISOString();
        const doc: FakeAtelierDocument = {
          _id: fakeAtelierId(nextDoc++),
          title:
            String(args.title ?? '')
              .trim()
              .slice(0, 200) || 'Untitled document',
          type: args.type === 'sheet' ? 'sheet' : 'richtext',
          ownerId: 'owf-agent',
          visibility: (args.visibility as FakeAtelierDocument['visibility']) ?? 'private',
          projectId: typeof args.projectId === 'string' ? args.projectId : null,
          version: args.content === undefined ? 0 : 1,
          content: (args.content as FakeAtelierDocument['content']) ?? {
            json: { type: 'doc', content: [] },
            html: '',
          },
          createdAt: now,
          updatedAt: now,
        };
        documents.push(doc);
        const result = serializeDoc(doc, true);
        createdByKey.set(key, { input: fingerprint, result });
        return result;
      },
      atelier_projects_list: args => page(projects, args, PROJECT_LIST_FIELDS),
      atelier_tasks_list: args => page(tasks, args, TASK_LIST_FIELDS),
      atelier_tasks_get: args => {
        const task = tasks.find(t => t._id === args.id);
        if (!task) throw new FakeAtelierToolError('NOT_FOUND', 'Task not found.');
        return structuredClone(task);
      },
      // Atelier's updateTask: validate, then updateOne({_id, updatedAt: expected}); 0 matched → CONFLICT.
      atelier_tasks_update: args => {
        const task = tasks.find(t => t._id === args.id);
        if (!task) throw new FakeAtelierToolError('NOT_FOUND', 'Task not found.');
        const expected = new Date(String(args.expectedUpdatedAt));
        if (Number.isNaN(expected.getTime())) {
          throw new FakeAtelierToolError(
            'VALIDATION_ERROR',
            'expectedUpdatedAt must be an ISO date-time.'
          );
        }
        const raw = (args.patch ?? {}) as Record<string, unknown>;
        const updates: Partial<FakeAtelierTask> = {};
        if (raw.title !== undefined) updates.title = String(raw.title).trim().slice(0, 300);
        if (raw.description !== undefined)
          updates.description = String(raw.description).trim().slice(0, 20_000);
        if (raw.priority !== undefined) {
          if (!['low', 'medium', 'high', 'urgent'].includes(String(raw.priority))) {
            throw new FakeAtelierToolError('VALIDATION_ERROR', 'Invalid task priority.');
          }
          updates.priority = raw.priority as FakeAtelierTask['priority'];
        }
        if (raw.status !== undefined) {
          const project = projects.find(p => p._id === task.projectId);
          if (!project?.taskStatuses.some(s => s.key === raw.status)) {
            throw new FakeAtelierToolError(
              'VALIDATION_ERROR',
              'Task status is not a project column.'
            );
          }
          updates.status = String(raw.status);
        }
        if (Object.keys(updates).length === 0) {
          throw new FakeAtelierToolError('VALIDATION_ERROR', 'No supported task fields supplied.');
        }
        if (new Date(task.updatedAt).getTime() !== expected.getTime()) {
          throw new FakeAtelierToolError(
            'CONFLICT',
            'The task changed after it was read. Fetch it and retry.'
          );
        }
        const now = new Date(
          Math.max(Date.now(), new Date(task.updatedAt).getTime() + 1)
        ).toISOString();
        Object.assign(task, updates, { updatedAt: now });
        updateCount++;
        return { id: task._id, updatedAt: now };
      },
    },
    writes: () => updateCount,
  };
}
