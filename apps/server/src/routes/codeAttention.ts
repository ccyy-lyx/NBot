import { ATTENTION_PROTOCOL_ERRORS, createSuccess, ErrorCode, UuidSchema } from '@nbot/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import type { CodeAttentionService } from '../services/codeAttention.js';
import type { AttentionProtocolActor } from '../services/codeAttentionProtocol.js';

const pagination = {
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().int().min(1).max(100)).optional().default('30'),
  cursor: z.string().min(1).max(2048).optional(),
};
const listQuery = z.object({
  ...pagination, view: z.enum(['all', 'pending', 'recent', 'ignored']).default('all'),
  sessionId: UuidSchema.transform((id) => id.toLowerCase()).optional(),
}).strict();
const patch = z.discriminatedUnion('action', [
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

/** 旧版手动/自动 read 在 Owner 检查后、目标查询前统一拒绝：固定结果且零读取/写/派生/实时副作用。 */
function legacyReadUpgradeError(): AppError {
  return new AppError({
    statusCode: 422,
    code: ATTENTION_PROTOCOL_ERRORS.ATTENTION_READ_CLIENT_UPGRADE,
    message: 'Legacy attention read is disabled; use PATCH /events/:id/read',
    userMessage: '请更新 NBot，或打开同一服务地址的新版网页标读',
  });
}

/** 无 sid 的旧访问令牌走明确升级/刷新引导，不能认领未绑定登录。 */
function requireAttentionSession(request: FastifyRequest): AttentionProtocolActor {
  const user = request.authUser!;
  if (!user.sid || !user.tokenDataEpoch) {
    throw new AppError({
      statusCode: 422,
      code: ATTENTION_PROTOCOL_ERRORS.ATTENTION_SESSION_UPGRADE,
      message: 'Attention protocol requires a session- and data-epoch-bound access token',
      userMessage: '登录状态需要升级，请刷新页面或重新登录后继续',
    });
  }
  return {
    subjectId: user.id,
    sid: user.sid,
    role: user.role,
    tokenVersion: user.tokenVersion,
  };
}

export function registerCodeAttentionRoutes(app: FastifyInstance, guards: AuthGuards, service: CodeAttentionService): void {
  const owner = { preHandler: [guards.requireOwner] };
  const base = '/api/v1/code/attention';
  app.get(base, owner, async (request, reply) => {
    const actor = requireAttentionSession(request);
    reply.header('Cache-Control', 'no-store');
    return createSuccess(await service.list(request.authUser!.id, parseInput(listQuery, request.query), actor));
  });
  app.get(`${base}/counts`, owner, async (request, reply) => {
    const actor = requireAttentionSession(request);
    reply.header('Cache-Control', 'no-store');
    return createSuccess(await service.counts(request.authUser!.id, actor));
  });
  app.get(`${base}/groups/:id`, owner, async (request, reply) => {
    const actor = requireAttentionSession(request);
    const id = parseInput(UuidSchema, (request.params as { id: string }).id).toLowerCase();
    reply.header('Cache-Control', 'no-store');
    return createSuccess(await service.group(request.authUser!.id, id, parseInput(groupQuery, request.query), actor));
  });
  app.patch(`${base}/events`, owner, async (request) => {
    // Owner 检查已由 preHandler 完成；任何旧 read 请求（单条、多条、手动/自动）都在解析与查询前固定 422。
    const rawBody = request.body;
    if (rawBody && typeof rawBody === 'object' && (rawBody as { action?: unknown }).action === 'read') {
      throw legacyReadUpgradeError();
    }
    requireAttentionSession(request);
    const { action, ids } = parseInput(patch, request.body);
    return createSuccess(await service.patch(request.authUser!.id, action, ids));
  });
  app.patch(`${base}/events/:id/read`, owner, async (request) => {
    requireAttentionSession(request);
    const id = parseInput(UuidSchema, (request.params as { id: string }).id).toLowerCase();
    return createSuccess(await service.patch(request.authUser!.id, 'read', [id]));
  });
  app.patch(`${base}/preferences`, owner, async (request) => {
    requireAttentionSession(request);
    const { quiet } = parseInput(preference, request.body);
    return createSuccess(await service.preference(request.authUser!.id, quiet));
  });
}
