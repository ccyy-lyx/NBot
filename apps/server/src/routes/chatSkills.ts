/**
 * B1-4：Chat 技能包路由（apps/server）
 * 主人可增删改查；家人只读启用且非 owner_only 的文本包。
 */
import type { FastifyInstance } from 'fastify';
import {
  ChatSkillPackUpsertSchema,
  createSuccess,
  ErrorCode,
  UuidSchema,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import {
  createChatSkillPack,
  deleteChatSkillPack,
  listChatSkillPacks,
  updateChatSkillPack,
} from '../services/chatSkillPacks.js';

export function registerChatSkillRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards
): void {
  app.get(
    '/api/v1/chat/skills',
    { preHandler: [guards.requireAuth] },
    async (request) => {
      const user = request.authUser!;
      return createSuccess({
        items: await listChatSkillPacks(
          dbContext,
          user.role === 'owner' ? 'owner' : 'family'
        ),
      });
    }
  );

  app.post(
    '/api/v1/chat/skills',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      const body = ChatSkillPackUpsertSchema.parse(request.body);
      const created = await createChatSkillPack(
        dbContext,
        request.authUser!.id,
        body
      );
      return reply.status(201).send(createSuccess(created));
    }
  );

  app.patch(
    '/api/v1/chat/skills/:id',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = ChatSkillPackUpsertSchema.parse(request.body);
      const updated = await updateChatSkillPack(dbContext, id, body);
      if (!updated) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Chat skill pack ${id} not found`,
          userMessage: '未找到该技能包',
        });
      }
      return createSuccess(updated);
    }
  );

  app.delete(
    '/api/v1/chat/skills/:id',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const deleted = await deleteChatSkillPack(dbContext, id);
      if (!deleted) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Chat skill pack ${id} not found`,
          userMessage: '未找到该技能包',
        });
      }
      return createSuccess({ deletedId: id });
    }
  );
}
