/**
 * 单聊短标题后台生成（apps/server）
 * 职责：首轮对话完成后，用已配置的 memory_extract 低价模型把「新会话」/前 20 字临时标题
 * 收敛成 6~12 字短标题。串行队列、失败静默，手动改名或已生成过标题的会话一律跳过。
 */
import type { FastifyBaseLogger } from 'fastify';
import { IMAGE_ONLY_PLACEHOLDER, redactSensitiveText } from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import type { ConversationRow } from '../routes/conversations.js';
import {
  loadConversationMembers,
  sanitizeConversationForViewer,
} from '../routes/conversations.js';
import type { ClientHub } from '../ws/clientHub.js';
import { resolveModelTarget, streamLlmReply } from './llmClient.js';

const TITLE_TIMEOUT_MS = 12000;
const MAX_TITLE_CHARS = 12;

export interface ConversationTitleJob {
  conversation: ConversationRow;
}

/**
 * 清洗模型返回的标题：去掉「标题：」前缀、引号、结尾标点，最多保留 12 个字。
 * 不足 2 个字视为无效，保留原临时标题。
 */
export function sanitizeConversationTitle(raw: string): string {
  let text = raw.trim().split(/\r?\n/)[0]?.trim() ?? '';
  text = text.replace(/^标题\s*[:：]\s*/, '');
  text = text.replace(/^["'“”‘’《》【】\s]+/, '');
  text = text.replace(/["'“”‘’《》【】\s]+$/, '');
  text = text.replace(/[。！？!?，,；;：:]+$/, '');
  const chars = Array.from(text);
  if (chars.length < 6) return '';
  // 过滤模型误返回的 "[]"、"..." 等纯符号内容
  if (!/[\p{L}\p{N}]/u.test(text)) return '';
  return chars.slice(0, MAX_TITLE_CHARS).join('');
}

export class ConversationTitleService {
  private readonly dbContext: DbContext;
  private readonly clientHub: ClientHub;
  private readonly logger: FastifyBaseLogger;
  private readonly masterKey?: string;
  private readonly timeoutMs: number;
  private readonly shutdownController = new AbortController();
  private queueTail: Promise<void> = Promise.resolve();
  private pendingCount = 0;
  private closed = false;
  public lastError: string | null = null;

  constructor(options: {
    dbContext: DbContext;
    clientHub: ClientHub;
    logger: FastifyBaseLogger;
    masterKey?: string;
    timeoutMs?: number;
  }) {
    this.dbContext = options.dbContext;
    this.clientHub = options.clientHub;
    this.logger = options.logger;
    this.masterKey = options.masterKey;
    this.timeoutMs = options.timeoutMs ?? TITLE_TIMEOUT_MS;
  }

  /** 推入后台串行队列，立即返回，不阻塞聊天主链路 */
  public enqueue(job: ConversationTitleJob): void {
    if (this.closed) return;
    this.pendingCount += 1;
    this.queueTail = this.queueTail
      .then(() => this.runJob(job))
      .catch(() => undefined)
      .finally(() => {
        this.pendingCount = Math.max(0, this.pendingCount - 1);
      });
  }

  public async waitForIdle(): Promise<void> {
    while (this.pendingCount > 0) {
      await this.queueTail;
    }
  }

  public close(): void {
    this.closed = true;
    this.shutdownController.abort();
  }

  private async runJob(job: ConversationTitleJob): Promise<void> {
    if (this.closed || this.shutdownController.signal.aborted) return;

    try {
      const rows = await this.dbContext.query<{
        title_source: 'auto' | 'manual';
        title_generated_at: Date | string | null;
        archived_at: Date | string | null;
        kind: 'dm' | 'group';
      }>(
        `SELECT title_source, title_generated_at, archived_at, kind
         FROM conversations WHERE id = $1`,
        [job.conversation.id]
      );
      const current = rows[0];
      if (
        !current ||
        current.kind !== 'dm' ||
        current.archived_at ||
        current.title_source === 'manual' ||
        current.title_generated_at
      ) {
        return;
      }

      const target = await resolveModelTarget(this.dbContext, {
        purpose: 'memory_extract',
        masterKey: this.masterKey,
      });

      // 始终用会话第一条用户消息起名；后续重试不受当前轮内容影响
      const firstUserRows = await this.dbContext.query<{ content: string }>(
        `SELECT content FROM chat_messages
         WHERE conversation_id = $1 AND sender_type = 'user'
         ORDER BY created_at ASC LIMIT 1`,
        [job.conversation.id]
      );
      const firstUserContent = firstUserRows[0]?.content.trim() ?? '';
      if (!firstUserContent || firstUserContent === IMAGE_ONLY_PLACEHOLDER) {
        return;
      }

      const res = await streamLlmReply({
        target,
        signal: this.shutdownController.signal,
        firstByteTimeoutMs: this.timeoutMs,
        dbContext: this.dbContext,
        usageContext: {
          conversationId: job.conversation.id,
          purpose: 'summary',
        },
        messages: [
          {
            role: 'system',
            content:
              '你是会话标题生成器。请根据用户的第一句话生成 6~12 个汉字的简短标题，只输出标题本身，不要引号、标点或解释。',
          },
          {
            role: 'user',
            content: `用户：${firstUserContent.slice(0, 500)}`,
          },
        ],
      });

      if (res.aborted || this.closed) return;
      const nextTitle = sanitizeConversationTitle(res.text);
      if (!nextTitle) return;

      const updated = await this.dbContext.query<
        ConversationRow & Record<string, unknown>
      >(
        `UPDATE conversations
         SET title = $1, title_generated_at = NOW(), updated_at = NOW()
         WHERE id = $2 AND title_source = 'auto' AND title_generated_at IS NULL
         RETURNING id, kind, title, created_by, group_mode, coordinator_bot_id, max_rounds, provider_id, model_name, title_source, title_generated_at, archived_at, created_at, updated_at`,
        [nextTitle, job.conversation.id]
      );
      if (!updated[0]) return;

      const members = await loadConversationMembers(
        this.dbContext,
        job.conversation.id
      );
      for (const member of members) {
        if (member.memberType !== 'user') continue;
        const dto = sanitizeConversationForViewer(
          updated[0],
          members,
          member.role ?? 'family'
        );
        if (dto) {
          this.clientHub.sendToUser(member.id, 'conversation.updated', {
            conversation: dto,
          });
        }
      }
      this.lastError = null;
    } catch (err) {
      if (this.closed) return;
      const reason = redactSensitiveText(
        err instanceof Error ? err.message : String(err)
      );
      this.lastError = reason;
      this.logger.warn(
        { conversationId: job.conversation.id, reason },
        '后台自动起标题跳过（不影响正常对话）'
      );
    }
  }
}
