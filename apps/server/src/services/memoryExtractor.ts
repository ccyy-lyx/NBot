/**
 * 后台静默记忆提炼队列（apps/server）
 * 职责：每轮有效对话结束后串行入队，读取 model_routes('memory_extract') 免费/低价模型提炼长期事实；
 * 内置串行队列消除并发查重/写入竞态，停机时经 AbortController 立即中止在途网络请求，任何异常仅脱敏记日志绝不打断聊天。
 */
import type { FastifyBaseLogger } from 'fastify';
import {
  redactSensitiveText,
  type BotVisibility,
  type MemoryDto,
  type MemoryTier,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import type { ConversationRow } from '../routes/conversations.js';
import { loadConversationMembers } from '../routes/conversations.js';
import type { ClientHub } from '../ws/clientHub.js';
import { resolveModelTarget, streamLlmReply } from './llmClient.js';

const EXTRACT_TIMEOUT_MS = 15000;

export interface MemoryExtractJob {
  conversation: ConversationRow;
  senderUserId: string;
  /** 绑定的助手；裸模型会话为 null */
  botId: string | null;
  userMessageId: string;
  userContent: string;
  assistantContent: string;
  /** 可选：助手可见性；若为 owner_only 严禁写入家庭共享记忆 */
  botVisibility?: BotVisibility;
  /** 可选：群聊是否包含普通家人；无家人的主人专属单人群严禁自动升级为家庭共享记忆 */
  hasFamilyMember?: boolean;
}

interface ExtractedFact {
  tier: 'private' | 'shared';
  content: string;
}

interface MemoryRow {
  id: string;
  tier: MemoryTier;
  owner_user_id: string | null;
  bot_id: string | null;
  content: string;
  source_message_id: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

/** 解析模型返回的 JSON 事实列表（容错提取代码块包裹的 JSON 数组） */
function parseExtractedFacts(raw: string): ExtractedFact[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const start = trimmed.indexOf('[');
  const end = trimmed.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) {
    return [];
  }
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
    if (!Array.isArray(parsed)) return [];
    const results: ExtractedFact[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const tier = rec.tier === 'shared' ? 'shared' : 'private';
      const content =
        typeof rec.content === 'string' ? rec.content.trim() : '';
      if (content.length >= 2 && content.length <= 500) {
        results.push({ tier, content });
      }
    }
    return results.slice(0, 3);
  } catch {
    return [];
  }
}

export class MemoryExtractor {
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
    this.timeoutMs = options.timeoutMs ?? EXTRACT_TIMEOUT_MS;
  }

  /** 将一轮对话推入串行后台静默提炼队列（立即返回，不阻塞聊天主链路且杜绝并发重复入库） */
  public enqueue(job: MemoryExtractJob): void {
    if (this.closed) return;
    this.pendingCount += 1;
    this.queueTail = this.queueTail
      .then(() => this.runJob(job))
      .catch(() => undefined)
      .finally(() => {
        this.pendingCount = Math.max(0, this.pendingCount - 1);
      });
  }

  /** 等待队列中全部提炼任务完成（供自动化测试精准断言） */
  public async waitForIdle(): Promise<void> {
    while (this.pendingCount > 0) {
      await this.queueTail;
    }
  }

  /** 停机清理：立即中止全部在途外部提炼请求，防止连接泄漏或打向已关闭数据库 */
  public close(): void {
    this.closed = true;
    this.shutdownController.abort();
  }

  private async runJob(job: MemoryExtractJob): Promise<void> {
    if (this.closed || this.shutdownController.signal.aborted) {
      return;
    }
    try {
      const target = await resolveModelTarget(this.dbContext, {
        purpose: 'memory_extract',
        masterKey: this.masterKey,
      });

      const convMembers = await loadConversationMembers(
        this.dbContext,
        job.conversation.id
      );
      const hasFamilyMember =
        job.hasFamilyMember ??
        convMembers.some((m) => m.memberType === 'user' && m.role === 'family');
      let isOwnerOnlyBot = job.botVisibility === 'owner_only';
      if (job.botId && !job.botVisibility) {
        const botVisRows = await this.dbContext.query<{ visibility: string }>(
          `SELECT visibility FROM bots WHERE id = $1`,
          [job.botId]
        );
        isOwnerOnlyBot = botVisRows[0]?.visibility === 'owner_only';
      }
      if (!job.botId) {
        isOwnerOnlyBot = false;
      }
      // 仅含普通家人且使用开放助手的家庭群才强制写入 shared；主人专属单人群或私密助手一律锁死为 private，绝不泄露给家人
      const isFamilySharedGroup =
        job.conversation.kind === 'group' && hasFamilyMember && !isOwnerOnlyBot;
      const forcePrivateOnly =
        isOwnerOnlyBot || (job.conversation.kind === 'group' && !hasFamilyMember);

      const sceneHint = isFamilySharedGroup
        ? '当前是家庭群聊，只能提取适合全家共享的长期事实（tier 固定填 "shared"），不要提取个人私密信息。'
        : forcePrivateOnly
          ? '当前为主人专属私密对话，只能提取归属发信本人的长期事实（tier 固定填 "private"），严禁输出 "shared"。'
          : '当前是个人单聊：关于本人的长期事实填 tier="private"，明确属于全家的事（如家人忌口、家庭物品位置）填 tier="shared"。';

      const res = await streamLlmReply({
        target,
        signal: this.shutdownController.signal,
        firstByteTimeoutMs: this.timeoutMs,
        dbContext: this.dbContext,
        usageContext: {
          userId: job.senderUserId,
          conversationId: job.conversation.id,
          botId: job.botId,
          purpose: 'memory',
        },
        messages: [
          {
            role: 'system',
            content:
              `你是长期记忆提炼器。请从下面对话中提炼值得长期记住的新增事实（若无值得长期记住的信息，返回空数组 []）。` +
              `${sceneHint} 严格仅输出 JSON 数组，例如 [{"tier":"shared","content":"妈妈对海鲜过敏"}]。`,
          },
          {
            role: 'user',
            content: `用户说：${job.userContent}\n助手答：${job.assistantContent}`,
          },
        ],
      });

      if (res.aborted || this.closed) {
        return;
      }

      const facts = parseExtractedFacts(res.text);
      if (facts.length === 0 || this.closed) {
        return;
      }

      const humanMemberIds = convMembers
        .filter((m) => m.memberType === 'user')
        .map((m) => m.id);

      for (const fact of facts) {
        if (this.closed) return;
        // 严格防串漏：私密助手或主人专属单人群强制收口为 private；家庭共享群强制收口为 shared
        const effectiveTier: 'private' | 'shared' = forcePrivateOnly
          ? 'private'
          : isFamilySharedGroup
            ? 'shared'
            : fact.tier;
        const ownerUserId =
          effectiveTier === 'private' ? job.senderUserId : null;

        // 串行队列内查重，防止完全相同文本重复入库
        const dup = await this.dbContext.query<{ id: string }>(
          effectiveTier === 'private'
            ? `SELECT id FROM memories WHERE deleted_at IS NULL AND tier = 'private' AND owner_user_id = $1 AND content = $2 LIMIT 1`
            : `SELECT id FROM memories WHERE deleted_at IS NULL AND tier = 'shared' AND content = $1 LIMIT 1`,
          effectiveTier === 'private'
            ? [ownerUserId, fact.content]
            : [fact.content]
        );
        if (dup.length > 0) continue;

        const inserted = await this.dbContext.query<
          MemoryRow & Record<string, unknown>
        >(
          `INSERT INTO memories (tier, owner_user_id, bot_id, content, source_message_id, created_by)
           VALUES ($1, $2, NULL, $3, $4, $5)
           RETURNING id, tier, owner_user_id, bot_id, content, source_message_id, created_by, created_at, updated_at`,
          [
            effectiveTier,
            ownerUserId,
            fact.content,
            job.userMessageId,
            job.senderUserId,
          ]
        );
        const row = inserted[0];
        const dto: MemoryDto = {
          id: row.id,
          tier: row.tier,
          ownerUserId: row.owner_user_id,
          botId: row.bot_id,
          content: row.content,
          sourceMessageId: row.source_message_id,
          createdBy: row.created_by,
          createdAt:
            row.created_at instanceof Date
              ? row.created_at.toISOString()
              : String(row.created_at),
          updatedAt:
            row.updated_at instanceof Date
              ? row.updated_at.toISOString()
              : String(row.updated_at),
        };

        // 个人私密记忆轻提示仅推给发信本人，绝不推给其他家人
        const targetUsers =
          effectiveTier === 'private' ? [job.senderUserId] : humanMemberIds;
        this.clientHub.sendToUsers(targetUsers, 'memory.extracted', {
          conversationId: job.conversation.id,
          messageId: job.userMessageId,
          memory: dto,
        });
      }
      this.lastError = null;
    } catch (err) {
      if (this.closed) return;
      // 提炼失败静默跳过并做凭据脱敏记录，绝不打断正常聊天
      const rawReason = err instanceof Error ? err.message : String(err);
      const reason = redactSensitiveText(rawReason);
      this.lastError = reason;
      this.logger.warn(
        { conversationId: job.conversation.id, reason },
        '后台静默记忆提炼跳过（不影响正常对话）'
      );
    }
  }
}
