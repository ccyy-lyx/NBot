import {
  ATTENTION_PROTOCOL_ERRORS,
  AttentionVisitKItemSchema,
  createSuccess,
  ErrorCode,
  UuidSchema,
} from '@nbot/shared';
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
const patchDataEpoch = z.string().min(1).max(64)
  .refine((v) => v.trim().length > 0, 'dataEpoch must not be blank').optional();
// S25：权限代只用规范十进制字符串逐字符比较，畸形、空白、前导零与非字符串统一 400，不修剪不转数字。
const patchPermissionGeneration = z.string().regex(/^(0|[1-9]\d{0,24})$/).optional();
const patch = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('ignore'), ids: z.tuple([UuidSchema]), dataEpoch: patchDataEpoch,
    permissionGeneration: patchPermissionGeneration,
  }).strict(),
  z.object({
    action: z.literal('unignore'), ids: z.tuple([UuidSchema]), dataEpoch: patchDataEpoch,
    permissionGeneration: patchPermissionGeneration,
  }).strict(),
]);
/** 单条手动标读只接受可选权限代正文；空正文/无正文沿用既有调用语义，不新增数据代正文字段。 */
const readPatch = z.object({ permissionGeneration: patchPermissionGeneration }).strict();
const preference = z.object({ quiet: z.boolean() }).strict();
const groupQuery = z.object({ ...pagination, revision: z.string().regex(/^(0|[1-9]\d{0,18})$/) }).strict();
const entrySeqSchema = z.string().regex(/^[1-9]\d{0,17}$/);
const visitIdSchema = UuidSchema.transform((id) => id.toLowerCase());
const createVisit = z.object({
  dataEpoch: z.string().min(1).max(64),
  entryId: UuidSchema.transform((id) => id.toLowerCase()),
  entrySeq: entrySeqSchema,
  sessionId: UuidSchema.transform((id) => id.toLowerCase()),
  intake: z.string().min(32).max(4096),
  selectedIds: z.array(UuidSchema.transform((id) => id.toLowerCase())).max(1000).default([]),
  lowerWatermark: z.string().regex(/^(0|[1-9]\d{0,18})$/).optional(),
  watermarkSignature: z.string().min(16).max(4096).optional(),
  watermarkSnapshotAt: z.string().min(20).max(64).optional(),
  watermarkValidUntil: z.string().min(20).max(64).optional(),
  candidateDigest: z.string().regex(/^[0-9a-f]{64}$/),
  candidateCount: z.number().int().min(0).max(10_000_000),
  candidateChunkCount: z.number().int().min(0).max(100_000),
}).strict();
const submitKChunk = z.object({
  visitId: visitIdSchema,
  chunkNo: z.number().int().min(1).max(100_000),
  pageProof: z.string().min(32).max(262_144),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  rowCount: z.number().int().min(1).max(10_000),
  ordinalStart: z.number().int().min(0).max(10_000_000),
  items: z.array(AttentionVisitKItemSchema).min(1).max(2000),
}).strict();
const acceptBatch = z.object({
  visitId: visitIdSchema,
  batchNo: z.number().int().min(1).max(1_000_000),
  pageConfirmed: z.boolean(),
  entryId: UuidSchema.transform((id) => id.toLowerCase()).optional(),
  entrySeq: entrySeqSchema.optional(),
}).strict();
const readVisit = z.object({
  visitId: visitIdSchema,
  batchNo: z.number().int().min(1).max(1_000_000),
  commitPermit: z.string().min(16).max(512),
  entrySeq: entrySeqSchema.optional(),
}).strict();
const visitStatus = z.object({
  visitId: visitIdSchema,
  batchNo: z.number().int().min(1).max(1_000_000).optional(),
  entrySeq: entrySeqSchema.optional(),
}).strict();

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

function setPageProofHeaders(reply: { header(name: string, value: string): unknown }, data: unknown): void {
  const proof = (data as { pageProof?: unknown }).pageProof;
  const expires = (data as { pageProofExpiresAt?: unknown }).pageProofExpiresAt;
  if (typeof proof === 'string') reply.header('x-nbot-page-proof', proof);
  if (typeof expires === 'string') reply.header('x-nbot-page-proof-expires-at', expires);
}

export function registerCodeAttentionRoutes(app: FastifyInstance, guards: AuthGuards, service: CodeAttentionService): void {
  const owner = { preHandler: [guards.requireOwner] };
  const base = '/api/v1/code/attention';
  app.get(base, owner, async (request, reply) => {
    const actor = requireAttentionSession(request);
    const query = parseInput(listQuery, request.query);
    const data = await service.isLegacyClientRequest(request.authUser!.id, request.headers)
      ? await service.legacyList(request.authUser!.id, query, actor)
      : await service.list(request.authUser!.id, query, actor);
    reply.header('Cache-Control', 'no-store');
    setPageProofHeaders(reply, data);
    return createSuccess(data);
  });
  app.get(`${base}/counts`, owner, async (request, reply) => {
    const actor = requireAttentionSession(request);
    const data = await service.isLegacyClientRequest(request.authUser!.id, request.headers)
      ? await service.legacyCounts(request.authUser!.id, actor)
      : await service.counts(request.authUser!.id, actor);
    reply.header('Cache-Control', 'no-store');
    setPageProofHeaders(reply, data);
    return createSuccess(data);
  });
  app.get(`${base}/groups/:id`, owner, async (request, reply) => {
    const actor = requireAttentionSession(request);
    const id = parseInput(UuidSchema, (request.params as { id: string }).id).toLowerCase();
    const query = parseInput(groupQuery, request.query);
    const data = await service.isLegacyClientRequest(request.authUser!.id, request.headers)
      ? await service.legacyGroup(request.authUser!.id, id, query, actor)
      : await service.group(request.authUser!.id, id, query, actor);
    reply.header('Cache-Control', 'no-store');
    setPageProofHeaders(reply, data);
    return createSuccess(data);
  });
  app.patch(`${base}/events`, owner, async (request) => {
    // Owner 检查已由 preHandler 完成；任何旧 read 请求（单条、多条、手动/自动）都在解析与查询前固定 422。
    const rawBody = request.body;
    if (rawBody && typeof rawBody === 'object' && (rawBody as { action?: unknown }).action === 'read') {
      // 观察到旧协议 read：保护版登记该主人当前数据代为旧端模式，随后旧端 GET/WS 使用固定检查点。
      if (request.authUser?.role === 'owner' && request.authUser.sid) {
        await service.markLegacyClient(request.authUser.id);
      }
      throw legacyReadUpgradeError();
    }
    requireAttentionSession(request);
    const { action, ids, dataEpoch, permissionGeneration } = parseInput(patch, request.body);
    // 携带权限代时数据代优先取正文原值，省略时绑定已鉴权令牌的数据代；省略权限代保持旧调用语义。
    const expectedDataEpoch = permissionGeneration !== undefined
      ? (dataEpoch ?? request.authUser!.tokenDataEpoch!)
      : dataEpoch;
    return createSuccess(await service.patch(
      request.authUser!.id, action, ids, expectedDataEpoch, permissionGeneration
    ));
  });
  app.patch(`${base}/events/:id/read`, owner, async (request) => {
    requireAttentionSession(request);
    const id = parseInput(UuidSchema, (request.params as { id: string }).id).toLowerCase();
    const { permissionGeneration } = request.body === undefined || request.body === null
      ? {}
      : parseInput(readPatch, request.body);
    // 单条手动标读沿用已鉴权令牌的数据代，不新增数据代正文字段；省略权限代保持旧调用语义。
    const expectedDataEpoch = permissionGeneration !== undefined
      ? request.authUser!.tokenDataEpoch!
      : undefined;
    return createSuccess(await service.patch(
      request.authUser!.id, 'read', [id], expectedDataEpoch, permissionGeneration
    ));
  });
  app.patch(`${base}/preferences`, owner, async (request) => {
    requireAttentionSession(request);
    const { quiet } = parseInput(preference, request.body);
    return createSuccess(await service.preference(request.authUser!.id, quiet));
  });
  app.get(`${base}/visits/capability`, owner, async (request, reply) => {
    const actor = requireAttentionSession(request);
    reply.header('Cache-Control', 'no-store');
    return createSuccess(await service.visits.capability(actor));
  });
  app.post(`${base}/visits`, owner, async (request, reply) => {
    const actor = requireAttentionSession(request);
    reply.header('Cache-Control', 'no-store');
    return createSuccess(await service.visits.create(actor, parseInput(createVisit, request.body)));
  });
  app.post(`${base}/visits/k-chunks`, owner, async (request) => {
    const actor = requireAttentionSession(request);
    return createSuccess(await service.visits.submitKChunks(actor, parseInput(submitKChunk, request.body)));
  });
  app.post(`${base}/visits/batches/accept`, owner, async (request) => {
    const actor = requireAttentionSession(request);
    return createSuccess(await service.visits.acceptBatch(actor, parseInput(acceptBatch, request.body)));
  });
  app.patch(`${base}/visits/read`, owner, async (request) => {
    const actor = requireAttentionSession(request);
    return createSuccess(await service.visits.commitRead(actor, parseInput(readVisit, request.body)));
  });
  app.post(`${base}/visits/status`, owner, async (request) => {
    const actor = requireAttentionSession(request);
    return createSuccess(await service.visits.status(actor, parseInput(visitStatus, request.body)));
  });
  app.post(`${base}/visits/close`, owner, async (request) => {
    const actor = requireAttentionSession(request);
    return createSuccess(await service.visits.close(actor, parseInput(visitStatus, request.body)));
  });
}
