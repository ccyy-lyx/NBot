/**
 * 助手定时推送契约（packages/shared）
 * 职责：约定任务内容、北京时间 Cron，以及推送到单聊还是包含该助手的群聊。
 */
import { z } from 'zod';
import { UuidSchema } from './common.js';

const CronSchema = z
  .string()
  .trim()
  .regex(
    /^(\*|[0-9]{1,2}(?:-[0-9]{1,2})?)(\/[0-9]{1,2})?(,(\*|[0-9]{1,2}(?:-[0-9]{1,2})?)(\/[0-9]{1,2})?)*(\s+(\*|[0-9]{1,2}(?:-[0-9]{1,2})?)(\/[0-9]{1,2})?(,(\*|[0-9]{1,2}(?:-[0-9]{1,2})?)(\/[0-9]{1,2})?)*){4}$/,
    '时间格式要用 5 段，例如每天 8 点是 0 8 * * *'
  );

export const BotScheduleUpsertSchema = z.object({
  conversationId: UuidSchema,
  title: z.string().trim().max(40).default(''),
  prompt: z.string().trim().min(1, '请填写要推送的内容').max(2000),
  cronExpr: CronSchema,
  enabled: z.boolean().default(true),
});
export type BotScheduleUpsert = z.infer<typeof BotScheduleUpsertSchema>;

export interface BotScheduleDto {
  id: string;
  botId: string;
  conversationId: string;
  conversationTitle: string;
  conversationKind: 'dm' | 'group';
  title: string;
  prompt: string;
  cronExpr: string;
  enabled: boolean;
  lastRunAt: string | null;
  updatedAt: string;
}

export interface ScheduleTargetDto {
  id: string;
  title: string;
  kind: 'dm' | 'group';
}

export const SCHEDULE_PRESETS: Array<{ label: string; cronExpr: string }> = [
  { label: '每天早上 8:00', cronExpr: '0 8 * * *' },
  { label: '每天晚上 8:00', cronExpr: '0 20 * * *' },
  { label: '工作日早上 8:00', cronExpr: '0 8 * * 1-5' },
];
