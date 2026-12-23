/**
 * 桌面端内置 Worker 设备配对服务（apps/server）
 * 职责：持久登记首次配对申请、发放并一次性核销 Ed25519 签名挑战、签发 32 字节设备凭证（库中仅存 SHA-256 摘要），
 * 实现首次挑战丢回执后的同键找回、签发/取消共用申请锁的裁决、取消唯一后继与未决签发换发。
 * 安全口径：返回明文凭证仅一次（Cache-Control: no-store），任何列表/状态/重复请求/错误对象绝不回显秘密。
 * 契约对齐：字段、固定签名原文编码与错误码与 packages/shared/src/workerDevices.ts 同名同值，集成测试用共享 Schema 逐项校验。
 */
import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  verify as verifySignature,
  type KeyObject,
} from 'node:crypto';
import { z } from 'zod';
import { ErrorCode } from '@nbot/shared';
import { isUniqueViolationError, type DbContext, type DbTx } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import { computePermissionGeneration } from './codeAttentionProtocol.js';
import { withCodeNodeAuthorization } from './codeDispatchState.js';
import {
  WorkerDeviceConnections,
  type WorkerDeviceLiveConnection,
  type WorkerDeviceTicketRecord,
} from './workerDeviceConnections.js';
import {
  WorkerDeviceRevokeReqSchema,
  type WorkerDeviceRevokeReq,
} from '@nbot/shared';

/** 与 packages/shared/src/workerDevices.ts 保持同值的协议常量（服务端以本文件为运行事实源） */
export const WORKER_DEVICE_PROTOCOL_VERSION = 1;
export const WORKER_DEVICE_HUB_SERVICE = 'nbot-hub';
export const WORKER_DEVICE_CHALLENGE_TTL_SECONDS = 60;
const PUBLIC_KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;
/** 设备明文凭证固定 32 字节随机值（base64url）；credential_hash 存 sha256(utf8(base64url 凭证)) 的 32 字节摘要 */
const CREDENTIAL_BYTES = 32;
const HOSTNAME_MAX = 128;
/** Ed25519 公钥 SPKI DER 前缀：后接 32 字节原始公钥即可被标准库加载 */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** 设备配对领域错误码（与共享契约同名） */
export const WORKER_DEVICE_PAIRING_ERRORS = {
  ALREADY_ISSUED: 'ALREADY_ISSUED',
  PAIRING_REQUEST_CANCELLED: 'PAIRING_REQUEST_CANCELLED',
  PAIRING_REQUEST_CONFLICT: 'PAIRING_REQUEST_CONFLICT',
  PAIRING_CHALLENGE_INVALID: 'PAIRING_CHALLENGE_INVALID',
  PAIRING_PROOF_INVALID: 'PAIRING_PROOF_INVALID',
  PAIRING_REVISION_CONFLICT: 'PAIRING_REVISION_CONFLICT',
  PAIRING_SESSION_FORBIDDEN: 'PAIRING_SESSION_FORBIDDEN',
  /** 取票凭证与当前绑定摘要不符 */
  WORKER_DEVICE_CREDENTIAL_INVALID: 'WORKER_DEVICE_CREDENTIAL_INVALID',
  /** 设备绑定已撤销、脱节或节点被删除 */
  WORKER_DEVICE_REVOKED: 'WORKER_DEVICE_REVOKED',
} as const;

export type WorkerDevicePhase = 'pending' | 'active' | 'revoked';
const INTENT_VALUES = ['initial', 'recoverPending', 'repair'] as const;
export type WorkerDeviceIntent = (typeof INTENT_VALUES)[number];

const BASE64URL_32_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const BASE64URL_64_PATTERN = /^[A-Za-z0-9_-]{86}$/;

function isControlCodePoint(codePoint: number): boolean {
  return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f);
}

/** 去除控制字符并裁剪首尾空白；仅作显示描述，不参与安装身份判定 */
export function sanitizeWorkerDeviceHostname(input: string): string {
  let cleaned = '';
  // C0 控制字符、DEL 与 C1 控制字符一律移除，避免伪造换行或终端控制序列。
  for (const char of input) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (!isControlCodePoint(codePoint)) cleaned += char;
  }
  return cleaned.trim();
}

const HostnameSchema = z
  .string()
  .max(512, '主机名过长')
  .transform((value) => sanitizeWorkerDeviceHostname(value))
  .pipe(
    z
      .string()
      .min(1, '主机名不能为空')
      .max(HOSTNAME_MAX, '主机名最多 128 个字符')
  );
const PublicKeySchema = z
  .string()
  .regex(BASE64URL_32_PATTERN, '安装公钥必须是 32 字节值的 base64url 编码');
const SignatureSchema = z
  .string()
  .regex(BASE64URL_64_PATTERN, '签名必须是 64 字节 Ed25519 签名的 base64url 编码');

/** POST /challenges：首次登记入参（严格拒绝客户端携带 installId 等未声明字段） */
export const WorkerDeviceInitialChallengeInputSchema = z
  .object({
    purpose: z.literal('initial'),
    clientRequestId: z.string().uuid('clientRequestId 必须是 UUID'),
    attemptId: z.string().uuid('attemptId 必须是 UUID'),
    installationPublicKey: PublicKeySchema,
    hostname: HostnameSchema,
    previousClientRequestId: z
      .string()
      .uuid('previousClientRequestId 必须是 UUID')
      .optional(),
  })
  .strict();

/** POST /challenges：找回未决签发与明确重配的换发挑战入参 */
export const WorkerDeviceReissueChallengeInputSchema = z.discriminatedUnion(
  'purpose',
  [
    z
      .object({
        purpose: z.literal('recoverPending'),
        installId: z.string().uuid('installId 必须是 UUID'),
        attemptId: z.string().uuid('attemptId 必须是 UUID'),
        previousAttemptId: z.string().uuid('previousAttemptId 必须是 UUID'),
        expectedRevision: z.number().int().positive(),
        hostname: HostnameSchema,
      })
      .strict(),
    z
      .object({
        purpose: z.literal('repair'),
        installId: z.string().uuid('installId 必须是 UUID'),
        attemptId: z.string().uuid('attemptId 必须是 UUID'),
        previousAttemptId: z.string().uuid('previousAttemptId 必须是 UUID').optional(),
        expectedRevision: z.number().int().positive(),
        hostname: HostnameSchema,
      })
      .strict(),
  ]
);

export const WorkerDeviceChallengeInputSchema = z.union([
  WorkerDeviceInitialChallengeInputSchema,
  WorkerDeviceReissueChallengeInputSchema,
]);
export type WorkerDeviceChallengeInput = z.infer<
  typeof WorkerDeviceChallengeInputSchema
>;

/** POST /challenges/cancel：主人确认取消首次申请（绑定原请求键与原公钥指纹） */
export const WorkerDeviceCancelInputSchema = z
  .object({
    clientRequestId: z.string().uuid('clientRequestId 必须是 UUID'),
    installationPublicKey: PublicKeySchema,
  })
  .strict();
export type WorkerDeviceCancelInput = z.infer<
  typeof WorkerDeviceCancelInputSchema
>;

/** POST /:installId/issue 入参 */
export const WorkerDeviceIssueInputSchema = z
  .object({
    expectedRevision: z.number().int().min(0),
    attemptId: z.string().uuid('attemptId 必须是 UUID'),
    intent: z.enum(INTENT_VALUES),
    previousAttemptId: z
      .string()
      .uuid('previousAttemptId 必须是 UUID')
      .optional(),
    hostname: HostnameSchema,
    installationProof: z
      .object({
        challengeId: z.string().uuid('challengeId 必须是 UUID'),
        signature: SignatureSchema,
      })
      .strict(),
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
export type WorkerDeviceIssueInput = z.infer<typeof WorkerDeviceIssueInputSchema>;

/** POST /:installId/ticket 的 Proof 入参：当前版本与设备明文凭证（仅壳提交，响应不回显） */
export const WorkerDeviceTicketProofInputSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    credential: z.string().regex(BASE64URL_32_PATTERN, '设备凭证必须是 32 字节值的 base64url 编码'),
  })
  .strict();
export type WorkerDeviceTicketProofInput = z.infer<typeof WorkerDeviceTicketProofInputSchema>;

export interface WorkerDeviceStatus {
  installId: string;
  workerNodeId: string | null;
  hostname: string;
  phase: WorkerDevicePhase;
  revision: number;
  online: boolean;
  connectionId: string | null;
  lastSeenAt: string | null;
  /** S9：只有 active 设备在许可/授权/目录/对账全齐时为真；pending 状态省略该字段保持旧响应形状 */
  canDispatch?: boolean;
  /** S9：当前连接代已确认的许可序号；未确认/旧通道为 null；pending 省略 */
  permitSequence?: number | null;
}

/** S9：Hub 运行时注入的连接许可/撤销钩子（测试或独立服务不注入时退回旧在线语义） */
export interface WorkerDevicePairingRuntime {
  isDeviceConnectionUsable?(installId: string, live: WorkerDeviceLiveConnection): boolean;
  isDeviceCanDispatch?(installId: string, live: WorkerDeviceLiveConnection): boolean;
  devicePermitSequence?(installId: string, connectionId: string): number | null;
  beforeDeviceRevoke?(installId: string): void;
  abortDeviceRevoke?(installId: string): void;
  completeDeviceRevoke?(input: {
    installId: string;
    nodeId: string | null;
    ownerId: string;
    reason: string;
  }): Promise<void>;
}

export interface WorkerDeviceChallengeGrant {
  status: 'pending';
  clientRequestId: string | null;
  installId: string;
  attemptId: string;
  challengeId: string;
  signingBytes: string;
  expiresAt: string;
}

export interface WorkerDeviceIssuedDecision {
  status: 'issued';
  clientRequestId: string;
  installId: string;
  attemptId: string;
  revision: number;
  phase: WorkerDevicePhase;
}

export interface WorkerDeviceSuccessorRef {
  installId: string;
  clientRequestId: string;
  attemptId: string;
}

export interface WorkerDeviceCancelledDecision {
  status: 'cancelled';
  clientRequestId: string;
  installId: string;
  attemptId: string;
  successor: WorkerDeviceSuccessorRef | null;
}

export type WorkerDeviceChallengeDecision =
  | WorkerDeviceChallengeGrant
  | WorkerDeviceIssuedDecision
  | WorkerDeviceCancelledDecision;

export type WorkerDeviceCancelDecision =
  | WorkerDeviceIssuedDecision
  | WorkerDeviceCancelledDecision;

export interface WorkerDeviceIssueOutcome {
  kind: 'issued';
  httpStatus: 200 | 201;
  body: {
    installId: string;
    revision: number;
    attemptId: string;
    credential: string;
  };
}

export interface WorkerDeviceAlreadyIssuedOutcome {
  kind: 'already_issued';
  revision: number;
  phase: WorkerDevicePhase;
}

export type WorkerDeviceIssueResult =
  | WorkerDeviceIssueOutcome
  | WorkerDeviceAlreadyIssuedOutcome;

/** 当前已认证主人桌面会话（由路由守卫核验 owner + 有效桌面 sid 后传入） */
export interface WorkerDeviceActor {
  ownerId: string;
  sid: string;
  dataEpoch: string;
  /** 签发时实时权限代；取票前需在同一数据库事务内再次核对 */
  permissionGeneration?: string | null;
}

type SigningParams =
  | {
      kind: 'initial';
      clientRequestId: string;
      previousClientRequestId: string | null;
      hostname: string;
    }
  | {
      kind: 'recoverPending';
      previousAttemptId: string;
      hostname: string;
    }
  | {
      kind: 'repair';
      previousAttemptId: string | null;
      hostname: string;
    };

interface SigningContext {
  version: 1;
  purpose: WorkerDeviceIntent;
  nonce: string;
  service: 'nbot-hub';
  dataEpoch: string;
  ownerId: string;
  sid: string;
  installId: string;
  publicKeyFingerprint: string;
  expectedRevision: number;
  attemptId: string;
  params: SigningParams;
}

const SigningParamsSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('initial'),
      clientRequestId: z.string().uuid(),
      previousClientRequestId: z.string().uuid().nullable(),
      hostname: z.string().min(1).max(HOSTNAME_MAX),
    })
    .strict(),
  z
    .object({
      kind: z.literal('recoverPending'),
      previousAttemptId: z.string().uuid(),
      hostname: z.string().min(1).max(HOSTNAME_MAX),
    })
    .strict(),
  z
    .object({
      kind: z.literal('repair'),
      previousAttemptId: z.string().uuid().nullable(),
      hostname: z.string().min(1).max(HOSTNAME_MAX),
    })
    .strict(),
]);

const SigningContextSchema = z
  .object({
    version: z.literal(WORKER_DEVICE_PROTOCOL_VERSION),
    purpose: z.enum(INTENT_VALUES),
    nonce: z.string().regex(BASE64URL_32_PATTERN),
    service: z.literal(WORKER_DEVICE_HUB_SERVICE),
    dataEpoch: z.string().uuid(),
    ownerId: z.string().uuid(),
    sid: z.string().uuid(),
    installId: z.string().uuid(),
    publicKeyFingerprint: z.string().regex(BASE64URL_32_PATTERN),
    expectedRevision: z.number().int().min(0),
    attemptId: z.string().uuid(),
    params: SigningParamsSchema,
  })
  .strict();

/**
 * 重建 Hub 固定编码签名原文（紧凑 JSON、字段顺序与共享契约一致）。
 * 壳必须逐字复现后用安装私钥对 UTF-8 字节签名。
 */
export function buildWorkerDeviceSigningMessage(context: SigningContext): string {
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

function pairingError(
  statusCode: number,
  code: string,
  message: string,
  userMessage: string
): AppError {
  return new AppError({ statusCode, code, message, userMessage });
}

function conflictError(code: string, message: string, userMessage: string): AppError {
  return pairingError(409, code, message, userMessage);
}

function notFoundError(): AppError {
  return pairingError(
    404,
    ErrorCode.NOT_FOUND,
    'Worker device or pairing request not found',
    '没有找到这台电脑的配对记录'
  );
}

function validationError(message: string): AppError {
  return pairingError(400, ErrorCode.VALIDATION_ERROR, message, message);
}

function decodeBase64Url(
  value: string,
  expectedBytes: number,
  label: string
): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw validationError(`${label} 不是合法的 base64url 编码`);
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length !== expectedBytes) {
    throw validationError(`${label} 解码后长度应为 ${expectedBytes} 字节`);
  }
  return decoded;
}

function sha256Hex(input: Buffer | string): string {
  return createHash('sha256').update(input).digest('hex');
}

function sha256Base64Url(input: Buffer): string {
  return createHash('sha256').update(input).digest('base64url');
}

/** SHA-256 摘要以 32 字节原始二进制保存；Node 输出的 hex/base64url 用于核对与传输 */
function sha256Bytes(input: string): Buffer {
  return createHash('sha256').update(input, 'utf8').digest();
}

function loadEd25519PublicKey(rawPublicKey: Buffer): KeyObject | null {
  if (rawPublicKey.length !== PUBLIC_KEY_BYTES) return null;
  try {
    return createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, rawPublicKey]),
      format: 'der',
      type: 'spki',
    });
  } catch {
    return null;
  }
}

/** 按原安装公钥使用标准库 Ed25519 验签；任何异常按验签失败处理 */
export function verifyInstallationProof(
  rawPublicKey: Buffer,
  signingBytes: Buffer,
  signature: Buffer
): boolean {
  if (signature.length !== SIGNATURE_BYTES) return false;
  const key = loadEd25519PublicKey(rawPublicKey);
  if (!key) return false;
  try {
    return verifySignature(null, signingBytes, key, signature);
  } catch {
    return false;
  }
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function assertActor(actor: WorkerDeviceActor): void {
  if (!actor.ownerId || !actor.sid || !actor.dataEpoch) {
    throw pairingError(
      403,
      WORKER_DEVICE_PAIRING_ERRORS.PAIRING_SESSION_FORBIDDEN,
      'Only an active owner desktop session may perform worker device pairing',
      '只有主人桌面端登录可以配对这台电脑'
    );
  }
}

interface RequestRow extends Record<string, unknown> {
  install_id: string;
  owner_id: string;
  client_request_id: string;
  pub_hex: string;
  fp_hex: string;
  attempt_id: string;
  data_epoch: string;
  status: 'pending' | 'issued' | 'cancelled';
  previous_install_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  decided_at: Date | string | null;
}

interface BindingRow extends Record<string, unknown> {
  install_id: string;
  owner_id: string;
  node_id: string | null;
  bound_at: Date | string | null;
  pub_hex: string;
  hostname: string;
  revision: number;
  phase: WorkerDevicePhase;
  hash_hex: string | null;
  attempt_id: string;
  changed_at: Date | string;
  /** 列表/详情查询时附带的节点历史最后见到时刻；仅离线展示，不代表在线 */
  node_last_seen_at?: Date | string | null;
}

interface ChallengeRow extends Record<string, unknown> {
  challenge_id: string;
  install_id: string;
  owner_id: string;
  sid: string;
  purpose: WorkerDeviceIntent;
  nonce_hex: string;
  fp_hex: string;
  expected_revision: number;
  attempt_id: string;
  context: unknown;
  signing_hex: string;
  expires_at: Date | string;
  consumed_at: Date | string | null;
  invalidated_at: Date | string | null;
  created_at: Date | string;
  unexpired: boolean;
}

const REQUEST_COLUMNS = `r.install_id::text AS install_id, r.owner_id::text AS owner_id,
  r.client_request_id::text AS client_request_id,
  encode(r.installation_public_key, 'hex') AS pub_hex,
  encode(r.public_key_fingerprint, 'hex') AS fp_hex,
  r.attempt_id::text AS attempt_id, r.data_epoch::text AS data_epoch, r.status,
  r.previous_install_id::text AS previous_install_id,
  r.created_at, r.updated_at, r.decided_at`;

const BINDING_COLUMNS = `b.install_id::text AS install_id, b.owner_id::text AS owner_id,
  b.node_id::text AS node_id, b.bound_at,
  encode(b.installation_public_key, 'hex') AS pub_hex, b.hostname, b.revision, b.phase,
  encode(b.credential_hash, 'hex') AS hash_hex, b.attempt_id::text AS attempt_id,
  b.changed_at`;

const CHALLENGE_COLUMNS = `c.challenge_id::text AS challenge_id, c.install_id::text AS install_id,
  c.owner_id::text AS owner_id, c.sid::text AS sid, c.purpose,
  encode(c.nonce, 'hex') AS nonce_hex,
  encode(c.public_key_fingerprint, 'hex') AS fp_hex,
  c.expected_revision, c.attempt_id::text AS attempt_id, c.context,
  encode(c.signing_bytes, 'hex') AS signing_hex,
  c.expires_at, c.consumed_at, c.invalidated_at, c.created_at,
  (c.expires_at > clock_timestamp()) AS unexpired`;

function parseContextRow(row: ChallengeRow): SigningContext | null {
  let raw = row.context;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  const parsed = SigningContextSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function sameSigningParams(actual: SigningParams, expected: SigningParams): boolean {
  if (actual.kind !== expected.kind) return false;
  if (actual.hostname !== expected.hostname) return false;
  if (actual.kind === 'initial' && expected.kind === 'initial') {
    return (
      actual.clientRequestId === expected.clientRequestId &&
      actual.previousClientRequestId === expected.previousClientRequestId
    );
  }
  if (actual.kind === 'recoverPending' && expected.kind === 'recoverPending') {
    return actual.previousAttemptId === expected.previousAttemptId;
  }
  if (actual.kind === 'repair' && expected.kind === 'repair') {
    return actual.previousAttemptId === expected.previousAttemptId;
  }
  return false;
}

function challengeMatchesContext(
  row: ChallengeRow,
  expected: {
    purpose: WorkerDeviceIntent;
    ownerId: string;
    sid: string;
    installId: string;
    fingerprintHex: string;
    fingerprintB64: string;
    expectedRevision: number;
    attemptId: string;
    dataEpoch: string;
    params: SigningParams;
  }
): SigningContext | null {
  if (
    row.install_id !== expected.installId ||
    row.owner_id !== expected.ownerId ||
    row.sid !== expected.sid ||
    row.purpose !== expected.purpose ||
    row.fp_hex !== expected.fingerprintHex ||
    row.expected_revision !== expected.expectedRevision ||
    row.attempt_id !== expected.attemptId
  ) {
    return null;
  }
  const context = parseContextRow(row);
  if (!context) return null;
  if (
    context.version !== WORKER_DEVICE_PROTOCOL_VERSION ||
    context.service !== WORKER_DEVICE_HUB_SERVICE ||
    context.purpose !== expected.purpose ||
    context.dataEpoch !== expected.dataEpoch ||
    context.ownerId !== expected.ownerId ||
    context.sid !== expected.sid ||
    context.installId !== expected.installId ||
    context.publicKeyFingerprint !== expected.fingerprintB64 ||
    context.expectedRevision !== expected.expectedRevision ||
    context.attemptId !== expected.attemptId ||
    !sameSigningParams(context.params, expected.params)
  ) {
    return null;
  }
  return context;
}

/** 以库内保存的上下文重建签名原文，并与落库 signing_bytes 核对一致 */
function rebuildSigningBytes(row: ChallengeRow, context: SigningContext): Buffer | null {
  const rebuilt = Buffer.from(buildWorkerDeviceSigningMessage(context), 'utf8');
  const stored = Buffer.from(row.signing_hex, 'hex');
  return rebuilt.equals(stored) ? rebuilt : null;
}

export class WorkerDevicePairingService {
  constructor(
    private readonly db: DbContext,
    private readonly connections: WorkerDeviceConnections = new WorkerDeviceConnections(),
    private readonly runtime?: WorkerDevicePairingRuntime
  ) {}

  /** 列出当前主人的全部设备记录（含 pending 与 revoked 墓碑），绝不含凭证或摘要 */
  async listDevices(actor: WorkerDeviceActor): Promise<WorkerDeviceStatus[]> {
    assertActor(actor);
    const rows = await this.db.query<BindingRow>(
      `SELECT ${BINDING_COLUMNS}, n.last_seen_at AS node_last_seen_at
         FROM worker_device_bindings b
         LEFT JOIN worker_nodes n ON n.id = b.node_id
        WHERE b.owner_id = $1::uuid
        ORDER BY b.changed_at DESC, b.install_id ASC`,
      [actor.ownerId]
    );
    return rows.map((row) => this.toDeviceStatus(row));
  }

  /** 查询当前主人名下单台设备；不存在或属于其他主人时返回 null（路由按 404 隐藏） */
  async getDevice(
    actor: WorkerDeviceActor,
    installId: string
  ): Promise<WorkerDeviceStatus | null> {
    assertActor(actor);
    const rows = await this.db.query<BindingRow>(
      `SELECT ${BINDING_COLUMNS}, n.last_seen_at AS node_last_seen_at
         FROM worker_device_bindings b
         LEFT JOIN worker_nodes n ON n.id = b.node_id
        WHERE b.owner_id = $1::uuid AND b.install_id = $2::uuid`,
      [actor.ownerId, installId]
    );
    return rows[0] ? this.toDeviceStatus(rows[0]) : null;
  }

  private toDeviceStatus(row: BindingRow): WorkerDeviceStatus {
    // 在线只认本进程内存中的当前活连接，并要求绑定未撤销且连接代/版本与绑定行一致；
    // 断线后仅用节点历史最后见到时刻解释 lastSeenAt，绝不据历史 DB 心跳补在线。
    const live = this.connections.getLiveConnection(row.install_id);
    const usable = Boolean(
      live &&
        row.phase === 'active' &&
        row.node_id !== null &&
        live.nodeId === row.node_id &&
        live.revision === row.revision &&
        live.ownerId === row.owner_id &&
        (this.runtime?.isDeviceConnectionUsable
          ? this.runtime.isDeviceConnectionUsable(row.install_id, live)
          : true)
    );
    const online = usable;
    const status: WorkerDeviceStatus = {
      installId: row.install_id,
      workerNodeId: row.node_id,
      hostname: row.hostname,
      phase: row.phase,
      revision: row.revision,
      online,
      connectionId: online && live ? live.connectionId : null,
      lastSeenAt: online && live
        ? new Date(live.lastSeenAtMs).toISOString()
        : row.node_last_seen_at
          ? toIso(row.node_last_seen_at)
          : null,
    };
    // S9：pending 响应保持原字段集（兼容已发布契约）；active/revoked 明确给出可派状态与许可序号。
    if (row.phase !== 'pending') {
      status.canDispatch = row.phase === 'active' && online && live
        ? (this.runtime?.isDeviceCanDispatch
            ? this.runtime.isDeviceCanDispatch(row.install_id, live)
            : true)
        : false;
      status.permitSequence = row.phase === 'active' && online && live
        ? (this.runtime?.devicePermitSequence
            ? this.runtime.devicePermitSequence(row.install_id, live.connectionId)
            : null)
        : null;
    }
    return status;
  }

  /**
   * S9：POST /:installId/revoke 单机撤销。
   * 与派发/停证共用节点授权门：事务内锁绑定清摘要、增代写 revoked，并失效未核销挑战；
   * 提交后立即断指定安装连接、冻结该节点旧会话，邻机与 CLI 不受影响；同已撤代重复撤销幂等。
   */
  async revokeDevice(
    actor: WorkerDeviceActor,
    installId: string,
    input: WorkerDeviceRevokeReq
  ): Promise<WorkerDeviceStatus> {
    assertActor(actor);
    const proof = WorkerDeviceRevokeReqSchema.parse(input);
    const normalizedInstallId = installId.toLowerCase();
    const [pre] = await this.db.query<{ owner_id: string; node_id: string | null }>(
      `SELECT owner_id::text AS owner_id, node_id::text AS node_id
         FROM worker_device_bindings WHERE install_id = $1::uuid`,
      [normalizedInstallId]
    );
    if (!pre || pre.owner_id !== actor.ownerId) throw notFoundError();
    const run = () => this.revokeDeviceLocked(actor, normalizedInstallId, proof, pre.node_id);
    return pre.node_id
      ? withCodeNodeAuthorization(this.db, pre.node_id, run)
      : run();
  }

  private async revokeDeviceLocked(
    actor: WorkerDeviceActor,
    installId: string,
    proof: WorkerDeviceRevokeReq,
    nodeId: string | null
  ): Promise<WorkerDeviceStatus> {
    let committed = false;
    try {
      this.runtime?.beforeDeviceRevoke?.(installId);
      await this.db.withTransaction(async (tx) => {
        // 管理撤销允许任意有效主人会话（网页/桌面）；与签发/取票一样在锁内复核实时会话与数据代。
        const [sessionRow] = await tx.query<{
          revoked_at: Date | string | null;
          session_epoch: string | null;
          status: string;
          role: string;
          token_version: number;
          permission_base: string;
        }>(
          `SELECT s.revoked_at, s.data_epoch::text AS session_epoch,
                  u.status, u.role, u.token_version, ps.generation::text AS permission_base
             FROM user_sessions s
             JOIN users u ON u.id = s.user_id
             CROSS JOIN code_attention_permission_state ps
            WHERE s.id = $1::uuid AND s.user_id = $2::uuid AND ps.singleton = TRUE`,
          [actor.sid, actor.ownerId]
        );
        const [epochRow] = await tx.query<{ data_epoch: string }>(
          `SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton`
        );
        const permissionGeneration = sessionRow
          ? computePermissionGeneration(sessionRow.permission_base, Number(sessionRow.token_version))
          : null;
        if (
          !sessionRow ||
          sessionRow.revoked_at !== null ||
          sessionRow.status !== 'active' ||
          sessionRow.role !== 'owner' ||
          !epochRow ||
          sessionRow.session_epoch !== epochRow.data_epoch ||
          epochRow.data_epoch !== actor.dataEpoch ||
          (actor.permissionGeneration && permissionGeneration !== actor.permissionGeneration)
        ) {
          throw pairingError(
            401,
            WORKER_DEVICE_PAIRING_ERRORS.PAIRING_SESSION_FORBIDDEN,
            'Owner session changed or is stale before revoking worker device',
            '登录状态已变化，请重新验证身份后再试'
          );
        }
        const [binding] = await tx.query<BindingRow>(
          `SELECT ${BINDING_COLUMNS}
             FROM worker_device_bindings b
            WHERE b.install_id = $1::uuid AND b.owner_id = $2::uuid
            FOR UPDATE`,
          [installId, actor.ownerId]
        );
        if (!binding) throw notFoundError();
        if (binding.phase === 'revoked') {
          // 同已撤代（当前墓碑版本或其前一版本，覆盖并发重复撤销）幂等成功；其他旧版本仍按状态变化拒绝。
          if (
            proof.expectedRevision !== binding.revision &&
            proof.expectedRevision !== binding.revision - 1
          ) {
            throw conflictError(
              WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REVISION_CONFLICT,
              `Binding revision mismatch for revoked device: current ${binding.revision}, got ${proof.expectedRevision}`,
              '设备状态已变化，请刷新当前版本后重试'
            );
          }
          return;
        }
        if (binding.revision !== proof.expectedRevision) {
          throw conflictError(
            WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REVISION_CONFLICT,
            `Binding revision mismatch: expected ${binding.revision}, got ${proof.expectedRevision}`,
            '设备状态已变化，请刷新当前版本后重试'
          );
        }
        const updated = await tx.query<{ revision: number }>(
          `UPDATE worker_device_bindings b
              SET phase = 'revoked',
                  revision = b.revision + 1,
                  credential_hash = NULL,
                  changed_at = clock_timestamp()
            WHERE b.install_id = $1::uuid
              AND b.owner_id = $2::uuid
              AND b.revision = $3
              AND b.phase <> 'revoked'
            RETURNING b.revision`,
          [installId, actor.ownerId, binding.revision]
        );
        if (!updated[0]) {
          throw conflictError(
            WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REVISION_CONFLICT,
            'Binding changed during revoke',
            '设备状态已变化，请刷新当前版本后重试'
          );
        }
        await tx.query(
          `UPDATE worker_device_challenges
              SET invalidated_at = clock_timestamp()
            WHERE install_id = $1::uuid AND invalidated_at IS NULL`,
          [installId]
        );
        await tx.query(
          `UPDATE worker_device_stop_evidence_challenges
              SET invalidated_at = clock_timestamp()
            WHERE install_id = $1::uuid AND invalidated_at IS NULL`,
          [installId]
        );
      });
      committed = true;
      // 仍在节点授权门内：提交后立即断开指定安装连接并冻结其活动会话，再释放门给后续派发。
      await this.runtime?.completeDeviceRevoke?.({
        installId,
        nodeId,
        ownerId: actor.ownerId,
        reason: 'device_revoked',
      });
      const [row] = await this.db.query<BindingRow>(
        `SELECT ${BINDING_COLUMNS}, n.last_seen_at AS node_last_seen_at
           FROM worker_device_bindings b
           LEFT JOIN worker_nodes n ON n.id = b.node_id
          WHERE b.install_id = $1::uuid AND b.owner_id = $2::uuid`,
        [installId, actor.ownerId]
      );
      if (!row) throw notFoundError();
      return this.toDeviceStatus(row);
    } catch (error) {
      if (!committed) this.runtime?.abortDeviceRevoke?.(installId);
      throw error;
    }
  }

  /**
   * POST /:installId/ticket：同一 DB 事务核对主人桌面会话、数据代、权限代、绑定版本与凭证摘要；
   * 首次成功将 pending 激活为 active（不写 bound_at）；提交后仅在当前 Hub 内存登记 60 秒一次性短票摘要。
   */
  async issueTicket(
    actor: WorkerDeviceActor,
    installId: string,
    input: WorkerDeviceTicketProofInput
  ): Promise<{ ticket: string; expiresAt: string; connectionId: string }> {
    assertActor(actor);
    const proof = WorkerDeviceTicketProofInputSchema.parse(input);
    const expectedHash = sha256Bytes(proof.credential);
    const issued = await this.db.withTransaction(async (tx) => {
      // 会话、账号、数据代、权限代与绑定行都在同一事务内复核，避免鉴权后到取票间的状态变化被沿用。
      const [sessionRow] = await tx.query<{
        device_type: string;
        revoked_at: Date | string | null;
        session_epoch: string | null;
        status: string;
        role: string;
        token_version: number;
        permission_base: string;
      }>(
        `SELECT s.device_type, s.revoked_at, s.data_epoch::text AS session_epoch,
                u.status, u.role, u.token_version, ps.generation::text AS permission_base
           FROM user_sessions s
           JOIN users u ON u.id = s.user_id
           CROSS JOIN code_attention_permission_state ps
          WHERE s.id = $1::uuid AND s.user_id = $2::uuid AND ps.singleton = TRUE`,
        [actor.sid, actor.ownerId]
      );
      const [epochRow] = await tx.query<{ data_epoch: string }>(
        `SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton`
      );
      const permissionGeneration = sessionRow
        ? computePermissionGeneration(sessionRow.permission_base, Number(sessionRow.token_version))
        : null;
      if (
        !sessionRow ||
        sessionRow.device_type !== 'desktop' ||
        sessionRow.revoked_at !== null ||
        sessionRow.status !== 'active' ||
        sessionRow.role !== 'owner' ||
        !epochRow ||
        sessionRow.session_epoch !== epochRow.data_epoch ||
        epochRow.data_epoch !== actor.dataEpoch ||
        !permissionGeneration ||
        !actor.permissionGeneration ||
        permissionGeneration !== actor.permissionGeneration
      ) {
        throw pairingError(
          401,
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_SESSION_FORBIDDEN,
          'Desktop owner session changed or is stale before issuing worker ticket',
          '登录状态已变化，请重新验证身份后再试'
        );
      }

      const [binding] = await tx.query<BindingRow>(
        `SELECT ${BINDING_COLUMNS}
           FROM worker_device_bindings b
          WHERE b.install_id = $1::uuid AND b.owner_id = $2::uuid
          FOR UPDATE`,
        [installId, actor.ownerId]
      );
      if (!binding) throw notFoundError();
      if (binding.phase === 'revoked' || (binding.bound_at !== null && binding.node_id === null)) {
        throw pairingError(
          403,
          WORKER_DEVICE_PAIRING_ERRORS.WORKER_DEVICE_REVOKED,
          'Worker device binding is revoked or detached',
          '这台电脑已停用或需要主人重新配对'
        );
      }
      if (binding.revision !== proof.expectedRevision) {
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REVISION_CONFLICT,
          `Binding revision mismatch: expected ${binding.revision}, got ${proof.expectedRevision}`,
          '设备状态已变化，请刷新当前版本后重试'
        );
      }
      if (!binding.hash_hex) {
        throw pairingError(
          403,
          WORKER_DEVICE_PAIRING_ERRORS.WORKER_DEVICE_CREDENTIAL_INVALID,
          'Worker device has no active credential hash',
          '设备凭证已失效，请重新配对'
        );
      }
      const storedHash = Buffer.from(binding.hash_hex, 'hex');
      if (storedHash.length !== expectedHash.length || !timingSafeEqual(storedHash, expectedHash)) {
        throw pairingError(
          403,
          WORKER_DEVICE_PAIRING_ERRORS.WORKER_DEVICE_CREDENTIAL_INVALID,
          'Worker device credential does not match the current binding',
          '设备凭证校验未通过，无法为这台电脑取票'
        );
      }
      if (binding.phase === 'pending') {
        const activated = await tx.query<{ install_id: string }>(
          `UPDATE worker_device_bindings b
              SET phase = 'active'
            WHERE b.install_id = $1::uuid
              AND b.revision = $2
              AND b.phase = 'pending'
            RETURNING b.install_id::text AS install_id`,
          [installId, binding.revision]
        );
        if (!activated[0]) {
          throw conflictError(
            WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REVISION_CONFLICT,
            'Worker device binding changed while activating',
            '设备状态已变化，请刷新当前版本后重试'
          );
        }
      }
      const ticketRecord: Omit<
        WorkerDeviceTicketRecord,
        'ticketDigest' | 'sequence' | 'issuedAtMs' | 'expiresAtMs'
      > = {
        ownerId: actor.ownerId,
        sid: actor.sid,
        dataEpoch: actor.dataEpoch,
        permissionGeneration,
        installId: binding.install_id,
        revision: binding.revision,
        connectionId: randomUUID(),
        nodeId: binding.node_id,
      };
      return { ticketRecord, connectionId: ticketRecord.connectionId };
    });

    // 事务提交后才登记内存票；明文票只出现在本次响应中，不落库、不写日志。
    const issuedTicket = this.connections.issueTicket({
      ownerId: issued.ticketRecord.ownerId,
      sid: issued.ticketRecord.sid,
      dataEpoch: issued.ticketRecord.dataEpoch,
      permissionGeneration: issued.ticketRecord.permissionGeneration,
      installId: issued.ticketRecord.installId,
      revision: issued.ticketRecord.revision,
      connectionId: issued.connectionId,
      nodeId: issued.ticketRecord.nodeId,
    });
    return {
      ticket: issuedTicket.ticket,
      expiresAt: issuedTicket.expiresAt,
      connectionId: issuedTicket.connectionId,
    };
  }

  /**
   * POST /challenges：首次登记 / 同键找回 / 取消后唯一后继，以及 recoverPending / repair 换发挑战。
   */
  async createChallenge(
    actor: WorkerDeviceActor,
    input: WorkerDeviceChallengeInput
  ): Promise<WorkerDeviceChallengeDecision> {
    assertActor(actor);
    if (input.purpose === 'initial') {
      return this.createInitialChallenge(actor, input);
    }
    return this.createReissueChallenge(actor, input);
  }

  private async createInitialChallenge(
    actor: WorkerDeviceActor,
    input: z.infer<typeof WorkerDeviceInitialChallengeInputSchema>
  ): Promise<WorkerDeviceChallengeDecision> {
    const publicKeyRaw = decodeBase64Url(
      input.installationPublicKey,
      PUBLIC_KEY_BYTES,
      'installationPublicKey'
    );
    const fingerprint = createHash('sha256').update(publicKeyRaw).digest();
    const fingerprintHex = fingerprint.toString('hex');
    const fingerprintB64 = fingerprint.toString('base64url');
    const hostname = sanitizeWorkerDeviceHostname(input.hostname);
    const previousClientRequestId = input.previousClientRequestId ?? null;

    try {
      return await this.db.withTransaction(async (tx) => {
        // 携带前件申请号时先锁定前件：只有已取消的本人申请才允许显式重配登记唯一后继。
        let predecessor: RequestRow | null = null;
        if (previousClientRequestId) {
          const predRows = await tx.query<RequestRow>(
            `SELECT ${REQUEST_COLUMNS}
               FROM worker_device_pairing_requests r
              WHERE r.owner_id = $1::uuid AND r.client_request_id = $2::uuid
              FOR UPDATE`,
            [actor.ownerId, previousClientRequestId]
          );
          predecessor = predRows[0] ?? null;
          // 前件不存在（含其他主人的申请）统一按未找到隐藏，不能静默新建原号。
          if (!predecessor) throw notFoundError();
          if (predecessor.data_epoch !== actor.dataEpoch) {
            throw conflictError(
              WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
              'Previous pairing request belongs to a stale data epoch',
              '原配对申请已过期，请重新登录后再试'
            );
          }
          if (predecessor.status !== 'cancelled') {
            throw conflictError(
              WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
              'Only a cancelled pairing request can be referenced by an explicit successor',
              '原配对申请尚未取消，不能登记新申请'
            );
          }
        }

        // 同键申请：先锁行，命中后进入同键找回/裁决分支（含并发首请求的败者）。
        const existing = await this.findRequestByOwnerKeyForUpdate(
          tx,
          actor.ownerId,
          input.clientRequestId
        );
        if (!existing && predecessor) {
          // 前件已有后继时：同后继请求会在上面的同键查询命中；不同新键一律拒绝，保证唯一后继。
          const successorRows = await tx.query<{ install_id: string }>(
            `SELECT r.install_id::text AS install_id
               FROM worker_device_pairing_requests r
              WHERE r.previous_install_id = $1::uuid
              FOR UPDATE`,
            [predecessor.install_id]
          );
          if (successorRows[0]) {
            throw conflictError(
              WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
              'The cancelled pairing request already has its unique successor',
              '原申请已登记过唯一后继，请沿用原请求重试'
            );
          }
        }
        if (existing) {
          return this.handleExistingInitialRequest(
            tx,
            actor,
            existing,
            {
              fingerprintHex,
              fingerprintB64,
              attemptId: input.attemptId,
              hostname,
              previousClientRequestId,
              predecessorInstallId: predecessor?.install_id ?? null,
            }
          );
        }

        // 每个原公钥指纹只允许一笔当前申请，且已登记的安装公钥不可再次首次登记。
        const activeSameKey = await tx.query<{ install_id: string; status: string }>(
          `SELECT r.install_id::text AS install_id, r.status
             FROM worker_device_pairing_requests r
            WHERE encode(r.public_key_fingerprint, 'hex') = $1
              AND r.status <> 'cancelled'
            LIMIT 1`,
          [fingerprintHex]
        );
        if (activeSameKey[0]) {
          throw conflictError(
            WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
            'An active pairing request already exists for this installation public key',
            '这台电脑已有进行中的配对申请，请使用原请求键继续'
          );
        }
        const boundSameKey = await tx.query<{ install_id: string }>(
          `SELECT b.install_id::text AS install_id
             FROM worker_device_bindings b
            WHERE encode(b.installation_public_key, 'hex') = $1
            LIMIT 1`,
          [fingerprintHex]
        );
        if (boundSameKey[0]) {
          throw conflictError(
            WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
            'This installation public key is already registered',
            '这台电脑的安装密钥已经登记；如需重新配对，请先撤销或按找回流程处理'
          );
        }
        // 已有取消墓碑的同指纹申请：必须显式携带原请求键作为前件，不能静默领新号。
        const cancelledSameKey = await tx.query<{ install_id: string }>(
          `SELECT r.install_id::text AS install_id
             FROM worker_device_pairing_requests r
            WHERE encode(r.public_key_fingerprint, 'hex') = $1
            ORDER BY r.created_at DESC
            LIMIT 1`,
          [fingerprintHex]
        );
        if (cancelledSameKey[0] && !predecessor) {
          throw conflictError(
            WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
            'A cancelled pairing request exists for this public key; explicit predecessor is required',
            '这台电脑之前的配对申请已取消，请携带原申请号明确重新配对'
          );
        }

        const installId = randomUUID();
        const inserted = await tx.query<RequestRow>(
          `INSERT INTO worker_device_pairing_requests
             (install_id, owner_id, client_request_id, installation_public_key,
              public_key_fingerprint, attempt_id, data_epoch, status, previous_install_id)
           VALUES ($1::uuid, $2::uuid, $3::uuid, decode($4, 'hex'), decode($5, 'hex'),
                   $6::uuid, $7::uuid, 'pending', $8::uuid)
           ON CONFLICT DO NOTHING
           RETURNING install_id::text AS install_id, owner_id::text AS owner_id,
                     client_request_id::text AS client_request_id,
                     encode(installation_public_key, 'hex') AS pub_hex,
                     encode(public_key_fingerprint, 'hex') AS fp_hex,
                     attempt_id::text AS attempt_id, data_epoch::text AS data_epoch, status,
                     previous_install_id::text AS previous_install_id,
                     created_at, updated_at, decided_at`,
          [
            installId,
            actor.ownerId,
            input.clientRequestId,
            publicKeyRaw.toString('hex'),
            fingerprintHex,
            input.attemptId,
            actor.dataEpoch,
            predecessor?.install_id ?? null,
          ]
        );
        if (!inserted[0]) {
          // 并发首请求：另一事务已登记同键申请（或同指纹冲突），重读后按既有申请裁决。
          const raced = await this.findRequestByOwnerKeyForUpdate(
            tx,
            actor.ownerId,
            input.clientRequestId
          );
          if (raced) {
            return this.handleExistingInitialRequest(tx, actor, raced, {
              fingerprintHex,
              fingerprintB64,
              attemptId: input.attemptId,
              hostname,
              previousClientRequestId,
              predecessorInstallId: predecessor?.install_id ?? null,
            });
          }
          throw conflictError(
            WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
            'Pairing request conflicts with an existing application for the same key',
            '这台电脑的配对申请发生冲突，请重试或使用原请求键找回'
          );
        }
        const request = inserted[0];
        const params: SigningParams = {
          kind: 'initial',
          clientRequestId: request.client_request_id,
          previousClientRequestId,
          hostname,
        };
        const grant = await this.issueChallengeWithReuse(tx, {
          actor,
          installId: request.install_id,
          purpose: 'initial',
          fingerprintHex,
          fingerprintB64,
          expectedRevision: 0,
          attemptId: request.attempt_id,
          params,
          clientRequestId: request.client_request_id,
        });
        return grant;
        });
    } catch (error) {
      // 兜底把未被 ON CONFLICT 吸收的唯一约束竞争映射为可重试冲突，避免泄露数据库原文。
      if (isUniqueViolationError(error)) {
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
          'Pairing request conflicted with a concurrent application',
          '这台电脑的配对申请正在并发办理，请稍后重试或使用原请求键找回'
        );
      }
      throw error;
    }
  }

  private async handleExistingInitialRequest(
    tx: DbTx,
    actor: WorkerDeviceActor,
    existing: RequestRow,
    expected: {
      fingerprintHex: string;
      fingerprintB64: string;
      attemptId: string;
      hostname: string;
      previousClientRequestId: string | null;
      predecessorInstallId: string | null;
    }
  ): Promise<WorkerDeviceChallengeDecision> {
    // 同键必须匹配原安装公钥指纹与首次登记的 attempt，避免换钥或换 attempt 覆盖原申请。
    if (existing.fp_hex !== expected.fingerprintHex) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
        'clientRequestId is already bound to a different installation public key',
        '该请求号已绑定另一把安装公钥，请使用原安装密钥或新的请求号'
      );
    }
    // 自洽核对：落库公钥指纹必须等于原公钥的 SHA-256，防止记录被破坏后错验。
    const storedFingerprint = sha256Hex(Buffer.from(existing.pub_hex, 'hex'));
    if (storedFingerprint !== existing.fp_hex) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
        'Stored installation public key fingerprint is corrupted',
        '这台电脑的配对记录异常，请重新配对'
      );
    }
    if (expected.previousClientRequestId) {
      const boundPredecessor = existing.previous_install_id ?? null;
      if (boundPredecessor !== expected.predecessorInstallId) {
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
          'clientRequestId is already bound to a different predecessor application',
          '该请求号关联的原申请不一致，请核对后重试'
        );
      }
    }
    if (existing.attempt_id !== expected.attemptId) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
        'clientRequestId is already bound to a different attempt',
        '该请求号已绑定另一次配对尝试，请沿用原 attempt 或新的请求号'
      );
    }
    if (existing.data_epoch !== actor.dataEpoch) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
        'Pairing request belongs to a stale data epoch',
        '配对申请已过期，请重新登录后再试'
      );
    }

    if (existing.status === 'issued') {
      const bindings = await tx.query<BindingRow>(
        `SELECT ${BINDING_COLUMNS}
           FROM worker_device_bindings b
          WHERE b.install_id = $1::uuid`,
        [existing.install_id]
      );
      const binding = bindings[0];
      if (!binding) {
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
          'Issued pairing request has no binding record',
          '这台电脑的配对状态异常，请联系主人重新配对'
        );
      }
      return {
        status: 'issued',
        clientRequestId: existing.client_request_id,
        installId: existing.install_id,
        attemptId: existing.attempt_id,
        revision: binding.revision,
        phase: binding.phase,
      };
    }

    if (existing.status === 'cancelled') {
      return this.buildCancelledDecision(tx, existing);
    }

    // pending：先确定原申请自己登记的前件请求号，再复用原有效挑战或续发新挑战。
    let previousClientRequestId: string | null = expected.previousClientRequestId;
    if (!previousClientRequestId && existing.previous_install_id) {
      const predRows = await tx.query<{ client_request_id: string }>(
        `SELECT r.client_request_id::text AS client_request_id
           FROM worker_device_pairing_requests r
          WHERE r.install_id = $1::uuid`,
        [existing.previous_install_id]
      );
      previousClientRequestId = predRows[0]?.client_request_id ?? null;
    }
    const params: SigningParams = {
      kind: 'initial',
      clientRequestId: existing.client_request_id,
      previousClientRequestId,
      hostname: expected.hostname,
    };
    return this.issueChallengeWithReuse(tx, {
      actor,
      installId: existing.install_id,
      purpose: 'initial',
      fingerprintHex: existing.fp_hex,
      fingerprintB64: sha256Base64Url(Buffer.from(existing.pub_hex, 'hex')),
      expectedRevision: 0,
      attemptId: existing.attempt_id,
      params,
      clientRequestId: existing.client_request_id,
    });
  }

  private async buildCancelledDecision(
    tx: DbTx,
    request: RequestRow
  ): Promise<WorkerDeviceCancelledDecision> {
    const successors = await tx.query<{
      install_id: string;
      client_request_id: string;
      attempt_id: string;
    }>(
      `SELECT r.install_id::text AS install_id,
              r.client_request_id::text AS client_request_id,
              r.attempt_id::text AS attempt_id
         FROM worker_device_pairing_requests r
        WHERE r.previous_install_id = $1::uuid
        LIMIT 1`,
      [request.install_id]
    );
    const successor = successors[0]
      ? {
          installId: successors[0].install_id,
          clientRequestId: successors[0].client_request_id,
          attemptId: successors[0].attempt_id,
        }
      : null;
    return {
      status: 'cancelled',
      clientRequestId: request.client_request_id,
      installId: request.install_id,
      attemptId: request.attempt_id,
      successor,
    };
  }

  private async createReissueChallenge(
    actor: WorkerDeviceActor,
    input: z.infer<typeof WorkerDeviceReissueChallengeInputSchema>
  ): Promise<WorkerDeviceChallengeGrant> {
    const hostname = sanitizeWorkerDeviceHostname(input.hostname);
    return this.db.withTransaction(async (tx) => {
      // 统一锁序：先锁申请行（若存在），再锁绑定行，与签发事务保持一致避免死锁。
      const requestRows = await tx.query<RequestRow>(
        `SELECT ${REQUEST_COLUMNS}
           FROM worker_device_pairing_requests r
          WHERE r.install_id = $1::uuid
          FOR UPDATE`,
        [input.installId]
      );
      const request = requestRows[0] ?? null;
      if (request) {
        if (request.owner_id !== actor.ownerId) throw notFoundError();
        if (request.data_epoch !== actor.dataEpoch) {
          throw conflictError(
            WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
            'Pairing request belongs to a stale data epoch',
            '配对申请已过期，请重新登录后再试'
          );
        }
      }
      const bindingRows = await tx.query<BindingRow>(
        `SELECT ${BINDING_COLUMNS}
           FROM worker_device_bindings b
          WHERE b.install_id = $1::uuid
          FOR UPDATE`,
        [input.installId]
      );
      const binding = bindingRows[0] ?? null;
      if (!binding || binding.owner_id !== actor.ownerId) {
        throw notFoundError();
      }
      if (binding.phase === 'revoked') {
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
          'Revoked worker device cannot be reissued without explicit new registration',
          '这台电脑已停用，需主人重新配对并登记新安装'
        );
      }
      if (input.purpose === 'recoverPending' && binding.phase !== 'pending') {
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
          'recoverPending is only allowed while the binding is still pending',
          '当前设备已确认有效，无需找回未决签发；如需换发请使用明确重配'
        );
      }
      if (binding.attempt_id === input.attemptId) {
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REVISION_CONFLICT,
          'This attempt was already used for the current binding revision',
          '这次配对尝试已处理过，请刷新状态后重试'
        );
      }
      if (binding.revision !== input.expectedRevision) {
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REVISION_CONFLICT,
          `Binding revision mismatch: expected ${binding.revision}, got ${input.expectedRevision}`,
          '设备状态已变化，请刷新当前版本后重试'
        );
      }
      if (
        input.purpose === 'recoverPending' &&
        input.previousAttemptId !== binding.attempt_id
      ) {
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REVISION_CONFLICT,
          'previousAttemptId does not match the last issued attempt',
          '上次签发记录不匹配，请核对本机未决申请后重试'
        );
      }
      if (
        input.purpose === 'repair' &&
        input.previousAttemptId !== undefined &&
        input.previousAttemptId !== binding.attempt_id
      ) {
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REVISION_CONFLICT,
          'previousAttemptId does not match the last issued attempt',
          '上次签发记录不匹配，请核对本机设备记录后重试'
        );
      }

      const rawPublicKey = Buffer.from(binding.pub_hex, 'hex');
      const fingerprintHex = sha256Hex(rawPublicKey);
      const fingerprintB64 = sha256Base64Url(rawPublicKey);
      const params: SigningParams =
        input.purpose === 'recoverPending'
          ? {
              kind: 'recoverPending',
              previousAttemptId: input.previousAttemptId!,
              hostname,
            }
          : {
              kind: 'repair',
              previousAttemptId: input.previousAttemptId ?? null,
              hostname,
            };
      return this.issueChallengeWithReuse(tx, {
        actor,
        installId: binding.install_id,
        purpose: input.purpose,
        fingerprintHex,
        fingerprintB64,
        expectedRevision: input.expectedRevision,
        attemptId: input.attemptId,
        params,
        clientRequestId: null,
      });
    });
  }

  /**
   * 复用仍有效的原挑战（同 sid、同参数、未消费、未过期、未失效）；
   * 否则在同一申请/绑定上续发新挑战，并把已过期旧挑战标为失效。
   */
  private async issueChallengeWithReuse(
    tx: DbTx,
    options: {
      actor: WorkerDeviceActor;
      installId: string;
      purpose: WorkerDeviceIntent;
      fingerprintHex: string;
      fingerprintB64: string;
      expectedRevision: number;
      attemptId: string;
      params: SigningParams;
      clientRequestId: string | null;
    }
  ): Promise<WorkerDeviceChallengeGrant> {
    const { actor, installId, purpose, expectedRevision, attemptId, params } = options;
    const activeRows = await tx.query<ChallengeRow>(
      `SELECT ${CHALLENGE_COLUMNS}
         FROM worker_device_challenges c
        WHERE c.install_id = $1::uuid
          AND c.purpose = $2
          AND c.consumed_at IS NULL
          AND c.invalidated_at IS NULL
          AND c.expires_at > clock_timestamp()
          AND c.sid = $3::uuid
          AND c.attempt_id = $4::uuid
          AND c.expected_revision = $5
          AND encode(c.public_key_fingerprint, 'hex') = $6
        ORDER BY c.created_at DESC, c.challenge_id DESC`,
      [
        installId,
        purpose,
        actor.sid,
        attemptId,
        expectedRevision,
        options.fingerprintHex,
      ]
    );
    for (const row of activeRows) {
      if (row.unexpired === false) continue;
      const context = challengeMatchesContext(row, {
        purpose,
        ownerId: actor.ownerId,
        sid: actor.sid,
        installId,
        fingerprintHex: options.fingerprintHex,
        fingerprintB64: options.fingerprintB64,
        expectedRevision,
        attemptId,
        dataEpoch: actor.dataEpoch,
        params,
      });
      if (!context) continue;
      const signingBytes = rebuildSigningBytes(row, context);
      if (!signingBytes) continue;
      return {
        status: 'pending',
        clientRequestId: options.clientRequestId,
        installId,
        attemptId,
        challengeId: row.challenge_id,
        signingBytes: signingBytes.toString('base64url'),
        expiresAt: toIso(row.expires_at),
      };
    }

    // 续发新挑战前，把同一申请/绑定上已过期的未消费旧挑战显式标记失效。
    await tx.query(
      `UPDATE worker_device_challenges c
          SET invalidated_at = clock_timestamp()
        WHERE c.install_id = $1::uuid
          AND c.purpose = $2
          AND c.consumed_at IS NULL
          AND c.invalidated_at IS NULL
          AND c.expires_at <= clock_timestamp()`,
      [installId, purpose]
    );

    const challengeId = randomUUID();
    const nonce = randomBytes(32);
    const context: SigningContext = {
      version: WORKER_DEVICE_PROTOCOL_VERSION,
      purpose,
      nonce: nonce.toString('base64url'),
      service: WORKER_DEVICE_HUB_SERVICE,
      dataEpoch: actor.dataEpoch,
      ownerId: actor.ownerId,
      sid: actor.sid,
      installId,
      publicKeyFingerprint: options.fingerprintB64,
      expectedRevision,
      attemptId,
      params,
    };
    const signingBytes = Buffer.from(buildWorkerDeviceSigningMessage(context), 'utf8');
    const inserted = await tx.query<{ expires_at: Date | string }>(
      `INSERT INTO worker_device_challenges
         (challenge_id, install_id, owner_id, sid, purpose, nonce, public_key_fingerprint,
          expected_revision, attempt_id, context, signing_bytes, expires_at, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, decode($6, 'hex'), decode($7, 'hex'),
               $8, $9::uuid, $10::jsonb, decode($11, 'hex'),
               clock_timestamp() + make_interval(secs => $12::double precision),
               clock_timestamp())
       RETURNING expires_at`,
      [
        challengeId,
        installId,
        actor.ownerId,
        actor.sid,
        purpose,
        nonce.toString('hex'),
        options.fingerprintHex,
        expectedRevision,
        attemptId,
        JSON.stringify(context),
        signingBytes.toString('hex'),
        WORKER_DEVICE_CHALLENGE_TTL_SECONDS,
      ]
    );
    return {
      status: 'pending',
      clientRequestId: options.clientRequestId,
      installId,
      attemptId,
      challengeId,
      signingBytes: signingBytes.toString('base64url'),
      expiresAt: toIso(inserted[0]!.expires_at),
    };
  }

  /**
   * POST /challenges/cancel：主人确认取消首次申请。
   * 与签发共用同一申请行锁：签发先提交则返回已签发裁决找回原号；取消先提交才写取消墓碑并作废旧挑战。
   */
  async cancelApplication(
    actor: WorkerDeviceActor,
    input: WorkerDeviceCancelInput
  ): Promise<WorkerDeviceCancelDecision> {
    assertActor(actor);
    const publicKeyRaw = decodeBase64Url(
      input.installationPublicKey,
      PUBLIC_KEY_BYTES,
      'installationPublicKey'
    );
    const fingerprintHex = sha256Hex(publicKeyRaw);
    return this.db.withTransaction(async (tx) => {
      const rows = await tx.query<RequestRow>(
        `SELECT ${REQUEST_COLUMNS}
           FROM worker_device_pairing_requests r
          WHERE r.owner_id = $1::uuid AND r.client_request_id = $2::uuid
          FOR UPDATE`,
        [actor.ownerId, input.clientRequestId]
      );
      const request = rows[0] ?? null;
      // 其他主人的记录不暴露存在性，按未找到隐藏。
      if (!request) throw notFoundError();
      if (request.fp_hex !== fingerprintHex) {
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
          'clientRequestId is bound to a different installation public key',
          '该请求号绑定的安装公钥不一致，不能取消'
        );
      }
      if (request.data_epoch !== actor.dataEpoch) {
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
          'Pairing request belongs to a stale data epoch',
          '配对申请已过期，请重新登录后再试'
        );
      }
      if (request.status === 'issued') {
        const bindingRows = await tx.query<BindingRow>(
          `SELECT ${BINDING_COLUMNS}
             FROM worker_device_bindings b
            WHERE b.install_id = $1::uuid`,
          [request.install_id]
        );
        const binding = bindingRows[0];
        if (!binding) {
          throw conflictError(
            WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
            'Issued pairing request has no binding record',
            '这台电脑的配对状态异常，请联系主人重新配对'
          );
        }
        // 签发已先行提交：取消不生效，返回既有已签发裁决让壳按原号找回。
        return {
          status: 'issued',
          clientRequestId: request.client_request_id,
          installId: request.install_id,
          attemptId: request.attempt_id,
          revision: binding.revision,
          phase: binding.phase,
        };
      }
      if (request.status === 'cancelled') {
        return this.buildCancelledDecision(tx, request);
      }

      // pending：先核实原号尚无绑定，再原子写取消墓碑并作废全部未消费挑战。
      const bindingRows = await tx.query<{ install_id: string }>(
        `SELECT b.install_id::text AS install_id
           FROM worker_device_bindings b
          WHERE b.install_id = $1::uuid
          LIMIT 1`,
        [request.install_id]
      );
      if (bindingRows[0]) {
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
          'Refusing to cancel a pending request that already has a binding',
          '这台电脑的配对状态已变化，请刷新状态后重试'
        );
      }
      const updated = await tx.query<{ install_id: string }>(
        `UPDATE worker_device_pairing_requests r
            SET status = 'cancelled',
                decided_at = clock_timestamp(),
                updated_at = clock_timestamp()
          WHERE r.install_id = $1::uuid AND r.status = 'pending'
          RETURNING r.install_id::text AS install_id`,
        [request.install_id]
      );
      if (!updated[0]) {
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
          'Pairing request changed concurrently',
          '配对申请状态已变化，请重试'
        );
      }
      await tx.query(
        `UPDATE worker_device_challenges c
            SET invalidated_at = clock_timestamp()
          WHERE c.install_id = $1::uuid
            AND c.consumed_at IS NULL
            AND c.invalidated_at IS NULL`,
        [request.install_id]
      );
      return {
        status: 'cancelled',
        clientRequestId: request.client_request_id,
        installId: request.install_id,
        attemptId: request.attempt_id,
        successor: null,
      };
    });
  }

  /**
   * POST /:installId/issue：校验挑战上下文与 Ed25519 证明后一次性签发/换发 32 字节设备凭证。
   * 同一 attempt 重复提交返回 ALREADY_ISSUED（只给当前版本/阶段），绝不重新返回明文凭证。
   */
  async issueCredential(
    actor: WorkerDeviceActor,
    installId: string,
    input: WorkerDeviceIssueInput
  ): Promise<WorkerDeviceIssueResult> {
    assertActor(actor);
    const hostname = sanitizeWorkerDeviceHostname(input.hostname);
    const signature = decodeBase64Url(
      input.installationProof.signature,
      SIGNATURE_BYTES,
      'signature'
    );
    return this.db.withTransaction(async (tx) => {
      const requestRows = await tx.query<RequestRow>(
        `SELECT ${REQUEST_COLUMNS}
           FROM worker_device_pairing_requests r
          WHERE r.install_id = $1::uuid
          FOR UPDATE`,
        [installId]
      );
      const request = requestRows[0] ?? null;
      if (!request || request.owner_id !== actor.ownerId) throw notFoundError();
      if (request.data_epoch !== actor.dataEpoch) {
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
          'Pairing request belongs to a stale data epoch',
          '配对申请已过期，请重新登录后再试'
        );
      }

      if (input.intent === 'initial') {
        return this.issueInitial(tx, actor, installId, request, input, hostname, signature);
      }
      return this.issueReissue(tx, actor, installId, request, input, hostname, signature);
    });
  }

  private async issueInitial(
    tx: DbTx,
    actor: WorkerDeviceActor,
    installId: string,
    request: RequestRow,
    input: WorkerDeviceIssueInput,
    hostname: string,
    signature: Buffer
  ): Promise<WorkerDeviceIssueResult> {
    if (request.status === 'cancelled') {
      // 取消已先行提交：即使挑战尚在有效期也拒绝迟到签发，零副作用。
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CANCELLED,
        'Initial pairing request was cancelled',
        '这次配对申请已被取消，请按主人确认重新配对'
      );
    }
    if (request.status === 'issued') {
      const bindingRows = await tx.query<BindingRow>(
        `SELECT ${BINDING_COLUMNS}
           FROM worker_device_bindings b
          WHERE b.install_id = $1::uuid
          FOR UPDATE`,
        [installId]
      );
      const binding = bindingRows[0];
      if (binding) {
        if (
          input.attemptId === request.attempt_id ||
          input.attemptId === binding.attempt_id
        ) {
          return {
            kind: 'already_issued',
            revision: binding.revision,
            phase: binding.phase,
          };
        }
        throw conflictError(
          WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
          'Initial issuance already completed with a different attempt',
          '首次签发已完成，请按找回未决签发流程换发'
        );
      }
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
        'Issued pairing request has no binding record',
        '这台电脑的配对状态异常，请联系主人重新配对'
      );
    }

    // pending：首次签发要求版本 0、与申请登记一致的 attempt，且该安装尚无绑定行。
    if (input.expectedRevision !== 0) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REVISION_CONFLICT,
        `Initial issuance requires expectedRevision 0, got ${input.expectedRevision}`,
        '设备状态已变化，请刷新当前版本后重试'
      );
    }
    if (input.attemptId !== request.attempt_id) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
        'attemptId does not match the registered initial pairing attempt',
        '这次配对尝试与登记不一致，请沿用原请求记录重试'
      );
    }
    const existingBinding = await tx.query<{ install_id: string }>(
      `SELECT b.install_id::text AS install_id
         FROM worker_device_bindings b
        WHERE b.install_id = $1::uuid
        LIMIT 1`,
      [installId]
    );
    if (existingBinding[0]) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
        'Binding already exists for an initial issuance request',
        '这台电脑已完成首次登记，请按找回流程处理'
      );
    }
    const rawPublicKey = Buffer.from(request.pub_hex, 'hex');
    const fingerprintHex = sha256Hex(rawPublicKey);
    const fingerprintB64 = sha256Base64Url(rawPublicKey);
    const previousClientRequestId = await this.readPredecessorClientRequestId(
      tx,
      request.previous_install_id
    );
    const params: SigningParams = {
      kind: 'initial',
      clientRequestId: request.client_request_id,
      previousClientRequestId,
      hostname,
    };
    await this.consumeVerifiedChallenge(tx, {
      actor,
      installId,
      purpose: 'initial',
      fingerprintHex,
      fingerprintB64,
      expectedRevision: 0,
      attemptId: input.attemptId,
      dataEpoch: request.data_epoch,
      params,
      input,
      rawPublicKey,
      signature,
    });

    const credential = randomBytes(CREDENTIAL_BYTES).toString('base64url');
    const credentialHashHex = sha256Bytes(credential).toString('hex');
    await tx.query(
      `INSERT INTO worker_device_bindings
         (install_id, owner_id, node_id, bound_at, installation_public_key, hostname,
          revision, phase, credential_hash, attempt_id, changed_at)
       VALUES ($1::uuid, $2::uuid, NULL, NULL, decode($3, 'hex'), $4, 1, 'pending',
               decode($5, 'hex'), $6::uuid, clock_timestamp())`,
      [
        installId,
        request.owner_id,
        request.pub_hex,
        hostname,
        credentialHashHex,
        input.attemptId,
      ]
    );
    const marked = await tx.query<{ install_id: string }>(
      `UPDATE worker_device_pairing_requests r
          SET status = 'issued',
              decided_at = clock_timestamp(),
              updated_at = clock_timestamp()
        WHERE r.install_id = $1::uuid AND r.status = 'pending'
        RETURNING r.install_id::text AS install_id`,
      [installId]
    );
    if (!marked[0]) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
        'Pairing request changed during issuance',
        '配对申请状态已变化，请重试'
      );
    }
    return {
      kind: 'issued',
      httpStatus: 201,
      body: {
        installId,
        revision: 1,
        attemptId: input.attemptId,
        credential,
      },
    };
  }

  private async issueReissue(
    tx: DbTx,
    actor: WorkerDeviceActor,
    installId: string,
    request: RequestRow,
    input: WorkerDeviceIssueInput,
    hostname: string,
    signature: Buffer
  ): Promise<WorkerDeviceIssueResult> {
    if (request.status !== 'issued') {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
        'Reissue requires an issued binding',
        '这台电脑还没有完成首次登记，请先办理首次配对'
      );
    }
    const bindingRows = await tx.query<BindingRow>(
      `SELECT ${BINDING_COLUMNS}
         FROM worker_device_bindings b
        WHERE b.install_id = $1::uuid
        FOR UPDATE`,
      [installId]
    );
    const binding = bindingRows[0];
    if (!binding || binding.owner_id !== actor.ownerId) throw notFoundError();

    if (input.attemptId === binding.attempt_id || input.attemptId === request.attempt_id) {
      // 同 attempt 重复提交（含首次登记 attempt）：即使客户端仍持旧版本，也只回当前版本/阶段，绝不重发旧凭证。
      return {
        kind: 'already_issued',
        revision: binding.revision,
        phase: binding.phase,
      };
    }
    if (binding.phase === 'revoked') {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
        'Revoked worker device cannot be reissued',
        '这台电脑已停用，需主人重新配对并登记新安装'
      );
    }
    if (input.intent === 'recoverPending' && binding.phase !== 'pending') {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
        'recoverPending is only allowed while the binding is still pending',
        '当前设备已确认有效，无需找回未决签发'
      );
    }
    if (input.intent === 'repair' && !['pending', 'active'].includes(binding.phase)) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REQUEST_CONFLICT,
        'repair is only allowed for pending or active bindings',
        '当前设备状态不能直接重配'
      );
    }
    if (binding.revision !== input.expectedRevision) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REVISION_CONFLICT,
        `Binding revision mismatch: expected ${binding.revision}, got ${input.expectedRevision}`,
        '设备状态已变化，请刷新当前版本后重试'
      );
    }
    if (
      input.intent === 'recoverPending' &&
      input.previousAttemptId !== binding.attempt_id
    ) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REVISION_CONFLICT,
        'previousAttemptId does not match the last issued attempt',
        '上次签发记录不匹配，请核对本机未决申请后重试'
      );
    }
    if (
      input.intent === 'repair' &&
      input.previousAttemptId !== undefined &&
      input.previousAttemptId !== binding.attempt_id
    ) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REVISION_CONFLICT,
        'previousAttemptId does not match the last issued attempt',
        '上次签发记录不匹配，请核对本机设备记录后重试'
      );
    }

    const rawPublicKey = Buffer.from(binding.pub_hex, 'hex');
    const fingerprintHex = sha256Hex(rawPublicKey);
    const fingerprintB64 = sha256Base64Url(rawPublicKey);
    const params: SigningParams =
      input.intent === 'recoverPending'
        ? {
            kind: 'recoverPending',
            previousAttemptId: input.previousAttemptId!,
            hostname,
          }
        : {
            kind: 'repair',
            previousAttemptId: input.previousAttemptId ?? null,
            hostname,
          };
    await this.consumeVerifiedChallenge(tx, {
      actor,
      installId,
      purpose: input.intent,
      fingerprintHex,
      fingerprintB64,
      expectedRevision: input.expectedRevision,
      attemptId: input.attemptId,
      dataEpoch: request.data_epoch,
      params,
      input,
      rawPublicKey,
      signature,
    });

    const credential = randomBytes(CREDENTIAL_BYTES).toString('base64url');
    const credentialHashHex = sha256Bytes(credential).toString('hex');
    const updated = await tx.query<{ revision: number }>(
      `UPDATE worker_device_bindings b
          SET revision = b.revision + 1,
              attempt_id = $2::uuid,
              credential_hash = decode($3, 'hex'),
              hostname = $4,
              phase = 'pending',
              changed_at = clock_timestamp()
        WHERE b.install_id = $1::uuid
          AND b.revision = $5
          AND b.phase <> 'revoked'
        RETURNING b.revision`,
      [
        installId,
        input.attemptId,
        credentialHashHex,
        hostname,
        binding.revision,
      ]
    );
    if (!updated[0]) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_REVISION_CONFLICT,
        'Binding changed during reissue',
        '设备状态已变化，请刷新当前版本后重试'
      );
    }
    // S9：换发后旧停止证据挑战立即失效；原安装须以新有效 sid 重新领取挑战。
    await tx.query(
      `UPDATE worker_device_stop_evidence_challenges
          SET invalidated_at = clock_timestamp()
        WHERE install_id = $1::uuid AND invalidated_at IS NULL`,
      [installId]
    );
    return {
      kind: 'issued',
      httpStatus: 200,
      body: {
        installId,
        revision: updated[0].revision,
        attemptId: input.attemptId,
        credential,
      },
    };
  }

  private async readPredecessorClientRequestId(
    tx: DbTx,
    previousInstallId: string | null
  ): Promise<string | null> {
    if (!previousInstallId) return null;
    const rows = await tx.query<{ client_request_id: string }>(
      `SELECT r.client_request_id::text AS client_request_id
         FROM worker_device_pairing_requests r
        WHERE r.install_id = $1::uuid`,
      [previousInstallId]
    );
    return rows[0]?.client_request_id ?? null;
  }

  /**
   * 锁定并核验挑战上下文与 Ed25519 证明，全部通过后才原子消费挑战；任何拒绝都不产生副作用。
   */
  private async consumeVerifiedChallenge(
    tx: DbTx,
    expected: {
      actor: WorkerDeviceActor;
      installId: string;
      purpose: WorkerDeviceIntent;
      fingerprintHex: string;
      fingerprintB64: string;
      expectedRevision: number;
      attemptId: string;
      dataEpoch: string;
      params: SigningParams;
      input: WorkerDeviceIssueInput;
      rawPublicKey: Buffer;
      signature: Buffer;
    }
  ): Promise<Buffer> {
    const rows = await tx.query<ChallengeRow>(
      `SELECT ${CHALLENGE_COLUMNS}
         FROM worker_device_challenges c
        WHERE c.challenge_id = $1::uuid
        FOR UPDATE`,
      [expected.input.installationProof.challengeId]
    );
    const row = rows[0];
    if (!row) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_CHALLENGE_INVALID,
        'Pairing challenge not found',
        '配对挑战无效或已过期，请重新获取挑战'
      );
    }
    if (
      row.consumed_at !== null ||
      row.invalidated_at !== null ||
      row.unexpired === false
    ) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_CHALLENGE_INVALID,
        'Pairing challenge was expired, consumed, or invalidated',
        '配对挑战已过期或已使用，请重新获取挑战'
      );
    }
    const context = challengeMatchesContext(row, {
      purpose: expected.purpose,
      ownerId: expected.actor.ownerId,
      sid: expected.actor.sid,
      installId: expected.installId,
      fingerprintHex: expected.fingerprintHex,
      fingerprintB64: expected.fingerprintB64,
      expectedRevision: expected.expectedRevision,
      attemptId: expected.attemptId,
      dataEpoch: expected.dataEpoch,
      params: expected.params,
    });
    if (!context) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_CHALLENGE_INVALID,
        'Pairing challenge does not match the current request, session, or binding',
        '配对挑战与本次操作不匹配，请重新获取挑战'
      );
    }
    const signingBytes = rebuildSigningBytes(row, context);
    if (!signingBytes) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_CHALLENGE_INVALID,
        'Stored pairing challenge signing bytes are corrupted',
        '配对挑战无效，请重新获取挑战'
      );
    }
    if (!verifyInstallationProof(expected.rawPublicKey, signingBytes, expected.signature)) {
      throw pairingError(
        403,
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_PROOF_INVALID,
        'Installation signature verification failed',
        '安装密钥签名校验未通过，无法确认是原来的这台电脑'
      );
    }
    const consumed = await tx.query<{ challenge_id: string }>(
      `UPDATE worker_device_challenges c
          SET consumed_at = clock_timestamp()
        WHERE c.challenge_id = $1::uuid
          AND c.consumed_at IS NULL
          AND c.invalidated_at IS NULL
          AND c.expires_at > clock_timestamp()
        RETURNING c.challenge_id::text AS challenge_id`,
      [row.challenge_id]
    );
    if (!consumed[0]) {
      throw conflictError(
        WORKER_DEVICE_PAIRING_ERRORS.PAIRING_CHALLENGE_INVALID,
        'Pairing challenge was consumed concurrently or expired',
        '配对挑战已过期或已使用，请重新获取挑战'
      );
    }
    return signingBytes;
  }

  private async findRequestByOwnerKeyForUpdate(
    tx: DbTx,
    ownerId: string,
    clientRequestId: string
  ): Promise<RequestRow | null> {
    const rows = await tx.query<RequestRow>(
      `SELECT ${REQUEST_COLUMNS}
         FROM worker_device_pairing_requests r
        WHERE r.owner_id = $1::uuid AND r.client_request_id = $2::uuid
        FOR UPDATE`,
      [ownerId, clientRequestId]
    );
    return rows[0] ?? null;
  }
}
