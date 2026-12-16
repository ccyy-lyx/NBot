/**
 * NBot 全仓共享基础契约（packages/shared）
 * 职责：定义前后端与本地 Worker 共用的统一响应结构、错误码、角色枚举与脱敏工具（无循环依赖）。
 */
import { z } from 'zod';

/** 统一业务错误码（跨 HTTP 与 WebSocket 复用） */
export const ErrorCode = {
  FORBIDDEN: 'FORBIDDEN',
  AUTH_REVOKED: 'AUTH_REVOKED',
  UNAUTHORIZED: 'UNAUTHORIZED',
  INVITE_INVALID: 'INVITE_INVALID',
  EMPTY_CONTENT: 'EMPTY_CONTENT',
  VOICE_TOO_SHORT: 'VOICE_TOO_SHORT',
  ASR_UNAVAILABLE: 'ASR_UNAVAILABLE',
  LLM_UNAVAILABLE: 'LLM_UNAVAILABLE',
  WORKER_OFFLINE: 'WORKER_OFFLINE',
  ALREADY_RESOLVED: 'ALREADY_RESOLVED',
  SESSION_BUSY: 'SESSION_BUSY',
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  PENDING_QUESTION: 'PENDING_QUESTION',
  AGENT_SWITCH_FAILED: 'AGENT_SWITCH_FAILED',
  NOT_FOUND: 'NOT_FOUND',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  CONFLICT: 'CONFLICT',
  RESTORE_REQUEST_BOUND: 'RESTORE_REQUEST_BOUND',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCodeType = (typeof ErrorCode)[keyof typeof ErrorCode];

/** 家庭成员角色枚举：owner 为管理员主人，family 为普通家人 */
export const UserRoleSchema = z.enum(['owner', 'family']);
export type UserRole = z.infer<typeof UserRoleSchema>;

/** 账号状态枚举：停用或移除均立即令全部登录态失效 */
export const UserStatusSchema = z.enum(['active', 'disabled', 'removed']);
export type UserStatus = z.infer<typeof UserStatusSchema>;

/** 客户端登录端类型 */
export const DeviceTypeSchema = z.enum(['web', 'desktop', 'android']);
export type DeviceType = z.infer<typeof DeviceTypeSchema>;

/** 机甲灵偶 6 色体系（对应极简灵偶风视觉基线） */
export const AvatarColorSchema = z.enum([
  'teal',
  'blue',
  'purple',
  'amber',
  'mint',
  'slate',
]);
export type AvatarColor = z.infer<typeof AvatarColorSchema>;

/** 内置 3D 机器人头像编号（与 apps/web/src/assets/bot-avatars/bot_01~30.png 一一对应） */
export const BOT_AVATAR_IDS = [
  'bot_01',
  'bot_02',
  'bot_03',
  'bot_04',
  'bot_05',
  'bot_06',
  'bot_07',
  'bot_08',
  'bot_09',
  'bot_10',
  'bot_11',
  'bot_12',
  'bot_13',
  'bot_14',
  'bot_15',
  'bot_16',
  'bot_17',
  'bot_18',
  'bot_19',
  'bot_20',
  'bot_21',
  'bot_22',
  'bot_23',
  'bot_24',
  'bot_25',
  'bot_26',
  'bot_27',
  'bot_28',
  'bot_29',
  'bot_30',
] as const;
export const BotAvatarIdSchema = z.enum(BOT_AVATAR_IDS);
export type BotAvatarId = z.infer<typeof BotAvatarIdSchema>;

/** UUID 参数格式校验（避免非法格式打到 PostgreSQL 触发 22P02 异常） */
export const UuidSchema = z.string().uuid('无效的资源标识');

/** 统一成功响应契约 */
export interface ApiSuccess<T> {
  ok: true;
  data: T;
}

/** 统一失败响应体：区分主人排查详情（message）与家人通俗中文提示（userMessage） */
export interface ApiErrorBody {
  code: string;
  message: string;
  userMessage: string;
}

/** 统一失败响应契约 */
export interface ApiError {
  ok: false;
  error: ApiErrorBody;
}

export type ApiResponse<T> = ApiSuccess<T> | ApiError;

/** 健康检查响应载荷 */
export interface HealthData {
  status: 'ok';
  version: string;
  timestamp: string;
  /** R5/E-M03：搜索索引就绪/降级状态 */
  searchIndex?: {
    ready: boolean;
    degraded: boolean;
    reason: string | null;
  };
}

/** 构造统一成功响应 */
export function createSuccess<T>(data: T): ApiSuccess<T> {
  return { ok: true, data };
}

/** 构造统一失败响应（自动对排查明细做凭据脱敏） */
export function createError(
  code: string,
  message: string,
  userMessage: string
): ApiError {
  return {
    ok: false,
    error: {
      code,
      message: redactSensitiveText(message),
      userMessage,
    },
  };
}

/**
 * 凭据脱敏擦除：防止 Bearer 令牌、sk- 密钥、JSON 字段密钥或 Webhook 地址泄漏到日志与错误提示。
 */
export function redactSensitiveText(input: string): string {
  return input
    .replace(
      /\b(postgres(?:ql)?|https?|wss?):\/\/([^:@/\s]+):([^@/\s]+)@/gi,
      '$1://$2:[REDACTED]@'
    )
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{3,}\b/g, 'sk-[REDACTED]')
    .replace(/\bghp_[A-Za-z0-9]{4,}\b/g, 'ghp_[REDACTED]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{4,}\b/g, 'xox-[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{12,}\b/g, 'AKIA[REDACTED]')
    .replace(
      /(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|webhook|master[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"',;}{]+/gi,
      '$1$2[REDACTED]'
    );
}
