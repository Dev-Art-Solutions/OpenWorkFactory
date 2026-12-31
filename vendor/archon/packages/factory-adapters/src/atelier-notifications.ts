import { FactoryError } from '@archon/factory-contracts';
import { z } from 'zod';
import { ATELIER_ID_PATTERN, ATELIER_SOURCE } from './atelier-capabilities';
import type { AtelierSession } from './atelier-identity';
import type { AtelierMcpClient } from './atelier-mcp';

/**
 * Atelier notifications as wake hints (P05-05b).
 *
 * Atelier has no event stream. When a person mentions OWF's user in a task
 * comment, Atelier writes a `mention` notification for that user, and the
 * notification names the task. `poll` turns unread task mentions into the list of
 * Atelier tasks worth reading now (for example their questions and answers);
 * `acknowledge` marks them read so the next poll does not return them again.
 *
 * A hint, never the source of truth: the listing has no project, a person may
 * answer without mentioning anyone, and a mention can name a task OWF does not
 * own. Callers still poll the bound projects, and map a hinted task through the
 * task source, which refuses anything outside its bindings.
 *
 * Only the token owner's own notifications are readable. Their text is not
 * returned: OWF reads the task itself.
 */

const LIST_TOOL = 'atelier_notifications_list';
const MARK_TOOL = 'atelier_notifications_mark_read';

const listSchema = z.object({
  items: z.array(
    z.looseObject({
      _id: z.string(),
      type: z.string().optional(),
      targetType: z.string().optional(),
      targetId: z.string().optional(),
      read: z.boolean().optional(),
      createdAt: z.string().optional(),
    })
  ),
  nextCursor: z.string().optional(),
});

export interface AtelierMentionHints {
  /** Atelier task ids with an unread mention, newest mention first, each once. */
  tasks: string[];
  /** The unread mention notifications behind them, to acknowledge once handled. */
  notificationIds: string[];
  /** True when `maxPages` ran out before the oldest notification was reached. */
  truncated: boolean;
}

export interface AtelierNotificationsOptions {
  client: AtelierMcpClient;
  session: AtelierSession;
  /** Pages of 100 read per poll, newest first. Default 5. */
  maxPages?: number;
}

export class AtelierNotifications {
  private readonly client: AtelierMcpClient;
  private readonly session: AtelierSession;
  private readonly maxPages: number;

  constructor(options: AtelierNotificationsOptions) {
    this.client = options.client;
    this.session = options.session;
    this.maxPages = Math.max(1, Math.min(50, options.maxPages ?? 5));
  }

  async poll(): Promise<AtelierMentionHints> {
    this.need(LIST_TOOL, false);
    const tasks: string[] = [];
    const notificationIds: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const raw = await this.client.callTool(LIST_TOOL, {
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      const parsed = listSchema.safeParse(raw);
      if (!parsed.success) {
        throw new FactoryError(
          'source_unavailable',
          'Atelier notifications have an unexpected shape',
          false,
          { source: ATELIER_SOURCE }
        );
      }
      for (const item of parsed.data.items) {
        if (item.read !== false || item.type !== 'mention' || item.targetType !== 'task') continue;
        if (!item.targetId || !ATELIER_ID_PATTERN.test(item.targetId)) continue;
        if (!ATELIER_ID_PATTERN.test(item._id)) continue;
        notificationIds.push(item._id);
        if (!tasks.includes(item.targetId)) tasks.push(item.targetId);
      }
      cursor = parsed.data.nextCursor;
      pages++;
    } while (cursor && pages < this.maxPages);
    return { tasks, notificationIds, truncated: cursor !== undefined };
  }

  /** Mark the given notifications read; returns how many changed. */
  async acknowledge(notificationIds: readonly string[]): Promise<number> {
    this.need(MARK_TOOL, true);
    const ids = [...new Set(notificationIds)];
    if (ids.some(id => !ATELIER_ID_PATTERN.test(id))) {
      throw new FactoryError('validation_failed', 'not an Atelier notification id');
    }
    let changed = 0;
    for (let i = 0; i < ids.length; i += 500) {
      const result = z
        .object({ markedRead: z.number() })
        .safeParse(await this.client.callTool(MARK_TOOL, { ids: ids.slice(i, i + 500) }));
      if (!result.success) {
        throw new FactoryError(
          'source_unavailable',
          'Atelier mark-read answer has an unexpected shape',
          false,
          { source: ATELIER_SOURCE }
        );
      }
      changed += result.data.markedRead;
    }
    return changed;
  }

  private need(tool: string, write: boolean): void {
    if ((write && !this.session.write) || !this.session.tools.includes(tool)) {
      throw new FactoryError(
        'missing_capability',
        `this Atelier session cannot call ${tool}`,
        false,
        { source: ATELIER_SOURCE, tool }
      );
    }
  }
}
