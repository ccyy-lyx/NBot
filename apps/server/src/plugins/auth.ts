/**
 * Fastify 鉴权守卫插件（apps/server）
 * 职责：提供 requireAuth（已登录校验）、requireOwner（仅主人管理员校验）与 requireOwnerDesktop（仅有效主人桌面登录会话）三级前置钩子。
 */
import type { FastifyRequest } from 'fastify';
import { ErrorCode } from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError, forbiddenError } from '../lib/errors.js';
import {
  authenticateToken,
  verifyAccessToken,
  type AuthenticatedUser,
} from '../services/authService.js';
import { registerProtocolSigningSecret } from '../services/codeAttentionProtocol.js';
import { ATTENTION_COMPAT_ERRORS } from '../services/codeAttentionCompatibility.js';

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthenticatedUser;
  }
}

export interface AuthGuards {
  requireAuth(request: FastifyRequest): Promise<void>;
  requireOwner(request: FastifyRequest): Promise<void>;
  requireOwnerDesktop(request: FastifyRequest): Promise<void>;
}

const LEGACY_READ_PATH = /^\/api\/v1\/code\/attention\/events\/[0-9a-f-]{36}\/read$/i;

/**
 * 旧包兼容写：真实路由与请求形状上不带显式 dataEpoch 的写入口。
 * 旧 read（PATCH 事件 action=read）保持原 422；新版手动标读与新协议带 dataEpoch 的写在请求体显式声明，不走本门。
 */
function isLegacyCompatibleWrite(request: FastifyRequest): boolean {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  const pathname = (request.url.split('?')[0] ?? '').replace(/\/+$/, '') || '/';
  if (!pathname.startsWith('/api/v1/code/')) return false;
  // 访问批次有独立的数据代/许可绑定，不走旧写兼容门。
  if (pathname.startsWith('/api/v1/code/attention/visits')) return false;
  // 新版手动标读（单条 /read）只由当前协议调用，保持真实 401/403 语义。
  if (LEGACY_READ_PATH.test(pathname)) return false;
  const body = request.body as { action?: unknown; dataEpoch?: unknown } | null | undefined;
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    if (method === 'PATCH' && pathname === '/api/v1/code/attention/events' && body.action === 'read') return false;
    // 新协议写携带当次 dataEpoch，由对应路由原子核验，不属于无代字段的旧兼容写。
    if (typeof body.dataEpoch === 'string') return false;
  }
  return true;
}

/** 过期/不明代在通用续期前固定非自动刷新拒绝；保护版旧端路由不返回可重放旧写的 401 分支。 */
function legacyDataEpochStaleError(): AppError {
  return new AppError({
    statusCode: 409,
    code: ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE,
    message: 'Legacy compatible write data epoch is stale',
    userMessage: '登录状态已过期，请重新打开页面或重新登录',
  });
}

async function readCurrentDataEpoch(dbContext: DbContext): Promise<string | null> {
  try {
    const [row] = await dbContext.query<{ data_epoch: string }>(
      `SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton`
    );
    return row?.data_epoch ?? null;
  } catch {
    // 迁移未应用或控制记录缺失时按不明代处理，不把普通请求误判为同代。
    return null;
  }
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
    if (isLegacyCompatibleWrite(request)) {
      // 旧兼容写的数据代拒绝只看真实路由/协议与签名凭据，不依赖旧端标记是否已置或是否被换代清除。
      // 验签只用于读取可信声明；过期、签名不符或不明代的凭据统一走不可自动续期的固定拒绝。
      let payload: ReturnType<typeof verifyAccessToken> | null = null;
      try {
        payload = verifyAccessToken(token, signingSecret);
      } catch {
        payload = null;
      }
      if (!payload || typeof payload.ep !== 'string') {
        throw legacyDataEpochStaleError();
      }
      const currentEpoch = await readCurrentDataEpoch(dbContext);
      // 前任代/不明代对所有主体统一走不可自动刷新拒绝；真正同代无权稍后仍由权限门返回 403。
      if (!currentEpoch || payload.ep !== currentEpoch) throw legacyDataEpochStaleError();
    }
    // 同代主人与家人等非主人主体继续走真实会话/权限门：停用、吊销与无权保持既有 401/403。
    request.authUser = await authenticateToken(dbContext, token, signingSecret);
  };

  const requireOwner = async (request: FastifyRequest): Promise<void> => {
    await requireAuth(request);
    if (request.authUser?.role !== 'owner') {
      throw forbiddenError('仅主人管理员可执行此操作');
    }
  };

  // 设备签发/取票/重配只认当前有效主人桌面登录会话：核查服务端 user_sessions.device_type=desktop
  // 与同数据代；网页、手机与家人会话一律拒绝，不信任请求自报角色或设备类型。
  const requireOwnerDesktop = async (request: FastifyRequest): Promise<void> => {
    await requireOwner(request);
    const user = request.authUser!;
    if (!user.sid) {
      throw new AppError({
        statusCode: 403,
        code: ErrorCode.FORBIDDEN,
        message: 'Owner desktop session sid is required for worker device pairing',
        userMessage: '请先在桌面端登录主人账号再配对这台电脑',
      });
    }
    const rows = await dbContext.query<{
      device_type: string;
      epoch_matches: boolean;
    }>(
      `SELECT s.device_type,
              (s.data_epoch IS NOT NULL
               AND s.data_epoch = (SELECT data_epoch FROM backup_restore_data_epoch WHERE singleton))
                AS epoch_matches
         FROM user_sessions s
        WHERE s.id = $1::uuid AND s.user_id = $2 AND s.revoked_at IS NULL`,
      [user.sid, user.id]
    );
    const session = rows[0];
    if (!session || !session.epoch_matches) {
      throw new AppError({
        statusCode: 401,
        code: ErrorCode.UNAUTHORIZED,
        message: 'Desktop session is missing or belongs to a stale data epoch',
        userMessage: '登录状态已失效，请重新登录',
      });
    }
    if (session.device_type !== 'desktop') {
      throw new AppError({
        statusCode: 403,
        code: ErrorCode.FORBIDDEN,
        message: 'Only a desktop login session may manage worker device pairing',
        userMessage: '只有主人桌面端登录可以配对这台电脑',
      });
    }
  };

  return { requireAuth, requireOwner, requireOwnerDesktop };
}
