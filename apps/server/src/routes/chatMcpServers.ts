/**
 * B1-4：Chat MCP 服务器管理路由（apps/server）
 * 仅主人可增删改查与探测；令牌只回显掩码，不明文返回。
 */
import type { FastifyInstance } from 'fastify';
import {
  ChatMcpServerPatchSchema,
  ChatMcpServerUpsertSchema,
  createSuccess,
  ErrorCode,
  UuidSchema,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import {
  createChatMcpServer,
  deleteChatMcpServer,
  listChatMcpServers,
  probeChatMcpServer,
  updateChatMcpServer,
} from '../services/chatMcpServers.js';

function notFound(id: string): AppError {
  return new AppError({
    statusCode: 404,
    code: ErrorCode.NOT_FOUND,
    message: `Chat MCP server ${id} not found`,
    userMessage: '未找到该 MCP 服务器',
  });
}

export function registerChatMcpServerRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards,
  masterKey?: string
): void {
  app.get(
    '/api/v1/chat/mcp/servers',
    { preHandler: [guards.requireOwner] },
    async () =>
      createSuccess({ items: await listChatMcpServers(dbContext) })
  );

  app.post(
    '/api/v1/chat/mcp/servers',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      const body = ChatMcpServerUpsertSchema.parse(request.body);
      const created = await createChatMcpServer(
        dbContext,
        request.authUser!.id,
        body,
        masterKey
      );
      return reply.status(201).send(createSuccess(created));
    }
  );

  app.patch(
    '/api/v1/chat/mcp/servers/:id',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = ChatMcpServerPatchSchema.parse(request.body);
      const updated = await updateChatMcpServer(
        dbContext,
        id,
        body,
        masterKey
      );
      if (!updated) throw notFound(id);
      return createSuccess(updated);
    }
  );

  app.delete(
    '/api/v1/chat/mcp/servers/:id',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const deleted = await deleteChatMcpServer(dbContext, id);
      if (!deleted) throw notFound(id);
      return createSuccess({ deletedId: id });
    }
  );

  app.post(
    '/api/v1/chat/mcp/servers/:id/probe',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const probed = await probeChatMcpServer(dbContext, id, masterKey);
      if (!probed) throw notFound(id);
      return createSuccess(probed);
    }
  );
}
