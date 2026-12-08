/**
 * M1 账号、邀请码、成员与实时同步共享契约（packages/shared）
 * 职责：定义前后端字节级一致的登录、邀请码加入、成员管理与 WebSocket 事件类型及 Zod 校验规则。
 */
import { z } from 'zod';
import {
  AvatarColorSchema,
  DeviceTypeSchema,
  UserRoleSchema,
  UserStatusSchema,
} from './common.js';

/** 主人首启初始化入参 */
export const SetupOwnerReqSchema = z.object({
  username: z
    .string()
    .trim()
    .min(2, '用户名至少 2 个字符')
    .max(64, '用户名最多 64 个字符')
    .regex(/^[a-zA-Z0-9_.-]+$/, '用户名仅支持字母、数字与 _.-'),
  displayName: z.string().trim().min(1, '请填写称呼').max(24, '称呼最多 24 字'),
  password: z.string().min(6, '密码至少 6 位').max(128, '密码过长'),
  deviceType: DeviceTypeSchema.default('web'),
  deviceLabel: z.string().trim().max(80).default(''),
});
export type SetupOwnerReq = z.infer<typeof SetupOwnerReqSchema>;

/** 账号口令登录入参 */
export const LoginReqSchema = z.object({
  username: z.string().trim().min(1, '请输入用户名').max(64),
  password: z.string().min(1, '请输入密码').max(128),
  deviceType: DeviceTypeSchema.default('web'),
  deviceLabel: z.string().trim().max(80).default(''),
});
export type LoginReq = z.infer<typeof LoginReqSchema>;

/** 家人凭邀请码注册入参。邀请码只负责准入，账号和口令由家人自己设置，之后走登录接口。 */
export const JoinInviteReqSchema = z.object({
  inviteCode: z.string().trim().min(1, '请输入家庭邀请码').max(32),
  username: z
    .string()
    .trim()
    .min(2, '登录账号至少 2 个字符')
    .max(64, '登录账号最多 64 个字符')
    .regex(/^[a-zA-Z0-9_.-]+$/, '登录账号仅支持字母、数字与 _.-'),
  password: z.string().min(6, '密码至少 6 位').max(128, '密码过长'),
  displayName: z
    .string()
    .trim()
    .min(1, '请填写你的称呼')
    .max(24, '称呼最多 24 个字'),
  deviceType: z.enum(['web', 'android']).default('web'),
  deviceLabel: z.string().trim().max(80).default(''),
});
export type JoinInviteReq = z.infer<typeof JoinInviteReqSchema>;

/** 令牌续期入参 */
export const RefreshTokenReqSchema = z.object({
  refreshToken: z.string().min(16),
});
export type RefreshTokenReq = z.infer<typeof RefreshTokenReqSchema>;

/** 生成家庭邀请码入参 */
export const CreateInviteReqSchema = z.object({
  expiresHours: z.number().int().min(1).max(168).default(24),
  maxUses: z.number().int().min(1).max(20).default(1),
});
export type CreateInviteReq = z.infer<typeof CreateInviteReqSchema>;

/** 移除家庭成员入参（二选一：归档保留或永久清空） */
export const RemoveMemberReqSchema = z.object({
  dataPolicy: z.enum(['archive', 'purge']),
});
export type RemoveMemberReq = z.infer<typeof RemoveMemberReqSchema>;

/** 对外暴露的用户摘要（严禁包含 password_hash） */
export interface UserSummary {
  id: string;
  username: string;
  displayName: string;
  role: z.infer<typeof UserRoleSchema>;
  status?: z.infer<typeof UserStatusSchema>;
  avatarColor: z.infer<typeof AvatarColorSchema>;
  createdAt?: string;
}

/** 认证响应载荷 */
export interface AuthResp {
  accessToken: string;
  refreshToken: string;
  user: UserSummary;
}

/** 邀请码展示载荷 */
export interface InviteSummary {
  id: string;
  code: string;
  qrPayload: string;
  maxUses: number;
  usedCount: number;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
}

/** 客户端实时同步下行事件协议 */
export interface WsEvent<T = unknown> {
  type: string;
  payload: T;
  timestamp: string;
}

export interface WsRevokedPayload {
  reason: string;
}
