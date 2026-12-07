/**
 * M3 三层长期记忆与成员基础档案共享契约（packages/shared）
 * 职责：定义个人私密 / 家庭共享 / 助手专属三层记忆与成员公开档案的读写契约与校验规则。
 */
import { z } from 'zod';
import { UuidSchema } from './common.js';

/** 三层长期记忆枚举 */
export const MemoryTierSchema = z.enum(['private', 'shared', 'bot']);
export type MemoryTier = z.infer<typeof MemoryTierSchema>;

/** 创建记忆入参 */
export const MemoryCreateReqSchema = z.object({
  tier: MemoryTierSchema,
  ownerUserId: UuidSchema.nullable().optional(),
  botId: UuidSchema.nullable().optional(),
  content: z
    .string()
    .trim()
    .min(1, '记忆内容不能为空')
    .max(500, '单条记忆最多 500 字'),
  sourceMessageId: UuidSchema.nullable().optional(),
});
export type MemoryCreateReq = z.infer<typeof MemoryCreateReqSchema>;

/** 修改记忆入参（支持在轻提示或管理页修改内容与调整所属层级） */
export const MemoryUpdateReqSchema = z.object({
  tier: MemoryTierSchema.optional(),
  ownerUserId: UuidSchema.nullable().optional(),
  botId: UuidSchema.nullable().optional(),
  content: z
    .string()
    .trim()
    .min(1, '记忆内容不能为空')
    .max(500, '单条记忆最多 500 字')
    .optional(),
});
export type MemoryUpdateReq = z.infer<typeof MemoryUpdateReqSchema>;

/** 重要日期条目（生日/纪念日，首版仅存储不做定时推送） */
export const ImportantDateSchema = z.object({
  label: z.string().trim().min(1).max(40),
  date: z.string().trim().min(1).max(32),
});

/** 更新家庭成员公开基础档案入参 */
export const MemberProfilePatchReqSchema = z.object({
  nickname: z.string().trim().max(64).optional(),
  dietaryNotes: z.string().trim().max(500).optional(),
  preferences: z.string().trim().max(500).optional(),
  importantDates: z.array(ImportantDateSchema).max(20).optional(),
  habits: z.string().trim().max(500).optional(),
});
export type MemberProfilePatchReq = z.infer<typeof MemberProfilePatchReqSchema>;

/** 记忆条目展示结构 */
export interface MemoryDto {
  id: string;
  tier: MemoryTier;
  ownerUserId: string | null;
  ownerName?: string | null;
  botId: string | null;
  botName?: string | null;
  content: string;
  sourceMessageId: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 家庭成员公开基础档案展示结构 */
export interface MemberProfileDto {
  userId: string;
  displayName: string;
  nickname: string;
  dietaryNotes: string;
  preferences: string;
  importantDates: Array<{ label: string; date: string }>;
  habits: string;
  updatedAt: string;
}

/** WebSocket 推送的静默记忆提炼事件载荷 */
export interface WsMemoryExtractedPayload {
  conversationId: string;
  messageId: string;
  memory: MemoryDto;
}
