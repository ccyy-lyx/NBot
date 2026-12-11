/**
 * B1-1：Chat 长对话压缩与中文历史检索（apps/server）
 * 职责：按会话把较早消息压缩成摘要，保留最近原文；原始 chat_messages 不删除。
 * 摘要失败只记录日志，不阻塞当前对话；旧摘要保留，避免凭空丢上下文。
 */
import type {
  ChatConversationSummaryDto,
  ChatSearchHitDto,
  ChatUsagePurpose,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { streamLlmReply, type ResolvedModelTarget } from './llmClient.js';

export const DM_RECENT_LIMIT = 20;
export const GROUP_RECENT_LIMIT = 24;
export const SUMMARY_MIN_NEW_MESSAGES = 16;
export const SUMMARY_MIN_NEW_CHARS = 6000;
export const SUMMARY_MAX_CHARS = 1400;

const SUMMARY_SYSTEM_PROMPT = [
  '你是 NBot 的对话压缩管家。请把较早的聊天记录压缩成一份可供后续助手直接使用的中文摘要。',
  '要求：',
  '1. 只保留对后续对话有用的事实、决定、约定、待办、偏好和未解决问题。',
  '2. 保留关键人名、日期、数字、文件路径、链接；不要编造。',
  '3. 不要加入评价、建议或新事实。',
  '4. 如果已有旧摘要，把它和新记录合并、去重，并保持时间顺序。',
  '5. 输出四段：已确认事实/决定；未完成事项；关键上下文；参与者偏好与约定。',
  '6. 总长度不超过 1200 个汉字。',
].join('\n');

interface SummaryRow {
  [key: string]: unknown;
  conversation_id: string;
  summary: string;
  covered_until_message_id: string | null;
  covered_until_created_at: Date | string;
  covered_message_count: number;
  model: string | null;
  updated_at: Date | string;
}

export interface SummaryMessageRow {
  [key: string]: unknown;
  id: string;
  sender_type: 'user' | 'bot' | 'system';
  sender_name: string | null;
  sender_bot_id: string | null;
  content: string;
  created_at: Date | string;
}

const inFlight = new Set<string>();

function asIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max).trimEnd()}…`;
}

export function toChatConversationSummaryDto(
  row: SummaryRow
): ChatConversationSummaryDto {
  return {
    conversationId: row.conversation_id,
    summary: row.summary,
    coveredUntilMessageId: row.covered_until_message_id,
    coveredUntilCreatedAt: asIso(row.covered_until_created_at),
    coveredMessageCount: row.covered_message_count,
    model: row.model,
    updatedAt: asIso(row.updated_at),
  };
}

export async function getConversationSummary(
  dbContext: DbContext,
  conversationId: string
): Promise<ChatConversationSummaryDto | null> {
  const rows = await dbContext.query<SummaryRow>(
    `SELECT conversation_id, summary, covered_until_message_id,
            covered_until_created_at, covered_message_count, model, updated_at
     FROM chat_conversation_summaries
     WHERE conversation_id = $1`,
    [conversationId]
  );
  return rows[0] ? toChatConversationSummaryDto(rows[0]) : null;
}

/**
 * 读取摘要 + 摘要覆盖位置之后的消息。
 * 没有摘要时等价于原来的“最近 N 条原文”。
 */
export async function loadSummaryContext(
  dbContext: DbContext,
  conversationId: string,
  recentLimit: number
): Promise<{
  summary: ChatConversationSummaryDto | null;
  rows: SummaryMessageRow[];
}> {
  const summaryRows = await dbContext.query<SummaryRow>(
    `SELECT conversation_id, summary, covered_until_message_id,
            covered_until_created_at, covered_message_count, model, updated_at
     FROM chat_conversation_summaries
     WHERE conversation_id = $1`,
    [conversationId]
  );
  const summary = summaryRows[0]
    ? toChatConversationSummaryDto(summaryRows[0])
    : null;

  const params: unknown[] = [conversationId];
  let afterClause = '';
  if (summary) {
    params.push(summary.coveredUntilCreatedAt);
    afterClause = `AND m.created_at > $2`;
  }
  params.push(recentLimit);

  const rows = await dbContext.query<SummaryMessageRow>(
    `SELECT id, sender_type, sender_name, sender_bot_id, content, created_at
     FROM (
       SELECT m.id,
              m.sender_type,
              COALESCE(u.display_name, b.name, '系统') AS sender_name,
              m.sender_bot_id,
              m.content,
              m.created_at
       FROM chat_messages m
       LEFT JOIN users u ON u.id = m.sender_user_id
       LEFT JOIN bots b ON b.id = m.sender_bot_id
       WHERE m.conversation_id = $1
         AND m.sender_type IN ('user', 'bot')
         ${afterClause}
       ORDER BY m.created_at DESC
       LIMIT $${params.length}
     ) sub
     ORDER BY created_at ASC`,
    params
  );

  return { summary, rows };
}

export function buildSummaryPrompt(
  previousSummary: string | null,
  messages: SummaryMessageRow[]
): string {
  const lines: string[] = [];
  if (previousSummary?.trim()) {
    lines.push('已有摘要（覆盖更早内容）：');
    lines.push(clip(previousSummary.trim(), SUMMARY_MAX_CHARS));
    lines.push('');
  }
  lines.push('需要合并的新记录：');
  for (const message of messages) {
    const role =
      message.sender_type === 'user'
        ? `用户 ${message.sender_name ?? '成员'}`
        : `助手 ${message.sender_name ?? 'AI'}`;
    const time = asIso(message.created_at).replace('T', ' ').slice(0, 16);
    lines.push(`[${time}] ${role}：${message.content}`);
  }
  lines.push('');
  lines.push('请输出合并后的中文摘要。');
  return lines.join('\n');
}

export interface MaybeSummarizeOptions {
  conversationId: string;
  /** dm 用 20 条原文，group 用 24 条 */
  recentLimit: number;
  target: ResolvedModelTarget;
  signal?: AbortSignal;
}

/**
 * 尝试压缩较早消息。触发条件：
 * - 超出最近原文窗口后，还有至少 16 条、6000 字符的新消息；
 * - 同一会话同一时间只允许一个摘要任务。
 * 失败时保留旧摘要并返回 false，不抛出到聊天主链路。
 */
export async function maybeSummarizeConversation(
  dbContext: DbContext,
  options: MaybeSummarizeOptions
): Promise<boolean> {
  const { conversationId, recentLimit, target, signal } = options;
  if (inFlight.has(conversationId)) return false;
  inFlight.add(conversationId);
  try {
    const existingRows = await dbContext.query<SummaryRow>(
      `SELECT conversation_id, summary, covered_until_message_id,
              covered_until_created_at, covered_message_count, model, updated_at
       FROM chat_conversation_summaries
       WHERE conversation_id = $1`,
      [conversationId]
    );
    const existing = existingRows[0] ?? null;

    const params: unknown[] = [conversationId];
    let afterClause = '';
    if (existing) {
      params.push(existing.covered_until_created_at);
      afterClause = `AND m.created_at > $2`;
    }
    const rows = await dbContext.query<SummaryMessageRow>(
      `SELECT m.id,
              m.sender_type,
              COALESCE(u.display_name, b.name, '系统') AS sender_name,
              m.sender_bot_id,
              m.content,
              m.created_at
       FROM chat_messages m
       LEFT JOIN users u ON u.id = m.sender_user_id
       LEFT JOIN bots b ON b.id = m.sender_bot_id
       WHERE m.conversation_id = $1
         AND m.sender_type IN ('user', 'bot')
         ${afterClause}
       ORDER BY m.created_at ASC`,
      params
    );

    if (rows.length <= recentLimit + SUMMARY_MIN_NEW_MESSAGES - 1) return false;
    const toSummarize = rows.slice(0, rows.length - recentLimit);
    const chars = toSummarize.reduce((sum, row) => sum + row.content.length, 0);
    if (
      toSummarize.length < SUMMARY_MIN_NEW_MESSAGES ||
      chars < SUMMARY_MIN_NEW_CHARS
    ) {
      return false;
    }

    const prompt = buildSummaryPrompt(
      existing?.summary ?? null,
      toSummarize
    );
    const result = await streamLlmReply({
      target,
      messages: [
        { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
      signal,
      dbContext,
      usageContext: {
        purpose: 'summary' as ChatUsagePurpose,
        conversationId,
        userId: null,
        botId: null,
      },
    });
    if (result.aborted) return false;
    const summary = clip(result.text.trim(), SUMMARY_MAX_CHARS);
    if (!summary) return false;

    const last = toSummarize[toSummarize.length - 1]!;
    const coveredMessageCount =
      (existing?.covered_message_count ?? 0) + toSummarize.length;
    await dbContext.query(
      `INSERT INTO chat_conversation_summaries
         (conversation_id, summary, covered_until_message_id,
          covered_until_created_at, covered_message_count, model, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (conversation_id) DO UPDATE SET
         summary = EXCLUDED.summary,
         covered_until_message_id = EXCLUDED.covered_until_message_id,
         covered_until_created_at = EXCLUDED.covered_until_created_at,
         covered_message_count = EXCLUDED.covered_message_count,
         model = EXCLUDED.model,
         updated_at = NOW()`,
      [
        conversationId,
        summary,
        last.id,
        last.created_at,
        coveredMessageCount,
        target.modelName,
      ]
    );
    return true;
  } catch {
    // 摘要失败不阻塞聊天；保留旧摘要，下一轮继续尝试。
    return false;
  } finally {
    inFlight.delete(conversationId);
  }
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export function buildSearchSnippet(content: string, query: string): string {
  const plain = content.replace(/\s+/g, ' ').trim();
  if (!plain) return '';
  const lower = plain.toLowerCase();
  const needle = query.toLowerCase();
  const index = lower.indexOf(needle);
  if (index < 0) return clip(plain, 160);
  const start = Math.max(0, index - 50);
  const end = Math.min(plain.length, index + needle.length + 90);
  return `${start > 0 ? '…' : ''}${plain.slice(start, end)}${
    end < plain.length ? '…' : ''
  }`;
}

export interface SearchChatOptions {
  query: string;
  userId: string;
  conversationId?: string;
  limit?: number;
}

export async function searchChatMessages(
  dbContext: DbContext,
  options: SearchChatOptions
): Promise<ChatSearchHitDto[]> {
  const query = options.query.trim();
  if (!query) return [];
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
  const params: unknown[] = [options.userId, `%${escapeLikePattern(query)}%`];
  let conversationClause = '';
  if (options.conversationId) {
    params.push(options.conversationId);
    conversationClause = `AND m.conversation_id = $${params.length}`;
  }
  params.push(limit);

  const rows = await dbContext.query<{
    id: string;
    conversation_id: string;
    conversation_title: string;
    sender_type: 'user' | 'bot' | 'system';
    sender_name: string | null;
    content: string;
    created_at: Date | string;
  }>(
    `SELECT m.id,
            m.conversation_id,
            c.title AS conversation_title,
            m.sender_type,
            COALESCE(u.display_name, b.name, '系统') AS sender_name,
            m.content,
            m.created_at
     FROM chat_messages m
     JOIN conversations c ON c.id = m.conversation_id
     JOIN conversation_members cm
       ON cm.conversation_id = m.conversation_id
      AND cm.member_type = 'user'
      AND cm.user_id = $1
     LEFT JOIN users u ON u.id = m.sender_user_id
     LEFT JOIN bots b ON b.id = m.sender_bot_id
     WHERE m.sender_type IN ('user', 'bot')
       AND c.archived_at IS NULL
       AND m.content ILIKE $2 ESCAPE '\\'
       ${conversationClause}
     ORDER BY m.created_at DESC
     LIMIT $${params.length}`,
    params
  );

  return rows.map((row) => ({
    messageId: row.id,
    conversationId: row.conversation_id,
    conversationTitle: row.conversation_title,
    senderType: row.sender_type,
    senderName: row.sender_name ?? '系统',
    content: row.content,
    snippet: buildSearchSnippet(row.content, query),
    createdAt: asIso(row.created_at),
  }));
}
