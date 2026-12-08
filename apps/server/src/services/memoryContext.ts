/**
 * 三层记忆 AI 对话层隐私硬隔离上下文构造器（apps/server）
 * 职责：服务端唯一记忆拼装入口 buildMemoryContext，严格执行项目红线 2：
 * - 单聊：仅加载「发信本人个人私密 + 家庭共享 + 公开基础档案 + 当前助手专属」，绝不读他人私密记忆；
 * - 家庭群聊：SQL 物理排除全部 tier='private' 行，privateItems 恒为空数组 []；
 * - 助手可见性二次校验：family_shared 助手绝不读取任何 owner_only 助手的专属记忆。
 */
import type { DbContext } from '../db/index.js';
import type { BotDbRow } from '../routes/bots.js';
import type { ConversationRow } from '../routes/conversations.js';

export interface MemoryContextResult {
  privateItems: string[];
  sharedItems: string[];
  botItems: string[];
  promptText: string;
}

interface ContentRow {
  content: string;
}

interface ProfileRow {
  display_name: string;
  nickname: string;
  dietary_notes: string;
  preferences: string;
  habits: string;
  important_dates: Array<{ label: string; date: string }>;
}

/**
 * 唯一受信任的对话记忆上下文构造器：严禁在任何聊天路由绕过本函数直接查 memories。
 */
export async function buildMemoryContext(
  dbContext: DbContext,
  params: {
    conversation: Pick<ConversationRow, 'id' | 'kind'>;
    senderUserId: string;
    /** 裸模型会话没有绑定助手，传 null：只读私密 + 共享 + 档案，不读助手专属 */
    targetBot: Pick<BotDbRow, 'id' | 'visibility'> | null;
  }
): Promise<MemoryContextResult> {
  const { conversation, senderUserId, targetBot } = params;

  // 1. 个人私密记忆：群聊场景强制为空数组 []，SQL 物理不查询 tier='private'
  let privateItems: string[] = [];
  if (conversation.kind === 'dm') {
    const privRows = await dbContext.query<ContentRow & Record<string, unknown>>(
      `SELECT content FROM memories
       WHERE deleted_at IS NULL AND tier = 'private' AND owner_user_id = $1
       ORDER BY updated_at DESC LIMIT 30`,
      [senderUserId]
    );
    privateItems = privRows.map((r) => r.content);
  }

  // 2. 家庭共享记忆 + 家庭成员公开基础档案（饮食忌口、偏好、称呼等）
  const sharedRows = await dbContext.query<ContentRow & Record<string, unknown>>(
    `SELECT content FROM memories
     WHERE deleted_at IS NULL AND tier = 'shared'
     ORDER BY updated_at DESC LIMIT 40`
  );

  const profileRows = await dbContext.query<ProfileRow & Record<string, unknown>>(
    `SELECT u.display_name, p.nickname, p.dietary_notes, p.preferences, p.habits, p.important_dates
     FROM member_profiles p
     JOIN users u ON u.id = p.user_id
     WHERE u.status = 'active'
     ORDER BY u.created_at ASC`
  );

  const profileSummaries: string[] = [];
  for (const p of profileRows) {
    const parts: string[] = [];
    if (p.dietary_notes.trim()) parts.push(`忌口：${p.dietary_notes.trim()}`);
    if (p.preferences.trim()) parts.push(`偏好：${p.preferences.trim()}`);
    if (p.habits.trim()) parts.push(`习惯：${p.habits.trim()}`);
    if (Array.isArray(p.important_dates) && p.important_dates.length > 0) {
      const datesText = p.important_dates
        .map((d) => `${d.label}(${d.date})`)
        .join('、');
      parts.push(`重要日期：${datesText}`);
    }
    if (parts.length > 0) {
      const who = p.nickname.trim() || p.display_name;
      profileSummaries.push(`${who}（${parts.join('；')}）`);
    }
  }

  const sharedItems = [
    ...sharedRows.map((r) => r.content),
    ...profileSummaries,
  ];

  // 3. 助手专属记忆：仅限目标助手自身，且通过 JOIN bots 校验可见性，防止 family_shared 串读 owner_only 记忆；裸模型不读
  let botItems: string[] = [];
  if (targetBot) {
    const botRows = await dbContext.query<ContentRow & Record<string, unknown>>(
      `SELECT m.content
       FROM memories m
       JOIN bots b ON b.id = m.bot_id
       WHERE m.deleted_at IS NULL
         AND b.archived_at IS NULL
         AND m.tier = 'bot'
         AND m.bot_id = $1
         AND b.visibility = $2
       ORDER BY m.updated_at DESC LIMIT 20`,
      [targetBot.id, targetBot.visibility]
    );
    botItems = botRows.map((r) => r.content);
  }

  // 4. 组装发往大模型的结构化隔离提示块
  const sections: string[] = [];
  if (sharedItems.length > 0) {
    sections.push(
      `【家庭共享记忆与公开档案】\n${sharedItems.map((x) => `- ${x}`).join('\n')}`
    );
  }
  if (privateItems.length > 0) {
    sections.push(
      `【当前发信人个人私密记忆（仅限本单聊使用，严禁在群聊或他人对话泄露）】\n${privateItems.map((x) => `- ${x}`).join('\n')}`
    );
  }
  if (botItems.length > 0) {
    sections.push(
      `【当前助手专属工作规范】\n${botItems.map((x) => `- ${x}`).join('\n')}`
    );
  }
  if (conversation.kind === 'group') {
    sections.push(
      '【隐私隔离规则】当前为家庭群聊，你没有任何成员的个人私密记录；如被问及未在共享记忆中出现的个人私密信息，请明确回答不知道或无相关记录。'
    );
  }

  return {
    privateItems,
    sharedItems,
    botItems,
    promptText: sections.join('\n\n'),
  };
}
