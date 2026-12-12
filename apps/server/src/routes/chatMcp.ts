/**
 * B1-4：MCP 探测与手动调用路由（apps/server）
 * 仅主人可用；地址与 token 由请求传入，不落库、不写日志。
 */
import type { FastifyInstance } from 'fastify';
import { createSuccess } from '@nbot/shared';
import { z } from 'zod';
import type { AuthGuards } from '../plugins/auth.js';
import {
  callMcpTool,
  listMcpTools,
  openMcpHttpSession,
} from '../services/mcpClient.js';

const McpBaseSchema = z.object({
  url: z.string().trim().url().max(2048),
  token: z.string().trim().max(4096).optional(),
});

const McpCallSchema = McpBaseSchema.extend({
  tool: z.string().trim().min(1).max(200),
  arguments: z.record(z.unknown()).default({}),
});

export function registerChatMcpRoutes(
  app: FastifyInstance,
  guards: AuthGuards
): void {
  app.post(
    '/api/v1/chat/mcp/probe',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const body = McpBaseSchema.parse(request.body);
      const session = await openMcpHttpSession(body.url, body.token);
      return createSuccess({
        url: body.url,
        tools: await listMcpTools(session),
      });
    }
  );

  app.post(
    '/api/v1/chat/mcp/call',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const body = McpCallSchema.parse(request.body);
      const session = await openMcpHttpSession(body.url, body.token);
      return createSuccess({
        tool: body.tool,
        result: await callMcpTool(session, body.tool, body.arguments),
      });
    }
  );
}
