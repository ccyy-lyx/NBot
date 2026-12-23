/**
 * Fastify 鉴权守卫插件（apps/server）
 * 职责：提供 requireAuth（已登录校验）、requireOwner（仅主人管理员校验）与 requireOwnerDesktop（仅有效主人桌面登录会话）三级前置钩子。
 */
import type { FastifyRequest } from 'fastify';
import { ErrorCode } from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError, authRevokedError, forbiddenError } from '../lib/errors.js';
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

/** S9：鉴权入口发现角色/登录会话已经失效时通知设备运行时清理旧代连接与会话。 */
export interface AuthInvalidationEvent {
  ownerId: string;
  sid: string | null;
  scope: 'owner' | 'session';
  reason: 'role_changed' | 'session_revoked';
}

export interface AuthGuardOptions {
  onAuthorizationInvalidated?: (event: AuthInvalidationEvent) => Promise<void> | void;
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
  signingSecret: string,
  options?: AuthGuardOptions
): AuthGuards {
  // 登记收件箱协议水位签名密钥，供 HTTP/WS 出口按当前数据库上下文签发与验签。
  registerProtocolSigningSecret(dbContext, signingSecret);
  const notifyInvalidated = async (event: AuthInvalidationEvent): Promise<void> => {
    if (!options?.onAuthorizationInvalidated) return;
    try {
      await options.onAuthorizationInvalidated(event);
    } catch {
      // 清理通知失败不覆盖原始鉴权拒绝，下一次请求或连接复验会继续收敛。
    }
  };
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
    // 先读取签名声明用于区分真实角色变化/会话吊销；不把声明当权限依据，权限以 DB 实时值为准。
    let payload: ReturnType<typeof verifyAccessToken> | null = null;
    try {
      payload = verifyAccessToken(token, signingSecret);
    } catch {
      payload = null;
    }
    let user: AuthenticatedUser;
    try {
      // 同代主人与家人等非主人主体继续走真实会话/权限门：停用、吊销与无权保持既有 401/403。
      user = await authenticateToken(dbContext, token, signingSecret);
    } catch (error) {
      if (
        error instanceof AppError &&
        error.code === ErrorCode.AUTH_REVOKED &&
        payload &&
        typeof payload.sub === 'string'
      ) {
        // 角色降级通常同时递增令牌版本/吊销会话；先核对实时角色，区分主体级降级与单会话吊销。
        let scope: 'owner' | 'session' = 'session';
        let reason: 'role_changed' | 'session_revoked' = 'session_revoked';
        if (typeof payload.role === 'string') {
          try {
            const rows = await dbContext.query<{ role: string }>(
              'SELECT role FROM users WHERE id = $1::uuid',
              [payload.sub]
            );
            if (rows[0] && rows[0].role !== payload.role) {
              scope = 'owner';
              reason = 'role_changed';
            }
          } catch {
            // 查询失败保留会话级收敛；后续连接复验与许可续租仍会复核实时角色。
          }
        }
        await notifyInvalidated({
          ownerId: payload.sub,
          sid: typeof payload.sid === 'string' ? payload.sid : null,
          scope,
          reason,
        });
      }
      throw error;
    }
    if (
      payload &&
      (payload.role !== user.role ||
        (typeof payload.sid === 'string' && user.sid && payload.sid !== user.sid))
    ) {
      if (typeof payload.sub === 'string') {
        await notifyInvalidated({
          ownerId: payload.sub,
          sid: typeof payload.sid === 'string' ? payload.sid : null,
          scope: 'owner',
          reason: 'role_changed',
        });
      }
      throw authRevokedError('账号角色或登录会话已变化，请重新登录');
    }
    request.authUser = user;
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
