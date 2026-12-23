/**
 * 桌面端内置 Worker 设备配对共享契约（packages/shared）
 * 职责：定义 /api/v1/code/worker-devices 的请求/响应 Schema、错误码、固定签名原文编码与公钥指纹口径。
 * 约束：Hub（apps/server/src/services/workerDevicePairing.ts）、桌面壳与测试共用同一事实源；
 * 本文件不引入仅限 Node 或仅限浏览器的运行时依赖；集成测试逐项用本文件 Schema 校验真实响应与签名上下文。
 */
import { z } from 'zod';

/** 签名原文与配对协议版本号；升级编码时必须同时更新 Hub 与桌面壳 */
export const WORKER_DEVICE_PROTOCOL_VERSION = 1;
/** 固定签名原文中的 Hub 服务标识，防止跨服务重放 */
export const WORKER_DEVICE_HUB_SERVICE = 'nbot-hub';
/** 一次性签名挑战有效期（秒）；过期只在原申请上续发新挑战 */
export const WORKER_DEVICE_CHALLENGE_TTL_SECONDS = 60;
/** Ed25519 原始公钥字节数（32 字节 base64url 为 43 个字符；非 SPKI DER 包装） */
export const WORKER_DEVICE_PUBLIC_KEY_BYTES = 32;
/** Ed25519 签名固定 64 字节（base64url 为 86 个字符） */
export const WORKER_DEVICE_SIGNATURE_BYTES = 64;
/** 设备明文凭证固定 32 字节系统安全随机值（base64url 为 43 个字符），仅签发成功时返回一次 */
export const WORKER_DEVICE_CREDENTIAL_BYTES = 32;
/**
 * 凭证摘要口径：对下发的 base64url 凭证字符串按 UTF-8 做 SHA-256，得到 32 字节二进制摘要存入 credential_hash。
 * 壳与 Hub 取票校验均按同一口径比较摘要；明文不落库、不写日志、不在列表/错误对象回显。
 */
export const WORKER_DEVICE_CREDENTIAL_HASH_ALGORITHM =
  'sha256(utf8(base64url-credential))' as const;
/** 主机名仅作显示描述，去除控制字符后长度上限 */
export const WORKER_DEVICE_HOSTNAME_MAX = 128;
/** 一次性连接票有效期（秒）；仅存当前 Hub 进程内存摘要，过期或消费即失效 */
export const WORKER_DEVICE_TICKET_TTL_SECONDS = 60;
/** 桌面设备一次性连接票专用请求头；禁止放入 URL、握手正文或与 CLI 令牌混用 */
export const WORKER_DEVICE_TICKET_HEADER = 'x-worker-device-ticket';
/** 连接票随机字节数（base64url 编码后 43 字符） */
export const WORKER_DEVICE_TICKET_BYTES = 32;
const TICKET_BASE64URL_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const INSTALL_ID_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 设备绑定阶段：pending 已签发未确认落盘、active 已确认、revoked 已撤销墓碑 */
export const WORKER_DEVICE_PHASES = ['pending', 'active', 'revoked'] as const;
export type WorkerDevicePhase = (typeof WORKER_DEVICE_PHASES)[number];
export const WorkerDevicePhaseSchema = z.enum(WORKER_DEVICE_PHASES);

/** 签发用途：首次登记、找回未决签发、明确重配 */
export const WORKER_DEVICE_INTENTS = ['initial', 'recoverPending', 'repair'] as const;
export type WorkerDeviceIntent = (typeof WORKER_DEVICE_INTENTS)[number];
export const WorkerDeviceIntentSchema = z.enum(WORKER_DEVICE_INTENTS);

/** 设备配对领域错误码（配合统一失败信封使用） */
export const WORKER_DEVICE_ERROR_CODES = {
  /** 同一 attempt 已提交过签发；只回当前版本与阶段，绝不重发旧凭证 */
  ALREADY_ISSUED: 'ALREADY_ISSUED',
  /** 原申请已取消，迟到签发被拒绝 */
  PAIRING_REQUEST_CANCELLED: 'PAIRING_REQUEST_CANCELLED',
  /** 同键公钥指纹不符、同一公钥已有进行中申请或后继冲突 */
  PAIRING_REQUEST_CONFLICT: 'PAIRING_REQUEST_CONFLICT',
  /** 挑战过期、已消费、已失效或与本次签发参数不匹配 */
  PAIRING_CHALLENGE_INVALID: 'PAIRING_CHALLENGE_INVALID',
  /** Ed25519 验签失败（含同账号他机私钥、篡改原文） */
  PAIRING_PROOF_INVALID: 'PAIRING_PROOF_INVALID',
  /** 版本号或上次签发 attempt 与库内不一致 */
  PAIRING_REVISION_CONFLICT: 'PAIRING_REVISION_CONFLICT',
  /** 非桌面登录会话（网页、手机或缺少 sid）不能签发与取票 */
  PAIRING_SESSION_FORBIDDEN: 'PAIRING_SESSION_FORBIDDEN',
  /** 连接票不存在、格式非法、已消费或被更新的授权序列取代 */
  WORKER_DEVICE_TICKET_INVALID: 'WORKER_DEVICE_TICKET_INVALID',
  /** 连接票超过 60 秒有效期 */
  WORKER_DEVICE_TICKET_EXPIRED: 'WORKER_DEVICE_TICKET_EXPIRED',
  /** 连接票不是该安装最近一次授权的连接序列 */
  WORKER_DEVICE_TICKET_STALE: 'WORKER_DEVICE_TICKET_STALE',
  /** 连接票与 CLI 长期令牌混用或重复出现在多个位置 */
  WORKER_DEVICE_TICKET_MIXED: 'WORKER_DEVICE_TICKET_MIXED',
  /** 取票凭证与当前绑定摘要不符 */
  WORKER_DEVICE_CREDENTIAL_INVALID: 'WORKER_DEVICE_CREDENTIAL_INVALID',
  /** 设备绑定已撤销、脱节或不存在可恢复节点 */
  WORKER_DEVICE_REVOKED: 'WORKER_DEVICE_REVOKED',
  /** 首次绑定节点与 CLI 已占节点或匿名历史节点冲突，禁止认领 */
  WORKER_DEVICE_NODE_CONFLICT: 'WORKER_DEVICE_NODE_CONFLICT',
  /** CLI Worker 试图使用设备保留安装号或已绑定节点 */
  WORKER_DEVICE_INSTALL_RESERVED: 'WORKER_DEVICE_INSTALL_RESERVED',
  /** 握手前复验时账号、桌面会话、数据代或权限代已变化 */
  WORKER_DEVICE_SESSION_INVALID: 'WORKER_DEVICE_SESSION_INVALID',
  /** 目标安装的登录代已退休（退出、换号、切服或已被更新登录取代），旧代不可重新登记 */
  WORKER_DEVICE_LOGIN_GENERATION_RETIRED: 'WORKER_DEVICE_LOGIN_GENERATION_RETIRED',
  /** 迟到的旧登录会话不能替换已生效的更新登录代 */
  WORKER_DEVICE_LOGIN_GENERATION_STALE: 'WORKER_DEVICE_LOGIN_GENERATION_STALE',
  /** 设备握手声明了不支持的执行许可协议版本 */
  WORKER_DEVICE_PERMIT_UNSUPPORTED: 'WORKER_DEVICE_PERMIT_UNSUPPORTED',
  /** 设备当前连接代未持有已确认且有效的执行许可 */
  WORKER_DEVICE_PERMIT_REQUIRED: 'WORKER_DEVICE_PERMIT_REQUIRED',
  /** 停工证据挑战无效、过期、已核销或已失效 */
  STOP_EVIDENCE_CHALLENGE_INVALID: 'STOP_EVIDENCE_CHALLENGE_INVALID',
  /** 停工证据提交签名不是原安装公钥的有效签名 */
  STOP_EVIDENCE_PROOF_INVALID: 'STOP_EVIDENCE_PROOF_INVALID',
  /** 目标输入不属于该安装/版本，或尚无待确认停止版本 */
  STOP_EVIDENCE_TARGET_INVALID: 'STOP_EVIDENCE_TARGET_INVALID',
  /** 结果与 Hub 已知执行事实不符（例如已运行轮次声称未启动） */
  STOP_EVIDENCE_RESULT_MISMATCH: 'STOP_EVIDENCE_RESULT_MISMATCH',
  /** 同一目标输入已存在不同结果/证据，不允许覆盖 */
  STOP_EVIDENCE_CONFLICT: 'STOP_EVIDENCE_CONFLICT',
} as const;
export type WorkerDeviceErrorCode =
  (typeof WORKER_DEVICE_ERROR_CODES)[keyof typeof WORKER_DEVICE_ERROR_CODES];

/** 32 字节值（原始 Ed25519 公钥与设备凭证）的规范 base64url 长度 */
const BASE64URL_32_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** 64 字节 Ed25519 签名的规范 base64url 长度 */
const BASE64URL_64_PATTERN = /^[A-Za-z0-9_-]{86}$/;

export const WorkerDevicePublicKeySchema = z
  .string()
  .regex(BASE64URL_32_PATTERN, '安装公钥必须是 32 字节值的 base64url 编码');
export const WorkerDeviceCredentialSchema = z
  .string()
  .regex(BASE64URL_32_PATTERN, '设备凭证必须是 32 字节值的 base64url 编码');
export const WorkerDeviceSignatureSchema = z
  .string()
  .regex(BASE64URL_64_PATTERN, '签名必须是 64 字节 Ed25519 签名的 base64url 编码');

/** 去除控制字符并裁剪首尾空白；仅作显示描述，不参与安装身份判定 */
export function sanitizeWorkerDeviceHostname(input: string): string {
  let cleaned = '';
  // C0 控制字符、DEL 与 C1 控制字符一律移除，避免伪造换行或终端控制序列。
  for (const char of input) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) continue;
    cleaned += char;
  }
  return cleaned.trim();
}

/** 主机名输入约束：先去控制字符，再要求 1–128 个字符 */
export const WorkerDeviceHostnameSchema = z
  .string()
  .max(512, '主机名过长')
  .transform((value) => sanitizeWorkerDeviceHostname(value))
  .pipe(
    z
      .string()
      .min(1, '主机名不能为空')
      .max(WORKER_DEVICE_HOSTNAME_MAX, '主机名最多 128 个字符')
  );

/** 设备状态 DTO：不含任何凭证、摘要或签名上下文 */
export const WorkerDeviceStatusSchema = z
  .object({
    installId: z.string().uuid(),
    workerNodeId: z.string().uuid().nullable(),
    hostname: z.string().min(1).max(WORKER_DEVICE_HOSTNAME_MAX),
    phase: WorkerDevicePhaseSchema,
    revision: z.number().int().positive(),
    online: z.boolean(),
    connectionId: z.string().uuid().nullable(),
    lastSeenAt: z.string().datetime({ offset: true }).nullable(),
    /** S9：online 只表示可通信；canDispatch 仅在许可、授权、目录与对账全齐时为真（pending 状态省略） */
    canDispatch: z.boolean().optional(),
    /** S9：当前连接代已确认的单调执行许可序号；未确认或旧通道为 null（pending 状态省略） */
    permitSequence: z.number().int().positive().nullable().optional(),
  })
  .strict();
export type WorkerDeviceStatus = z.infer<typeof WorkerDeviceStatusSchema>;

export const WorkerDeviceListRespSchema = z
  .object({ items: z.array(WorkerDeviceStatusSchema) })
  .strict();
export type WorkerDeviceListResp = z.infer<typeof WorkerDeviceListRespSchema>;

export const WorkerDeviceSigningParamsSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('initial'),
      clientRequestId: z.string().uuid(),
      previousClientRequestId: z.string().uuid().nullable(),
      hostname: z.string().min(1).max(WORKER_DEVICE_HOSTNAME_MAX),
    })
    .strict(),
  z
    .object({
      kind: z.literal('recoverPending'),
      previousAttemptId: z.string().uuid(),
      hostname: z.string().min(1).max(WORKER_DEVICE_HOSTNAME_MAX),
    })
    .strict(),
  z
    .object({
      kind: z.literal('repair'),
      previousAttemptId: z.string().uuid().nullable(),
      hostname: z.string().min(1).max(WORKER_DEVICE_HOSTNAME_MAX),
    })
    .strict(),
]);
export type WorkerDeviceSigningParams = z.infer<typeof WorkerDeviceSigningParamsSchema>;

/**
 * Hub 保存并下发的挑战签名上下文。
 * 壳逐项核对后才签名；Hub 只从已保存上下文重建原文，不信任请求附带的公钥或旧字段。
 */
export const WorkerDeviceSigningContextSchema = z
  .object({
    version: z.literal(WORKER_DEVICE_PROTOCOL_VERSION),
    purpose: WorkerDeviceIntentSchema,
    nonce: WorkerDevicePublicKeySchema,
    service: z.literal(WORKER_DEVICE_HUB_SERVICE),
    dataEpoch: z.string().uuid(),
    ownerId: z.string().uuid(),
    sid: z.string().uuid(),
    installId: z.string().uuid(),
    publicKeyFingerprint: WorkerDevicePublicKeySchema,
    expectedRevision: z.number().int().min(0),
    attemptId: z.string().uuid(),
    params: WorkerDeviceSigningParamsSchema,
  })
  .strict();
export type WorkerDeviceSigningContext = z.infer<typeof WorkerDeviceSigningContextSchema>;

/** 将 signingBytes（base64url）解码为签名原文文本，便于壳与测试核对字段 */
export function decodeWorkerDeviceSigningBytes(signingBytes: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const lookup = new Map<string, number>();
  for (let i = 0; i < alphabet.length; i += 1) lookup.set(alphabet[i]!, i);
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of signingBytes) {
    const value = lookup.get(char);
    if (value === undefined) throw new Error('invalid base64url character');
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** 纯 JS 的 UTF-8 → base64url 编码（不依赖 Buffer / btoa），供壳与测试重建签名原文 */
export function base64UrlEncodeUtf8(text: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += alphabet[b0 >> 2];
    out += alphabet[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)];
    if (b1 === undefined) break;
    out += alphabet[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)];
    if (b2 === undefined) break;
    out += alphabet[b2 & 63];
  }
  return out;
}

/**
 * 构建 Hub 固定编码的签名原文（紧凑 JSON，字段顺序固定）。
 * 参数对象必须按 kind 内固定字段顺序输出；桌面壳须逐字复现后再用 Ed25519 私钥签名。
 */
export function buildWorkerDeviceSigningMessage(
  context: WorkerDeviceSigningContext
): string {
  const params =
    context.params.kind === 'initial'
      ? {
          kind: 'initial' as const,
          clientRequestId: context.params.clientRequestId,
          previousClientRequestId: context.params.previousClientRequestId,
          hostname: context.params.hostname,
        }
      : context.params.kind === 'recoverPending'
        ? {
            kind: 'recoverPending' as const,
            previousAttemptId: context.params.previousAttemptId,
            hostname: context.params.hostname,
          }
        : {
            kind: 'repair' as const,
            previousAttemptId: context.params.previousAttemptId,
            hostname: context.params.hostname,
          };
  return JSON.stringify({
    version: context.version,
    purpose: context.purpose,
    nonce: context.nonce,
    service: context.service,
    dataEpoch: context.dataEpoch,
    ownerId: context.ownerId,
    sid: context.sid,
    installId: context.installId,
    publicKeyFingerprint: context.publicKeyFingerprint,
    expectedRevision: context.expectedRevision,
    attemptId: context.attemptId,
    params,
  });
}

/** 返回下发给壳的 signingBytes（签名原文 UTF-8 字节的 base64url 编码） */
export function encodeWorkerDeviceSigningBytes(
  context: WorkerDeviceSigningContext
): string {
  return base64UrlEncodeUtf8(buildWorkerDeviceSigningMessage(context));
}

/** POST /challenges：首次登记入参（严格拒绝客户端携带 installId 等未声明字段） */
export const WorkerDeviceInitialChallengeReqSchema = z
  .object({
    purpose: z.literal('initial'),
    clientRequestId: z.string().uuid('clientRequestId 必须是 UUID'),
    attemptId: z.string().uuid('attemptId 必须是 UUID'),
    installationPublicKey: WorkerDevicePublicKeySchema,
    hostname: WorkerDeviceHostnameSchema,
    previousClientRequestId: z.string().uuid('previousClientRequestId 必须是 UUID').optional(),
  })
  .strict();

/** POST /challenges：找回未决签发与明确重配的换发挑战入参 */
export const WorkerDeviceReissueChallengeReqSchema = z.discriminatedUnion('purpose', [
  z
    .object({
      purpose: z.literal('recoverPending'),
      installId: z.string().uuid(),
      attemptId: z.string().uuid(),
      previousAttemptId: z.string().uuid(),
      expectedRevision: z.number().int().positive(),
      hostname: WorkerDeviceHostnameSchema,
    })
    .strict(),
  z
    .object({
      purpose: z.literal('repair'),
      installId: z.string().uuid(),
      attemptId: z.string().uuid(),
      previousAttemptId: z.string().uuid().optional(),
      expectedRevision: z.number().int().positive(),
      hostname: WorkerDeviceHostnameSchema,
    })
    .strict(),
]);

export const WorkerDeviceChallengeReqSchema = z.union([
  WorkerDeviceInitialChallengeReqSchema,
  WorkerDeviceReissueChallengeReqSchema,
]);
export type WorkerDeviceChallengeReq = z.infer<typeof WorkerDeviceChallengeReqSchema>;

/** 有效挑战发放结果（initial 带 clientRequestId，换发为 null）；signingBytes 为固定签名原文 UTF-8 字节的 base64url 编码 */
export const WorkerDeviceChallengeGrantSchema = z
  .object({
    status: z.literal('pending'),
    clientRequestId: z.string().uuid().nullable(),
    installId: z.string().uuid(),
    attemptId: z.string().uuid(),
    challengeId: z.string().uuid(),
    signingBytes: z.string().min(1),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type WorkerDeviceChallengeGrant = z.infer<typeof WorkerDeviceChallengeGrantSchema>;

/** 已签发裁决：不重发秘密，只给原号与当前版本/阶段 */
export const WorkerDeviceIssuedDecisionSchema = z
  .object({
    status: z.literal('issued'),
    clientRequestId: z.string().uuid(),
    installId: z.string().uuid(),
    attemptId: z.string().uuid(),
    revision: z.number().int().positive(),
    phase: WorkerDevicePhaseSchema,
  })
  .strict();
export type WorkerDeviceIssuedDecision = z.infer<typeof WorkerDeviceIssuedDecisionSchema>;

/** 已取消裁决：原申请墓碑与唯一后继引用 */
export const WorkerDeviceSuccessorRefSchema = z
  .object({
    installId: z.string().uuid(),
    clientRequestId: z.string().uuid(),
    attemptId: z.string().uuid(),
  })
  .strict();
export type WorkerDeviceSuccessorRef = z.infer<typeof WorkerDeviceSuccessorRefSchema>;

export const WorkerDeviceCancelledDecisionSchema = z
  .object({
    status: z.literal('cancelled'),
    clientRequestId: z.string().uuid(),
    installId: z.string().uuid(),
    attemptId: z.string().uuid(),
    successor: WorkerDeviceSuccessorRefSchema.nullable(),
  })
  .strict();
export type WorkerDeviceCancelledDecision = z.infer<
  typeof WorkerDeviceCancelledDecisionSchema
>;

export const WorkerDeviceChallengeDecisionSchema = z.union([
  WorkerDeviceChallengeGrantSchema,
  WorkerDeviceIssuedDecisionSchema,
  WorkerDeviceCancelledDecisionSchema,
]);
export type WorkerDeviceChallengeDecision = z.infer<
  typeof WorkerDeviceChallengeDecisionSchema
>;

/** POST /challenges/cancel：主人确认取消首次申请（按原请求键与原公钥指纹绑定） */
export const WorkerDeviceCancelReqSchema = z
  .object({
    clientRequestId: z.string().uuid('clientRequestId 必须是 UUID'),
    installationPublicKey: WorkerDevicePublicKeySchema,
  })
  .strict();
export type WorkerDeviceCancelReq = z.infer<typeof WorkerDeviceCancelReqSchema>;

export const WorkerDeviceCancelDecisionSchema = z.discriminatedUnion('status', [
  WorkerDeviceIssuedDecisionSchema,
  WorkerDeviceCancelledDecisionSchema,
]);
export type WorkerDeviceCancelDecision = z.infer<
  typeof WorkerDeviceCancelDecisionSchema
>;

/** Ed25519 安装证明：对挑战 signingBytes 原文字节签名 */
export const WorkerDeviceInstallationProofSchema = z
  .object({
    challengeId: z.string().uuid(),
    signature: WorkerDeviceSignatureSchema,
  })
  .strict();

/** POST /:installId/issue 入参；intent 与 previousAttemptId / expectedRevision 的互斥约束由 superRefine 校验 */
export const WorkerDeviceIssueReqSchema = z
  .object({
    expectedRevision: z.number().int().min(0),
    attemptId: z.string().uuid('attemptId 必须是 UUID'),
    intent: WorkerDeviceIntentSchema,
    previousAttemptId: z.string().uuid('previousAttemptId 必须是 UUID').optional(),
    hostname: WorkerDeviceHostnameSchema,
    installationProof: WorkerDeviceInstallationProofSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.intent === 'initial') {
      if (value.expectedRevision !== 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['expectedRevision'],
          message: '首次签发的 expectedRevision 必须为 0',
        });
      }
      if (value.previousAttemptId !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['previousAttemptId'],
          message: '首次签发不得提供 previousAttemptId',
        });
      }
    }
    if (value.intent === 'recoverPending') {
      if (value.expectedRevision < 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['expectedRevision'],
          message: '找回未决签发必须提供当前版本号',
        });
      }
      if (!value.previousAttemptId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['previousAttemptId'],
          message: '找回未决签发必须提供上次签发 attempt',
        });
      }
    }
    if (value.intent === 'repair' && value.expectedRevision < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expectedRevision'],
        message: '明确重配必须提供当前版本号',
      });
    }
  });
export type WorkerDeviceIssueReq = z.infer<typeof WorkerDeviceIssueReqSchema>;

/** 签发成功响应：credential 只在本次响应返回一次，Cache-Control: no-store */
export const WorkerDeviceIssueRespSchema = z
  .object({
    installId: z.string().uuid(),
    revision: z.number().int().positive(),
    attemptId: z.string().uuid(),
    credential: WorkerDeviceCredentialSchema,
  })
  .strict();
export type WorkerDeviceIssueResp = z.infer<typeof WorkerDeviceIssueRespSchema>;

/** 409 ALREADY_ISSUED：只提供当前版本与阶段，绝不重复返回旧凭证 */
export interface WorkerDeviceAlreadyIssuedError {
  ok: false;
  error: {
    code: typeof WORKER_DEVICE_ERROR_CODES.ALREADY_ISSUED;
    message: string;
    userMessage: string;
  };
  revision: number;
  phase: WorkerDevicePhase;
}

/** 规范化安装标识：UUID 统一小写；兼容旧 CLI 的非 UUID 安装号按历史规则裁剪至 64 字符 */
export function normalizeWorkerDeviceInstallId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return INSTALL_ID_UUID_PATTERN.test(trimmed) ? trimmed.toLowerCase() : trimmed.slice(0, 64);
}

/** 是否为规范 UUID 形态的安装标识 */
export function isWorkerDeviceInstallUuid(value: string): boolean {
  return INSTALL_ID_UUID_PATTERN.test(value);
}

/** 连接票值：32 字节系统安全随机值的 base64url 编码，只允许出现在专用请求头 */
export const WorkerDeviceTicketTokenSchema = z
  .string()
  .regex(TICKET_BASE64URL_PATTERN, '连接票必须是 32 字节值的 base64url 编码');

/** POST /:installId/ticket 的 Proof 入参：当前版本与设备明文凭证（仅壳提交） */
export const WorkerDeviceTicketReqSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    credential: WorkerDeviceCredentialSchema,
  })
  .strict();
export type WorkerDeviceTicketReq = z.infer<typeof WorkerDeviceTicketReqSchema>;

/** 取票成功响应：一次性连接票、60 秒有效 UTC 时间与随机连接标识 */
export const WorkerDeviceTicketRespSchema = z
  .object({
    ticket: WorkerDeviceTicketTokenSchema,
    expiresAt: z.string().datetime({ offset: true }),
    connectionId: z.string().uuid(),
  })
  .strict();
export type WorkerDeviceTicketResp = z.infer<typeof WorkerDeviceTicketRespSchema>;

/** 设备注册完成后 Hub 回给同一 socket 的 worker.registered 负载 */
export const WorkerDeviceRegisteredSchema = z
  .object({
    installId: z.string().uuid(),
    workerNodeId: z.string().uuid(),
    revision: z.number().int().positive(),
    connectionId: z.string().uuid(),
  })
  .strict();
export type WorkerDeviceRegistered = z.infer<typeof WorkerDeviceRegisteredSchema>;

/**
 * M2/S8 DR-03：普通聊天 `/read` 的目标选择契约与错误码。
 * 请求可附 `targetNodeId`（稳定节点标识）与桌面 `installId`（安装 UUID），解析后锁定到本次请求；
 * 显式目标或聊天既有确认绑定失效时一律拒绝，严禁回退到他机或全局活跃节点。
 */
export const CHAT_READ_ERROR_CODES = {
  /** 多候选未指定目标：409，提示选择电脑（沿用 S7 同码） */
  TARGET_REQUIRED: 'TARGET_REQUIRED',
  /** 主人没有任何可寻址的登记目标：409，提示未配置 */
  TARGET_NOT_CONFIGURED: 'CHAT_READ_TARGET_NOT_CONFIGURED',
  /** 显式目标或聊天既有确认绑定失效、不一致或不属于会话可访问目标：409，禁止回退 */
  TARGET_INVALID: 'CHAT_READ_TARGET_INVALID',
  /** 目标电脑离线或未就绪：409（沿用 WORKER_OFFLINE 语义） */
  TARGET_OFFLINE: 'WORKER_OFFLINE',
  /** 从实际回包到送入模型之前目标、连接代或目录授权已变化：拒绝内容进入模型 */
  TARGET_CHANGED: 'CHAT_READ_TARGET_CHANGED',
} as const;
export type ChatReadErrorCode =
  (typeof CHAT_READ_ERROR_CODES)[keyof typeof CHAT_READ_ERROR_CODES];

/** `/read` 请求可选目标选择器：节点标识与桌面安装 UUID 可单独或同时提供 */
export const ChatReadTargetReqSchema = z.object({
  targetNodeId: z
    .string()
    .trim()
    .transform((value) => value.toLowerCase())
    .pipe(z.string().uuid('目标电脑标识格式不正确'))
    .optional(),
  installId: z
    .string()
    .trim()
    .transform((value) => value.toLowerCase())
    .pipe(z.string().uuid('电脑安装标识格式不正确'))
    .optional(),
});
export type ChatReadTargetReq = z.infer<typeof ChatReadTargetReqSchema>;

/** 解析后锁定到本次请求的读取目标：桌面目标带 installId，CLI 目标为 null */
export interface ChatReadTarget {
  nodeId: string;
  installId: string | null;
  channel: 'cli' | 'desktop';
  hostname: string | null;
}

/** 落盘在聊天消息 meta_json.readTarget 的确认绑定，供无显式目标时沿用 */
export const ChatReadBindingSchema = z
  .object({
    targetNodeId: z.string().uuid(),
    installId: z.string().uuid().nullable(),
  })
  .strict();
export type ChatReadBinding = z.infer<typeof ChatReadBindingSchema>;


/* ===== M2/S9：单机撤销、执行许可与停工证据共享契约 ===== */

/** 执行许可协议版本；桌面壳在 worker.hello 的 executionPermit 字段声明支持 */
export const WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL = 1;
/** 兼容别名：部分壳用 permitProtocol 字段声明同一能力 */
export const WORKER_DEVICE_PERMIT_PROTOCOL_FIELDS = ['executionPermit', 'permitProtocol'] as const;
/** 许可有效期（毫秒，从 Hub 发出挑战的单调时刻起算；等于截止即过期） */
export const WORKER_EXECUTION_PERMIT_TTL_MS = 15_000;
/** 续期挑战间隔（毫秒） */
export const WORKER_EXECUTION_PERMIT_RENEW_MS = 5_000;
/** 执行许可帧类型（Hub 挑战/授权，壳请求/确认） */
export const WORKER_PERMIT_FRAMES = {
  challenge: 'worker.permit_challenge',
  request: 'worker.permit_request',
  granted: 'worker.permit_granted',
  confirm: 'worker.permit_confirm',
} as const;

/** 停工证据挑战/回执有效期（秒） */
export const STOP_EVIDENCE_CHALLENGE_TTL_SECONDS = 60;
/** 停工证据规范结果：已运行且已停记 interrupted；可靠证明未启动才记 canceled */
export const STOP_EVIDENCE_OUTCOMES = ['interrupted', 'canceled'] as const;
export type StopEvidenceOutcome = (typeof STOP_EVIDENCE_OUTCOMES)[number];
export const StopEvidenceOutcomeSchema = z.enum(STOP_EVIDENCE_OUTCOMES);

/** 非负十进制 64 位整数字符串（对外统一字符串，避免 JSON number 精度问题；入参兼容 number） */
const CanonicalVersionSchema = z
  .union([
    z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
  ])
  .transform((value) => String(value));

/** POST /:installId/revoke 入参 */
export const WorkerDeviceRevokeReqSchema = z
  .object({ expectedRevision: z.number().int().min(0) })
  .strict();
export type WorkerDeviceRevokeReq = z.infer<typeof WorkerDeviceRevokeReqSchema>;

/** 停工证据基线字段：领取挑战与提交回执都携带当前绑定的版本、凭证及原输入定位 */
const StopEvidenceIdentityFields = {
  expectedRevision: z.number().int().positive(),
  credential: WorkerDeviceCredentialSchema,
  receiptStoreId: z.string().uuid(),
  sessionId: z.string().uuid(),
  clientMsgId: z.string().min(1).max(64).refine((value) => !value.includes(String.fromCharCode(0)), { message: 'must not contain NUL' }),
  dispatchSeq: CanonicalVersionSchema,
  runId: z.string().min(1).max(128).refine((value) => !value.includes(String.fromCharCode(0)), { message: 'must not contain NUL' }),
};

/** POST /:installId/stop-evidence 第一步：领取一次性挑战 */
export const WorkerDeviceStopEvidenceChallengeReqSchema = z
  .object(StopEvidenceIdentityFields)
  .strict();
export type WorkerDeviceStopEvidenceChallengeReq = z.infer<
  typeof WorkerDeviceStopEvidenceChallengeReqSchema
>;

/** POST /:installId/stop-evidence 第二步：按挑战提交精确回执（原安装 Ed25519 签名） */
export const WorkerDeviceStopEvidenceSubmitReqSchema = z
  .object({
    ...StopEvidenceIdentityFields,
    challengeId: z.string().uuid(),
    stopEpoch: CanonicalVersionSchema,
    stopWatermark: CanonicalVersionSchema,
    outcome: StopEvidenceOutcomeSchema,
    /** 证据摘要：32 字节摘要的 base64url（或 64 位 hex 等价形式），纳入规范签名 */
    evidenceDigest: z
      .string()
      .regex(/^(?:[A-Za-z0-9_-]{43}|[0-9a-fA-F]{64})$/, 'evidenceDigest 必须是 32 字节摘要的 base64url/hex'),
    signature: WorkerDeviceSignatureSchema,
  })
  .strict();
export type WorkerDeviceStopEvidenceSubmitReq = z.infer<
  typeof WorkerDeviceStopEvidenceSubmitReqSchema
>;

/** 请求体判别：带 challengeId+signature 为提交步骤，否则为领取挑战步骤 */
export const WorkerDeviceStopEvidenceReqSchema = z.union([
  WorkerDeviceStopEvidenceSubmitReqSchema,
  WorkerDeviceStopEvidenceChallengeReqSchema,
]);
export type WorkerDeviceStopEvidenceReq = z.infer<
  typeof WorkerDeviceStopEvidenceReqSchema
>;

/** 两步共用的绑定/原输入标识响应字段 */
export const WorkerDeviceStopEvidenceChallengeRespSchema = z
  .object({
    challengeId: z.string().uuid(),
    installId: z.string().uuid(),
    expectedRevision: z.number().int().positive(),
    receiptStoreId: z.string().uuid(),
    sessionId: z.string().uuid(),
    clientMsgId: z.string().min(1).max(64),
    dispatchSeq: z.string().regex(/^[0-9]+$/),
    runId: z.string().min(1).max(128),
    /** Hub 当前待确认停止版本 */
    stopEpoch: z.string().regex(/^[0-9]+$/),
    /** 原账本必须推进并回传的停止水位（等于待确认版本） */
    stopWatermark: z.string().regex(/^[0-9]+$/),
    signingBytes: z.string().min(1),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type WorkerDeviceStopEvidenceChallengeResp = z.infer<
  typeof WorkerDeviceStopEvidenceChallengeRespSchema
>;

/** 停工证据挑战签名上下文（Hub 保存并重建，不信任请求附带字段） */
export const WorkerDeviceStopEvidenceSigningContextSchema = z
  .object({
    version: z.literal(WORKER_DEVICE_PROTOCOL_VERSION),
    purpose: z.literal('stopEvidence'),
    nonce: WorkerDevicePublicKeySchema,
    service: z.literal(WORKER_DEVICE_HUB_SERVICE),
    dataEpoch: z.string().uuid(),
    ownerId: z.string().uuid(),
    sid: z.string().uuid(),
    installId: z.string().uuid(),
    publicKeyFingerprint: WorkerDevicePublicKeySchema,
    expectedRevision: z.number().int().positive(),
    receiptStoreId: z.string().uuid(),
    sessionId: z.string().uuid(),
    clientMsgId: z.string().min(1).max(64),
    dispatchSeq: z.string().regex(/^[0-9]+$/),
    runId: z.string().min(1).max(128),
    stopEpoch: z.string().regex(/^[0-9]+$/),
  })
  .strict();
export type WorkerDeviceStopEvidenceSigningContext = z.infer<
  typeof WorkerDeviceStopEvidenceSigningContextSchema
>;

/** 构建停工证据挑战固定签名原文（紧凑 JSON，字段顺序固定） */
export function buildStopEvidenceSigningMessage(
  context: WorkerDeviceStopEvidenceSigningContext
): string {
  return JSON.stringify({
    version: context.version,
    purpose: context.purpose,
    nonce: context.nonce,
    service: context.service,
    dataEpoch: context.dataEpoch,
    ownerId: context.ownerId,
    sid: context.sid,
    installId: context.installId,
    publicKeyFingerprint: context.publicKeyFingerprint,
    expectedRevision: context.expectedRevision,
    receiptStoreId: context.receiptStoreId,
    sessionId: context.sessionId,
    clientMsgId: context.clientMsgId,
    dispatchSeq: context.dispatchSeq,
    runId: context.runId,
    stopEpoch: context.stopEpoch,
  });
}

/** 下发给壳的挑战 signingBytes（签名原文 UTF-8 字节的 base64url 编码） */
export function encodeStopEvidenceSigningBytes(
  context: WorkerDeviceStopEvidenceSigningContext
): string {
  return base64UrlEncodeUtf8(buildStopEvidenceSigningMessage(context));
}

/** 构建提交回执的规范签名原文：挑战原文全部字段 + 规范结果、停止水位与证据摘要 */
export function buildStopEvidenceSubmissionMessage(
  context: WorkerDeviceStopEvidenceSigningContext,
  submission: {
    outcome: StopEvidenceOutcome;
    stopWatermark: string;
    evidenceDigest: string;
  }
): string {
  return JSON.stringify({
    version: context.version,
    purpose: context.purpose,
    nonce: context.nonce,
    service: context.service,
    dataEpoch: context.dataEpoch,
    ownerId: context.ownerId,
    sid: context.sid,
    installId: context.installId,
    publicKeyFingerprint: context.publicKeyFingerprint,
    expectedRevision: context.expectedRevision,
    receiptStoreId: context.receiptStoreId,
    sessionId: context.sessionId,
    clientMsgId: context.clientMsgId,
    dispatchSeq: context.dispatchSeq,
    runId: context.runId,
    stopEpoch: context.stopEpoch,
    outcome: submission.outcome,
    stopWatermark: submission.stopWatermark,
    evidenceDigest: submission.evidenceDigest,
  });
}

/** 提交成功/重复查询返回的既有停工回执摘要（不含签名或凭证） */
export const WorkerDeviceStopEvidenceReceiptRespSchema = z
  .object({
    applied: z.literal(true),
    alreadyApplied: z.boolean(),
    receiptId: z.string().uuid(),
    challengeId: z.string().uuid(),
    installId: z.string().uuid(),
    sessionId: z.string().uuid(),
    clientMsgId: z.string().min(1).max(64),
    dispatchSeq: z.string().regex(/^[0-9]+$/),
    runId: z.string().min(1).max(128),
    stopEpoch: z.string().regex(/^[0-9]+$/),
    stopWatermark: z.string().regex(/^[0-9]+$/),
    outcome: StopEvidenceOutcomeSchema,
    evidenceDigest: z.string().min(1),
    appliedAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type WorkerDeviceStopEvidenceReceiptResp = z.infer<
  typeof WorkerDeviceStopEvidenceReceiptRespSchema
>;

/** 执行许可挑战（Hub→壳）：序号单调递增并绑定 connectionId；期限锚定发出时刻 */
export const WorkerPermitChallengeSchema = z
  .object({
    connectionId: z.string().uuid(),
    sequence: z.number().int().positive(),
    challengeId: z.string().uuid(),
    expiresInMs: z.number().int().positive(),
  })
  .strict();
export type WorkerPermitChallenge = z.infer<typeof WorkerPermitChallengeSchema>;

/** 执行许可请求（壳→Hub）：回显挑战序号/挑战号；Hub 核对当前连接代与挑战记录 */
export const WorkerPermitRequestSchema = z
  .object({
    connectionId: z.string().uuid(),
    sequence: z.number().int().positive(),
    challengeId: z.string().uuid(),
  })
  .strict();
export type WorkerPermitRequest = z.infer<typeof WorkerPermitRequestSchema>;

/** 执行许可授予（Hub→壳）：不延长挑战期限，约定期限为剩余毫秒 */
export const WorkerPermitGrantSchema = z
  .object({
    connectionId: z.string().uuid(),
    sequence: z.number().int().positive(),
    challengeId: z.string().uuid(),
    expiresInMs: z.number().int().min(0),
  })
  .strict();
export type WorkerPermitGrant = z.infer<typeof WorkerPermitGrantSchema>;

/** 执行许可确认（壳→Hub）：确认后才开放派发；到期/迟到确认无效 */
export const WorkerPermitConfirmSchema = z
  .object({
    connectionId: z.string().uuid(),
    sequence: z.number().int().positive(),
    challengeId: z.string().uuid(),
  })
  .strict();
export type WorkerPermitConfirm = z.infer<typeof WorkerPermitConfirmSchema>;
