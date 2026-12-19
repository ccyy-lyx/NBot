/**
 * Fastify 鉴权守卫插件（apps/server）
 * 职责：提供 requireAuth（已登录校验）与 requireOwner（仅主人管理员校验）两级前置钩子。
 */
import type { FastifyRequest } from 'fastify';
import { ATTENTION_COMPAT_ERRORS, ErrorCode } from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError, forbiddenError } from '../lib/errors.js';
import {
  authenticateToken,
  verifyAccessToken,
  type AuthenticatedUser,
} from '../services/authService.js';
import { registerProtocolSigningSecret } from '../services/codeAttentionProtocol.js';
import { isLegacyAttentionOwner } from '../services/codeAttentionCompatibility.js';

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthenticatedUser;
  }
}

export interface AuthGuards {
  requireAuth(request: FastifyRequest): Promise<void>;
  requireOwner(request: FastifyRequest): Promise<void>;
}

/**
 * 无显式 dataEpoch 字段的旧包兼容写：由发送时签名访问令牌绑定的当前代作为证据。
 * 旧 read 由路由统一 422；新版访问/批次在请求体显式携带 dataEpoch，不走本门。
 */
function isLegacyCompatibleWrite(request: FastifyRequest): boolean {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  const pathname = (request.url.split('?')[0] ?? '').replace(/\/+$/, '') || '/';
  if (!pathname.startsWith('/api/v1/code/')) return false;
  if (pathname.startsWith('/api/v1/code/attention/visits')) return false;
  if (method === 'PATCH' && pathname === '/api/v1/code/attention/events') {
    const body = request.body as { action?: unknown } | null | undefined;
    if (body && typeof body === 'object' && body.action === 'read') return false;
  }
  return true;
}

/** 过期/不明数据代在通用续期前固定非自动刷新拒绝；保护版旧端路由不返回可重放旧写的 401 分支。 */
function legacyDataEpochStaleError(): AppError {
  return new AppError({
    statusCode: 409,
    code: ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE,
    message: 'Legacy compatible write data epoch is stale',
    userMessage: '登录状态已过期，请重新打开页面或重新登录',
  });
}

/**
 * 构建绑定到当前数据库与签名密钥的鉴权守卫集合。
 */
export function createAuthGuards(
  dbContext: DbContext,
  signingSecret: string
): AuthGuards {
  // 登记收件箱协议水位签名密钥，供 HTTP/WS 出口按当前数据库上下文签发与验签。
  registerProtocolSigningSecret(dbContext, signingSecret);
  const requireAuth = async (request: FastifyRequest): Promise<void> => {
    const header = request.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      throw new AppError({
        statusCode: 401,
        code: ErrorCode.UNAUTHORIZED,
        message: 'Missing Authorization Bearer header',
        userMessage: '请先登录账号',
      });
    }
    const token = header.slice('Bearer '.length).trim();
    if (!token) {
      throw new AppError({
        statusCode: 401,
        code: ErrorCode.UNAUTHORIZED,
        message: 'Empty Bearer token',
        userMessage: '请先登录账号',
      });
    }
    try {
      request.authUser = await authenticateToken(dbContext, token, signingSecret);
    } catch (error) {
      if (
        error instanceof AppError && (error as AppError & { epochStale?: boolean }).epochStale === true &&
        isLegacyCompatibleWrite(request)
      ) {
        let payload: ReturnType<typeof verifyAccessToken> | null = null;
        try {
          payload = verifyAccessToken(token, signingSecret);
        } catch {
          payload = null;
        }
        if (payload?.role === 'owner' && await isLegacyAttentionOwner(dbContext, payload.sub)) {
          throw legacyDataEpochStaleError();
        }
      }
      throw error;
    }
    if (
      request.authUser.role === 'owner' && !request.authUser.tokenDataEpoch && isLegacyCompatibleWrite(request)
    ) {
      // 无数据代旧令牌本身不明代：不依赖主人是否已登记旧端，兼容写一律固定非自动刷新拒绝。
      throw legacyDataEpochStaleError();
    }
  };

  const requireOwner = async (request: FastifyRequest): Promise<void> => {
    await requireAuth(request);
    if (request.authUser?.role !== 'owner') {
      throw forbiddenError('仅主人管理员可执行此操作');
    }
  };

  return { requireAuth, requireOwner };
}
