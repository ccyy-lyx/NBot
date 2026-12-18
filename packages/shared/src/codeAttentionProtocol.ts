/**
 * M2 S19 收件箱协议底座共享契约（packages/shared）
 * 职责：定义数据代、权限代、签名水位与旧写升级错误的纯数据形状与校验器；
 * 仅含跨端可复用的类型和常量，不引入任何 Node 或浏览器运行时依赖。
 */
import { z } from 'zod';
import type { CodeAttentionChanged } from './code.js';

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

/** 旧实时帧保留原字段与类型，只追加 `dataEpoch`（以及后续水位出口的签名字段）。 */
export interface CodeAttentionChangedWithProtocol extends CodeAttentionChanged, Partial<AttentionWatermarkDto> {
  dataEpoch: string;
}
