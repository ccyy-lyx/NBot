/**
 * 多助手管理与可见性硬隔离路由（apps/server）
 * 职责：支持主人增改删多个人设助手；普通家人查列表物理过滤全部 owner_only 助手且裁剪内部指令与模型绑定；
 * 助手切换为 owner_only 或被归档时立即中止面向家人的在途单聊流并精准广播。
 */
import type { FastifyInstance } from 'fastify';
import {
  BotPatchReqSchema,
  BotUpsertReqSchema,
  createSuccess,
  ErrorCode,
  UuidSchema,
  type AvatarColor,
  type BotAvatarId,
  type BotDto,
  type BotVisibility,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import type { ClientHub } from '../ws/clientHub.js';
import type { ActiveDmStreams } from './conversations.js';

export interface BotDbRow {
  id: string;
  name: string;
  role_desc: string;
  avatar_color: AvatarColor;
  avatar_id: BotAvatarId | null;
  system_prompt: string;
  visibility: BotVisibility;
  provider_id: string | null;
  model_name: string | null;
  capabilities: Record<string, unknown>;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export function toBotDto(row: BotDbRow): BotDto {
  return {
    id: row.id,
    name: row.name,
    roleDesc: row.role_desc,
    avatarColor: row.avatar_color,
    avatarId: row.avatar_id,
    systemPrompt: row.system_prompt,
    visibility: row.visibility,
    providerId: row.provider_id,
    modelName: row.model_name,
    capabilities: row.capabilities ?? {},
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

/** 校验绑定的模型服务商是否存在，防止外键违约抛出 500 */
async function assertProviderExists(
  dbContext: DbContext,
  providerId: string | null | undefined
): Promise<void> {
  if (!providerId) return;
  const rows = await dbContext.query<{ id: string }>(
    `SELECT id FROM provider_configs WHERE id = $1`,
    [providerId]
  );
  if (rows.length === 0) {
    throw new AppError({
      statusCode: 404,
      code: ErrorCode.NOT_FOUND,
      message: `Provider ${providerId} not found`,
      userMessage: '所选模型服务商不存在',
    });
  }
}

export function registerBotRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards,
  clientHub: ClientHub,
  activeDmStreams: ActiveDmStreams,
  onBotRestrictedForFamily?: (botId: string) => void
): void {
  // 列出可用助手：普通家人 SQL 物理排除全部 owner_only 助手，并裁剪系统指令与底层模型绑定
  app.get(
    '/api/v1/bots',
    { preHandler: [guards.requireAuth] },
    async (request) => {
      const isOwner = request.authUser!.role === 'owner';
      const rows = isOwner
        ? await dbContext.query<BotDbRow & Record<string, unknown>>(
            `SELECT id, name, role_desc, avatar_color, avatar_id, system_prompt, visibility, provider_id, model_name, capabilities, archived_at, created_at, updated_at
             FROM bots WHERE archived_at IS NULL ORDER BY created_at ASC`
          )
        : await dbContext.query<BotDbRow & Record<string, unknown>>(
            `SELECT id, name, role_desc, avatar_color, avatar_id, system_prompt, visibility, provider_id, model_name, capabilities, archived_at, created_at, updated_at
             FROM bots WHERE archived_at IS NULL AND visibility = 'family_shared' ORDER BY created_at ASC`
          );

      const items = rows.map((row) => {
        const dto = toBotDto(row);
        if (!isOwner) {
          return {
            ...dto,
            systemPrompt: '',
            providerId: null,
            modelName: null,
          };
        }
        return dto;
      });
      return createSuccess({ items });
    }
  );

  // 新建助手（仅主人）
  app.post(
    '/api/v1/bots',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      const body = BotUpsertReqSchema.parse(request.body);
      await assertProviderExists(dbContext, body.providerId);

      const rows = await dbContext.query<BotDbRow & Record<string, unknown>>(
        `INSERT INTO bots (name, role_desc, avatar_color, avatar_id, system_prompt, visibility, provider_id, model_name, capabilities)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
         RETURNING id, name, role_desc, avatar_color, avatar_id, system_prompt, visibility, provider_id, model_name, capabilities, archived_at, created_at, updated_at`,
        [
          body.name,
          body.roleDesc,
          body.avatarColor,
          body.avatarId ?? null,
          body.systemPrompt,
          body.visibility,
          body.providerId ?? null,
          body.modelName ?? null,
          JSON.stringify(body.capabilities ?? {}),
        ]
      );
      return reply.status(201).send(createSuccess(toBotDto(rows[0])));
    }
  );

  // 编辑助手（仅主人）；切为 owner_only 时立即中止面向家人的在途单聊流并广播变更
  app.patch(
    '/api/v1/bots/:id',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = BotPatchReqSchema.parse(request.body);

      const existing = await dbContext.query<BotDbRow & Record<string, unknown>>(
        `SELECT id, name, role_desc, avatar_color, avatar_id, system_prompt, visibility, provider_id, model_name, capabilities, archived_at, created_at, updated_at
         FROM bots WHERE id = $1 AND archived_at IS NULL`,
        [id]
      );
      const cur = existing[0];
      if (!cur) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Bot ${id} not found`,
          userMessage: '未找到该 AI 助手',
        });
      }

      if (body.providerId !== undefined) {
        await assertProviderExists(dbContext, body.providerId);
      }

      const nextVisibility = body.visibility ?? cur.visibility;
      const rows = await dbContext.query<BotDbRow & Record<string, unknown>>(
        `UPDATE bots
         SET name = $1,
             role_desc = $2,
             avatar_color = $3,
             avatar_id = $4,
             system_prompt = $5,
             visibility = $6,
             provider_id = $7,
             model_name = $8,
             capabilities = $9::jsonb,
             updated_at = NOW()
         WHERE id = $10
         RETURNING id, name, role_desc, avatar_color, avatar_id, system_prompt, visibility, provider_id, model_name, capabilities, archived_at, created_at, updated_at`,
        [
          body.name ?? cur.name,
          body.roleDesc ?? cur.role_desc,
          body.avatarColor ?? cur.avatar_color,
          body.avatarId !== undefined ? body.avatarId : cur.avatar_id,
          body.systemPrompt ?? cur.system_prompt,
          nextVisibility,
          body.providerId !== undefined ? body.providerId : cur.provider_id,
          body.modelName !== undefined ? body.modelName : cur.model_name,
          JSON.stringify(body.capabilities ?? cur.capabilities ?? {}),
          id,
        ]
      );

      if (nextVisibility !== cur.visibility) {
        if (nextVisibility === 'owner_only') {
          // 立刻切断该助手面向普通家人的全部在途流与群聊协作，杜绝隐藏后继续推送字块
          activeDmStreams.abortByBotForFamily(id);
          onBotRestrictedForFamily?.(id);
        }
        clientHub.broadcastAll('bot.visibility_changed', {
          botId: id,
          visibility: nextVisibility,
        });
      }

      return createSuccess(toBotDto(rows[0]));
    }
  );

  // 删除（软归档）助手（仅主人）；若原为 owner_only 仅向主人广播，绝不向家人泄露私密助手 ID
  app.delete(
    '/api/v1/bots/:id',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);

      const rows = await dbContext.query<{ id: string; visibility: BotVisibility }>(
        `UPDATE bots SET archived_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND archived_at IS NULL
         RETURNING id, visibility`,
        [id]
      );
      if (rows.length === 0) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Bot ${id} not found`,
          userMessage: '未找到该 AI 助手',
        });
      }
      activeDmStreams.abortByBotForFamily(id);
      onBotRestrictedForFamily?.(id);

      if (rows[0].visibility === 'owner_only') {
        clientHub.broadcastToRole('owner', 'bot.visibility_changed', {
          botId: id,
          visibility: 'archived',
        });
      } else {
        clientHub.broadcastAll('bot.visibility_changed', {
          botId: id,
          visibility: 'archived',
        });
      }
      return createSuccess({ deletedId: id });
    }
  );
}
