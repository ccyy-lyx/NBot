/**
 * 单聊与群聊基础路由（apps/server）
 * 职责：批量加载会话与成员（消除 N+1）、强制私密助手隔离（含群成员脱敏与 @ 提及拦截）、幂等发送防双击、
 * 串行化单聊流式回复（带 streamId 防止新旧流交错竞态与按助手实时中断），并预留 S5/S7 扩展钩子。
 */
import type { FastifyInstance } from 'fastify';
import {
  ConversationCreateReqSchema,
  createSuccess,
  DEFAULT_GROUP_MAX_ROUNDS,
  ErrorCode,
  GroupModePatchReqSchema,
  IMAGE_ONLY_PLACEHOLDER,
  isGptImageModel,
  SendMessageReqSchema,
  UuidSchema,
  type ChatMessageDto,
  type ConversationDto,
  type ConversationMemberSummary,
  type GroupCollabStateDto,
  type GroupMode,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError, forbiddenError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import { assertImagesReadable } from '../services/imageGate.js';
import {
  resolveModelTarget,
  streamLlmReply,
  type LlmMessage,
} from '../services/llmClient.js';
import { generateGptImage } from '../services/modelProbe.js';
import { buildChatSearchSupplement } from '../services/webSearch.js';
import type { ClientHub } from '../ws/clientHub.js';
import type { BotDbRow } from './bots.js';

export interface ConversationRow {
  id: string;
  kind: 'dm' | 'group';
  title: string;
  created_by: string;
  group_mode: GroupMode;
  coordinator_bot_id: string | null;
  max_rounds: number;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface ChatMessageRow {
  id: string;
  conversation_id: string;
  sender_type: 'user' | 'bot' | 'system';
  sender_user_id: string | null;
  sender_bot_id: string | null;
  sender_name?: string | null;
  content: string;
  mentions_json: string[];
  client_msg_id: string | null;
  meta_json: Record<string, unknown>;
  created_at: Date | string;
}

/** 供 S5（三层记忆）与 S7（群聊编排）挂载的扩展钩子 */
export interface ChatRuntimeHooks {
  /** 构造发往 LLM 的额外系统记忆提示（S5 注入 buildMemoryContext） */
  buildMemoryPrompt?: (params: {
    conversation: ConversationRow;
    senderUserId: string;
    targetBot: BotDbRow;
  }) => Promise<string>;
  /** 对话结束后异步触发静默记忆提炼（S5 注入 memoryExtractor） */
  afterTurnCompleted?: (params: {
    conversation: ConversationRow;
    senderUserId: string;
    botId: string;
    userMessageId: string;
    userContent: string;
    assistantContent: string;
  }) => void;
  /** 群聊消息编排处理器（S7 注入 GroupOrchestrator） */
  handleGroupMessage?: (params: {
    conversation: ConversationRow;
    userMessage: ChatMessageDto;
    senderUserId: string;
    mentionBotIds: string[];
    triggerCollab: boolean;
  }) => Promise<{ collabRunId?: string } | void>;
  /** 群聊停止打断处理器（S7 注入 GroupOrchestrator.stopConversation） */
  stopGroupCollab?: (conversationId: string) => Promise<void>;
  /** 查询群聊活跃协作状态（S7 注入 GroupOrchestrator.getActiveState） */
  getGroupCollabState?: (conversationId: string) => GroupCollabStateDto | null;
}

interface ActiveStreamMeta {
  streamId: number;
  controller: AbortController;
  botId: string;
  isFamilyUser: boolean;
  promise: Promise<void>;
}

/**
 * 维护进行中的单聊生成状态：
 * 1) 每次生成分配递增 streamId，新流严格等待旧流收尾后再启动，避免新旧流交错覆盖；
 * 2) 记录 botId 与是否家人会话，当助手切为 owner_only 时毫秒级中断在途家人流。
 */
export class ActiveDmStreams {
  private seq = 0;
  private readonly active = new Map<string, ActiveStreamMeta>();

  public start(
    conversationId: string,
    meta: { botId: string; isFamilyUser: boolean },
    runner: (ctx: {
      signal: AbortSignal;
      streamId: number;
      isCurrent: () => boolean;
    }) => Promise<void>
  ): number {
    const prev = this.active.get(conversationId);
    if (prev) {
      prev.controller.abort();
    }

    const streamId = ++this.seq;
    const controller = new AbortController();
    const isCurrent = () => this.active.get(conversationId)?.streamId === streamId;

    // 先登记活跃句柄再启动异步任务，避免同步阶段 isCurrent() 读不到刚创建的 entry
    const entry: ActiveStreamMeta = {
      streamId,
      controller,
      botId: meta.botId,
      isFamilyUser: meta.isFamilyUser,
      promise: Promise.resolve(),
    };
    this.active.set(conversationId, entry);

    entry.promise = (async () => {
      // 等待被中止的旧流完全退出后再执行新流，杜绝消息乱序与竞态覆写
      if (prev) {
        try {
          await prev.promise;
        } catch {
          // 忽略旧流中断异常
        }
      }
      if (controller.signal.aborted || !isCurrent()) {
        return;
      }
      await runner({ signal: controller.signal, streamId, isCurrent });
    })().finally(() => {
      if (this.active.get(conversationId)?.streamId === streamId) {
        this.active.delete(conversationId);
      }
    });

    return streamId;
  }

  public abort(conversationId: string): boolean {
    const existing = this.active.get(conversationId);
    if (!existing) return false;
    existing.controller.abort();
    return true;
  }

  /** 助手设为仅主人可见或归档时，立即中断全部普通家人与该助手的在途单聊流 */
  public abortByBotForFamily(botId: string): number {
    let count = 0;
    for (const entry of this.active.values()) {
      if (entry.botId === botId && entry.isFamilyUser) {
        entry.controller.abort();
        count += 1;
      }
    }
    return count;
  }

  public abortAll(): void {
    for (const entry of this.active.values()) {
      entry.controller.abort();
    }
    this.active.clear();
  }

  /** 供集成测试等待后台流式回复收尾 */
  public async waitForIdle(conversationId: string): Promise<void> {
    const entry = this.active.get(conversationId);
    if (entry) {
      await entry.promise;
    }
  }
}

export function toChatMessageDto(row: ChatMessageRow): ChatMessageDto {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderType: row.sender_type,
    senderUserId: row.sender_user_id,
    senderBotId: row.sender_bot_id,
    senderName: row.sender_name ?? undefined,
    content: row.content,
    mentions: Array.isArray(row.mentions_json) ? row.mentions_json : [],
    clientMsgId: row.client_msg_id,
    meta: row.meta_json ?? {},
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
  };
}

/** 批量加载多个会话的成员摘要，彻底消除列表页 N+1 查询 */
export async function loadConversationMembersBatch(
  dbContext: DbContext,
  conversationIds: string[]
): Promise<Map<string, ConversationMemberSummary[]>> {
  const result = new Map<string, ConversationMemberSummary[]>();
  for (const cid of conversationIds) {
    result.set(cid, []);
  }
  if (conversationIds.length === 0) {
    return result;
  }

  const rows = await dbContext.query<{
    conversation_id: string;
    member_type: 'user' | 'bot';
    user_id: string | null;
    bot_id: string | null;
    user_name: string | null;
    user_color: string | null;
    user_role: 'owner' | 'family' | null;
    bot_name: string | null;
    bot_color: string | null;
    bot_visibility: 'owner_only' | 'family_shared' | null;
  }>(
    `SELECT cm.conversation_id, cm.member_type, cm.user_id, cm.bot_id,
            u.display_name AS user_name, u.avatar_color AS user_color, u.role AS user_role,
            b.name AS bot_name, b.avatar_color AS bot_color, b.visibility AS bot_visibility
     FROM conversation_members cm
     LEFT JOIN users u ON u.id = cm.user_id
     LEFT JOIN bots b ON b.id = cm.bot_id
     WHERE cm.conversation_id = ANY($1::uuid[])
       AND ((cm.member_type = 'user' AND u.status = 'active')
         OR (cm.member_type = 'bot' AND b.archived_at IS NULL))
     ORDER BY cm.joined_at ASC`,
    [conversationIds]
  );

  for (const r of rows) {
    const list = result.get(r.conversation_id);
    if (!list) continue;
    if (r.member_type === 'user' && r.user_id && r.user_name) {
      list.push({
        memberType: 'user',
        id: r.user_id,
        name: r.user_name,
        avatarColor: r.user_color ?? 'purple',
        role: r.user_role ?? 'family',
      });
    } else if (r.member_type === 'bot' && r.bot_id && r.bot_name) {
      list.push({
        memberType: 'bot',
        id: r.bot_id,
        name: r.bot_name,
        avatarColor: r.bot_color ?? 'teal',
        visibility: r.bot_visibility ?? 'family_shared',
      });
    }
  }
  return result;
}

/** 加载单个会话成员摘要 */
export async function loadConversationMembers(
  dbContext: DbContext,
  conversationId: string
): Promise<ConversationMemberSummary[]> {
  const map = await loadConversationMembersBatch(dbContext, [conversationId]);
  return map.get(conversationId) ?? [];
}

export function toConversationDto(
  row: ConversationRow,
  members: ConversationMemberSummary[]
): ConversationDto {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    createdBy: row.created_by,
    groupMode: row.group_mode,
    coordinatorBotId: row.coordinator_bot_id,
    maxRounds: row.max_rounds,
    members,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
  };
}

/** 校验当前用户是否为目标会话成员，返回会话行 */
export async function assertConversationMember(
  dbContext: DbContext,
  conversationId: string,
  userId: string
): Promise<ConversationRow> {
  const rows = await dbContext.query<ConversationRow & Record<string, unknown>>(
    `SELECT c.id, c.kind, c.title, c.created_by, c.group_mode, c.coordinator_bot_id, c.max_rounds, c.archived_at, c.created_at, c.updated_at
     FROM conversations c
     JOIN conversation_members cm ON cm.conversation_id = c.id
     WHERE c.id = $1 AND c.archived_at IS NULL AND cm.member_type = 'user' AND cm.user_id = $2`,
    [conversationId, userId]
  );
  const conv = rows[0];
  if (!conv) {
    throw forbiddenError('你不在该会话中或会话不存在');
  }
  return conv;
}

export function registerConversationRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards,
  clientHub: ClientHub,
  activeDmStreams: ActiveDmStreams,
  hooks: ChatRuntimeHooks,
  masterKey?: string
): void {
  // 列出当前用户参与的全部会话（批量加载成员消除 N+1；家人自动排除私密助手单聊并剔除群内私密助手信息）
  app.get(
    '/api/v1/conversations',
    { preHandler: [guards.requireAuth] },
    async (request) => {
      const user = request.authUser!;
      const rows = await dbContext.query<ConversationRow & Record<string, unknown>>(
        `SELECT c.id, c.kind, c.title, c.created_by, c.group_mode, c.coordinator_bot_id, c.max_rounds, c.archived_at, c.created_at, c.updated_at
         FROM conversations c
         JOIN conversation_members cm ON cm.conversation_id = c.id
         WHERE c.archived_at IS NULL AND cm.member_type = 'user' AND cm.user_id = $1
         ORDER BY c.updated_at DESC`,
        [user.id]
      );

      const memberMap = await loadConversationMembersBatch(
        dbContext,
        rows.map((r) => r.id)
      );

      const items: ConversationDto[] = [];
      for (const row of rows) {
        const allMembers = memberMap.get(row.id) ?? [];
        if (user.role === 'family') {
          if (
            row.kind === 'dm' &&
            allMembers.some(
              (m) => m.memberType === 'bot' && m.visibility === 'owner_only'
            )
          ) {
            continue;
          }
          // 群聊成员清单中也严禁向家人暴露已切为 owner_only 的助手，并同步隐藏失效的私密主控 ID
          const filteredMembers = allMembers.filter(
            (m) => !(m.memberType === 'bot' && m.visibility === 'owner_only')
          );
          const sanitizedRow: ConversationRow =
            row.coordinator_bot_id &&
            !filteredMembers.some(
              (m) => m.memberType === 'bot' && m.id === row.coordinator_bot_id
            )
              ? { ...row, coordinator_bot_id: null }
              : row;
          items.push(toConversationDto(sanitizedRow, filteredMembers));
        } else {
          items.push(toConversationDto(row, allMembers));
        }
      }
      return createSuccess({ items });
    }
  );

  // 新建单聊或群聊（强制成员与助手可见性硬隔离）
  app.post(
    '/api/v1/conversations',
    { preHandler: [guards.requireAuth] },
    async (request, reply) => {
      const user = request.authUser!;
      const body = ConversationCreateReqSchema.parse(request.body);

      const uniqueUserIds = Array.from(
        new Set([user.id, ...body.memberUserIds])
      );
      const uniqueBotIds = Array.from(new Set(body.botIds));

      if (
        body.kind === 'dm' &&
        (uniqueUserIds.length !== 1 || uniqueBotIds.length !== 1)
      ) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'DM conversation requires exactly 1 user and 1 bot',
          userMessage: '单聊仅支持选择 1 位助手',
        });
      }

      const userRows = await dbContext.query<{
        id: string;
        role: 'owner' | 'family';
        status: string;
      }>(
        `SELECT id, role, status FROM users WHERE id = ANY($1::uuid[]) AND status = 'active'`,
        [uniqueUserIds]
      );
      if (userRows.length !== uniqueUserIds.length) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'One or more invited users do not exist or are inactive',
          userMessage: '所选家庭成员不存在或已停用',
        });
      }
      const hasFamilyMember = userRows.some((u) => u.role === 'family');

      const botRows = await dbContext.query<BotDbRow & Record<string, unknown>>(
        `SELECT id, name, visibility, archived_at FROM bots WHERE id = ANY($1::uuid[]) AND archived_at IS NULL`,
        [uniqueBotIds]
      );
      if (botRows.length !== uniqueBotIds.length) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: 'One or more bots not found',
          userMessage: '所选 AI 助手不存在',
        });
      }

      if (
        (user.role === 'family' || hasFamilyMember) &&
        botRows.some((b) => b.visibility === 'owner_only')
      ) {
        throw forbiddenError('含普通家人的会话严禁加入「仅主人可见」助手');
      }

      if (body.kind === 'dm') {
        const existingDm = await dbContext.query<
          ConversationRow & Record<string, unknown>
        >(
          `SELECT c.id, c.kind, c.title, c.created_by, c.group_mode, c.coordinator_bot_id, c.max_rounds, c.archived_at, c.created_at, c.updated_at
           FROM conversations c
           JOIN conversation_members cu ON cu.conversation_id = c.id AND cu.member_type = 'user' AND cu.user_id = $1
           JOIN conversation_members cb ON cb.conversation_id = c.id AND cb.member_type = 'bot' AND cb.bot_id = $2
           WHERE c.kind = 'dm' AND c.archived_at IS NULL
           LIMIT 1`,
          [user.id, uniqueBotIds[0]]
        );
        if (existingDm[0]) {
          const members = await loadConversationMembers(
            dbContext,
            existingDm[0].id
          );
          return reply
            .status(200)
            .send(createSuccess(toConversationDto(existingDm[0], members)));
        }
      }

      const created = await dbContext.withTransaction(async (tx) => {
        const convRows = await tx.query<ConversationRow & Record<string, unknown>>(
          `INSERT INTO conversations (kind, title, created_by, group_mode, max_rounds)
           VALUES ($1, $2, $3, 'A', 5)
           RETURNING id, kind, title, created_by, group_mode, coordinator_bot_id, max_rounds, archived_at, created_at, updated_at`,
          [body.kind, body.title, user.id]
        );
        const conv = convRows[0];

        for (const uid of uniqueUserIds) {
          await tx.query(
            `INSERT INTO conversation_members (conversation_id, member_type, user_id)
             VALUES ($1, 'user', $2)`,
            [conv.id, uid]
          );
        }
        for (const bid of uniqueBotIds) {
          await tx.query(
            `INSERT INTO conversation_members (conversation_id, member_type, bot_id)
             VALUES ($1, 'bot', $2)`,
            [conv.id, bid]
          );
        }
        return conv;
      });

      const members = await loadConversationMembers(dbContext, created.id);
      const dto = toConversationDto(created, members);
      if (created.kind === 'group') {
        clientHub.sendToUsers(uniqueUserIds, 'conversation.created', {
          conversation: dto,
        });
      }
      return reply.status(201).send(createSuccess(dto));
    }
  );

  // 切换群聊协作模式 A/B/C、指定主控助手与调整最大轮数（所有人可切模式，仅主人可改 2~15 轮上限）
  app.patch(
    '/api/v1/conversations/:id/mode',
    { preHandler: [guards.requireAuth] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const user = request.authUser!;
      const body = GroupModePatchReqSchema.parse(request.body);
      const conv = await assertConversationMember(dbContext, id, user.id);

      if (conv.kind !== 'group') {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Cannot change group mode on DM conversation',
          userMessage: '单聊不支持切换群聊协作模式',
        });
      }

      if (body.maxRounds !== undefined && user.role !== 'owner') {
        throw forbiddenError('仅主人可调整群聊最大协作轮数');
      }

      const members = await loadConversationMembers(dbContext, id);
      const hasFamilyMember = members.some(
        (m) => m.memberType === 'user' && m.role === 'family'
      );
      const availableGroupBots = members.filter(
        (m) =>
          m.memberType === 'bot' &&
          (!hasFamilyMember || m.visibility !== 'owner_only')
      );

      let nextCoordinatorId: string | null =
        body.coordinatorBotId !== undefined
          ? body.coordinatorBotId
          : conv.coordinator_bot_id;

      if (body.groupMode === 'B') {
        if (!nextCoordinatorId) {
          throw new AppError({
            statusCode: 400,
            code: ErrorCode.VALIDATION_ERROR,
            message: 'coordinatorBotId is required for group mode B',
            userMessage: '模式 B（主控调度）必须指定一位群内主控助手',
          });
        }
        const coordInGroup = availableGroupBots.some(
          (b) => b.id === nextCoordinatorId
        );
        if (!coordInGroup) {
          throw new AppError({
            statusCode: 400,
            code: ErrorCode.VALIDATION_ERROR,
            message: 'coordinatorBotId must belong to this group conversation',
            userMessage: '所选主控助手不在本群中或不可用',
          });
        }
      } else if (nextCoordinatorId) {
        const coordValid = availableGroupBots.some(
          (b) => b.id === nextCoordinatorId
        );
        if (!coordValid) {
          nextCoordinatorId = null;
        }
      }

      const nextMaxRounds =
        body.maxRounds !== undefined
          ? body.maxRounds
          : body.groupMode !== conv.group_mode
            ? DEFAULT_GROUP_MAX_ROUNDS[body.groupMode]
            : conv.max_rounds;

      const updatedRows = await dbContext.query<
        ConversationRow & Record<string, unknown>
      >(
        `UPDATE conversations
         SET group_mode = $1,
             coordinator_bot_id = $2,
             max_rounds = $3,
             updated_at = NOW()
         WHERE id = $4
         RETURNING id, kind, title, created_by, group_mode, coordinator_bot_id, max_rounds, archived_at, created_at, updated_at`,
        [body.groupMode, nextCoordinatorId, nextMaxRounds, id]
      );

      // 切换模式或变更主控时立刻中止在途旧协作，避免旧模式继续后台发言
      if (
        body.groupMode !== conv.group_mode ||
        nextCoordinatorId !== conv.coordinator_bot_id
      ) {
        await hooks.stopGroupCollab?.(id);
      }

      const visibleMembers =
        user.role === 'family'
          ? members.filter(
              (m) => !(m.memberType === 'bot' && m.visibility === 'owner_only')
            )
          : members;
      const sanitizedUpdatedRow: ConversationRow =
        user.role === 'family' &&
        updatedRows[0].coordinator_bot_id &&
        !visibleMembers.some(
          (m) =>
            m.memberType === 'bot' &&
            m.id === updatedRows[0].coordinator_bot_id
        )
          ? { ...updatedRows[0], coordinator_bot_id: null }
          : updatedRows[0];
      const dto = toConversationDto(sanitizedUpdatedRow, visibleMembers);

      const memberUserIds = members
        .filter((m) => m.memberType === 'user')
        .map((m) => m.id);
      clientHub.sendToUsers(memberUserIds, 'conversation.mode_changed', {
        conversationId: id,
        groupMode: dto.groupMode,
        coordinatorBotId: dto.coordinatorBotId,
        maxRounds: dto.maxRounds,
      });

      return createSuccess(dto);
    }
  );

  // 查询群聊当前活跃协作状态（用于刷新页面恢复顶部协作进度胶囊）
  app.get(
    '/api/v1/conversations/:id/collab',
    { preHandler: [guards.requireAuth] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const user = request.authUser!;
      await assertConversationMember(dbContext, id, user.id);
      const active = hooks.getGroupCollabState?.(id) ?? null;
      return createSuccess({ active });
    }
  );

  // 查询会话历史消息
  app.get(
    '/api/v1/conversations/:id/messages',
    { preHandler: [guards.requireAuth] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const user = request.authUser!;
      const conv = await assertConversationMember(dbContext, id, user.id);

      if (user.role === 'family' && conv.kind === 'dm') {
        const botCheck = await dbContext.query<{ visibility: string }>(
          `SELECT b.visibility
           FROM conversation_members cm
           JOIN bots b ON b.id = cm.bot_id
           WHERE cm.conversation_id = $1 AND cm.member_type = 'bot'`,
          [id]
        );
        if (botCheck.some((b) => b.visibility === 'owner_only')) {
          throw forbiddenError('该助手已设为仅主人可见');
        }
      }

      const rows = await dbContext.query<ChatMessageRow & Record<string, unknown>>(
        `SELECT m.id, m.conversation_id, m.sender_type, m.sender_user_id, m.sender_bot_id,
                COALESCE(u.display_name, b.name, '系统') AS sender_name,
                m.content, m.mentions_json, m.client_msg_id, m.meta_json, m.created_at
         FROM chat_messages m
         LEFT JOIN users u ON u.id = m.sender_user_id
         LEFT JOIN bots b ON b.id = m.sender_bot_id
         WHERE m.conversation_id = $1
         ORDER BY m.created_at ASC`,
        [id]
      );
      return createSuccess({ items: rows.map(toChatMessageDto) });
    }
  );

  // 发送消息：空消息拦截、clientMsgId 幂等防双击、私密助手硬隔离、三端同步与串行流式推理
  app.post(
    '/api/v1/conversations/:id/messages',
    { preHandler: [guards.requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const user = request.authUser!;
      const body = SendMessageReqSchema.parse(request.body);

      const trimmed = body.content.trim();
      const images = (body.images ?? []).map((img) => ({
        mime: img.mime,
        dataBase64: img.dataBase64.replace(/\s+/g, ''),
      }));
      if (trimmed.length === 0 && images.length === 0) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.EMPTY_CONTENT,
          message: 'Message content cannot be blank',
          userMessage: '消息内容不能为空',
        });
      }
      const storedContent = trimmed || IMAGE_ONLY_PLACEHOLDER;

      const conv = await assertConversationMember(dbContext, id, user.id);
      const members = await loadConversationMembers(dbContext, id);
      const memberUserIds = members
        .filter((m) => m.memberType === 'user')
        .map((m) => m.id);

      let dmBotRow: BotDbRow | null = null;
      if (conv.kind === 'dm') {
        const botMember = members.find((m) => m.memberType === 'bot');
        if (!botMember) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: 'DM bot not found',
            userMessage: '未找到该助手',
          });
        }
        const botRows = await dbContext.query<BotDbRow & Record<string, unknown>>(
          `SELECT id, name, role_desc, avatar_color, system_prompt, visibility, provider_id, model_name, capabilities, archived_at, created_at, updated_at
           FROM bots WHERE id = $1 AND archived_at IS NULL`,
          [botMember.id]
        );
        dmBotRow = botRows[0] ?? null;
        if (!dmBotRow) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: 'DM bot archived or missing',
            userMessage: '该助手已停用或不存在',
          });
        }
        if (user.role === 'family' && dmBotRow.visibility === 'owner_only') {
          throw forbiddenError('该助手已设为仅主人可见，无法发送消息');
        }
      } else if (user.role === 'family' && body.mentionBotIds.length > 0) {
        // 群聊中家人尝试 @ 已改为仅主人可见或已归档的助手时硬拦截 403
        const mentionedBots = await dbContext.query<{
          id: string;
          visibility: string;
          archived_at: string | null;
        }>(
          `SELECT id, visibility, archived_at FROM bots WHERE id = ANY($1::uuid[])`,
          [body.mentionBotIds]
        );
        if (
          mentionedBots.length !== new Set(body.mentionBotIds).size ||
          mentionedBots.some(
            (b) => b.visibility === 'owner_only' || b.archived_at !== null
          )
        ) {
          throw forbiddenError('无权在群聊中呼叫仅主人可见或已停用的助手');
        }
      }

      if (images.length > 0) {
        await assertImagesReadable(dbContext, {
          images,
          masterKey,
          kind: conv.kind,
          dmBot: dmBotRow,
          mentionBotIds: body.mentionBotIds,
          triggerCollab: body.triggerCollab,
          memberBotIds: members
            .filter((m) => m.memberType === 'bot')
            .map((m) => m.id),
        });
      }

      const existingMsg = await dbContext.query<
        ChatMessageRow & Record<string, unknown>
      >(
        `SELECT m.id, m.conversation_id, m.sender_type, m.sender_user_id, m.sender_bot_id,
                u.display_name AS sender_name, m.content, m.mentions_json, m.client_msg_id, m.meta_json, m.created_at
         FROM chat_messages m
         LEFT JOIN users u ON u.id = m.sender_user_id
         WHERE m.conversation_id = $1 AND m.client_msg_id = $2`,
        [id, body.clientMsgId]
      );
      if (existingMsg[0]) {
        return reply
          .status(200)
          .send(
            createSuccess({
              userMessage: toChatMessageDto(existingMsg[0]),
              deduplicated: true,
            })
          );
      }

      let insertedRow: ChatMessageRow;
      try {
        const rows = await dbContext.query<
          ChatMessageRow & Record<string, unknown>
        >(
          `INSERT INTO chat_messages (conversation_id, sender_type, sender_user_id, content, mentions_json, client_msg_id, meta_json)
           VALUES ($1, 'user', $2, $3, $4::jsonb, $5, $6::jsonb)
           RETURNING id, conversation_id, sender_type, sender_user_id, sender_bot_id, content, mentions_json, client_msg_id, meta_json, created_at`,
          [
            id,
            user.id,
            storedContent,
            JSON.stringify(body.mentionBotIds),
            body.clientMsgId,
            JSON.stringify(images.length > 0 ? { images } : {}),
          ]
        );
        insertedRow = { ...rows[0], sender_name: user.displayName };
        await dbContext.query(
          `UPDATE conversations SET updated_at = NOW() WHERE id = $1`,
          [id]
        );
      } catch (err) {
        if ((err as { code?: string })?.code === '23505') {
          const dup = await dbContext.query<
            ChatMessageRow & Record<string, unknown>
          >(
            `SELECT m.id, m.conversation_id, m.sender_type, m.sender_user_id, m.sender_bot_id,
                    u.display_name AS sender_name, m.content, m.mentions_json, m.client_msg_id, m.meta_json, m.created_at
             FROM chat_messages m
             LEFT JOIN users u ON u.id = m.sender_user_id
             WHERE m.conversation_id = $1 AND m.client_msg_id = $2`,
            [id, body.clientMsgId]
          );
          if (dup[0]) {
            return reply.status(200).send(
              createSuccess({
                userMessage: toChatMessageDto(dup[0]),
                deduplicated: true,
              })
            );
          }
        }
        throw err;
      }

      const userMessage = toChatMessageDto(insertedRow);
      clientHub.sendToUsers(memberUserIds, 'chat.message', {
        conversationId: id,
        message: userMessage,
      });

      if (conv.kind === 'group') {
        const collabRes = await hooks.handleGroupMessage?.({
          conversation: conv,
          userMessage,
          senderUserId: user.id,
          mentionBotIds: body.mentionBotIds,
          triggerCollab: body.triggerCollab,
        });
        return reply.status(201).send(
          createSuccess({
            userMessage,
            collabRunId: collabRes?.collabRunId,
          })
        );
      }

      const targetBot = dmBotRow!;
      const streamId = activeDmStreams.start(
        id,
        { botId: targetBot.id, isFamilyUser: user.role === 'family' },
        async ({ signal, streamId: sid, isCurrent }) => {
          try {
            const target = await resolveModelTarget(dbContext, {
              purpose: 'chat_default',
              overrideProviderId: targetBot.provider_id,
              overrideModelName: targetBot.model_name,
              masterKey,
            });

            const memoryBlock =
              (await hooks.buildMemoryPrompt?.({
                conversation: conv,
                senderUserId: user.id,
                targetBot,
              })) ?? '';
            let systemPrompt = memoryBlock
              ? `${targetBot.system_prompt}\n\n${memoryBlock}`
              : targetBot.system_prompt;
            if (!isGptImageModel(target.modelName)) {
              const searchBlock = await buildChatSearchSupplement(
                dbContext,
                masterKey,
                trimmed
              );
              if (searchBlock) systemPrompt = `${systemPrompt}\n\n${searchBlock}`;
            }

            const historyRows = await dbContext.query<{
              sender_type: 'user' | 'bot' | 'system';
              content: string;
            }>(
              `SELECT sender_type, content FROM (
                 SELECT sender_type, content, created_at
                 FROM chat_messages
                 WHERE conversation_id = $1 AND sender_type IN ('user', 'bot')
                 ORDER BY created_at DESC LIMIT 20
               ) sub ORDER BY created_at ASC`,
              [id]
            );

            const messages: LlmMessage[] = [
              { role: 'system', content: systemPrompt },
              ...historyRows.map((h) => ({
                role: (h.sender_type === 'user' ? 'user' : 'assistant') as
                  | 'user'
                  | 'assistant',
                content: h.content,
              })),
            ];
            if (images.length > 0) {
              for (let i = messages.length - 1; i >= 0; i -= 1) {
                const item = messages[i];
                if (item?.role === 'user') {
                  messages[i] = { ...item, images };
                  break;
                }
              }
            }

            if (isGptImageModel(target.modelName)) {
              const prompt = trimmed;
              if (!prompt) {
                throw new AppError({
                  statusCode: 400,
                  code: ErrorCode.VALIDATION_ERROR,
                  message: 'Image generation needs a text prompt',
                  userMessage: '生图需要一段文字描述，请写清想画的内容。',
                });
              }
              const generated = await generateGptImage({
                baseUrl: target.baseUrl,
                apiKey: target.apiKey,
                model: target.modelName,
                prompt,
                signal,
              });
              if (signal.aborted || !isCurrent()) return;
              const finalContent = '已按你的描述生成图片';
              const saved = await dbContext.query<
                ChatMessageRow & Record<string, unknown>
              >(
                `INSERT INTO chat_messages (conversation_id, sender_type, sender_bot_id, content, meta_json)
                 VALUES ($1, 'bot', $2, $3, $4::jsonb)
                 RETURNING id, conversation_id, sender_type, sender_user_id, sender_bot_id, content, mentions_json, client_msg_id, meta_json, created_at`,
                [
                  id,
                  targetBot.id,
                  finalContent,
                  JSON.stringify({ imageGen: true, images: [generated] }),
                ]
              );
              const botMessage = toChatMessageDto({
                ...saved[0],
                sender_name: targetBot.name,
              });
              await dbContext.query(
                `UPDATE conversations SET updated_at = NOW() WHERE id = $1`,
                [id]
              );
              if (isCurrent()) {
                clientHub.sendToUsers(memberUserIds, 'chat.done', {
                  conversationId: id,
                  streamId: sid,
                  message: botMessage,
                  aborted: false,
                });
              }
              hooks.afterTurnCompleted?.({
                conversation: conv,
                senderUserId: user.id,
                botId: targetBot.id,
                userMessageId: userMessage.id,
                userContent: storedContent,
                assistantContent: finalContent,
              });
              return;
            }

            let streamed = '';
            const res = await streamLlmReply({
              target,
              messages,
              signal,
              onDelta: (delta) => {
                if (!isCurrent() || signal.aborted) return;
                streamed += delta;
                clientHub.sendToUsers(memberUserIds, 'chat.delta', {
                  conversationId: id,
                  streamId: sid,
                  botId: targetBot.id,
                  botName: targetBot.name,
                  botColor: targetBot.avatar_color,
                  delta,
                });
              },
            });

            // 若流因可见性降级或被新消息顶替，绝不向被限制端覆盖状态
            const finalContent = (res.text || streamed).trim();
            if (finalContent.length > 0 && !signal.aborted) {
              const saved = await dbContext.query<
                ChatMessageRow & Record<string, unknown>
              >(
                `INSERT INTO chat_messages (conversation_id, sender_type, sender_bot_id, content, meta_json)
                 VALUES ($1, 'bot', $2, $3, $4::jsonb)
                 RETURNING id, conversation_id, sender_type, sender_user_id, sender_bot_id, content, mentions_json, client_msg_id, meta_json, created_at`,
                [
                  id,
                  targetBot.id,
                  finalContent,
                  JSON.stringify({ aborted: res.aborted }),
                ]
              );
              const botMessage = toChatMessageDto({
                ...saved[0],
                sender_name: targetBot.name,
              });
              await dbContext.query(
                `UPDATE conversations SET updated_at = NOW() WHERE id = $1`,
                [id]
              );
              if (isCurrent()) {
                clientHub.sendToUsers(memberUserIds, 'chat.done', {
                  conversationId: id,
                  streamId: sid,
                  message: botMessage,
                  aborted: res.aborted,
                });
              }

              if (!res.aborted) {
                hooks.afterTurnCompleted?.({
                  conversation: conv,
                  senderUserId: user.id,
                  botId: targetBot.id,
                  userMessageId: userMessage.id,
                  userContent: storedContent,
                  assistantContent: finalContent,
                });
              }
            } else if (isCurrent()) {
              clientHub.sendToUsers(memberUserIds, 'chat.done', {
                conversationId: id,
                streamId: sid,
                message: null,
                aborted: true,
              });
            }
          } catch (err) {
            // 若该流已被更新的流接管或主动中止，不再下发过期报错打断新流
            if (!isCurrent() || signal.aborted) {
              return;
            }
            const appErr =
              err instanceof AppError
                ? err
                : new AppError({
                    statusCode: 503,
                    code: ErrorCode.LLM_UNAVAILABLE,
                    message: err instanceof Error ? err.message : String(err),
                    userMessage: '助手暂时开小差了，请稍后再试',
                  });
            for (const member of members) {
              if (member.memberType !== 'user') continue;
              clientHub.sendToUser(member.id, 'chat.error', {
                conversationId: id,
                streamId: sid,
                code: appErr.code,
                userMessage: appErr.userMessage,
                message:
                  member.role === 'owner' ? appErr.message : appErr.userMessage,
              });
            }
          }
        }
      );

      return reply.status(201).send(createSuccess({ userMessage, streamId }));
    }
  );

  // 立即停止当前单聊流式回复或群聊协作排队
  app.post(
    '/api/v1/conversations/:id/stop',
    { preHandler: [guards.requireAuth] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const user = request.authUser!;
      await assertConversationMember(dbContext, id, user.id);

      const dmAborted = activeDmStreams.abort(id);
      await hooks.stopGroupCollab?.(id);

      const members = await loadConversationMembers(dbContext, id);
      const userIds = members
        .filter((m) => m.memberType === 'user')
        .map((m) => m.id);
      clientHub.sendToUsers(userIds, 'chat.stopped', {
        conversationId: id,
        stoppedBy: user.id,
      });

      return createSuccess({ stopped: true, dmAborted });
    }
  );
}
