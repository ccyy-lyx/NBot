/**
 * Fastify 鉴权守卫插件（apps/server）
 * 职责：提供 requireAuth（已登录校验）与 requireOwner（仅主人管理员校验）两级前置钩子。
 */
import type { FastifyRequest } from 'fastify';
import { ErrorCode } from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError, forbiddenError } from '../lib/errors.js';
import {
  authenticateToken,
  type AuthenticatedUser,
} from '../services/authService.js';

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
 * 构建绑定到当前数据库与签名密钥的鉴权守卫集合。
 */
export function createAuthGuards(
  dbContext: DbContext,
  signingSecret: string
): AuthGuards {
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
    request.authUser = await authenticateToken(dbContext, token, signingSecret);
  };

  const requireOwner = async (request: FastifyRequest): Promise<void> => {
    await requireAuth(request);
    if (request.authUser?.role !== 'owner') {
      throw forbiddenError('仅主人管理员可执行此操作');
    }
  };

  return { requireAuth, requireOwner };
}
