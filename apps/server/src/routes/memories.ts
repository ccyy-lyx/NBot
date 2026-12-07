/**
 * 三层长期记忆分权管理路由（apps/server）
 * 职责：严格落实 D-03 权限裁决（主人全量三层纠偏、家人仅限本人 private + shared），
 * 变更层级收窄可见范围时自动向失权端推送撤回事件，支持并发软删保护、外键存在性校验与有界安全检索。
 */
import type { FastifyInstance } from 'fastify';
import {
  createSuccess,
  ErrorCode,
  MemoryCreateReqSchema,
  MemoryTierSchema,
  MemoryUpdateReqSchema,
  UuidSchema,
  type MemoryDto,
  type MemoryTier,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError, forbiddenError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import type { ClientHub } from '../ws/clientHub.js';

const MAX_MEMORY_QUERY_LIMIT = 200;

interface MemoryJoinedRow {
  id: string;
  tier: MemoryTier;
  owner_user_id: string | null;
  owner_name: string | null;
  bot_id: string | null;
  bot_name: string | null;
  content: string;
  source_message_id: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function toMemoryDto(row: MemoryJoinedRow): MemoryDto {
  return {
    id: row.id,
    tier: row.tier,
    ownerUserId: row.owner_user_id,
    ownerName: row.owner_name,
    botId: row.bot_id,
    botName: row.bot_name,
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
}

/** 转义 ILIKE 通配符（\、%、_），防止搜索特殊字符失真 */
function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** 查询当前全部在册用户 ID 列表，按权限精确拆分「仍可见」与「已失权」接收人 */
async function resolveAuthorizedUsers(
  dbContext: DbContext,
  tier: MemoryTier,
  ownerUserId: string | null
): Promise<Set<string>> {
  const rows = await dbContext.query<{ id: string; role: 'owner' | 'family' }>(
    `SELECT id, role FROM users WHERE status = 'active'`
  );
  const allowed = new Set<string>();
  for (const u of rows) {
    if (u.role === 'owner') {
      allowed.add(u.id);
    } else if (tier === 'shared') {
      allowed.add(u.id);
    } else if (tier === 'private' && ownerUserId && u.id === ownerUserId) {
      allowed.add(u.id);
    }
  }
  return allowed;
}

/**
 * 精准同步记忆变更到多端：
 * - 若变更收窄了可见范围（如 shared -> private 或 private -> bot），向失权方仅推送 deleted（绝不携带新正文）；
 * - 向有权方去重推送 created / updated / deleted。
 */
async function notifyMemoryDiff(
  dbContext: DbContext,
  clientHub: ClientHub,
  params: {
    action: 'created' | 'updated' | 'deleted';
    memoryId: string;
    prevScope?: { tier: MemoryTier; ownerUserId: string | null };
    nextScope?: { tier: MemoryTier; ownerUserId: string | null };
    memory?: MemoryDto;
  }
): Promise<void> {
  const { action, memoryId, prevScope, nextScope, memory } = params;

  if (action === 'deleted' && prevScope) {
    const recipients = await resolveAuthorizedUsers(
      dbContext,
      prevScope.tier,
      prevScope.ownerUserId
    );
    clientHub.sendToUsers(recipients, 'memory.updated', {
      action: 'deleted',
      memoryId,
    });
    return;
  }

  if (action === 'created' && nextScope) {
    const recipients = await resolveAuthorizedUsers(
      dbContext,
      nextScope.tier,
      nextScope.ownerUserId
    );
    clientHub.sendToUsers(recipients, 'memory.updated', {
      action: 'created',
      memoryId,
      memory,
    });
    return;
  }

  if (action === 'updated' && prevScope && nextScope) {
    const prevAllowed = await resolveAuthorizedUsers(
      dbContext,
      prevScope.tier,
      prevScope.ownerUserId
    );
    const nextAllowed = await resolveAuthorizedUsers(
      dbContext,
      nextScope.tier,
      nextScope.ownerUserId
    );

    const revokedUsers: string[] = [];
    for (const uid of prevAllowed) {
      if (!nextAllowed.has(uid)) {
        revokedUsers.push(uid);
      }
    }

    if (revokedUsers.length > 0) {
      // 失权端仅收到撤回指令，不暴露修改后的敏感内容
      clientHub.sendToUsers(revokedUsers, 'memory.updated', {
        action: 'deleted',
        memoryId,
      });
    }
    clientHub.sendToUsers(nextAllowed, 'memory.updated', {
      action: 'updated',
      memoryId,
      memory,
    });
  }
}

export function registerMemoryRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards,
  clientHub: ClientHub
): void {
  // 查询三层记忆（严格按 D-03 在 SQL 层隔离权限并施加结果上限）
  app.get(
    '/api/v1/memories',
    { preHandler: [guards.requireAuth] },
    async (request) => {
      const user = request.authUser!;
      const query = request.query as {
        tier?: string;
        ownerUserId?: string;
        botId?: string;
        q?: string;
      };

      const isOwner = user.role === 'owner';
      const tierFilter = query.tier ? MemoryTierSchema.parse(query.tier) : undefined;
      const ownerFilter = query.ownerUserId
        ? UuidSchema.parse(query.ownerUserId)
        : undefined;
      const botFilter = query.botId ? UuidSchema.parse(query.botId) : undefined;

      if (!isOwner) {
        if (tierFilter === 'bot' || botFilter) {
          throw forbiddenError('家人无权查看助手专属记忆');
        }
        if (ownerFilter && ownerFilter !== user.id) {
          throw forbiddenError('家人无权查看他人的个人私密记忆');
        }
      }

      const conditions: string[] = ['m.deleted_at IS NULL'];
      const params: unknown[] = [];

      if (!isOwner) {
        params.push(user.id);
        conditions.push(
          `(m.tier = 'shared' OR (m.tier = 'private' AND m.owner_user_id = $${params.length}))`
        );
      }

      if (tierFilter) {
        params.push(tierFilter);
        conditions.push(`m.tier = $${params.length}`);
      }
      if (ownerFilter) {
        params.push(ownerFilter);
        conditions.push(`m.owner_user_id = $${params.length}`);
      }
      if (botFilter) {
        params.push(botFilter);
        conditions.push(`m.bot_id = $${params.length}`);
      }
      if (query.q && query.q.trim()) {
        params.push(`%${escapeLikePattern(query.q.trim())}%`);
        conditions.push(`m.content ILIKE $${params.length} ESCAPE '\\'`);
      }

      params.push(MAX_MEMORY_QUERY_LIMIT);
      const rows = await dbContext.query<MemoryJoinedRow & Record<string, unknown>>(
        `SELECT m.id, m.tier, m.owner_user_id, u.display_name AS owner_name,
                m.bot_id, b.name AS bot_name, m.content, m.source_message_id,
                m.created_by, m.created_at, m.updated_at
         FROM memories m
         LEFT JOIN users u ON u.id = m.owner_user_id
         LEFT JOIN bots b ON b.id = m.bot_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY m.updated_at DESC
         LIMIT $${params.length}`,
        params
      );

      return createSuccess({ items: rows.map(toMemoryDto) });
    }
  );

  // 手动新增记忆
  app.post(
    '/api/v1/memories',
    { preHandler: [guards.requireAuth] },
    async (request, reply) => {
      const user = request.authUser!;
      const body = MemoryCreateReqSchema.parse(request.body);
      const isOwner = user.role === 'owner';

      if (!isOwner && body.tier === 'bot') {
        throw forbiddenError('仅主人可维护助手专属记忆');
      }

      let ownerUserId: string | null = null;
      let botId: string | null = null;

      if (body.tier === 'private') {
        ownerUserId = body.ownerUserId ?? user.id;
        if (!isOwner && ownerUserId !== user.id) {
          throw forbiddenError('家人无权为他人写入个人私密记忆');
        }
        const exists = await dbContext.query<{ id: string }>(
          `SELECT id FROM users WHERE id = $1`,
          [ownerUserId]
        );
        if (exists.length === 0) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: 'Owner user not found for private memory',
            userMessage: '所选家庭成员不存在',
          });
        }
      } else if (body.tier === 'bot') {
        if (!body.botId) {
          throw new AppError({
            statusCode: 400,
            code: ErrorCode.VALIDATION_ERROR,
            message: 'botId is required for bot-tier memory',
            userMessage: '助手专属记忆必须选择对应的 AI 助手',
          });
        }
        botId = body.botId;
        const exists = await dbContext.query<{ id: string }>(
          `SELECT id FROM bots WHERE id = $1 AND archived_at IS NULL`,
          [botId]
        );
        if (exists.length === 0) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: 'Bot not found for bot-tier memory',
            userMessage: '所选 AI 助手不存在',
          });
        }
      }

      if (body.sourceMessageId) {
        const msgExists = await dbContext.query<{ id: string }>(
          `SELECT id FROM chat_messages WHERE id = $1`,
          [body.sourceMessageId]
        );
        if (msgExists.length === 0) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: 'Source message not found',
            userMessage: '关联来源消息不存在',
          });
        }
      }

      const inserted = await dbContext.query<{ id: string }>(
        `INSERT INTO memories (tier, owner_user_id, bot_id, content, source_message_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [
          body.tier,
          ownerUserId,
          botId,
          body.content,
          body.sourceMessageId ?? null,
          user.id,
        ]
      );

      const loaded = await dbContext.query<MemoryJoinedRow & Record<string, unknown>>(
        `SELECT m.id, m.tier, m.owner_user_id, u.display_name AS owner_name,
                m.bot_id, b.name AS bot_name, m.content, m.source_message_id,
                m.created_by, m.created_at, m.updated_at
         FROM memories m
         LEFT JOIN users u ON u.id = m.owner_user_id
         LEFT JOIN bots b ON b.id = m.bot_id
         WHERE m.id = $1`,
        [inserted[0].id]
      );
      const dto = toMemoryDto(loaded[0]);
      await notifyMemoryDiff(dbContext, clientHub, {
        action: 'created',
        memoryId: dto.id,
        nextScope: { tier: dto.tier, ownerUserId: dto.ownerUserId },
        memory: dto,
      });
      return reply.status(201).send(createSuccess(dto));
    }
  );

  // 编辑记忆内容或调整层级（补齐外键存在性校验、并发软删守卫与失权撤回通知）
  app.patch(
    '/api/v1/memories/:id',
    { preHandler: [guards.requireAuth] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const user = request.authUser!;
      const body = MemoryUpdateReqSchema.parse(request.body);
      const isOwner = user.role === 'owner';

      const rows = await dbContext.query<MemoryJoinedRow & Record<string, unknown>>(
        `SELECT m.id, m.tier, m.owner_user_id, u.display_name AS owner_name,
                m.bot_id, b.name AS bot_name, m.content, m.source_message_id,
                m.created_by, m.created_at, m.updated_at
         FROM memories m
         LEFT JOIN users u ON u.id = m.owner_user_id
         LEFT JOIN bots b ON b.id = m.bot_id
         WHERE m.id = $1 AND m.deleted_at IS NULL`,
        [id]
      );
      const cur = rows[0];
      if (!cur) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Memory ${id} not found`,
          userMessage: '未找到该条记忆',
        });
      }

      if (!isOwner) {
        if (
          cur.tier === 'bot' ||
          (cur.tier === 'private' && cur.owner_user_id !== user.id)
        ) {
          throw forbiddenError('家人无权修改他人私密记忆或助手专属记忆');
        }
        if (body.tier === 'bot') {
          throw forbiddenError('仅主人可将记忆调整为助手专属层级');
        }
      }

      const nextTier: MemoryTier = body.tier ?? cur.tier;
      let nextOwnerUserId: string | null = null;
      let nextBotId: string | null = null;

      if (nextTier === 'private') {
        nextOwnerUserId =
          body.ownerUserId !== undefined
            ? body.ownerUserId
            : cur.owner_user_id ?? user.id;
        if (!nextOwnerUserId) {
          nextOwnerUserId = user.id;
        }
        if (!isOwner && nextOwnerUserId !== user.id) {
          throw forbiddenError('家人无权将记忆归属给其他成员');
        }
        const userExists = await dbContext.query<{ id: string }>(
          `SELECT id FROM users WHERE id = $1`,
          [nextOwnerUserId]
        );
        if (userExists.length === 0) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: 'Owner user not found for private memory update',
            userMessage: '所选家庭成员不存在',
          });
        }
      } else if (nextTier === 'bot') {
        nextBotId = body.botId !== undefined ? body.botId : cur.bot_id;
        if (!nextBotId) {
          throw new AppError({
            statusCode: 400,
            code: ErrorCode.VALIDATION_ERROR,
            message: 'botId is required when tier is bot',
            userMessage: '切换为助手专属记忆时必须选择对应助手',
          });
        }
        const botExists = await dbContext.query<{ id: string }>(
          `SELECT id FROM bots WHERE id = $1 AND archived_at IS NULL`,
          [nextBotId]
        );
        if (botExists.length === 0) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: 'Bot not found or archived for bot-tier memory update',
            userMessage: '所选 AI 助手不存在或已停用',
          });
        }
      }

      const modified = await dbContext.query<{ id: string }>(
        `UPDATE memories
         SET tier = $1, owner_user_id = $2, bot_id = $3, content = $4, updated_at = NOW()
         WHERE id = $5 AND deleted_at IS NULL
         RETURNING id`,
        [
          nextTier,
          nextOwnerUserId,
          nextBotId,
          body.content ?? cur.content,
          id,
        ]
      );
      if (modified.length === 0) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Memory ${id} was deleted concurrently`,
          userMessage: '该条记忆已被删除',
        });
      }

      const updatedRows = await dbContext.query<
        MemoryJoinedRow & Record<string, unknown>
      >(
        `SELECT m.id, m.tier, m.owner_user_id, u.display_name AS owner_name,
                m.bot_id, b.name AS bot_name, m.content, m.source_message_id,
                m.created_by, m.created_at, m.updated_at
         FROM memories m
         LEFT JOIN users u ON u.id = m.owner_user_id
         LEFT JOIN bots b ON b.id = m.bot_id
         WHERE m.id = $1 AND m.deleted_at IS NULL`,
        [id]
      );
      if (updatedRows.length === 0) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Memory ${id} not found after update`,
          userMessage: '该条记忆已被删除',
        });
      }
      const dto = toMemoryDto(updatedRows[0]);
      await notifyMemoryDiff(dbContext, clientHub, {
        action: 'updated',
        memoryId: dto.id,
        prevScope: { tier: cur.tier, ownerUserId: cur.owner_user_id },
        nextScope: { tier: dto.tier, ownerUserId: dto.ownerUserId },
        memory: dto,
      });
      return createSuccess(dto);
    }
  );

  // 删除记忆（带并发软删守卫，实时对 buildMemoryContext 与多端查询生效）
  app.delete(
    '/api/v1/memories/:id',
    { preHandler: [guards.requireAuth] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const user = request.authUser!;
      const isOwner = user.role === 'owner';

      const rows = await dbContext.query<{
        id: string;
        tier: MemoryTier;
        owner_user_id: string | null;
      }>(
        `SELECT id, tier, owner_user_id FROM memories WHERE id = $1 AND deleted_at IS NULL`,
        [id]
      );
      const cur = rows[0];
      if (!cur) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Memory ${id} not found`,
          userMessage: '未找到该条记忆',
        });
      }

      if (!isOwner) {
        if (
          cur.tier === 'bot' ||
          (cur.tier === 'private' && cur.owner_user_id !== user.id)
        ) {
          throw forbiddenError('家人无权删除他人私密记忆或助手专属记忆');
        }
      }

      const deleted = await dbContext.query<{ id: string }>(
        `UPDATE memories SET deleted_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND deleted_at IS NULL
         RETURNING id`,
        [id]
      );
      if (deleted.length === 0) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Memory ${id} already deleted`,
          userMessage: '该条记忆已被删除',
        });
      }

      await notifyMemoryDiff(dbContext, clientHub, {
        action: 'deleted',
        memoryId: id,
        prevScope: { tier: cur.tier, ownerUserId: cur.owner_user_id },
      });
      return createSuccess({ deletedId: id });
    }
  );
}
