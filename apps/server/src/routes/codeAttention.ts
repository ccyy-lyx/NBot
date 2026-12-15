import { createSuccess, ErrorCode, UuidSchema } from '@nbot/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import type { CodeAttentionService } from '../services/codeAttention.js';

const pagination = {
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().int().min(1).max(100)).optional().default('30'),
  cursor: z.string().min(1).max(2048).optional(),
};
const listQuery = z.object({
  ...pagination, view: z.enum(['all', 'pending', 'recent', 'ignored']).default('all'),
  sessionId: UuidSchema.transform((id) => id.toLowerCase()).optional(),
}).strict();
const patch = z.discriminatedUnion('action', [
  z.object({ action: z.literal('read'), ids: z.array(UuidSchema).min(1).max(100) }).strict(),
  z.object({ action: z.literal('ignore'), ids: z.tuple([UuidSchema]) }).strict(),
  z.object({ action: z.literal('unignore'), ids: z.tuple([UuidSchema]) }).strict(),
]);
const preference = z.object({ quiet: z.boolean() }).strict();
const groupQuery = z.object({ ...pagination, revision: z.string().regex(/^(0|[1-9]\d{0,18})$/) }).strict();

function parseInput<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new AppError({ statusCode: 400, code: ErrorCode.VALIDATION_ERROR,
    message: 'Invalid attention request', userMessage: '收件箱请求格式有误，请检查后重试' });
}

export function registerCodeAttentionRoutes(app: FastifyInstance, guards: AuthGuards, service: CodeAttentionService): void {
  const owner = { preHandler: [guards.requireOwner] };
  const base = '/api/v1/code/attention';
  app.get(base, owner, async (request) => createSuccess(await service.list(request.authUser!.id, parseInput(listQuery, request.query))));
  app.get(`${base}/counts`, owner, async (request) => createSuccess(await service.counts(request.authUser!.id)));
  app.get(`${base}/groups/:id`, owner, async (request) => {
    const id = parseInput(UuidSchema, (request.params as { id: string }).id).toLowerCase();
    return createSuccess(await service.group(request.authUser!.id, id, parseInput(groupQuery, request.query)));
  });
  app.patch(`${base}/events`, owner, async (request) => {
    const { action, ids } = parseInput(patch, request.body);
    return createSuccess(await service.patch(request.authUser!.id, action, ids));
  });
  app.patch(`${base}/preferences`, owner, async (request) => {
    const { quiet } = parseInput(preference, request.body);
    return createSuccess(await service.preference(request.authUser!.id, quiet));
  });
}
