/**
 * 异地加密备份与恢复共享契约（packages/shared，M6 S12，全部仅主人可用）
 * 职责：定义 S3/R2 与 WebDAV 加密备份配置入参、脱敏出参、备份执行记录与二次确认恢复校验规则。
 */
import { z } from 'zod';

/** 支持的异地备份目标类型 */
export const BACKUP_TARGET_TYPES = ['s3_r2', 'webdav'] as const;
export type BackupTargetType = (typeof BACKUP_TARGET_TYPES)[number];

/** 备份执行触发类型 */
export const BACKUP_TRIGGER_TYPES = ['scheduled', 'manual', 'restore'] as const;
export type BackupTriggerType = (typeof BACKUP_TRIGGER_TYPES)[number];

/** 备份运行状态 */
export const BACKUP_RUN_STATUSES = ['running', 'success', 'failed'] as const;
export type BackupRunStatus = (typeof BACKUP_RUN_STATUSES)[number];

/** 校验标准 5 段 Cron 表达式（分 时 日 月 周） */
const CRON_FIELD_RE = /^(\*|\d+(-\d+)?(,\d+(-\d+)?)*)(\/\d+)?$/;

export function isValidFiveFieldCron(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return parts.every((part) => CRON_FIELD_RE.test(part));
}

/** 备份存储配置保存请求体（编辑已有配置时，地址与密钥字段留空均表示保留原加密凭据） */
export const BackupConfigReqSchema = z
  .object({
    targetType: z.enum(BACKUP_TARGET_TYPES),
    endpoint: z
      .string()
      .trim()
      .max(1024)
      .optional()
      .default('')
      .refine((v) => !v || /^https?:\/\//i.test(v), {
        message: '备份存储地址必须以 http:// 或 https:// 开头',
      }),
    bucket: z.string().trim().max(128).optional().default(''),
    region: z.string().trim().max(64).optional().default('auto'),
    prefix: z
      .string()
      .trim()
      .max(128)
      .optional()
      .default('nbot-backups')
      .refine((v) => !v.includes('..'), {
        message: '备份目录前缀不能包含 ..',
      }),
    accessKey: z.string().trim().max(256).optional(),
    secretKey: z.string().trim().max(512).optional(),
    username: z.string().trim().max(256).optional(),
    password: z.string().trim().max(512).optional(),
    cronExpr: z
      .string()
      .trim()
      .min(5)
      .max(32)
      .default('0 3 * * *')
      .refine((v) => isValidFiveFieldCron(v), {
        message: '定时表达式必须为标准 5 段格式（如 0 3 * * *）',
      }),
    retentionDays: z
      .number()
      .int()
      .min(1, '备份保留天数须在 1~365 天之间')
      .max(365, '备份保留天数须在 1~365 天之间')
      .default(14),
    enabled: z.boolean().default(false),
  })
  .superRefine((val, ctx) => {
    if (val.targetType === 's3_r2' && !val.bucket.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['bucket'],
        message: '使用 S3 / Cloudflare R2 时必须填写存储桶（Bucket）名称',
      });
    }
  });
export type BackupConfigReq = z.infer<typeof BackupConfigReqSchema>;

/** 脱敏后的异地备份配置出参（严禁回显完整密钥、口令或含凭据 URL） */
export interface BackupConfigDto {
  configured: boolean;
  targetType: BackupTargetType;
  endpointMask: string;
  bucket: string;
  region: string;
  prefix: string;
  hasCredentials: boolean;
  cronExpr: string;
  retentionDays: number;
  enabled: boolean;
  updatedAt: string | null;
}

/** 备份执行或恢复记录 DTO */
export interface BackupRunDto {
  id: string;
  triggerType: BackupTriggerType;
  status: BackupRunStatus;
  objectKey: string | null;
  sizeBytes: number | null;
  sha256Hex: string | null;
  errorDetail: string | null;
  startedAt: string;
  finishedAt: string | null;
}

/** 客户端恢复请求凭证：随机 UUID，只用于精确选择与绑定，不单独授予权限。 */
const RestoreRequestIdSchema = z
  .string()
  .uuid('恢复请求凭证格式无效');

/** 从远端加密备份恢复请求体（强制二次确认；新客户端携带 requestId，旧客户端可省略） */
export const BackupRestoreReqSchema = z.object({
  objectKey: z
    .string()
    .trim()
    .min(1, '请选择或输入待恢复的加密备份文件名')
    .max(512)
    .refine((v) => !v.includes('..') && !v.startsWith('/') && !v.includes('\\'), {
      message: '备份文件名包含非法路径字符',
    }),
  confirmed: z.literal(true, {
    errorMap: () => ({ message: '恢复备份将覆盖当前数据，必须勾选二次确认' }),
  }),
  requestId: RestoreRequestIdSchema.optional(),
});
export type BackupRestoreReq = z.infer<typeof BackupRestoreReqSchema>;

/** 恢复请求精确查询只接收原请求凭证，不接受审计 UUID、对象键或主人字段。 */
export const RestoreRequestStatusReqSchema = z
  .object({
    requestId: RestoreRequestIdSchema,
  })
  .strict();
export type RestoreRequestStatusReq = z.infer<typeof RestoreRequestStatusReqSchema>;

/** 服务端按持久证据投影的四种恢复请求状态（不含客户端本地竞争/未知状态）。 */
export const RESTORE_REQUEST_STATES = [
  'accepted_running',
  'confirmed_success',
  'confirmed_not_committed',
  'pending_verification',
] as const;
export type RestoreRequestState = (typeof RESTORE_REQUEST_STATES)[number];

/** 恢复请求精确查询响应：state 为主字段，run 保留既有三态 DTO 投影。 */
export interface RestoreRequestStatusDto {
  requestId: string;
  state: RestoreRequestState;
  run: BackupRunDto;
}

/** 备份记录列表响应：保留原最近二十条含义，并用版本字段标记服务端支持精确查询。 */
export interface BackupRunListDto {
  items: BackupRunDto[];
  lastFailedRun: BackupRunDto | null;
  restoreRequestVersion: 1;
}
