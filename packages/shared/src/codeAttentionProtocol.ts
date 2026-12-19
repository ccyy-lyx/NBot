/**
 * M2 S19 收件箱协议底座共享契约（packages/shared）
 * 职责：定义数据代、权限代、签名水位与旧写升级错误的纯数据形状与校验器；
 * 仅含跨端可复用的类型和常量，不引入任何 Node 或浏览器运行时依赖。
 */
import { z } from 'zod';
import type { CodeAttentionChanged } from './code.js';
import { UuidSchema } from './common.js';

/** 水位签名绑定的服务标识；验签时按同一固定服务名复核。 */
export const ATTENTION_WATERMARK_SERVICE = 'nbot-hub';
/** 签名水位的最大有效期（秒）；只限制该证据被接纳，不能充当访问 U 或执行截止。 */
export const ATTENTION_WATERMARK_TTL_SECONDS = 600;

/** S19 旧版 read 与缺少 sid 的旧协议升级错误码（固定字典，不随目标行变化）。 */
export const ATTENTION_PROTOCOL_ERRORS = {
  ATTENTION_READ_CLIENT_UPGRADE: 'ATTENTION_READ_CLIENT_UPGRADE',
  ATTENTION_SESSION_UPGRADE: 'ATTENTION_SESSION_UPGRADE',
} as const;

/** 服务端随响应/实时帧成对签发的签名水位字段。 */
export const AttentionWatermarkSchema = z.object({
  watermark: z.string().regex(/^(0|[1-9]\d{0,18})$/),
  watermarkSignature: z.string().min(16).max(4096),
  watermarkSnapshotAt: z.string().min(20).max(64),
  watermarkValidUntil: z.string().min(20).max(64),
}).strict();

export interface AttentionWatermarkDto {
  /** 十进制字符串：服务端从主库已提交版本读取的点击前候选下界。 */
  watermark: string;
  /** 不透明签名：绑定服务、主体、sid、权限代、数据代、水位与两个时点。 */
  watermarkSignature: string;
  /** 带时区数据库时点；与签名中的版本同源，不能由客户端填写。 */
  watermarkSnapshotAt: string;
  /** 带时区最大有效期；仅用于验签接纳窗口。 */
  watermarkValidUntil: string;
}

/** 协议上下文：每个新版主人请求与连接都要与当前权威值匹配。 */
export interface CodeAttentionProtocolContext {
  dataEpoch: string;
  permissionGeneration: string;
  sid: string;
}

/** 签名载荷明文（验签时反查，客户端不得修改）。 */
export interface AttentionWatermarkPayload {
  v: 1;
  svc: string;
  sub: string;
  sid: string;
  pg: string;
  ep: string;
  wm: string;
  sat: string;
  vu: string;
}

/** S20 访问、页面凭证与固定批次的共享常量（仅数据形状与纯计算，不引入 Node 依赖）。 */
export const ATTENTION_INTAKE_TTL_SECONDS = 120;
export const ATTENTION_VISIT_EXECUTION_TTL_SECONDS = 900;
export const ATTENTION_VISIT_BATCH_SIZE = 100;
export const ATTENTION_VISIT_SCAN_STEP = 512;
export const ATTENTION_VISIT_QUEUE_CHANNELS = 2;
/** 旧遍历分页单页行数、分区与组续页共享页预算（不扩大旧版 1,000 次）。 */
export const ATTENTION_VISIT_PAGE_SIZE = 100;
export const ATTENTION_VISIT_PAGE_BUDGET = 1_000;
/** 排队忙碌阈值：60 秒给进度提示，120 秒仅作诊断采样，不据此丢弃正常范围。 */
export const ATTENTION_VISIT_PROGRESS_AFTER_MS = 60_000;
export const ATTENTION_VISIT_DIAGNOSTIC_AFTER_MS = 120_000;
/** 单个短工作片等待访问行锁的上限；超时释放通道并记锁等待，不阻塞源写。 */
export const ATTENTION_VISIT_LOCK_TIMEOUT_MS = 200;
/** 数据库跨实例领取租约时长；实例故障后租约到期即由其他实例回收。 */
export const ATTENTION_VISIT_LEASE_TTL_MS = 5_000;
export const ATTENTION_PAGE_PROOF_TTL_SECONDS = 600;

/** 访问和批次接口固定错误码；与 S19 旧写升级码分开，避免改变既有字典断言。 */
export const ATTENTION_VISIT_ERRORS = {
  INTAKE_INVALID: 'ATTENTION_VISIT_INTAKE_INVALID',
  WATERMARK_INVALID: 'ATTENTION_VISIT_WATERMARK_INVALID',
  CONTEXT_STALE: 'ATTENTION_VISIT_CONTEXT_STALE',
  VISIT_SUPERSEDED: 'ATTENTION_VISIT_SUPERSEDED',
  VISIT_CLOSED: 'ATTENTION_VISIT_CLOSED',
  PAGE_PROOF_INVALID: 'ATTENTION_VISIT_PAGE_PROOF_INVALID',
  K_MISMATCH: 'ATTENTION_VISIT_K_MISMATCH',
  VISIT_NOT_SEALED: 'ATTENTION_VISIT_NOT_SEALED',
  BATCH_CONFLICT: 'ATTENTION_VISIT_BATCH_CONFLICT',
  PERMIT_INVALID: 'ATTENTION_VISIT_PERMIT_INVALID',
  SELECTION_INVALID: 'ATTENTION_VISIT_SELECTION_INVALID',
} as const;

export type AttentionVisitOutcome = 'eligible' | 'outside' | 'ambiguous';

export interface AttentionIntakeClaims {
  v: 1;
  typ: 'intake';
  svc: string;
  sub: string;
  sid: string;
  pg: string;
  ep: string;
  exp: string;
}

export interface AttentionPageProofIdentity {
  kind: string;
  sourceId: string | null;
  sourceEventId: string;
}

export interface AttentionPageProofPayload {
  v: 1;
  typ: 'page';
  svc: string;
  sub: string;
  sid: string;
  pg: string;
  ep: string;
  pk: string;
  pi: string;
  rev: string;
  items: Array<[string, string | null, string]>;
  exp: string;
}

/** 已显示 K 的最小身份与首见位置；客户端不能附带资格结论。 */
export const AttentionVisitKItemSchema = z.object({
  kind: z.enum(['approval', 'question', 'failed', 'disconnected', 'aborted', 'root_completed']),
  sourceId: UuidSchema.nullable().optional().transform((value) => value?.toLowerCase() ?? null),
  sourceEventId: UuidSchema.transform((id) => id.toLowerCase()),
  ordinal: z.number().int().min(0).max(10_000_000),
}).strict();
export type AttentionVisitKItem = z.infer<typeof AttentionVisitKItemSchema>;

/** 规范化 K 身份与有序摘要文本；摘要哈希由服务端/测试用同一文本计算 sha256。 */
export function canonicalAttentionKIdentity(item: Pick<AttentionVisitKItem, 'kind' | 'sourceId' | 'sourceEventId'>): string {
  return `${item.kind}:${item.sourceEventId}:${item.sourceId ?? ''}`;
}

export function attentionKCanonicalText(items: Array<Pick<AttentionVisitKItem, 'kind' | 'sourceId' | 'sourceEventId' | 'ordinal'>>): string {
  return [...items]
    .sort((left, right) => left.ordinal - right.ordinal)
    .map((item) => `${canonicalAttentionKIdentity(item)}@${item.ordinal}`)
    .join('\n');
}

/** 页面响应随水位成对签发的显示凭证字段（列表/分组响应携带，供 S20 分块提交）。 */
export interface AttentionPageProofDto {
  pageProof: string;
  pageProofExpiresAt: string;
}

/** 旧实时帧保留原字段与类型，只追加 `dataEpoch`（以及后续水位出口的签名字段）。 */
export interface CodeAttentionChangedWithProtocol extends CodeAttentionChanged, Partial<AttentionWatermarkDto> {
  dataEpoch: string;
}

/** S21 当前协议客户端能力标记：HTTP 请求头名与 WS 鉴权能力值。 */
export const ATTENTION_CLIENT_PROTOCOL_HEADER = 'x-nbot-attention-protocol';
export const ATTENTION_CLIENT_PROTOCOL = 1;

/** S21 旧端固定检查点发布节拍初值（毫秒）；保护版与配套回退版共用。 */
export const ATTENTION_LEGACY_CHECKPOINT_INTERVAL_MS = 1_500;

/** S21 兼容错误码：与 S19 旧写升级字典分开，保持既有字典断言不变。 */
export const ATTENTION_COMPAT_ERRORS = {
  DATA_EPOCH_STALE: 'ATTENTION_DATA_EPOCH_STALE',
  REFRESH_STALE: 'ATTENTION_REFRESH_STALE',
} as const;

/** S21 新协议刷新明确标记；旧协议刷新不带该标记，换代后固定 AUTH_REVOKED。 */
export const ATTENTION_REFRESH_PROTOCOL = 1;

/** S21 新协议有界续期：沿原刷新凭据、同登录 sid、同数据代与原意图换发访问令牌。 */
export const AttentionRefreshReqSchema = z.object({
  refreshToken: z.string().min(16).max(4096),
  refreshProtocol: z.literal(ATTENTION_REFRESH_PROTOCOL),
  sid: UuidSchema.transform((id) => id.toLowerCase()),
  dataEpoch: UuidSchema.transform((id) => id.toLowerCase()),
  intentId: UuidSchema.transform((id) => id.toLowerCase()),
}).strict();
export type AttentionRefreshReq = z.infer<typeof AttentionRefreshReqSchema>;

export interface AttentionRefreshResp {
  refreshProtocol: typeof ATTENTION_REFRESH_PROTOCOL;
  sid: string;
  dataEpoch: string;
  intentId: string;
}
