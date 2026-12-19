/**
 * 令牌签发、校验与成员鉴权服务（apps/server）
 * 职责：使用 Node 原生 HMAC-SHA256 签发/校验 JWT（载荷含 sub、role、tv），并实时核验数据库 status 与 token_version。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AvatarColor, UserRole, UserSummary } from '@nbot/shared';
import { ErrorCode } from '@nbot/shared';
import type { DbContext, DbTx } from '../db/index.js';
import { sha256Hex } from '../lib/crypto.js';
import { AppError, authRevokedError } from '../lib/errors.js';
import { computePermissionGeneration } from './codeAttentionProtocol.js';

/** 访问令牌默认有效期（7 天，成员被移除时由 token_version 毫秒级提前吊销） */
const ACCESS_TOKEN_TTL_SECONDS = 7 * 24 * 3600;
const SID_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface JwtPayload {
  sub: string;
  role: UserRole;
  /** 对应 users.token_version，用于成员移除/停用秒级吊销 */
  tv: number;
  /** M2 S19：签发时绑定的 user_sessions.id；旧令牌缺失时走显式升级/刷新引导。 */
  sid?: string;
  /** M2 S19：签发时所属数据代；恢复换代后旧代令牌不得继续使用。 */
  ep?: string;
  /** M2 S21：新协议刷新沿用的原意图标识；旧协议令牌无此声明。 */
  intentId?: string;
  iat: number;
  exp: number;
}

export interface AuthenticatedUser extends UserSummary {
  tokenVersion: number;
  /** 当前访问令牌绑定的登录会话；旧令牌为空，不能认领未绑定登录。 */
  sid: string | null;
  /** 当前数据库数据代；旧令牌仅作只读兼容展示，协议路由需新登录凭据。 */
  dataEpoch: string | null;
  /** 访问令牌自身绑定的数据代；缺失表示未绑定数据代的旧/过渡令牌。 */
  tokenDataEpoch: string | null;
  /** 当前单调权限代（十进制字符串）；用于水位签名与实时门。 */
  permissionGeneration: string | null;
}

export interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string | null;
  role: UserRole;
  status: 'active' | 'disabled' | 'removed';
  token_version: number;
  avatar_color: AvatarColor;
  created_at: Date | string;
}

/** 成员数据清空钩子：后续 M2/M3 注册清理单聊与个人私密记忆的事务内动作 */
export type UserPurgeHook = (tx: DbTx, userId: string) => Promise<void>;

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, 'base64url').toString('utf8');
}

/** 仅限非生产且使用内存/本地测试驱动时的进程级随机密钥（严禁硬编码静态字符串） */
let ephemeralDevKey: string | null = null;

/**
 * 获取 JWT 签名密钥；生产环境或真实 PostgreSQL 部署缺失密钥时立即抛错阻断启动。
 */
export function resolveSigningSecret(
  configured?: string,
  driver: 'postgres' | 'pglite' = 'pglite'
): string {
  const secret = configured ?? process.env.JWT_SECRET;
  const minLen = process.env.NODE_ENV === 'production' ? 16 : 8;
  if (secret && secret.trim().length >= minLen) {
    return secret;
  }
  if (process.env.NODE_ENV === 'production' || driver === 'postgres') {
    throw new Error(
      '生产或 PostgreSQL 环境必须配置强签名密钥 JWT_SECRET（至少 16 字符）'
    );
  }
  if (!ephemeralDevKey) {
    ephemeralDevKey = randomBytes(32).toString('hex');
  }
  return ephemeralDevKey;
}

/** 签发标准 HS256 JWT */
export function signAccessToken(
  payload: { sub: string; role: UserRole; tv: number; sid?: string; ep?: string; intentId?: string },
  secret: string,
  ttlSeconds = ACCESS_TOKEN_TTL_SECONDS
): string {
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const fullPayload: JwtPayload = {
    sub: payload.sub,
    role: payload.role,
    tv: payload.tv,
    ...(payload.sid ? { sid: payload.sid } : {}),
    ...(payload.ep ? { ep: payload.ep } : {}),
    ...(payload.intentId ? { intentId: payload.intentId } : {}),
    iat: now,
    exp: now + ttlSeconds,
  };
  const bodyB64 = base64UrlEncode(JSON.stringify(fullPayload));
  const sig = createHmac('sha256', secret)
    .update(`${headerB64}.${bodyB64}`)
    .digest('base64url');
  return `${headerB64}.${bodyB64}.${sig}`;
}

/** 校验 HS256 JWT 签名与过期时间 */
export function verifyAccessToken(token: string, secret: string): JwtPayload {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new AppError({
      statusCode: 401,
      code: ErrorCode.UNAUTHORIZED,
      message: 'Malformed JWT token',
      userMessage: '登录状态已失效，请重新登录',
    });
  }
  const [headerB64, bodyB64, sigB64] = parts;
  const expectedSig = createHmac('sha256', secret)
    .update(`${headerB64}.${bodyB64}`)
    .digest();
  const actualSig = Buffer.from(sigB64, 'base64url');

  if (
    expectedSig.length !== actualSig.length ||
    !timingSafeEqual(expectedSig, actualSig)
  ) {
    throw new AppError({
      statusCode: 401,
      code: ErrorCode.UNAUTHORIZED,
      message: 'Invalid JWT signature',
      userMessage: '登录状态已失效，请重新登录',
    });
  }

  let parsed: JwtPayload;
  try {
    parsed = JSON.parse(base64UrlDecode(bodyB64)) as JwtPayload;
  } catch {
    throw new AppError({
      statusCode: 401,
      code: ErrorCode.UNAUTHORIZED,
      message: 'Corrupted JWT payload',
      userMessage: '登录状态已失效，请重新登录',
    });
  }

  const now = Math.floor(Date.now() / 1000);
  if (
    !parsed.sub ||
    typeof parsed.tv !== 'number' ||
    typeof parsed.exp !== 'number' ||
    parsed.exp <= now
  ) {
    throw new AppError({
      statusCode: 401,
      code: ErrorCode.UNAUTHORIZED,
      message: 'Expired or invalid JWT claims',
      userMessage: '登录状态已过期，请重新登录',
    });
  }

  return parsed;
}

/** 生成随机高熵刷新令牌（仅将其 SHA-256 哈希写入 user_sessions） */
export function generateRefreshToken(): { raw: string; hash: string } {
  const raw = randomBytes(32).toString('base64url');
  return { raw, hash: sha256Hex(raw) };
}

/** 生成易读 8 位大写家庭邀请码（去除易混淆字符 0/O/1/I） */
export function generateInviteCode(): string {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const bytes = randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

/** 映射数据库用户行为安全对外摘要（彻底剔除 password_hash） */
export function toUserSummary(row: UserRow): UserSummary {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    avatarColor: row.avatar_color,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
  };
}

/**
 * 鉴权核心核验：验证 JWT 签名后实时查库核对 status==='active' 且 token_version 一致。
 */
export async function authenticateToken(
  dbContext: DbContext,
  token: string,
  signingSecret: string
): Promise<AuthenticatedUser> {
  const payload = verifyAccessToken(token, signingSecret);
  if (payload.sid !== undefined && (typeof payload.sid !== 'string' || !SID_UUID_RE.test(payload.sid))) {
    throw new AppError({
      statusCode: 401,
      code: ErrorCode.UNAUTHORIZED,
      message: 'Invalid JWT session claim',
      userMessage: '登录状态已失效，请重新登录',
    });
  }
  if (payload.ep !== undefined && typeof payload.ep !== 'string') {
    const error = new AppError({
      statusCode: 401,
      code: ErrorCode.UNAUTHORIZED,
      message: 'Invalid JWT epoch claim',
      userMessage: '登录状态已失效，请重新登录',
    });
    (error as AppError & { epochStale?: boolean }).epochStale = true;
    throw error;
  }
  if (payload.intentId !== undefined && (typeof payload.intentId !== 'string' || !SID_UUID_RE.test(payload.intentId))) {
    throw new AppError({
      statusCode: 401,
      code: ErrorCode.UNAUTHORIZED,
      message: 'Invalid JWT intent claim',
      userMessage: '登录状态已失效，请重新登录',
    });
  }
  const rows = await dbContext.query<UserRow & {
    session_id: string | null; session_revoked_at: Date | string | null;
    data_epoch: string | null; permission_generation: string | null;
  } & Record<string, unknown>>(
    `SELECT u.id, u.username, u.display_name, u.password_hash, u.role, u.status, u.token_version,
            u.avatar_color, u.created_at,
            s.id::text AS session_id, s.revoked_at AS session_revoked_at,
            (SELECT data_epoch::text FROM backup_restore_data_epoch WHERE singleton) AS data_epoch,
            (SELECT generation::text FROM code_attention_permission_state WHERE singleton) AS permission_generation
       FROM users u
       LEFT JOIN user_sessions s ON s.id = $2::uuid AND s.user_id = u.id
      WHERE u.id = $1`,
    [payload.sub, payload.sid ?? null]
  );

  const user = rows[0];
  if (!user || user.status !== 'active' || user.token_version !== payload.tv) {
    throw authRevokedError('成员已被停用或令牌版本已失效');
  }
  // 新令牌绑定的登录会话必须仍属该账号且未吊销；旧令牌没有 sid 时不能认领某次登录。
  if (payload.sid !== undefined && (!user.session_id || user.session_revoked_at !== null)) {
    throw authRevokedError('登录会话已失效或已被吊销');
  }
  // 带数据代的令牌在恢复换代后立即失效；S21 兼容守卫对旧端写返回固定非刷新拒绝，其余保持 401。
  if (payload.ep !== undefined && (!user.data_epoch || payload.ep !== user.data_epoch)) {
    const error = new AppError({
      statusCode: 401,
      code: ErrorCode.UNAUTHORIZED,
      message: 'JWT data epoch is stale after recovery',
      userMessage: '登录状态已失效，请重新登录',
    });
    (error as AppError & { epochStale?: boolean }).epochStale = true;
    throw error;
  }
  const permissionGeneration = user.permission_generation
    ? computePermissionGeneration(user.permission_generation, user.token_version)
    : null;

  return {
    ...toUserSummary(user),
    tokenVersion: user.token_version,
    sid: payload.sid ?? null,
    dataEpoch: user.data_epoch ?? null,
    tokenDataEpoch: payload.ep ?? null,
    permissionGeneration,
  };
}
