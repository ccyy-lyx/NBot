/**
 * 助手定时推送路由（apps/server，仅主人）
 * 职责：为某个助手增删改定时任务，并列出可以接收推送的单聊和群聊。
 */
import type { FastifyInstance } from 'fastify';
import { BotScheduleUpsertSchema, createSuccess, UuidSchema } from '@nbot/shared';
import type { AuthGuards } from '../plugins/auth.js';
import type { BotScheduleRunner } from '../services/botScheduleService.js';

export function registerBotScheduleRoutes(
  app: FastifyInstance,
  guards: AuthGuards,
  runner: BotScheduleRunner
): void {
  app.get(
    '/api/v1/bots/:id/schedules',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const [items, targets] = await Promise.all([
        runner.list(id),
        runner.listTargets(id),
      ]);
      return createSuccess({ items, targets });
    }
  );

  app.post(
    '/api/v1/bots/:id/schedules',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = BotScheduleUpsertSchema.parse(request.body);
      const created = await runner.create(id, request.authUser!.id, body);
      return reply.status(201).send(createSuccess(created));
    }
  );

  app.patch(
    '/api/v1/bots/:id/schedules/:scheduleId',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id, scheduleId } = request.params as { id: string; scheduleId: string };
      UuidSchema.parse(id);
      UuidSchema.parse(scheduleId);
      const body = BotScheduleUpsertSchema.parse(request.body);
      return createSuccess(await runner.update(id, scheduleId, body));
    }
  );

  app.delete(
    '/api/v1/bots/:id/schedules/:scheduleId',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id, scheduleId } = request.params as { id: string; scheduleId: string };
      UuidSchema.parse(id);
      UuidSchema.parse(scheduleId);
      await runner.remove(id, scheduleId);
      return createSuccess({ deletedId: scheduleId });
    }
  );
}
