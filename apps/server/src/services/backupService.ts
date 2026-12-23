/**
 * PostgreSQL 每日加密异地备份与校验恢复引擎（apps/server，M6 S12，仅主人可用）
 * 职责：
 * 1. 管理单实例加密备份目标配置（S3 / Cloudflare R2 / WebDAV），凭据 AES-256-GCM 落库、编辑留空保留原密文；
 * 2. 执行全量数据导出（真实 PostgreSQL 优先 pg_dump --format=custom，无 pg_dump 或嵌入式 PG 自动走逻辑快照）-> gzip -> AES-256-GCM 端到端加密 -> SHA-256 摘要 -> 异地上传；
 * 3. 换机/灾难一键恢复：先下载并严格校验魔数、SHA-256 与 AES-256-GCM 认证标签（任一字节篡改立即拒绝，原库零改动），校验全过后再在事务/维护锁内恢复；
 * 4. 定时 Cron 调度（默认每日 03:00）与失败告警（仅广播给 owner，对家人严格隐藏，绝不影响主业务）。
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import type { FastifyBaseLogger } from 'fastify';
import {
  ErrorCode,
  redactSensitiveText,
  type BackupConfigDto,
  type BackupConfigReq,
  type BackupRunDto,
  type BackupRunListDto,
  type BackupRunStatus,
  type BackupTargetType,
  type BackupTriggerType,
  type RestoreRequestStatusDto,
} from '@nbot/shared';
import {
  DEFAULT_MIGRATIONS_DIR,
  listMigrationFiles,
  type DbContext,
  type DbTx,
} from '../db/index.js';
import {
  PostgresRestoreSession,
  RestoreStageError,
  type RestoreFaultHooks,
} from '../db/backupRestoreConnection.js';
import {
  advanceAttentionRevisionsAfterRestore,
  reconcileAttentionForRestore,
} from './codeAttention.js';
import {
  readProjectionGenerationMap,
  rebuildAttentionProjectionsForRestoreTx,
} from './codeAttentionGroups.js';
import {
  BackupRestoreMaintenance,
  buildRestorePendingMarker,
  projectBackupRunDto,
  RESTORE_PENDING_MESSAGE,
  RESTORE_UNCOMMITTED_DETAIL,
  RESTORE_VALIDATION_DETAIL,
  verifyRestoreCredential,
  type MaintenanceSnapshot,
} from './backupRestoreMaintenance.js';
import {
  buildRestoreRequestStatusDto,
  classifyRestoreRequestState,
  createBoundRestoreRun,
  isRestoreRequestIdentitySchemaReady,
  isUniqueConstraintViolation,
  lookupBoundRestoreRunRow,
  RESTORE_REQUEST_IDENTITY_INDEX,
  RESTORE_REQUEST_IDENTITY_MIGRATION,
  RESTORE_REQUEST_VERSION,
  restoreRequestBoundError,
  restoreRequestNotFoundError,
  restoreRequestStorageError,
  type RestoreRequestBindingRow,
  type RestoreRequestOwner,
} from './backupRestoreRequests.js';
import {
  decryptSecret,
  encryptBuffer,
  encryptSecret,
  maskApiKey,
  sha256Hex,
} from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import type { ClientHub } from '../ws/clientHub.js';
import {
  decodeBackupEnvelopeFromFile,
  preflightNativeArchive,
  readStagedText,
  replayNativeArchive,
  RestoreStagingArea,
  RestoreValidationError,
  createStagingDecryptStream,
  RESTORE_MAX_OUTER_BYTES,
  RESTORE_MAX_PG_ARCHIVE_BYTES,
  type DecodedBackupEnvelope,
  type NativeArchivePreflight,
} from './backupRestoreArchive.js';
import { settleRestoredDispatchInputsTx } from './workerDeviceMigration.js';
import {
  createEmptyRestoreMetrics,
  isUnambiguousLogicalTemporalText,
  LEGACY_LOGICAL_ARCHIVE_VERSION,
  LOGICAL_ARCHIVE_VERSION,
  LOGICAL_BACKUP_INVALID_MESSAGE,
  LOGICAL_TEMPORAL_VALIDATION_MESSAGE,
  logicalTemporalExportExpression,
  type RestoreExecutionMetrics,
  type RestoreSqlExecutor,
} from './backupRestoreSql.js';
// RestoreSqlExecutor 仅用于把专用恢复会话适配给流式 SQL 回放器。

const execFileAsync = promisify(execFile);

/** 加密备份二进制魔数头（8 字节），用于快速识别合法密文包 */
const BACKUP_MAGIC = Buffer.from('NBOTBK01', 'ascii');

/** 远端对象上传/下载默认超时（30s） */
const DEFAULT_STORAGE_TIMEOUT_MS = 30_000;

/** 恢复默认总期限 10 分钟；允许启动配置调长有限预算，每次接纳时固定该值。 */
export const DEFAULT_RESTORE_BUDGET_MS = 10 * 60_000;
const MAX_RESTORE_BUDGET_MS = 24 * 60 * 60_000;
/** 原生归档解码后的二进制上限与容量常量复用 S12 流式模块。 */
export { RESTORE_MAX_OUTER_BYTES, RESTORE_MAX_PG_ARCHIVE_BYTES };

/** 逻辑快照导出与恢复严格按外键依赖正向排列（删除时取逆序） */
const LOGICAL_TABLES_ORDERED = [
  'users',
  'family_invites',
  'user_sessions',
  'member_profiles',
  'provider_configs',
  'model_routes',
  'bots',
  'conversations',
  'conversation_members',
  'conversation_pins',
  'chat_messages',
  'group_collab_runs',
  'bot_schedules',
  'memories',
  'worker_nodes',
  'authorized_projects',
  'code_sessions',
  // S13：0058 清单新增持久队列（含原输入归属列）
  'code_send_queue',
  'code_messages',
  'code_approvals',
  'code_questions',
  'code_attention_owner_state',
  'code_attention_events',
  'code_session_context_cache',
  'code_attention_meta',
  'workflow_bundle_state',
  'notification_channels',
  // S13：0058 清单新增设备绑定与配对/登录代/停工证据表（父表先于子表）
  'worker_device_pairing_requests',
  'worker_device_bindings',
  'worker_device_challenges',
  'worker_device_login_generations',
  'worker_device_stop_evidence_challenges',
  'worker_device_stop_evidence_receipts',
] as const;

/** S13：0058 逻辑清单独有的表键；0057 旧归档若夹带其一即结构不匹配。 */
const LOGICAL_TABLES_0058_ONLY = new Set<string>([
  'code_send_queue',
  'worker_device_pairing_requests',
  'worker_device_bindings',
  'worker_device_challenges',
  'worker_device_login_generations',
  'worker_device_stop_evidence_challenges',
  'worker_device_stop_evidence_receipts',
]);

/** S13：0058 逻辑清单必须完整包含的表键（父子顺序导入）。 */
const LOGICAL_MANIFEST_0058_REQUIRED_TABLES = [
  'code_send_queue',
  'worker_device_pairing_requests',
  'worker_device_bindings',
  'worker_device_challenges',
  'worker_device_login_generations',
  'worker_device_stop_evidence_challenges',
  'worker_device_stop_evidence_receipts',
] as const;

/** S13：0058 设备表集合（原生归档结构预检与恢复失效共用）。 */
const DEVICE_TABLES_0058 = [
  'worker_device_pairing_requests',
  'worker_device_bindings',
  'worker_device_challenges',
  'worker_device_login_generations',
  'worker_device_stop_evidence_challenges',
  'worker_device_stop_evidence_receipts',
] as const;

/** 0057 逻辑清单版本（缺省或显式 1）；0058 逻辑清单版本为 2。 */
const LOGICAL_MANIFEST_VERSION_0057 = 1;
const LOGICAL_MANIFEST_VERSION_0058 = 2;

/** S19 恢复控制记录：原生/逻辑备份均排除，恢复时保留当前值而不是从旧归档回退。 */
const RESTORE_CONTROL_TABLES = ['backup_restore_data_epoch', 'code_attention_permission_state'] as const;

/** S20 临时访问数据/派生表：原生和逻辑备份均不写入其数据，恢复时清空后按权威来源重建。 */
const VISIT_DERIVED_TABLES = [
  'code_attention_visit_k_items',
  'code_attention_visit_k_chunks',
  'code_attention_visit_history_refs',
  'code_attention_visit_candidates',
  'code_attention_visit_batches',
  'code_attention_visits',
] as const;

/** S21 旧端检查点与刷新原意图：派生缓存，不进入备份并在恢复事务内清空重建。 */
const LEGACY_CHECKPOINT_TABLES = [
  'code_attention_legacy_checkpoints',
  'code_attention_refresh_intents',
] as const;
const DERIVED_RESTORE_TABLES = [...VISIT_DERIVED_TABLES, ...LEGACY_CHECKPOINT_TABLES] as const;

/** 兼容旧版 0056 归档缺少跨实例队列租约列：恢复后在同一事务内幂等补齐，派生列不携带归档数据。 */
async function ensureVisitQueueSchemaTx(tx: DbTx): Promise<void> {
  const [present] = await tx.query<{ present: string | null }>(
    `SELECT to_regclass('public.code_attention_visits')::text AS present`
  );
  if (!present?.present) return;
  await tx.exec(`
    ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS queue_lease_instance_id VARCHAR(128);
    ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS queue_lease_token UUID;
    ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS queue_lease_channel SMALLINT
      CHECK (queue_lease_channel IS NULL OR queue_lease_channel BETWEEN 1 AND 2);
    ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS queue_lease_expires_at TIMESTAMPTZ;
    ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS queue_claim_seq BIGINT NOT NULL DEFAULT 0
      CHECK (queue_claim_seq >= 0);
    ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS queue_last_instance_id VARCHAR(128);
    ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS queue_last_claimed_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS idx_attention_visits_active_lease
      ON code_attention_visits(queue_lease_expires_at) WHERE queue_lease_token IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_attention_visits_claim_rotation
      ON code_attention_visits(owner_user_id, sid, queue_claim_seq DESC);
  `);
}

/** 0049 及更早的原生归档不包含这些新版新增表；恢复前按依赖逆序逐表精确处理。 */
const RESTORE_COMPAT_DROP_TABLES = [
  ...DERIVED_RESTORE_TABLES,
  'code_attention_recent_groups',
  'code_attention_group_cache_meta',
  'chat_pdf_drafts',
  'code_attention_events',
  'code_session_context_cache',
  'code_attention_owner_state',
  'code_attention_meta',
] as const;

/** 加密存储在 backup_configs.config_enc 中的完整连接载荷 */
interface StoredBackupTargetConfig {
  endpoint: string;
  bucket: string;
  region: string;
  prefix: string;
  accessKey: string;
  secretKey: string;
  username: string;
  password: string;
}

type BackupConfigRow = {
  id: number;
  target_type: BackupTargetType;
  config_enc: string;
  cron_expr: string;
  retention_days: number;
  enabled: boolean;
  updated_at: Date | string;
};

type BackupRunRow = {
  id: string;
  trigger_type: BackupTriggerType;
  status: BackupRunStatus;
  object_key: string | null;
  size_bytes: string | number | null;
  sha256_hex: string | null;
  error_detail: string | null;
  started_at: Date | string;
  finished_at: Date | string | null;
};

interface LogicalBackupEnvelope {
  format: 'nbot_logical_v1' | 'pg_custom';
  /** 逻辑快照版本；旧快照无此字段按 1 兼容，新导出固定为当前版本。 */
  archiveVersion?: number;
  exportedAt: string;
  tables?: Record<string, Array<Record<string, unknown>>>;
  pgDumpBase64?: string;
}

/** 跨 DateStyle 安全读取备份配置/审计时间：由数据库直接输出 UTC ISO 毫秒文本，避免驱动对非 ISO 文本返回无效 Date。 */
function sqlIsoMs(column: string): string {
  return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

function sqlIsoMsNullable(column: string): string {
  return `CASE WHEN ${column} IS NULL THEN NULL ELSE ${sqlIsoMs(column)} END`;
}

export interface RestoreBackupRequestOptions {
  /** 新客户端在确认恢复后生成的请求凭证；旧客户端省略时保持原恢复流程。 */
  requestId?: string;
  /** 已验签主人令牌的 sub 与 tv，仅随请求凭证写入绑定列。 */
  owner?: RestoreRequestOwner;
}

export interface BackupServiceOptions {
  dbContext: DbContext;
  clientHub: ClientHub;
  logger: FastifyBaseLogger;
  masterKey?: string;
  backupKey?: string;
  databaseUrl?: string;
  /** 可选：自定义网络超时毫秒（测试加速用） */
  storageTimeoutMs?: number;
  /** 可选：是否启用后台 Cron 定时器（默认 true，单测可按需关闭或触发） */
  enableScheduler?: boolean;
  /** 可选：自定义迁移目录（单测注入恢复中途迁移故障） */
  migrationsDir?: string;
  /** 全应用共享的恢复维护门；未传入时服务自建进程内门。 */
  maintenance?: BackupRestoreMaintenance;
  /** 可选：恢复总预算毫秒（默认 10 分钟，每次接纳时固定）。 */
  restoreBudgetMs?: number;
  /** 可选：控制连接核验时限毫秒（默认跟随预算预留）。 */
  restoreVerifyTimeoutMs?: number;
  /** 仅隔离测试注入的受控故障开关。 */
  restoreFaults?: RestoreFaultHooks;
}

export interface RestoreDiagnostics {
  active: boolean;
  stage: string;
  errorCode: string | null;
  runId: string | null;
  restoreBackendPid: number | null;
  restoreChildPid: number | null;
  restorePreflightChildPids: number[];
  restoreConnectionTls: boolean | null;
  dedicatedConnectionOpen: boolean;
  lockHeld: boolean;
  lockReleased: boolean;
  rollbackConfirmed: boolean | null;
  lastDurationMs: number | null;
  lastFinishedAt: string | null;
  metrics: RestoreExecutionMetrics;
  maintenance: MaintenanceSnapshot;
}

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : String(v);
}

function toRunDto(row: BackupRunRow): BackupRunDto {
  return projectBackupRunDto(row);
}

/** 仅暴露协议与主机名，隐藏任何路径凭据与查询串 */
function maskEndpointUrl(endpoint: string): string {
  try {
    const u = new URL(endpoint);
    const tail =
      u.pathname && u.pathname !== '/'
        ? `${u.pathname.slice(0, 8)}****`
        : '';
    return `${u.protocol}//${u.host}${tail}`;
  } catch {
    return maskApiKey(endpoint);
  }
}

/** 校验单个 5 段 Cron 字段是否命中当前数值 */
export function matchesCronField(field: string, value: number): boolean {
  for (const rawPart of field.split(',')) {
    const [rangePart, stepStr] = rawPart.split('/');
    const step = stepStr ? Number.parseInt(stepStr, 10) : 1;
    if (!Number.isFinite(step) || step <= 0) continue;

    if (rangePart === '*') {
      if (value % step === 0) return true;
      continue;
    }
    if (rangePart.includes('-')) {
      const [startStr, endStr] = rangePart.split('-');
      const start = Number.parseInt(startStr, 10);
      const end = Number.parseInt(endStr, 10);
      if (
        Number.isFinite(start) &&
        Number.isFinite(end) &&
        value >= start &&
        value <= end &&
        (value - start) % step === 0
      ) {
        return true;
      }
      continue;
    }
    const exact = Number.parseInt(rangePart, 10);
    if (Number.isFinite(exact) && value === exact) {
      return true;
    }
  }
  return false;
}

/** 判断 5 段 Cron 表达式（分 时 日 月 周）是否命中给定时间点 */
export function matchesFiveFieldCron(expr: string, now: Date): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [minF, hourF, domF, monF, dowF] = parts;
  return (
    matchesCronField(minF, now.getMinutes()) &&
    matchesCronField(hourF, now.getHours()) &&
    matchesCronField(domF, now.getDate()) &&
    matchesCronField(monF, now.getMonth() + 1) &&
    matchesCronField(dowF, now.getDay())
  );
}

/** 对字符串按 RFC3986 规范做单次 AWS SigV4 路径片段编码（先解码防二次 %25 编码） */
function encodeS3Path(rawPath: string): string {
  return rawPath
    .split('/')
    .map((seg) => {
      let decoded = seg;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        // 保留原始片段
      }
      return encodeURIComponent(decoded).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
      );
    })
    .join('/');
}

/** 从 PostgreSQL 连接串分离密码：密码严格走 PGPASSWORD 环境变量，严禁出现在命令行参数中 */
function splitPgUrlCredentials(rawUrl: string): {
  sanitizedUrl: string;
  password?: string;
} {
  try {
    const parsed = new URL(rawUrl);
    const rawPwd = parsed.password;
    // 先立即清空密码再单独做百分比解码，确保即使口令含极端非法 % 也绝不残留在命令行连接串中
    parsed.password = '';
    let password: string | undefined;
    if (rawPwd) {
      try {
        password = decodeURIComponent(rawPwd);
      } catch {
        password = rawPwd;
      }
    }
    return {
      sanitizedUrl: parsed.toString(),
      password,
    };
  } catch {
    return { sanitizedUrl: rawUrl };
  }
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

/** 生成纯 Node 原生 AWS Signature V4 请求头（零重量级 SDK，原生兼容 ARM64 / R2 / S3 / MinIO） */
function buildSigV4Headers(params: {
  method: 'PUT' | 'GET' | 'DELETE';
  url: URL;
  region: string;
  accessKey: string;
  secretKey: string;
  body: Buffer;
  contentType?: string;
}): Record<string, string> {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = createHash('sha256').update(params.body).digest('hex');

  const canonicalUri = encodeS3Path(params.url.pathname || '/');
  const host = params.url.host;
  const canonicalHeaders =
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = [
    params.method,
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${params.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${params.secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning)
    .update(stringToSign, 'utf8')
    .digest('hex');

  const headers: Record<string, string> = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (params.contentType) {
    headers['Content-Type'] = params.contentType;
  }
  return headers;
}

/** 构造安全的表名白名单映射，彻底防 SQL 注入 */
const VALID_TABLE_SET = new Set<string>(LOGICAL_TABLES_ORDERED);
const VALID_IDENT_RE = /^[a-z_][a-z0-9_]*$/;

/**
 * S21：恢复进入维护并排空后、替换业务数据前，独立提交推进数据代。
 * 同一事务同时吊销换代前仍活跃的登录会话，保证成功恢复与「开始切换后回滚」两条路径
 * 都不能让旧登录续到新代；成功回放后仍由恢复事务再次吊销归档会话并清理派生检查点。
 */
export async function advanceDataEpochForRestore(
  db: DbContext
): Promise<{ dataEpoch: string; generation: string }> {
  return db.withTransaction(async (tx) => {
    const [row] = await tx.query<{ data_epoch: string; generation: string }>(
      `UPDATE backup_restore_data_epoch
          SET data_epoch = gen_random_uuid(),
              generation = generation + 1,
              updated_at = NOW()
        WHERE singleton
        RETURNING data_epoch::text AS data_epoch, generation::text AS generation`
    );
    if (!row?.data_epoch || !row.generation) {
      throw new Error('backup_restore_data_epoch control record is missing');
    }
    // 换代前活动会话与新代批次同事务失效：回滚分支不会撤销这里的吊销，旧 refresh/sid 无法换发新代。
    await tx.query(
      `UPDATE user_sessions SET revoked_at = COALESCE(revoked_at, NOW()) WHERE revoked_at IS NULL`
    );
    const [present] = await tx.query<{ present: string | null }>(
      `SELECT to_regclass('public.code_attention_legacy_checkpoints')::text AS present`
    );
    if (present?.present) {
      await tx.query('DELETE FROM code_attention_legacy_checkpoints');
    }
    const [intentsPresent] = await tx.query<{ present: string | null }>(
      `SELECT to_regclass('public.code_attention_refresh_intents')::text AS present`
    );
    if (intentsPresent?.present) {
      await tx.query('DELETE FROM code_attention_refresh_intents');
    }
    return { dataEpoch: row.data_epoch, generation: row.generation };
  });
}

interface RestoreTxWorkOptions {
  format: 'pg_custom' | 'nbot_logical_v1';
  archivePrecheck: NativeArchivePreflight | null;
  logicalTables: Record<string, Array<Record<string, unknown>>> | null;
  runId: string;
  marker: string;
  digest: string;
  sizeBytes: number;
  knownFiles: string[];
  remainingPerfMs: () => number;
  refreshTxTimeouts: (remainingMs: number) => Promise<void>;
  staging: RestoreStagingArea;
  metrics: RestoreExecutionMetrics;
  onChildSpawned?: (pid: number | null) => void;
}

export class BackupService {
  private readonly dbContext: DbContext;
  private readonly clientHub: ClientHub;
  private readonly logger: FastifyBaseLogger;
  private readonly masterKey?: string;
  private readonly backupKey?: string;
  private readonly databaseUrl?: string;
  private readonly storageTimeoutMs: number;
  private readonly migrationsDir: string;
  private readonly maintenance: BackupRestoreMaintenance;
  private readonly restoreBudgetMs?: number;
  private readonly restoreVerifyTimeoutMs?: number;
  private readonly restoreFaults?: RestoreFaultHooks;
  private readonly pendingVerifyPromises = new Map<string, Promise<void>>();
  private activeRestoreRequestKey: string | null = null;
  /** 当前请求身份在短事务接纳提交前，同凭证并发请求等待其接纳结果，避免未绑定却返回 BOUND。 */
  private activeRestoreAcceptance: Promise<boolean> | null = null;
  private resolveActiveRestoreAcceptance: ((accepted: boolean) => void) | null = null;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private lastCronMinuteKey = '';
  private readonly prunedKeys = new Set<string>();
  private busy = false;
  private closed = false;
  private readonly diagnostics: Omit<RestoreDiagnostics, 'maintenance'> = {
    active: false,
    stage: 'idle',
    errorCode: null,
    runId: null,
    restoreBackendPid: null,
    restoreChildPid: null,
    restorePreflightChildPids: [],
    restoreConnectionTls: null,
    dedicatedConnectionOpen: false,
    lockHeld: false,
    lockReleased: true,
    rollbackConfirmed: null,
    lastDurationMs: null,
    lastFinishedAt: null,
    metrics: createEmptyRestoreMetrics(),
  };

  constructor(options: BackupServiceOptions) {
    this.migrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
    this.dbContext = options.dbContext;
    this.clientHub = options.clientHub;
    this.logger = options.logger;
    this.masterKey = options.masterKey;
    this.backupKey = options.backupKey;
    this.databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
    this.storageTimeoutMs =
      options.storageTimeoutMs ?? DEFAULT_STORAGE_TIMEOUT_MS;
    this.maintenance = options.maintenance ?? new BackupRestoreMaintenance();
    this.restoreBudgetMs = options.restoreBudgetMs;
    this.restoreVerifyTimeoutMs = options.restoreVerifyTimeoutMs;
    this.restoreFaults = options.restoreFaults;

    if (options.enableScheduler !== false) {
      this.startScheduler();
    }
  }

  /** 供路由判断维护期间是否需要走只验签的主人快速守卫。 */
  public isMaintenanceActive(): boolean {
    return this.maintenance.isBlocked;
  }

  public getMaintenanceState(): MaintenanceSnapshot {
    return this.maintenance.snapshot();
  }

  public getRestoreDiagnostics(): RestoreDiagnostics {
    return {
      ...this.diagnostics,
      restorePreflightChildPids: [...this.diagnostics.restorePreflightChildPids],
      metrics: { ...this.diagnostics.metrics },
      maintenance: this.maintenance.snapshot(),
    };
  }

  private resolveRestoreBudgetMs(): number {
    const raw =
      this.restoreBudgetMs ??
      (Number.isFinite(Number(process.env.NBOT_RESTORE_BUDGET_MS))
        ? Number(process.env.NBOT_RESTORE_BUDGET_MS)
        : DEFAULT_RESTORE_BUDGET_MS);
    return Math.min(MAX_RESTORE_BUDGET_MS, Math.max(1000, Math.floor(raw)));
  }

  private conflictBusyError(): AppError {
    return new AppError({
      statusCode: 409,
      code: ErrorCode.CONFLICT,
      message: 'Another backup or restore task is currently running',
      userMessage: '已有备份或恢复任务正在执行中，请稍候完成后再试',
    });
  }

  private pendingVerificationError(): AppError {
    return new AppError({
      statusCode: 503,
      code: ErrorCode.INTERNAL_ERROR,
      message: 'Restore result verification is pending',
      userMessage: RESTORE_PENDING_MESSAGE,
    });
  }

  private uncommittedRestoreError(stage: string, code: string): AppError {
    return new AppError({
      statusCode: 500,
      code: ErrorCode.INTERNAL_ERROR,
      message: `Backup restore did not commit (stage=${stage}, code=${code})`,
      userMessage: RESTORE_UNCOMMITTED_DETAIL,
    });
  }

  private validationRestoreError(message: string, userMessage: string): AppError {
    return new AppError({
      statusCode: 422,
      code: ErrorCode.VALIDATION_ERROR,
      message,
      userMessage,
    });
  }

  /** 停机清理定时调度器 */
  public close(): void {
    this.closed = true;
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  /** 解析端到端备份加密密钥：生产环境强制要求独立 BACKUP_ENCRYPTION_KEY，严禁明文降级 */
  private resolveBackupKey(): string {
    const raw = (this.backupKey ?? process.env.BACKUP_ENCRYPTION_KEY ?? '').trim();
    if (raw.length >= 8) {
      return raw;
    }
    if (
      process.env.NODE_ENV !== 'production' &&
      this.masterKey &&
      this.masterKey.trim().length >= 8
    ) {
      return `${this.masterKey.trim()}:nbot-backup-dev-key`;
    }
    throw new AppError({
      statusCode: 500,
      code: ErrorCode.INTERNAL_ERROR,
      message: 'BACKUP_ENCRYPTION_KEY is missing or shorter than 8 chars',
      userMessage:
        '服务端未配置有效的备份加密主密钥（BACKUP_ENCRYPTION_KEY），已拒绝明文备份',
    });
  }

  /** 定向擦除所有备份存储与数据库连接明文凭据后再做通用正则脱敏 */
  private scrubBackupError(
    raw: string,
    cfg?: StoredBackupTargetConfig | null
  ): string {
    let text = raw;
    const sensitiveParts: string[] = [];
    if (cfg) {
      sensitiveParts.push(
        cfg.endpoint,
        cfg.accessKey,
        cfg.secretKey,
        cfg.username,
        cfg.password
      );
    }
    if (this.databaseUrl) {
      sensitiveParts.push(this.databaseUrl);
      const { password } = splitPgUrlCredentials(this.databaseUrl);
      if (password) {
        sensitiveParts.push(password);
        sensitiveParts.push(encodeURIComponent(password));
      }
    }
    for (const secret of sensitiveParts) {
      if (secret && secret.length >= 4) {
        text = text.split(secret).join('***');
      }
    }
    return redactSensitiveText(text).slice(0, 500);
  }

  /** 读取当前脱敏备份配置 */
  public async getConfigDto(): Promise<BackupConfigDto> {
    const rows = await this.dbContext.query<BackupConfigRow>(
      `SELECT id, target_type, config_enc, cron_expr, retention_days, enabled,
              ${sqlIsoMs('updated_at')} AS updated_at
       FROM backup_configs WHERE id = 1`
    );
    const row = rows[0];
    if (!row) {
      return {
        configured: false,
        targetType: 's3_r2',
        endpointMask: '',
        bucket: '',
        region: 'auto',
        prefix: 'nbot-backups',
        hasCredentials: false,
        cronExpr: '0 3 * * *',
        retentionDays: 14,
        enabled: false,
        updatedAt: null,
      };
    }

    let parsed: StoredBackupTargetConfig | null = null;
    try {
      parsed = JSON.parse(
        decryptSecret(row.config_enc, this.masterKey)
      ) as StoredBackupTargetConfig;
    } catch {
      parsed = null;
    }

    const hasCredentials = parsed
      ? row.target_type === 's3_r2'
        ? Boolean(parsed.accessKey && parsed.secretKey)
        : Boolean(parsed.username || parsed.password)
      : true;

    return {
      configured: true,
      targetType: row.target_type,
      endpointMask: parsed ? maskEndpointUrl(parsed.endpoint) : 'https://****（已加密）',
      bucket: parsed?.bucket ?? '',
      region: parsed?.region ?? 'auto',
      prefix: parsed?.prefix ?? 'nbot-backups',
      hasCredentials,
      cronExpr: row.cron_expr,
      retentionDays: Number(row.retention_days),
      enabled: Boolean(row.enabled),
      updatedAt: toIso(row.updated_at),
    };
  }

  /** 保存异地加密备份配置（编辑时留空密钥字段保留原加密凭据） */
  public async saveConfig(req: BackupConfigReq): Promise<BackupConfigDto> {
    const existingRows = await this.dbContext.query<BackupConfigRow>(
      `SELECT id, target_type, config_enc, cron_expr, retention_days, enabled,
              ${sqlIsoMs('updated_at')} AS updated_at
       FROM backup_configs WHERE id = 1`
    );
    let prevCfg: StoredBackupTargetConfig | null = null;
    if (existingRows[0]) {
      try {
        prevCfg = JSON.parse(
          decryptSecret(existingRows[0].config_enc, this.masterKey)
        ) as StoredBackupTargetConfig;
      } catch {
        prevCfg = null;
      }
    }

    const nextEndpoint = req.endpoint.trim()
      ? req.endpoint.trim().replace(/\/+$/, '')
      : prevCfg?.endpoint ?? '';
    if (!nextEndpoint) {
      throw new AppError({
        statusCode: 400,
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Backup endpoint is required for initial setup',
        userMessage: '首次配置异地备份时请填写存储服务地址（Endpoint）',
      });
    }

    const merged: StoredBackupTargetConfig = {
      endpoint: nextEndpoint,
      bucket: (req.bucket ?? '').trim(),
      region: (req.region || 'auto').trim(),
      prefix: (req.prefix || 'nbot-backups').replace(/^\/+|\/+$/g, ''),
      accessKey:
        req.accessKey && req.accessKey.trim().length > 0
          ? req.accessKey.trim()
          : prevCfg?.accessKey ?? '',
      secretKey:
        req.secretKey && req.secretKey.trim().length > 0
          ? req.secretKey.trim()
          : prevCfg?.secretKey ?? '',
      username:
        req.username && req.username.trim().length > 0
          ? req.username.trim()
          : prevCfg?.username ?? '',
      password:
        req.password && req.password.trim().length > 0
          ? req.password.trim()
          : prevCfg?.password ?? '',
    };

    const configEnc = encryptSecret(JSON.stringify(merged), this.masterKey);

    await this.dbContext.query(
      `INSERT INTO backup_configs (id, target_type, config_enc, cron_expr, retention_days, enabled, updated_at)
       VALUES (1, $1, $2, $3, $4, $5, NOW())
       ON CONFLICT (id) DO UPDATE SET
         target_type = EXCLUDED.target_type,
         config_enc = EXCLUDED.config_enc,
         cron_expr = EXCLUDED.cron_expr,
         retention_days = EXCLUDED.retention_days,
         enabled = EXCLUDED.enabled,
         updated_at = NOW()`,
      [req.targetType, configEnc, req.cronExpr, req.retentionDays, req.enabled]
    );

    return this.getConfigDto();
  }

  /** 查询最近的备份/恢复执行历史；待核验时可再次用原 UUID 对账并据实开放业务。 */
  public async listRuns(limit = 20): Promise<BackupRunListDto> {
    if (this.maintenance.isPendingVerification) {
      await this.reverifyPendingRestore();
    }
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 100);
    const rows = await this.dbContext.query<BackupRunRow>(
      `SELECT id, trigger_type, status, object_key, size_bytes, sha256_hex, error_detail,
              ${sqlIsoMs('started_at')} AS started_at, ${sqlIsoMsNullable('finished_at')} AS finished_at
       FROM backup_runs
       ORDER BY started_at DESC
       LIMIT $1`,
      [safeLimit]
    );
    const items = rows.map(toRunDto);
    // 若最近一次非恢复备份处于失败状态，向主人端暴露待处理失败告警
    const latestBackup = items.find((r) => r.triggerType !== 'restore') ?? null;
    const lastFailedRun =
      latestBackup && latestBackup.status === 'failed' ? latestBackup : null;
    return { items, lastFailedRun, restoreRequestVersion: RESTORE_REQUEST_VERSION };
  }

  /** 当前进程是否仍持有指定恢复审计行的执行权；从接纳到提交核验完成期间不提前投影待核验。 */
  private isRestoreExecutionActive(runId: string): boolean {
    return this.diagnostics.active && this.diagnostics.runId === runId;
  }

  /** 按当前主人与原请求凭证精确读取绑定记录并投影四态；只在待核验时按原审计 UUID 复核。 */
  public async getRestoreRequestStatus(
    requestId: string,
    owner: RestoreRequestOwner
  ): Promise<RestoreRequestStatusDto> {
    const loadBinding = async (): Promise<RestoreRequestBindingRow | null> => {
      try {
        return await lookupBoundRestoreRunRow(this.dbContext, {
          ownerId: owner.sub,
          requestId,
          tokenVersion: owner.tokenVersion,
        });
      } catch {
        // 审计存储不可用不能折算成无绑定 404。
        throw restoreRequestStorageError();
      }
    };
    let row = await loadBinding();
    if (!row) throw restoreRequestNotFoundError();
    if (this.isRestoreExecutionActive(row.id)) {
      return buildRestoreRequestStatusDto(requestId, row, 'accepted_running');
    }
    let state = classifyRestoreRequestState(row, { executionActive: false });
    if (state === 'pending_verification') {
      await this.reverifyRestoreRun(row.id);
      row = await loadBinding();
      if (!row) throw restoreRequestNotFoundError();
      if (this.isRestoreExecutionActive(row.id)) {
        return buildRestoreRequestStatusDto(requestId, row, 'accepted_running');
      }
      state = classifyRestoreRequestState(row, { executionActive: false });
    }
    return buildRestoreRequestStatusDto(requestId, row, state);
  }

  /** 按原审计 UUID 做单飞复核；确证保存或未提交后解除对应的维护门。 */
  private async reverifyRestoreRun(runId: string): Promise<void> {
    const existing = this.pendingVerifyPromises.get(runId);
    if (existing) {
      await existing;
      return;
    }
    const task = (async () => {
      const outcome = await verifyRestoreCredential({
        dbContext: this.dbContext,
        databaseUrl: this.databaseUrl,
        migrationsDir: this.migrationsDir,
        runId,
        verifyTimeoutMs:
          this.restoreVerifyTimeoutMs ?? this.resolveVerifyWindowMs(this.resolveRestoreBudgetMs()),
        faults: this.restoreFaults,
      });
      if (outcome.state === 'saved' || outcome.state === 'uncommitted') {
        this.diagnostics.rollbackConfirmed =
          outcome.state === 'uncommitted' ? true : this.diagnostics.rollbackConfirmed;
        if (this.maintenance.pendingVerificationRunId === runId) {
          await this.maintenance.resolvePendingVerification();
        }
      }
    })().finally(() => {
      this.pendingVerifyPromises.delete(runId);
    });
    this.pendingVerifyPromises.set(runId, task);
    await task;
  }

  /** 对待核验凭证做单飞复验；确证保存或未提交后解除业务门。 */
  private async reverifyPendingRestore(): Promise<void> {
    if (!this.maintenance.isPendingVerification) return;
    const runId = this.maintenance.pendingVerificationRunId;
    if (!runId) return;
    await this.reverifyRestoreRun(runId);
  }

  private resolveVerifyWindowMs(budgetMs: number): number {
    return Math.min(10_000, Math.max(200, Math.floor(budgetMs * 0.25)));
  }

  /** 加载解密后的远端存储配置 */
  private async loadDecryptedConfig(): Promise<{
    row: BackupConfigRow;
    target: StoredBackupTargetConfig;
  }> {
    const rows = await this.dbContext.query<BackupConfigRow>(
      `SELECT id, target_type, config_enc, cron_expr, retention_days, enabled, updated_at
       FROM backup_configs WHERE id = 1`
    );
    const row = rows[0];
    if (!row) {
      throw new AppError({
        statusCode: 400,
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Backup target is not configured',
        userMessage: '尚未配置异地备份存储目标，请先保存 R2/S3 或 WebDAV 配置',
      });
    }
    const target = JSON.parse(
      decryptSecret(row.config_enc, this.masterKey)
    ) as StoredBackupTargetConfig;
    return { row, target };
  }

  /** 触发一次全量端到端加密备份并上传至异地存储 */
  public async runBackup(
    triggerType: 'scheduled' | 'manual'
  ): Promise<BackupRunDto> {
    if (this.busy || this.maintenance.isBlocked) {
      throw this.conflictBusyError();
    }

    this.busy = true;
    let targetForScrub: StoredBackupTargetConfig | null = null;
    let runId: string | null = null;

    try {
      const { row: cfgRow, target } = await this.loadDecryptedConfig();
      targetForScrub = target;
      const encKey = this.resolveBackupKey();

      const inserted = await this.dbContext.query<{ id: string }>(
        `INSERT INTO backup_runs (trigger_type, status)
         VALUES ($1, 'running')
         RETURNING id`,
        [triggerType]
      );
      runId = inserted[0].id;

      // 1. 导出数据库载荷并 gzip 压缩
      const envelope = await this.exportDatabaseEnvelope();
      const plainJsonBuf = Buffer.from(JSON.stringify(envelope), 'utf8');
      const compressed = gzipSync(plainJsonBuf);

      // 2. 使用独立 BACKUP_ENCRYPTION_KEY 执行 AES-256-GCM 端到端加密（严禁明文上传）
      const cipherBuf = encryptBuffer(compressed, encKey);
      const uploadedBlob = Buffer.concat([BACKUP_MAGIC, cipherBuf]);
      const digestHex = sha256Hex(uploadedBlob);

      // 3. 生成唯一远端对象键并上传至 R2/S3 或 WebDAV
      const stamp = new Date()
        .toISOString()
        .replace(/[:.]/g, '-')
        .replace('T', '_')
        .replace('Z', '');
      const fileName = `nbot-${stamp}-${runId.slice(0, 8)}.nbotbk.enc`;
      const objectKey = target.prefix
        ? `${target.prefix}/${fileName}`
        : fileName;

      await this.uploadObject(cfgRow.target_type, target, objectKey, uploadedBlob);

      // 4. 标记备份成功并落库摘要与大小
      const updated = await this.dbContext.query<BackupRunRow>(
        `UPDATE backup_runs
         SET status = 'success',
             object_key = $1,
             size_bytes = $2,
             sha256_hex = $3,
             finished_at = NOW()
         WHERE id = $4
         RETURNING id, trigger_type, status, object_key, size_bytes, sha256_hex, error_detail,
                   ${sqlIsoMs('started_at')} AS started_at, ${sqlIsoMsNullable('finished_at')} AS finished_at`,
        [objectKey, uploadedBlob.byteLength, digestHex, runId]
      );

      // 5. 尽力按保留天数清理过期远端备份（清理失败不影响本次成功结果）
      void this.pruneExpiredBackups(
        cfgRow.target_type,
        target,
        Number(cfgRow.retention_days)
      ).catch(() => undefined);

      return toRunDto(updated[0]);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeDetail = this.scrubBackupError(rawMsg, targetForScrub);

      if (runId) {
        await this.dbContext.query(
          `UPDATE backup_runs
           SET status = 'failed', error_detail = $1, finished_at = NOW()
           WHERE id = $2`,
          [safeDetail, runId]
        );
      } else {
        const failedRows = await this.dbContext.query<{ id: string }>(
          `INSERT INTO backup_runs (trigger_type, status, error_detail, finished_at)
           VALUES ($1, 'failed', $2, NOW())
           RETURNING id`,
          [triggerType, safeDetail]
        );
        runId = failedRows[0]?.id ?? null;
      }

      this.logger.warn(
        { runId, triggerType, error: safeDetail },
        '异地加密备份失败（本地数据未受影响）'
      );

      // 严格仅向主人角色推送 backup.failed 告警，对普通家人 0 暴露
      this.clientHub.broadcastToRole('owner', 'backup.failed', {
        runId,
        triggerType,
        errorDetail: safeDetail,
        userMessage:
          '异地加密备份失败，请前往「中枢设置」检查存储配置（本地数据完好无损）',
        failedAt: new Date().toISOString(),
      });

      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError({
        statusCode: 502,
        code: ErrorCode.INTERNAL_ERROR,
        message: `Encrypted backup failed: ${safeDetail}`,
        userMessage: `异地加密备份失败：${safeDetail}`,
      });
    } finally {
      this.busy = false;
    }
  }

  /** 从远端下载加密备份 -> 流式认证解包 -> 目录/迁移预检 -> 维护门 -> 专用连接单事务分段恢复 -> 凭证核验 */
  public async restoreBackup(
    objectKey: string,
    options: RestoreBackupRequestOptions = {}
  ): Promise<BackupRunDto> {
    const requestId = options.requestId;
    const owner = options.owner;
    if (requestId && !owner) {
      throw new AppError({
        statusCode: 400,
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Restore request owner identity missing',
        userMessage: '提交的信息格式有误，请检查后重试',
      });
    }
    const bindingKey = requestId && owner ? `${owner.sub}:${requestId}` : null;

    // 新客户端先按当前主人与 requestId 查已有绑定：重复或并发同凭证一律转精确查询，不判断竞争也不二次恢复。
    let allowedToProceed = false;
    for (let attempt = 0; attempt < 3 && !allowedToProceed; attempt += 1) {
      if (requestId && owner) {
        let existing: RestoreRequestBindingRow | null;
        try {
          existing = await lookupBoundRestoreRunRow(this.dbContext, {
            ownerId: owner.sub,
            requestId,
          });
        } catch {
          throw restoreRequestStorageError();
        }
        if (existing) throw restoreRequestBoundError();
        if (bindingKey && this.activeRestoreRequestKey === bindingKey) {
          const pendingAcceptance = this.activeRestoreAcceptance;
          if (pendingAcceptance) {
            const accepted = await pendingAcceptance;
            // 前序同凭证请求在接纳点前失败且未写绑定：重新核对后允许本次正常接纳。
            if (!accepted) continue;
          }
          throw restoreRequestBoundError();
        }
      }
      allowedToProceed = true;
    }
    if (!allowedToProceed) throw this.conflictBusyError();
    if (this.busy || this.maintenance.isBlocked) {
      throw this.conflictBusyError();
    }

    this.busy = true;
    if (bindingKey) {
      this.activeRestoreRequestKey = bindingKey;
      this.activeRestoreAcceptance = new Promise<boolean>((resolve) => {
        this.resolveActiveRestoreAcceptance = resolve;
      });
    }
    const acceptedAt = performance.now();
    const budgetMs = this.resolveRestoreBudgetMs();
    const cleanupWindowMs = Math.min(5000, Math.max(200, Math.floor(budgetMs * 0.25)));
    const verifyWindowMs = Math.min(10_000, Math.max(200, Math.floor(budgetMs * 0.25)));
    const workBudgetMs = Math.max(100, budgetMs - cleanupWindowMs - verifyWindowMs);
    const workDeadlineAt = Date.now() + workBudgetMs;
    const workDeadlinePerf = acceptedAt + workBudgetMs;
    const remainingPerfMs = () => workDeadlinePerf - performance.now();
    const verifyTimeoutMs = this.restoreVerifyTimeoutMs ?? verifyWindowMs;

    let runId: string | null = null;
    let marker: string | null = null;
    let digest = '';
    let sizeBytes = 0;
    let maintenanceEntered = false;
    let txStarted = false;
    let commitAttempted = false;
    let pgSession: PostgresRestoreSession | null = null;
    let staging: RestoreStagingArea | null = null;
    let currentStage = 'download';
    let logFailureStage = 'precheck';
    let logFailureCode = 'RESTORE_FAILED';
    this.diagnostics.active = true;
    this.diagnostics.stage = 'accepted';
    this.diagnostics.errorCode = null;
    this.diagnostics.runId = null;
    this.diagnostics.restoreBackendPid = null;
    this.diagnostics.restoreChildPid = null;
    this.diagnostics.restorePreflightChildPids = [];
    this.diagnostics.restoreConnectionTls = null;
    this.diagnostics.dedicatedConnectionOpen = false;
    this.diagnostics.lockHeld = false;
    this.diagnostics.lockReleased = true;
    this.diagnostics.rollbackConfirmed = null;
    this.diagnostics.metrics = createEmptyRestoreMetrics();

    const closePgSession = async (release: boolean) => {
      if (!pgSession) return;
      const active = pgSession;
      if (release) await active.releaseAndClose();
      else active.destroy();
      pgSession = null;
      this.diagnostics.dedicatedConnectionOpen = false;
      this.diagnostics.lockHeld = false;
      this.diagnostics.lockReleased = true;
    };

    const markFailedPreTx = async (detail: string) => {
      if (!runId) return;
      try {
        await this.dbContext.query(
          `UPDATE backup_runs
              SET status = 'failed', error_detail = $2, finished_at = COALESCE(finished_at, NOW())
            WHERE id = $1 AND trigger_type = 'restore' AND status = 'running'`,
          [runId, detail]
        );
      } catch {
        // 审计行更新失败不覆盖原始错误；待核验凭证路径另有保护
      }
    };

    const finishDiagnostics = (stage: string, code: string | null) => {
      this.diagnostics.active = false;
      this.diagnostics.stage = stage;
      this.diagnostics.errorCode = code;
      this.diagnostics.lastDurationMs = Math.round(performance.now() - acceptedAt);
      this.diagnostics.lastFinishedAt = new Date().toISOString();
    };

    try {
      // 先完成配置与密钥的前置读取；这些拒绝发生在接纳点之前，不写绑定记录。
      const { row: cfgRow, target } = await this.loadDecryptedConfig();
      const encKey = this.resolveBackupKey();

      if (requestId && owner) {
        // 短事务原子新建审计行并写入 requestId、主人 sub 与令牌版本；提交即唯一接纳点。
        try {
          const inserted = await createBoundRestoreRun(this.dbContext, {
            objectKey,
            requestId,
            owner,
          });
          runId = inserted.id;
          // 短事务提交后立即标记已接纳，后续同凭证请求直接转 BOUND 精确查询。
          const resolveAcceptance = this.resolveActiveRestoreAcceptance;
          this.resolveActiveRestoreAcceptance = null;
          this.activeRestoreAcceptance = null;
          resolveAcceptance?.(true);
        } catch (error) {
          if (isUniqueConstraintViolation(error)) {
            throw restoreRequestBoundError();
          }
          throw error;
        }
      } else {
        // 旧客户端保持原入口与旧响应，三列绑定字段保持为空。
        const inserted = await this.dbContext.query<{ id: string }>(
          `INSERT INTO backup_runs (trigger_type, status, object_key)
           VALUES ('restore', 'running', $1)
           RETURNING id`,
          [objectKey]
        );
        runId = inserted[0].id;
      }
      this.diagnostics.runId = runId;

      const knownFiles = await listMigrationFiles(this.migrationsDir);
      staging = await RestoreStagingArea.create();

      // 1. 流式下载外层密文到私有暂存文件并同步计算 SHA-256，不在内存保留整包。
      currentStage = 'download';
      this.diagnostics.stage = currentStage;
      if (remainingPerfMs() <= 0) {
        throw new RestoreStageError('deadline', 'RESTORE_WORK_DEADLINE');
      }
      const outerPath = staging.path('outer.bin');
      let downloaded: { sizeBytes: number; digest: string };
      try {
        downloaded = await this.downloadObjectToFile(
          cfgRow.target_type,
          target,
          objectKey,
          outerPath,
          Math.max(1, Math.min(this.storageTimeoutMs, remainingPerfMs())),
          workDeadlinePerf
        );
      } catch (error) {
        if (error instanceof RestoreValidationError) {
          throw this.validationRestoreError(error.reason, error.userMessage);
        }
        throw error;
      }
      sizeBytes = downloaded.sizeBytes;
      digest = downloaded.digest;
      if (sizeBytes > RESTORE_MAX_OUTER_BYTES) {
        throw this.validationRestoreError(
          'Backup outer envelope exceeds supported precheck capacity',
          '备份文件超过当前恢复预检容量，已拒绝恢复，当前数据完好未动'
        );
      }

      // 2. 严格前置完整性校验：历史 SHA-256 -> 魔数 -> AES-256-GCM 认证标签 -> 流式 Gzip/JSON 解包。
      currentStage = 'precheck';
      this.diagnostics.stage = currentStage;
      if (remainingPerfMs() <= 0) {
        throw new RestoreStageError('deadline', 'RESTORE_WORK_DEADLINE');
      }
      const prevRecords = await this.dbContext.query<{ sha256_hex: string | null }>(
        `SELECT sha256_hex FROM backup_runs
         WHERE object_key = $1 AND status = 'success' AND trigger_type != 'restore' AND sha256_hex IS NOT NULL
         ORDER BY started_at DESC
         LIMIT 1`,
        [objectKey]
      );
      const expectedSha = prevRecords[0]?.sha256_hex;
      if (expectedSha && expectedSha !== digest) {
        throw this.validationRestoreError(
          'Backup SHA-256 integrity mismatch before decryption',
          '备份文件 SHA-256 校验不通过（可能已损坏或被篡改），已拒绝恢复且未改动本地数据'
        );
      }

      let decodedEnvelope: Awaited<ReturnType<typeof decodeBackupEnvelopeFromFile>>;
      try {
        decodedEnvelope = await decodeBackupEnvelopeFromFile({
          outerPath,
          backupKey: encKey,
          staging,
          faults: this.restoreFaults,
        });
      } catch (error) {
        if (error instanceof RestoreValidationError) {
          throw this.validationRestoreError(error.reason, error.userMessage);
        }
        throw error;
      }
      await staging.remove('outer.bin').catch(() => undefined);
      this.diagnostics.metrics.archiveFormat = decodedEnvelope.format;
      this.diagnostics.metrics.archiveBytes =
        decodedEnvelope.format === 'pg_custom' ? decodedEnvelope.archiveBytes : 0;
      if (remainingPerfMs() <= 0) {
        throw new RestoreStageError('deadline', 'RESTORE_WORK_DEADLINE');
      }

      // 3. 预检完整通过后才进入维护门与事务；原生归档只做有界目录与迁移元数据预检。
      let archivePrecheck: NativeArchivePreflight | null = null;
      let logicalTables: Record<string, Array<Record<string, unknown>>> | null = null;
      if (decodedEnvelope.format === 'pg_custom') {
        if (!decodedEnvelope.archiveFile) {
          throw this.validationRestoreError(
            'Missing pg_custom binary payload',
            '备份内缺少 PostgreSQL 归档载荷，已中止恢复'
          );
        }
        if (this.dbContext.driver !== 'postgres' || !this.databaseUrl) {
          throw new AppError({
            statusCode: 500,
            code: ErrorCode.INTERNAL_ERROR,
            message: 'pg_custom archive requires PostgreSQL restore connection',
            userMessage: '当前运行环境缺少 PostgreSQL 恢复能力，无法恢复 pg_custom 格式备份',
          });
        }
        if (!(await this.hasBinary('pg_restore'))) {
          throw new AppError({
            statusCode: 500,
            code: ErrorCode.INTERNAL_ERROR,
            message: 'pg_restore unavailable for pg_custom archive',
            userMessage: '当前运行环境缺少 pg_restore 工具，无法恢复 pg_custom 格式备份',
          });
        }
        if (decodedEnvelope.archiveBytes > RESTORE_MAX_PG_ARCHIVE_BYTES) {
          throw this.validationRestoreError(
            'pg_custom archive exceeds precheck capacity',
            '备份归档超过当前恢复预检容量，已拒绝恢复，当前数据完好未动'
          );
        }
        try {
          archivePrecheck = await preflightNativeArchive({
            archive: decodedEnvelope.archiveFile,
            archiveBytes: decodedEnvelope.archiveBytes,
            knownFiles,
            remainingPerfMs,
            onChildSpawned: (pid) => {
              if (pid) this.diagnostics.restorePreflightChildPids.push(pid);
            },
          });
          // S13：按归档迁移版本核对 0058 设备表结构完整性；不匹配/未知结构在进入维护前拒绝。
          await this.preflightNativeDeviceStructure(
            decodedEnvelope.archiveFile!,
            archivePrecheck.archivedFiles,
            remainingPerfMs
          );
        } catch (error) {
          if (error instanceof RestoreValidationError) {
            throw this.validationRestoreError(error.reason, error.userMessage);
          }
          throw error;
        }
      } else {
        if (!decodedEnvelope.tablesFile) {
          throw this.validationRestoreError(
            'Logical backup tables payload is invalid',
            '备份内容格式损坏，已拒绝恢复，当前数据完好未动'
          );
        }
        let tablesRaw: unknown;
        try {
          const rawText = await readStagedText(decodedEnvelope.tablesFile);
          tablesRaw = JSON.parse(rawText);
        } catch (error) {
          if (error instanceof RestoreStageError) throw error;
          throw this.validationRestoreError(
            'Logical backup tables payload is invalid',
            '备份内容格式损坏，已拒绝恢复，当前数据完好未动'
          );
        }
        const manifestVersion = this.resolveLogicalManifestVersion(tablesRaw);
        logicalTables = await this.validateLogicalTables(
          tablesRaw,
          decodedEnvelope.archiveVersion ?? LEGACY_LOGICAL_ARCHIVE_VERSION,
          manifestVersion
        );
      }
      if (remainingPerfMs() <= 0) {
        throw new RestoreStageError('deadline', 'RESTORE_WORK_DEADLINE');
      }

      // 4. 预检通过：关闭业务接纳、递增代际并排空在途任务。
      currentStage = 'maintenance';
      this.diagnostics.stage = currentStage;
      await this.maintenance.enterRestore(workDeadlineAt);
      maintenanceEntered = true;
      if (remainingPerfMs() <= 0) {
        throw new RestoreStageError('deadline', 'RESTORE_WORK_DEADLINE');
      }
      // S21：确认进入维护且已排空后，下一数据代先独立提交建立，再开始替换业务数据；
      // 之后无论恢复成功或回滚，业务均以新代开放，旧代令牌/刷新/检查点/访问都不能在新代重放。
      await advanceDataEpochForRestore(this.dbContext);
      marker = buildRestorePendingMarker(digest, sizeBytes);

      // 5. 专用连接事务 / PGlite 单引擎事务。
      currentStage = 'transaction';
      this.diagnostics.stage = currentStage;
      let resultRow: BackupRunRow;
      if (this.dbContext.driver === 'postgres') {
        if (!this.databaseUrl) {
          throw new RestoreStageError('connect', 'RESTORE_DATABASE_URL_MISSING');
        }
        pgSession = new PostgresRestoreSession(this.databaseUrl, {
          connectTimeoutMs: Math.max(100, Math.min(5000, remainingPerfMs())),
          faults: this.restoreFaults,
        });
        await pgSession.connect();
        this.diagnostics.restoreBackendPid = pgSession.pid;
        this.diagnostics.restoreConnectionTls = pgSession.tls;
        this.diagnostics.dedicatedConnectionOpen = true;
        currentStage = 'lock';
        this.diagnostics.stage = currentStage;
        const lockWaitMs = Math.max(1, Math.min(5000, remainingPerfMs()));
        await pgSession.acquireExclusiveLock(lockWaitMs);
        this.diagnostics.lockHeld = true;
        this.diagnostics.lockReleased = false;

        currentStage = 'credential';
        this.diagnostics.stage = currentStage;
        const credentialRows = await pgSession.query<{ id: string }>(
          `UPDATE backup_runs
              SET size_bytes = $1, sha256_hex = $2, error_detail = $3
            WHERE id = $4 AND trigger_type = 'restore' AND status = 'running'
            RETURNING id`,
          [sizeBytes, digest, marker, runId]
        );
        if (credentialRows.length !== 1) {
          throw new RestoreStageError('credential', 'RESTORE_AUDIT_ROW_MISSING');
        }

        currentStage = 'begin';
        this.diagnostics.stage = currentStage;
        await pgSession.begin(Math.max(1, remainingPerfMs()));
        txStarted = true;
        resultRow = await this.runRestoreTransactionWork(pgSession, {
          format: decodedEnvelope.format,
          archivePrecheck,
          logicalTables,
          runId,
          marker,
          digest,
          sizeBytes,
          knownFiles,
          remainingPerfMs,
          refreshTxTimeouts: (remaining) => pgSession!.setLocalTransactionSettings(remaining),
          staging,
          metrics: this.diagnostics.metrics,
          onChildSpawned: (pid) => {
            this.diagnostics.restoreChildPid = pid;
          },
        });

        currentStage = 'commit';
        this.diagnostics.stage = currentStage;
        commitAttempted = true;
        await pgSession.commit(Math.max(1, remainingPerfMs()));
        // 明确收到成功提交回执：可直接确认并清除标记，随后销毁专用会话释放锁。
        currentStage = 'confirm';
        this.diagnostics.stage = currentStage;
        const cleared = await pgSession.query<{ id: string }>(
          `UPDATE backup_runs SET error_detail = NULL
            WHERE id = $1 AND status = 'success' AND error_detail = $2
            RETURNING id`,
          [runId, marker]
        );
        if (cleared.length !== 1) {
          throw new RestoreStageError('confirm', 'RESTORE_MARKER_CLEAR_FAILED');
        }
        currentStage = 'close';
        this.diagnostics.stage = currentStage;
        await closePgSession(true);
        if (maintenanceEntered) {
          await this.maintenance.completeRestore();
          maintenanceEntered = false;
        }
        finishDiagnostics('done', null);
        return toRunDto({ ...resultRow, error_detail: null });
      }

      // PGlite 逻辑恢复沿单引擎事务；事务内失败由引擎回滚，结束事务后再核验。
      if (decodedEnvelope.format !== 'nbot_logical_v1') {
        throw new RestoreStageError('connect', 'RESTORE_PG_CUSTOM_REQUIRES_POSTGRES');
      }
      const credentialRows = await this.dbContext.query<{ id: string }>(
        `UPDATE backup_runs
            SET size_bytes = $1, sha256_hex = $2, error_detail = $3
          WHERE id = $4 AND trigger_type = 'restore' AND status = 'running'
          RETURNING id`,
        [sizeBytes, digest, marker, runId]
      );
      if (credentialRows.length !== 1) {
        throw new RestoreStageError('credential', 'RESTORE_AUDIT_ROW_MISSING');
      }
      txStarted = true;
      resultRow = await this.dbContext.withTransaction((tx) =>
        this.runRestoreTransactionWork(tx, {
          format: 'nbot_logical_v1',
          archivePrecheck: null,
          logicalTables,
          runId: runId!,
          marker: marker!,
          digest,
          sizeBytes,
          knownFiles,
          remainingPerfMs,
          refreshTxTimeouts: async () => undefined,
          staging: staging!,
          metrics: this.diagnostics.metrics,
        })
      );
      const cleared = await this.dbContext.query<{ id: string }>(
        `UPDATE backup_runs SET error_detail = NULL
          WHERE id = $1 AND status = 'success' AND error_detail = $2
          RETURNING id`,
        [runId, marker]
      );
      if (cleared.length !== 1) {
        throw new RestoreStageError('confirm', 'RESTORE_MARKER_CLEAR_FAILED');
      }
      if (maintenanceEntered) {
        await this.maintenance.completeRestore();
        maintenanceEntered = false;
      }
      finishDiagnostics('done', null);
      return toRunDto({ ...resultRow, error_detail: null });
    } catch (error) {
      const stage = error instanceof RestoreStageError
        ? error.stage
        : error instanceof AppError
          ? currentStage
          : currentStage;
      const rawSqlState = String((error as { code?: unknown } | null)?.code ?? '');
      const code = error instanceof RestoreStageError
        ? error.code
        : error instanceof AppError
          ? String(error.code)
          : rawSqlState === '55P03'
            ? 'RESTORE_LOCK_TIMEOUT'
            : rawSqlState === '57014'
              ? 'RESTORE_STATEMENT_TIMEOUT'
              : 'RESTORE_UNEXPECTED_ERROR';
      logFailureStage = stage;
      logFailureCode = code;

      // 尚未进入恢复事务/凭证写入：确认数据未改动，安全关闭维护门或直接记失败。
      if (!maintenanceEntered) {
        // 预检阶段失败：校验失败 422 用固定提示；其余失败沿 500。
        if (runId) {
          const detail = error instanceof AppError && error.statusCode === 422
            ? RESTORE_VALIDATION_DETAIL
            : '从备份恢复失败，当前数据未改动';
          await markFailedPreTx(detail);
        }
        const appError = error instanceof AppError
          ? error
          : new AppError({
              statusCode: 500,
              code: ErrorCode.INTERNAL_ERROR,
              message: `Backup restore failed (stage=${logFailureStage}, code=${logFailureCode})`,
              userMessage: `从备份恢复失败：${logFailureCode}`,
            });
        this.logger.warn(
          {
            runId,
            stage: logFailureStage,
            code: logFailureCode,
            durationMs: Math.round(performance.now() - acceptedAt),
          },
          '备份恢复失败（未进入维护或事务）'
        );
        finishDiagnostics(logFailureStage, logFailureCode);
        throw appError;
      }

      // 维护已进入，但尚未开始恢复事务（维护排空/连接/锁/凭证阶段失败）：确认未改动，安全开放业务。
      if (!txStarted && !commitAttempted) {
        if (pgSession) {
          if (pgSession.inTransaction) {
            try {
              await pgSession.rollback(cleanupWindowMs);
              this.diagnostics.rollbackConfirmed = true;
            } catch {
              // 尚未执行任何恢复语句时连接销毁也会让数据库放弃空事务
              await closePgSession(false);
              this.diagnostics.rollbackConfirmed = true;
            }
          }
          let marked = false;
          if (pgSession.connected && !pgSession.isDestroyed) {
            try {
              const updated = await pgSession.query<{ id: string }>(
                `UPDATE backup_runs
                    SET status = 'failed', error_detail = $2, finished_at = COALESCE(finished_at, NOW())
                  WHERE id = $1 AND trigger_type = 'restore' AND status = 'running'
                  RETURNING id`,
                [runId, RESTORE_UNCOMMITTED_DETAIL]
              );
              marked = updated.length === 1;
            } catch {
              // 记录失败不阻塞释放
            }
          }
          await closePgSession(true);
          if (!marked) {
            await markFailedPreTx(
              error instanceof AppError && error.statusCode === 422
                ? RESTORE_VALIDATION_DETAIL
                : RESTORE_UNCOMMITTED_DETAIL
            );
          }
        } else {
          await markFailedPreTx(
            error instanceof AppError && error.statusCode === 422
              ? RESTORE_VALIDATION_DETAIL
              : RESTORE_UNCOMMITTED_DETAIL
          );
        }
        await this.maintenance.completeRestore();
        maintenanceEntered = false;
        this.logger.warn(
          {
            runId,
            stage: logFailureStage,
            code: logFailureCode,
            durationMs: Math.round(performance.now() - acceptedAt),
          },
          '备份恢复在写入前失败'
        );
        finishDiagnostics(logFailureStage, logFailureCode);
        if (error instanceof AppError) throw error;
        throw this.uncommittedRestoreError(logFailureStage, logFailureCode);
      }

      // 已开始恢复事务：先尝试取消后端当前执行并确认回滚；回执不明或已发出 COMMIT 时由独立控制连接按原 UUID 核验。
      const explicitUncommitted = !commitAttempted && pgSession?.inTransaction;
      if (pgSession && pgSession.inTransaction) {
        const cleanupStartedAt = Date.now();
        if (pgSession.connected && !pgSession.isDestroyed && pgSession.pid) {
          try {
            await pgSession.cancelActiveBackend(
              Math.min(1500, Math.max(100, Math.floor(cleanupWindowMs / 3)))
            );
          } catch {
            // 取消失败由回滚/销毁与提交凭证核验兜底
          }
        }
        const rollbackBudgetMs = Math.max(100, cleanupWindowMs - (Date.now() - cleanupStartedAt));
        try {
          await pgSession.rollback(rollbackBudgetMs);
          this.diagnostics.rollbackConfirmed = true;
          if (pgSession.connected && !pgSession.isDestroyed) {
            try {
              await pgSession.query(
                `UPDATE backup_runs
                    SET status = 'failed', error_detail = $2, finished_at = COALESCE(finished_at, NOW())
                  WHERE id = $1 AND trigger_type = 'restore' AND status = 'running'`,
                [runId, RESTORE_UNCOMMITTED_DETAIL]
              );
            } catch {
              // 后文统一释放；审计行由控制连接兜底
            }
          }
          await closePgSession(true);
          await this.maintenance.completeRestore();
          maintenanceEntered = false;
          this.logger.warn(
            {
              runId,
              stage: logFailureStage,
              code: logFailureCode,
              durationMs: Math.round(performance.now() - acceptedAt),
            },
            '备份恢复已回滚，原有记录保留'
          );
          finishDiagnostics(logFailureStage, logFailureCode);
          throw this.uncommittedRestoreError(logFailureStage, logFailureCode);
        } catch (rollbackError) {
          if (rollbackError instanceof AppError) throw rollbackError;
          this.diagnostics.rollbackConfirmed = false;
          await closePgSession(false);
        }
      } else if (pgSession) {
        // 事务已结束但结果/后续确认失败：销毁或关闭旧连接以释放锁，再进入核验。
        await closePgSession(!explicitUncommitted && !commitAttempted);
      }

      // 恢复事务结果核验：必须使用原始 UUID、摘要与迁移清单；证据不足保持维护门关闭。
      currentStage = 'verify';
      this.diagnostics.stage = currentStage;
      const outcome = await verifyRestoreCredential({
        dbContext: this.dbContext,
        databaseUrl: this.databaseUrl,
        migrationsDir: this.migrationsDir,
        runId: runId!,
        expectedDigestHex: digest,
        expectedSizeBytes: sizeBytes,
        verifyTimeoutMs,
        faults: this.restoreFaults,
      });

      if (outcome.state === 'saved') {
        this.diagnostics.rollbackConfirmed = false;
        if (maintenanceEntered) {
          await this.maintenance.completeRestore();
          maintenanceEntered = false;
        }
        const [savedRow] = await this.dbContext.query<BackupRunRow>(
          `SELECT id, trigger_type, status, object_key, size_bytes, sha256_hex, error_detail,
                  ${sqlIsoMs('started_at')} AS started_at, ${sqlIsoMsNullable('finished_at')} AS finished_at
             FROM backup_runs WHERE id = $1`,
          [runId]
        );
        this.logger.warn(
          {
            runId,
            stage: 'verify',
            code: 'RESTORE_CONFIRMED_SAVED',
            durationMs: Math.round(performance.now() - acceptedAt),
          },
          '备份恢复提交结果经原凭证核验确认已保存'
        );
        finishDiagnostics('verified-saved', null);
        return toRunDto(savedRow ?? {
          id: runId!,
          trigger_type: 'restore',
          status: 'success',
          object_key: objectKey,
          size_bytes: sizeBytes,
          sha256_hex: digest,
          error_detail: null,
          started_at: new Date().toISOString(),
          finished_at: new Date().toISOString(),
        });
      }

      if (outcome.state === 'uncommitted') {
        this.diagnostics.rollbackConfirmed = true;
        if (maintenanceEntered) {
          await this.maintenance.completeRestore();
          maintenanceEntered = false;
        }
        this.logger.warn(
          {
            runId,
            stage: logFailureStage,
            code: logFailureCode,
            durationMs: Math.round(performance.now() - acceptedAt),
          },
          '备份恢复确认未提交，原有记录保留'
        );
        finishDiagnostics(logFailureStage, logFailureCode);
        throw this.uncommittedRestoreError(logFailureStage, logFailureCode);
      }

      // 证据缺失或控制连接不可用：保留 running 审计行与待核验标记，业务门继续关闭。
      this.maintenance.markPendingVerification(runId!);
      this.logger.warn(
        {
          runId,
          stage: 'verify',
          code: 'RESTORE_VERIFICATION_PENDING',
          durationMs: Math.round(performance.now() - acceptedAt),
        },
        '备份恢复结果待核验，已保持业务维护门关闭'
      );
      finishDiagnostics('pending-verification', 'RESTORE_VERIFICATION_PENDING');
      throw this.pendingVerificationError();
    } finally {
      if (pgSession) {
        try {
          await closePgSession(false);
        } catch {
          // 忽略清理异常
        }
      }
      if (staging) {
        try {
          await staging.cleanup();
        } catch {
          // 忽略清理异常
        }
      }
      this.busy = false;
      if (bindingKey && this.activeRestoreRequestKey === bindingKey) {
        this.activeRestoreRequestKey = null;
      }
      const resolveAcceptance = this.resolveActiveRestoreAcceptance;
      this.resolveActiveRestoreAcceptance = null;
      this.activeRestoreAcceptance = null;
      resolveAcceptance?.(false);
    }
  }

  /** 流式下载加密备份到私有暂存文件，同步计算 SHA-256 并限制外层容量与本次工作截止。 */
  private async downloadObjectToFile(
    targetType: BackupTargetType,
    target: StoredBackupTargetConfig,
    objectKey: string,
    destPath: string,
    timeoutMs: number,
    deadlinePerf: number
  ): Promise<{ sizeBytes: number; digest: string }> {
    const url = this.buildRemoteUrl(targetType, target, objectKey);
    const headers = this.buildStorageHeaders({
      targetType,
      target,
      method: 'GET',
      url,
      body: Buffer.alloc(0),
    });

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.max(1, Math.floor(timeoutMs)));
    let sizeBytes = 0;
    const hash = createHash('sha256');
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        if (performance.now() > deadlinePerf) {
          callback(new RestoreStageError('deadline', 'RESTORE_WORK_DEADLINE'));
          return;
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        sizeBytes += buf.length;
        if (sizeBytes > RESTORE_MAX_OUTER_BYTES) {
          callback(new RestoreValidationError(
            'outer_too_large',
            '备份文件超过当前恢复预检容量，已拒绝恢复，当前数据完好未动'
          ));
          return;
        }
        hash.update(buf);
        callback(null, buf);
      },
    });

    try {
      const res = await fetch(url.toString(), {
        method: 'GET',
        headers,
        signal: ac.signal,
      });
      if (!res.ok) {
        throw new Error(`remote backup download failed (HTTP ${res.status})`);
      }
      const contentLength = Number(res.headers.get('content-length') ?? '');
      if (Number.isFinite(contentLength) && contentLength > RESTORE_MAX_OUTER_BYTES) {
        throw new RestoreValidationError(
          'outer_too_large',
          '备份文件超过当前恢复预检容量，已拒绝恢复，当前数据完好未动'
        );
      }
      if (!res.body) {
        const fallback = Buffer.from(await res.arrayBuffer());
        if (fallback.length > RESTORE_MAX_OUTER_BYTES) {
          throw new RestoreValidationError(
            'outer_too_large',
            '备份文件超过当前恢复预检容量，已拒绝恢复，当前数据完好未动'
          );
        }
        await pipeline(
          Readable.from([fallback]),
          counter,
          createWriteStream(destPath, { flags: 'wx', mode: 0o600, highWaterMark: 64 * 1024 })
        );
      } else {
        const source = Readable.fromWeb(res.body as never);
        await pipeline(
          source,
          counter,
          createWriteStream(destPath, { flags: 'wx', mode: 0o600, highWaterMark: 64 * 1024 })
        );
      }
      return { sizeBytes, digest: hash.digest('hex') };
    } catch (error) {
      ac.abort();
      await rm(destPath, { force: true }).catch(() => undefined);
      if (error instanceof RestoreValidationError || error instanceof RestoreStageError) throw error;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 导出当前全量业务库：生产 PostgreSQL 优先走 pg_dump --format=custom，否则走确定性逻辑快照 */
  private async exportDatabaseEnvelope(): Promise<LogicalBackupEnvelope> {
    if (
      this.dbContext.driver === 'postgres' &&
      this.databaseUrl &&
      /^postgres(ql)?:\/\//i.test(this.databaseUrl) &&
      (await this.hasBinary('pg_dump'))
    ) {
      const dumpBuf = await this.runPgDump(this.databaseUrl);
      return {
        format: 'pg_custom',
        exportedAt: new Date().toISOString(),
        pgDumpBase64: dumpBuf.toString('base64'),
      };
    }

    // 在单一只读一致性快照事务内导出全部 19 张业务表，避免并发写入导致跨表外键不一致
    const tables: Record<string, Array<Record<string, unknown>>> = {};
    await this.dbContext.withTransaction(async (tx) => {
      if (this.dbContext.driver === 'postgres') {
        await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      }
      for (const table of LOGICAL_TABLES_ORDERED) {
        // 时间列直接取数据库文本，避免驱动转成 JS Date 时丢失微秒精度。
        const columnRows = await tx.query<{ column_name: string; data_type: string }>(
          `SELECT column_name, data_type FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
          [table]
        );
        const projection = columnRows.map(({ column_name: columnName, data_type: dataType }) => {
          const quoted = `"${columnName.replaceAll('"', '""')}"`;
          const temporal = logicalTemporalExportExpression(columnName, dataType);
          if (temporal) return `${temporal} AS ${quoted}`;
          const keepText = dataType.startsWith('timestamp') || dataType.startsWith('time') || dataType === 'date';
          return keepText ? `${quoted}::text AS ${quoted}` : quoted;
        }).join(', ');
        const rows = await tx.query<Record<string, unknown>>(
          projection ? `SELECT ${projection} FROM ${table}` : `SELECT * FROM ${table}`
        );
        tables[table] = rows.map((row) => {
          const clean: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(row)) {
            // S13：bytea 列（设备公钥/摘要等）按 PostgreSQL hex 文本导出，避免 Buffer JSON 化后无法回填。
            if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
              clean[k] = `\\x${Buffer.from(v).toString('hex')}`;
            } else if (typeof v === 'bigint') {
              clean[k] = v.toString();
            } else {
              clean[k] = v instanceof Date ? v.toISOString() : v;
            }
          }
          return clean;
        });
      }
    });
    return {
      format: 'nbot_logical_v1',
      archiveVersion: LOGICAL_ARCHIVE_VERSION,
      exportedAt: new Date().toISOString(),
      tables,
    };
  }

  /**
   * S13：解析逻辑清单版本。清单版本由权威表键集合判定：含任一 0058 专属表
   * （队列与设备绑定/发放表）按 0058 清单校验，否则按 0057 旧清单兼容；
   * 0057 清单夹带 0058 表键或 0058 清单缺必备表都会在切换前被拒绝。
   */
  private resolveLogicalManifestVersion(tablesRaw: unknown): number {
    const keys =
      tablesRaw && typeof tablesRaw === 'object' && !Array.isArray(tablesRaw)
        ? Object.keys(tablesRaw as Record<string, unknown>)
        : [];
    return keys.some((key) => LOGICAL_TABLES_0058_ONLY.has(key))
      ? LOGICAL_MANIFEST_VERSION_0058
      : LOGICAL_MANIFEST_VERSION_0057;
  }

  /** 校验逻辑快照表结构、清单版本匹配、时间字段完整性与无歧义格式，仅接受本地支持的权威表。 */
  private async validateLogicalTables(
    raw: unknown,
    archiveVersion: number,
    manifestVersion: number = LOGICAL_MANIFEST_VERSION_0057
  ): Promise<Record<string, Array<Record<string, unknown>>>> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw this.validationRestoreError(
        'Logical backup tables payload is invalid',
        LOGICAL_BACKUP_INVALID_MESSAGE
      );
    }
    const tables = raw as Record<string, unknown>;
    // 逻辑来源只接受权威表白名单；旧应用可能夹带派生表或草稿数据，读取时忽略而不写入。
    const ignoredKeys = new Set([
      'chat_pdf_drafts',
      'code_attention_recent_groups',
      'code_attention_group_cache_meta',
      ...DERIVED_RESTORE_TABLES,
      ...RESTORE_CONTROL_TABLES,
    ]);
    for (const key of Object.keys(tables)) {
      if (ignoredKeys.has(key)) continue;
      if (!VALID_TABLE_SET.has(key)) {
        throw this.validationRestoreError(
          `Logical backup contains unsupported table ${key}`,
          '备份包含当前版本不支持的逻辑表，已拒绝恢复，当前数据完好未动'
        );
      }
      const rows = tables[key];
      if (!Array.isArray(rows)) {
        throw this.validationRestoreError(
          `Logical backup table ${key} is not an array`,
          LOGICAL_BACKUP_INVALID_MESSAGE
        );
      }
      for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
          throw this.validationRestoreError(
            `Logical backup table ${key} row is invalid`,
            LOGICAL_BACKUP_INVALID_MESSAGE
          );
        }
        for (const column of Object.keys(row as Record<string, unknown>)) {
          if (!VALID_IDENT_RE.test(column)) {
            throw this.validationRestoreError(
              `Logical backup table ${key} column is invalid`,
              LOGICAL_BACKUP_INVALID_MESSAGE
            );
          }
        }
      }
    }
    if (manifestVersion === LOGICAL_MANIFEST_VERSION_0057) {
      for (const key of Object.keys(tables)) {
        if (LOGICAL_TABLES_0058_ONLY.has(key)) {
          throw this.validationRestoreError(
            `Logical backup manifest 0057 contains 0058-only table ${key}`,
            '备份清单与版本不匹配，已拒绝恢复，当前数据完好未动'
          );
        }
      }
    } else {
      for (const table of LOGICAL_MANIFEST_0058_REQUIRED_TABLES) {
        if (!Object.prototype.hasOwnProperty.call(tables, table) || !Array.isArray(tables[table])) {
          throw this.validationRestoreError(
            `Logical backup manifest 0058 is missing required table ${table}`,
            '备份清单不完整或与版本不匹配，已拒绝恢复，当前数据完好未动'
          );
        }
      }
    }
    const accepted: Record<string, Array<Record<string, unknown>>> = {};
    for (const key of Object.keys(tables)) {
      if (!ignoredKeys.has(key)) accepted[key] = tables[key] as Array<Record<string, unknown>>;
    }
    const tableNames = Object.keys(accepted);
    if (tableNames.length > 0) {
      // 恢复前按目标表结构核对所有时间列：旧归档缺字段或时间格式有歧义直接固定 422，不进入事务写入。
      const temporalRows = await this.dbContext.query<{
        table_name: string; column_name: string; data_type: string;
      }>(
        `SELECT table_name, column_name, data_type
           FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = ANY($1::text[])
            AND (data_type LIKE 'timestamp%' OR data_type LIKE 'time%' OR data_type = 'date')`,
        [tableNames]
      );
      const temporalByTable = new Map<string, Array<{ column: string; dataType: string }>>();
      for (const row of temporalRows) {
        const list = temporalByTable.get(row.table_name) ?? [];
        list.push({ column: row.column_name, dataType: row.data_type });
        temporalByTable.set(row.table_name, list);
      }
      for (const [table, rows] of Object.entries(accepted)) {
        const temporalColumns = temporalByTable.get(table) ?? [];
        if (temporalColumns.length === 0) continue;
        for (const row of rows) {
          for (const { column, dataType } of temporalColumns) {
            if (!Object.prototype.hasOwnProperty.call(row, column)) {
              throw this.validationRestoreError(
                LOGICAL_TEMPORAL_VALIDATION_MESSAGE,
                LOGICAL_BACKUP_INVALID_MESSAGE
              );
            }
            const value = row[column];
            if (value === null) continue;
            if (!isUnambiguousLogicalTemporalText(dataType, value, archiveVersion)) {
              throw this.validationRestoreError(
                LOGICAL_TEMPORAL_VALIDATION_MESSAGE,
                LOGICAL_BACKUP_INVALID_MESSAGE
              );
            }
          }
        }
      }
    }
    return accepted;
  }

  /**
   * 恢复事务内补齐缺失迁移：0053 属于保留的 backup_runs 基础设施，维护期间不重复执行其表结构 DDL，
   * 只确认当前 Hub 已具备请求身份列、约束与部分唯一索引后登记为已满足；其余业务迁移照常执行。
   */
  private async applyPendingRestoreMigrations(tx: DbTx): Promise<string[]> {
    await tx.exec(`
      CREATE TABLE IF NOT EXISTS _nbot_migrations (
        filename VARCHAR(128) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    const sqlFiles = await listMigrationFiles(this.migrationsDir);
    const appliedRows = await tx.query<{ filename: string }>(
      'SELECT filename FROM _nbot_migrations'
    );
    const appliedSet = new Set(appliedRows.map((row) => row.filename));
    const newlyApplied: string[] = [];
    for (const file of sqlFiles) {
      if (appliedSet.has(file)) continue;
      if (file === RESTORE_REQUEST_IDENTITY_MIGRATION) {
        if (!(await isRestoreRequestIdentitySchemaReady(tx))) {
          throw new RestoreStageError('migration', 'RESTORE_REQUEST_IDENTITY_SCHEMA_MISSING');
        }
        await tx.query('INSERT INTO _nbot_migrations (filename) VALUES ($1)', [file]);
        newlyApplied.push(file);
        continue;
      }
      const sqlText = await readFile(path.join(this.migrationsDir, file), 'utf8');
      await tx.exec(sqlText);
      await tx.query('INSERT INTO _nbot_migrations (filename) VALUES ($1)', [file]);
      newlyApplied.push(file);
    }
    return newlyApplied;
  }

  /**
   * 恢复事务核心写入顺序（原生与逻辑共用）：
   * 锁定本次审计行 -> 读替换前账号版本 -> 清依赖/草稿/权威表 -> 回放或写回权威数据 ->
   * 核对迁移与结构 -> 对账收件箱并推进版本 -> 审计行转 success（保留待核验标记）。
   */
  private async runRestoreTransactionWork(
    tx: DbTx,
    options: RestoreTxWorkOptions
  ): Promise<BackupRunRow> {
    const checkDeadline = () => {
      if (options.remainingPerfMs() <= 0) {
        throw new RestoreStageError('deadline', 'RESTORE_WORK_DEADLINE');
      }
    };
    const refresh = async () => {
      checkDeadline();
      await options.refreshTxTimeouts(Math.max(1, options.remainingPerfMs()));
    };

    // 1. 在事务内锁定本次恢复审计行，确认仍是同一 running 凭证。
    checkDeadline();
    const lockedRows = await tx.query<BackupRunRow>(
      `SELECT id, trigger_type, status, object_key, size_bytes, sha256_hex, error_detail,
              ${sqlIsoMs('started_at')} AS started_at, ${sqlIsoMsNullable('finished_at')} AS finished_at
         FROM backup_runs
        WHERE id = $1 AND trigger_type = 'restore' AND status = 'running' AND error_detail = $2
        FOR UPDATE`,
      [options.runId, options.marker]
    );
    if (lockedRows.length !== 1) {
      throw new RestoreStageError('audit', 'RESTORE_AUDIT_ROW_MISSING');
    }

    // 2. 读取替换前的收件箱账号版本，用于恢复后推进版本作废旧游标。
    const hasOwnerState = await tx.query<{ present: string | null }>(
      `SELECT to_regclass('public.code_attention_owner_state')::text AS present`
    );
    const preReplaceRevisions = new Map<string, string>();
    if (hasOwnerState[0]?.present) {
      const revisionRows = await tx.query<{ owner_user_id: string; revision: string }>(
        `SELECT owner_user_id, revision::text AS revision FROM code_attention_owner_state`
      );
      for (const row of revisionRows) {
        preReplaceRevisions.set(row.owner_user_id, row.revision);
      }
    }
    // 恢复前分组代号用于恢复后生成新一代，避免沿用残留代号。
    const preReplaceGenerations = await readProjectionGenerationMap(tx);

    if (options.format === 'pg_custom') {
      const archive = options.archivePrecheck;
      if (!archive) {
        throw new RestoreStageError('precheck', 'RESTORE_PRECHECK_MISSING');
      }
      // 3a. 原生分支按依赖逆序精确处理兼容清单，再流式回放归档（跳过派生行/草稿行数据）。
      for (const table of RESTORE_COMPAT_DROP_TABLES) {
        await tx.exec(`DROP TABLE IF EXISTS public.${table}`);
      }
      // S13：0057 及更早原生归档不含 0058 设备表；回放前按子→父顺序移除当前 0058 设备表，
      // 避免其指向 users/worker_nodes/code_sessions 的外键阻止旧归档 DROP TABLE，回放后由待补 0058 迁移重建。
      const archivedMigrations = options.archivePrecheck?.archivedFiles ?? [];
      if (!archivedMigrations.includes('0058_worker_device_bindings.sql')) {
        for (const table of [
          'worker_device_input_migration_ledger',
          'worker_device_stop_evidence_receipts',
          'worker_device_stop_evidence_challenges',
          'worker_device_login_generations',
          'worker_device_challenges',
          'worker_device_bindings',
          'worker_device_pairing_requests',
        ]) {
          await tx.exec(`DROP TABLE IF EXISTS public.${table}`);
        }
      }
      await refresh();
      checkDeadline();
      this.diagnostics.stage = 'replay';
      try {
        await replayNativeArchive({
          archive: archive.archive,
          executor: tx as unknown as RestoreSqlExecutor,
          session: tx as unknown as PostgresRestoreSession,
          stagingDir: options.staging.dir,
          stagingKey: options.staging.key,
          metrics: options.metrics,
          remainingPerfMs: options.remainingPerfMs,
          refreshTxTimeouts: options.refreshTxTimeouts,
          faults: this.restoreFaults,
          onChildSpawned: options.onChildSpawned,
        });
      } finally {
        archive.archive.deleteSync();
      }
      this.diagnostics.stage = 'migrate';
      // S20/S21 旧应用回退后生成的归档可能夹带临时访问/检查点派生行；回放后在同一恢复事务内清空，绝不保留。
      for (const table of DERIVED_RESTORE_TABLES) {
        const present = await tx.query<{ present: string | null }>(
          `SELECT to_regclass('public.${table}')::text AS present`
        );
        if (present[0]?.present) await tx.query(`DELETE FROM ${table}`);
      }
      // 补迁移前显式切回 public 与行级安全，避免归档设置影响无模式限定 DDL。
      await tx.exec("SELECT pg_catalog.set_config('search_path', 'public', false)");
      await tx.exec('SET LOCAL row_security = off');
      await refresh();
      checkDeadline();

      const restoredRows = await tx.query<{ filename: string }>(
        'SELECT filename FROM _nbot_migrations ORDER BY filename'
      );
      const restored = restoredRows.map((row) => row.filename);
      if (
        restored.length !== archive.archivedFiles.length ||
        restored.some((file, index) => file !== archive.archivedFiles[index])
      ) {
        throw new RestoreStageError('migration', 'RESTORE_MIGRATION_MISMATCH');
      }
      const applied = await this.applyPendingRestoreMigrations(tx);
      if (
        applied.length !== archive.pendingFiles.length ||
        applied.some((file, index) => file !== archive.pendingFiles[index])
      ) {
        throw new RestoreStageError('migration', 'RESTORE_PENDING_MIGRATION_MISMATCH');
      }
      await refresh();
      checkDeadline();
    } else {
      if (!options.logicalTables) {
        throw new RestoreStageError('precheck', 'RESTORE_PRECHECK_MISSING');
      }
      // 3b. 逻辑分支：先清派生分组/整理状态、PDF 草稿和权威表，再按既有外键顺序替换权威行。
      this.diagnostics.stage = 'logical';
      const derivedTables = [
        'code_attention_recent_groups', 'code_attention_group_cache_meta', ...DERIVED_RESTORE_TABLES,
      ];
      for (const table of derivedTables) {
        const present = await tx.query<{ present: string | null }>(
          `SELECT to_regclass('public.${table}')::text AS present`
        );
        if (present[0]?.present) await tx.query(`DELETE FROM ${table}`);
      }
      const draftsTable = await tx.query<{ present: string | null }>(
        `SELECT to_regclass('public.chat_pdf_drafts')::text AS present`
      );
      if (draftsTable[0]?.present) await tx.query('DELETE FROM chat_pdf_drafts');
      for (const table of [...LOGICAL_TABLES_ORDERED].reverse()) {
        await tx.query(`DELETE FROM ${table}`);
      }
      // S13：配对申请自引用 previous_install_id 可能在同表后续行；先不带该列导入，全部行落库后回填。
      const deferredPairingPrevious: Array<{ installId: string; previousInstallId: string }> = [];
      // S13：逻辑清单包含设备表 bytea 列（公钥/摘要/随机数），JSON 以 PostgreSQL hex 文本保存，写入前还原为二进制参数。
      const byteaColumnsByTable = new Map<string, Set<string>>();
      const importTables = LOGICAL_TABLES_ORDERED.filter(
        (table) => VALID_TABLE_SET.has(table) && Array.isArray(options.logicalTables?.[table])
          && options.logicalTables![table]!.length > 0
      );
      if (importTables.length > 0) {
        const byteaRows = await tx.query<{ table_name: string; column_name: string }>(
          `SELECT table_name, column_name FROM information_schema.columns
            WHERE table_schema = 'public' AND data_type = 'bytea' AND table_name = ANY($1::text[])`,
          [importTables]
        );
        for (const row of byteaRows) {
          const set = byteaColumnsByTable.get(row.table_name) ?? new Set<string>();
          set.add(row.column_name);
          byteaColumnsByTable.set(row.table_name, set);
        }
      }
      for (const table of LOGICAL_TABLES_ORDERED) {
        if (!VALID_TABLE_SET.has(table)) continue;
        const rows = options.logicalTables[table];
        if (!Array.isArray(rows) || rows.length === 0) continue;
        const byteaColumns = byteaColumnsByTable.get(table);
        for (const row of rows) {
          let cols = Object.keys(row).filter((c) => VALID_IDENT_RE.test(c));
          if (table === 'worker_device_pairing_requests') {
            cols = cols.filter((c) => c !== 'previous_install_id');
            const installId = row.install_id;
            const previousInstallId = row.previous_install_id;
            if (typeof installId === 'string' && typeof previousInstallId === 'string') {
              deferredPairingPrevious.push({ installId, previousInstallId });
            }
          }
          if (cols.length === 0) continue;
          const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
          const values = cols.map((c) => {
            const val = row[c];
            if (val === undefined) return null;
            if (byteaColumns?.has(c)) {
              if (typeof val === 'string' && /^\\x[0-9a-f]*$/i.test(val)) {
                return Buffer.from(val.slice(2), 'hex');
              }
              if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
                return Buffer.from(val);
              }
              if (
                val && typeof val === 'object' && !Array.isArray(val)
                && (val as { type?: unknown }).type === 'Buffer'
                && Array.isArray((val as { data?: unknown }).data)
              ) {
                return Buffer.from((val as { data: number[] }).data);
              }
              return val;
            }
            if (val !== null && typeof val === 'object' && !(val instanceof Date)) {
              return JSON.stringify(val);
            }
            return val;
          });
          await tx.query(
            `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`,
            values
          );
        }
      }
      for (const link of deferredPairingPrevious) {
        await tx.query(
          `UPDATE worker_device_pairing_requests
              SET previous_install_id = $2::uuid
            WHERE install_id = $1::uuid`,
          [link.installId, link.previousInstallId]
        );
      }
      // 旧逻辑快照可能缺收件箱元数据表，同事务幂等补默认行，已有快照值优先。
      await tx.query(
        `INSERT INTO code_attention_meta (singleton) VALUES (TRUE)
         ON CONFLICT (singleton) DO NOTHING`
      );
      // 补齐缺失迁移并核对完整本地清单（逻辑快照不携带迁移登记时需确保空库/旧库同样就绪）。
      await this.applyPendingRestoreMigrations(tx);
      await refresh();
      checkDeadline();
    }

    // 4. 核对迁移清单完全匹配当前本地迁移文件。
    const finalMigrationRows = await tx.query<{ filename: string }>(
      'SELECT filename FROM _nbot_migrations ORDER BY filename'
    );
    const finalFiles = finalMigrationRows.map((row) => row.filename);
    if (
      finalFiles.length !== options.knownFiles.length ||
      finalFiles.some((file, index) => file !== options.knownFiles[index])
    ) {
      throw new RestoreStageError('migration', 'RESTORE_FINAL_MIGRATIONS_INCOMPLETE');
    }

    // 5. 校验恢复后的关键表、列与约束，以及草稿/派生行清理结果。
    await ensureVisitQueueSchemaTx(tx);
    await this.validateRestoredSchema(tx);
    const [draftCount] = await tx.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM chat_pdf_drafts'
    );
    if (Number(draftCount?.count ?? 0) !== 0) {
      throw new RestoreStageError('validate', 'RESTORE_DRAFT_CLEANUP_FAILED');
    }
    for (const derived of ['code_attention_recent_groups', 'code_attention_group_cache_meta', ...DERIVED_RESTORE_TABLES]) {
      const present = await tx.query<{ present: string | null }>(
        `SELECT to_regclass('public.${derived}')::text AS present`
      );
      if (present[0]?.present) {
        const [row] = await tx.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM ${derived}`
        );
        if (Number(row?.count ?? 0) !== 0) {
          throw new RestoreStageError('validate', 'RESTORE_DERIVED_DATA_CLEANUP_FAILED');
        }
      }
    }

    // 6. 旧代登录凭据回收：备份回放保留的 refresh_hash/SID 不得恢复新代权限，所有仍活跃会话标记吊销，
    //    必须通过原显式登录入口建立当前代新登录；随后先对账权威收件箱来源，再推进账号版本并重建全部投影。
    await tx.query(
      `UPDATE user_sessions SET revoked_at = COALESCE(revoked_at, NOW()) WHERE revoked_at IS NULL`
    );
    // S13：作废恢复得到的全部设备凭证与登录代；遗留输入按证据重新分类封口，保留原归属的过期输入隔离待核对。
    await this.finalizeRestoredDeviceStateTx(tx);
    await tx.query(
      `INSERT INTO code_attention_meta (singleton) VALUES (TRUE)
       ON CONFLICT (singleton) DO NOTHING`
    );
    await reconcileAttentionForRestore(tx);
    await advanceAttentionRevisionsAfterRestore(tx, preReplaceRevisions);
    try {
      if (this.restoreFaults?.failAttentionRebuild) {
        throw new RestoreStageError('rebuild', 'RESTORE_ATTENTION_REBUILD_FAILED');
      }
      // 仅在显式配置故障/观察钩子时才逐批回查已写行数；正常恢复不运行额外的每批全账号计数扫描。
      const observeAttentionBatches = Boolean(
        this.restoreFaults?.failAttentionRebuildAfterBatch || this.restoreFaults?.onAttentionRebuildBatch
      );
      if (observeAttentionBatches) {
        await rebuildAttentionProjectionsForRestoreTx(tx, preReplaceGenerations, {
          onGroupBatchWritten: async (batch) => {
            // 批次已在本恢复事务内写入：回查真实行数后交给测试故障钩子，证明触发点确实写过派生分组。
            const [persisted] = await tx.query<{ count: number }>(
              `SELECT count(*)::int AS count FROM code_attention_recent_groups WHERE owner_user_id = $1`,
              [batch.ownerId]
            );
            const evidence = {
              ownerId: batch.ownerId,
              batchIndex: batch.batchIndex,
              batchGroups: batch.batchGroups,
              totalGroups: batch.totalGroups,
              persistedRows: Number(persisted?.count ?? 0),
            };
            await this.restoreFaults?.onAttentionRebuildBatch?.(evidence);
            if (this.restoreFaults?.failAttentionRebuildAfterBatch) {
              throw new RestoreStageError('rebuild', 'RESTORE_ATTENTION_REBUILD_FAILED');
            }
          },
        });
      } else {
        await rebuildAttentionProjectionsForRestoreTx(tx, preReplaceGenerations);
      }
    } catch (error) {
      if (error instanceof RestoreStageError) throw error;
      throw new RestoreStageError('rebuild', 'RESTORE_ATTENTION_REBUILD_FAILED');
    }
    await refresh();
    checkDeadline();

    // 7. 同一事务把本次审计行转为 success（保留待核验标记，待确证后清除）。
    const updated = await tx.query<BackupRunRow>(
      `UPDATE backup_runs
          SET status = 'success',
              size_bytes = $1,
              sha256_hex = $2,
              error_detail = $3,
              finished_at = NOW()
        WHERE id = $4 AND trigger_type = 'restore' AND status = 'running'
        RETURNING id, trigger_type, status, object_key, size_bytes, sha256_hex, error_detail,
                  ${sqlIsoMs('started_at')} AS started_at, ${sqlIsoMsNullable('finished_at')} AS finished_at`,
      [options.sizeBytes, options.digest, options.marker, options.runId]
    );
    if (updated.length !== 1) {
      throw new RestoreStageError('audit', 'RESTORE_AUDIT_FINALIZE_FAILED');
    }
    return updated[0]!;
  }

  /** S13：作废恢复得到的全部设备凭证与登录代，并重新分类/隔离恢复的历史输入。 */
  private async finalizeRestoredDeviceStateTx(tx: DbTx): Promise<void> {
    // 恢复得到的绑定统一脱节并撤销：node_id 置空（触发器同步升版，保留 bound_at 墓碑事实）。
    await tx.query(
      `UPDATE worker_device_bindings
          SET node_id = NULL, revision = revision + 1, phase = 'revoked', credential_hash = NULL, changed_at = NOW()`
    );
    await tx.query(
      `UPDATE worker_device_login_generations
          SET retired_at = COALESCE(retired_at, NOW()),
              retired_reason = COALESCE(retired_reason, 'restore')
        WHERE retired_at IS NULL`
    );
    await tx.query(
      `UPDATE worker_device_challenges
          SET invalidated_at = COALESCE(invalidated_at, NOW())
        WHERE consumed_at IS NULL AND invalidated_at IS NULL`
    );
    await tx.query(
      `UPDATE worker_device_stop_evidence_challenges
          SET invalidated_at = COALESCE(invalidated_at, NOW())
        WHERE consumed_at IS NULL AND invalidated_at IS NULL`
    );
    await settleRestoredDispatchInputsTx(tx);
  }

  /**
   * S13：原生归档结构预检。按归档迁移记录判定 0057/0058 版本：
   * 0058 必须完整包含设备表与迁移台账；0057 不得夹带 0058 设备表；未知/不匹配在切换前拒绝。
   */
  private async preflightNativeDeviceStructure(
    archiveFile: NonNullable<DecodedBackupEnvelope['archiveFile']>,
    archivedFiles: string[],
    remainingPerfMs: () => number
  ): Promise<void> {
    const tables = await this.listNativeArchiveTableNames(archiveFile, remainingPerfMs);
    const has0058 = archivedFiles.includes('0058_worker_device_bindings.sql');
    const s13Tables = [...DEVICE_TABLES_0058, 'worker_device_input_migration_ledger'] as const;
    if (has0058) {
      const missing = s13Tables.filter((table) => !tables.has(table));
      if (missing.length > 0) {
        throw this.validationRestoreError(
          `Native 0058 archive is missing device tables: ${missing.join(', ')}`,
          '备份归档结构与迁移版本不匹配，已拒绝恢复，当前数据完好未动'
        );
      }
    } else {
      const unexpected = s13Tables.filter((table) => tables.has(table));
      if (unexpected.length > 0) {
        throw this.validationRestoreError(
          `Native pre-0058 archive unexpectedly contains device tables: ${unexpected.join(', ')}`,
          '备份归档结构与迁移版本不匹配，已拒绝恢复，当前数据完好未动'
        );
      }
    }
  }

  /** 仅从解密流读取 pg_restore --list 的表名集合（受容量与期限约束，错误只输出固定提示）。 */
  private async listNativeArchiveTableNames(
    archiveFile: NonNullable<DecodedBackupEnvelope['archiveFile']>,
    remainingPerfMs: () => number
  ): Promise<Set<string>> {
    const timeoutMs = Math.max(1, Math.min(30_000, remainingPerfMs()));
    const maxBytes = 4 * 1024 * 1024;
    const invalidUserMessage = '备份归档损坏、超出预检容量或与当前版本不兼容，已拒绝恢复，当前数据完好未动';
    return new Promise<Set<string>>((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn('pg_restore', ['--list'], { stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
      } catch {
        reject(new RestoreValidationError('pg_restore unavailable for device structure preflight', invalidUserMessage));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      let settled = false;
      const fail = (reason: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.kill('SIGKILL');
        } catch {
          // 忽略子进程已退出
        }
        reject(new RestoreValidationError(reason, invalidUserMessage));
      };
      const timer = setTimeout(
        () => fail('Native device structure preflight timed out'),
        timeoutMs
      );
      (timer as unknown as { unref?: () => void }).unref?.();
      child.stdout?.on('data', (chunk: Buffer) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > maxBytes) {
          fail('Native archive TOC exceeds device structure preflight capacity');
          return;
        }
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      child.stderr?.on('data', () => undefined);
      child.once('error', () => fail('pg_restore spawn failed for device structure preflight'));
      child.once('close', (code) => {
        if (settled) return;
        if (code !== 0) {
          fail('pg_restore --list failed for device structure preflight');
          return;
        }
        settled = true;
        clearTimeout(timer);
        const text = Buffer.concat(chunks).toString('utf8');
        const tables = new Set<string>();
        for (const rawLine of text.split(/\r?\n/)) {
          const match = /^\d+;\s+\d+\s+\d+\s+TABLE\s+public\s+([a-z_][a-z0-9_]*)\s/.exec(rawLine.trimEnd());
          if (match) tables.add(match[1]!);
        }
        if (tables.size === 0) {
          reject(new RestoreValidationError('Native archive TOC missing tables', invalidUserMessage));
          return;
        }
        resolve(tables);
      });
      if (!child.stdin) {
        fail('pg_restore stdin unavailable for device structure preflight');
        return;
      }
      pipeline(createStagingDecryptStream(archiveFile), child.stdin).catch(() => {
        fail('Native archive decrypt stream failed during device structure preflight');
      });
    });
  }

  /** 核对恢复后的完整表、关键列与约束/索引，防止半迁移或旧结构被开放。 */
  private async validateRestoredSchema(tx: DbTx): Promise<void> {
    const requiredTables = [
      ...LOGICAL_TABLES_ORDERED,
      'chat_pdf_drafts',
      'code_attention_group_cache_meta',
      'code_attention_recent_groups',
      ...DERIVED_RESTORE_TABLES,
      '_nbot_migrations',
      'backup_configs',
      'backup_runs',
      ...RESTORE_CONTROL_TABLES,
      'worker_device_input_migration_ledger',
    ];
    const tableRows = await tx.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables
        WHERE schemaname = 'public' AND tablename = ANY($1::text[])
        ORDER BY tablename`,
      [requiredTables]
    );
    if (tableRows.length !== new Set(requiredTables).size) {
      throw new RestoreStageError('validate', 'RESTORE_REQUIRED_TABLE_MISSING');
    }
    const expectedColumns: Array<[string, string[]]> = [
      ['chat_pdf_drafts', ['id', 'conversation_id', 'uploader_user_id', 'display_name', 'state',
        'size_bytes', 'page_count', 'truncated', 'failure_code', 'text_ciphertext', 'attempt_id',
        'publication_sealed', 'created_at', 'expires_at', 'bound_message_id']],
      ['chat_messages', ['pdf_send_draft_id']],
      ['code_messages', ['context_exclusion_snapshot', 'context_delivery', 'legacy_unbound',
        'origin_data_epoch', 'origin_owner_id', 'origin_sid', 'origin_permission_generation',
        'target_project_id', 'target_node_id', 'target_channel', 'target_install_id',
        'target_revision', 'target_desktop_sid', 'target_login_generation']],
      ['code_attention_meta', ['singleton', 'forward_from']],
      ['code_questions', ['id', 'code_session_id', 'req_id', 'title', 'questions_json', 'response_mode',
        'status', 'answers_json', 'closed_reason', 'created_at', 'answered_at']],
      ['code_attention_owner_state', ['owner_user_id', 'quiet', 'revision', 'updated_at']],
      ['code_attention_events', ['id', 'owner_user_id', 'code_session_id', 'kind', 'source_key',
        'source_id', 'occurred_at', 'read_at', 'ignored_at', 'settled_at', 'settled_reason',
        'data_epoch', 'born_revision', 'eligibility_from_revision', 'eligibility_changed_revision']],
      ['backup_restore_data_epoch', ['singleton', 'data_epoch', 'generation', 'updated_at']],
      ['code_attention_permission_state', ['singleton', 'generation', 'updated_at']],
      ['code_attention_group_cache_meta', ['owner_user_id', 'source_revision', 'generation', 'dirty',
        'recent_unread_count', 'valid_until']],
      ['code_attention_recent_groups', ['owner_user_id', 'anchor_id', 'code_session_id', 'kind',
        'first_at', 'last_at', 'source_count', 'unread_count', 'generation']],
      ['code_attention_visits', ['visit_id', 'owner_user_id', 'sid', 'permission_generation',
        'data_epoch', 'entry_id', 'entry_seq', 'session_id', 'lower_revision', 'upper_revision',
        'queue_state', 'intake_expires_at', 'execution_expires_at', 'sealed_at', 'closed_at',
        'queue_lease_instance_id', 'queue_lease_token', 'queue_lease_channel',
        'queue_lease_expires_at', 'queue_claim_seq', 'queue_last_instance_id',
        'queue_last_claimed_at']],
      ['code_attention_visit_k_chunks', ['visit_id', 'chunk_no', 'page_proof', 'digest', 'row_count', 'ordinal_start']],
      ['code_attention_visit_k_items', ['visit_id', 'chunk_no', 'kind', 'source_id', 'source_event_id', 'ordinal']],
      ['code_attention_visit_history_refs', ['reference_id', 'visit_id', 'kind', 'source_id',
        'source_event_id', 'sort_at', 'sort_tie_id', 'group_options', 'session_id',
        'permission_generation', 'read_at', 'ignored_at', 'captured_at', 'reference_revision']],
      ['code_attention_visit_candidates', ['visit_id', 'ordinal', 'kind', 'source_id',
        'source_event_id', 'batch_no', 'born_revision', 'eligibility_from_revision',
        'eligibility_changed_revision', 'eligibility_outcome']],
      ['code_attention_visit_batches', ['visit_id', 'batch_no', 'state', 'commit_token_hash',
        'permit_expires_at', 'result_revision', 'result_summary']],
      ['code_attention_legacy_checkpoints', ['owner_user_id', 'data_epoch', 'legacy_mode', 'revision',
        'published_at', 'valid_until', 'snapshot', 'snapshot_digest', 'updated_at']],
      ['code_sessions', ['attention_archived_through_at', 'attention_resolved_through_seq',
        'attention_resolved_through_at', 'context_session_exclusions', 'context_prefs_revision']],
      ['code_session_context_cache', ['code_session_id', 'scope_key', 'settings_key',
        'worker_node_id', 'scan_generation', 'last_scanned_at', 'snapshot', 'read_evidence']],
      ['code_send_queue', ['context_exclusion_snapshot', 'context_delivery', 'legacy_unbound',
        'origin_data_epoch', 'origin_owner_id', 'origin_sid', 'origin_permission_generation',
        'target_project_id', 'target_node_id', 'target_channel', 'target_install_id',
        'target_revision', 'target_desktop_sid', 'target_login_generation']],
      ['worker_device_pairing_requests', ['install_id', 'owner_id', 'client_request_id',
        'installation_public_key', 'public_key_fingerprint', 'attempt_id', 'data_epoch', 'status',
        'previous_install_id', 'created_at', 'updated_at', 'decided_at']],
      ['worker_device_bindings', ['install_id', 'owner_id', 'node_id', 'bound_at',
        'installation_public_key', 'hostname', 'revision', 'phase', 'credential_hash', 'attempt_id',
        'changed_at']],
      ['worker_device_challenges', ['challenge_id', 'install_id', 'owner_id', 'sid', 'purpose',
        'nonce', 'public_key_fingerprint', 'expected_revision', 'attempt_id', 'context',
        'signing_bytes', 'expires_at', 'consumed_at', 'invalidated_at', 'created_at']],
      ['worker_device_login_generations', ['install_id', 'generation', 'owner_id', 'sid',
        'data_epoch', 'permission_generation', 'created_at', 'retired_at', 'retired_reason']],
      ['worker_device_stop_evidence_challenges', ['challenge_id', 'install_id', 'owner_id', 'sid',
        'data_epoch', 'receipt_store_id', 'session_id', 'client_msg_id', 'dispatch_seq', 'run_id',
        'stop_epoch', 'expected_revision', 'nonce', 'public_key_fingerprint', 'context',
        'signing_bytes', 'expires_at', 'consumed_at', 'invalidated_at', 'created_at']],
      ['worker_device_stop_evidence_receipts', ['receipt_id', 'challenge_id', 'install_id',
        'owner_id', 'session_id', 'client_msg_id', 'dispatch_seq', 'run_id', 'receipt_store_id',
        'stop_epoch', 'stop_watermark', 'outcome', 'evidence_digest', 'submitted_sid',
        'expected_revision', 'applied_at']],
      ['worker_device_input_migration_ledger', ['ledger_id', 'code_session_id', 'client_msg_id',
        'ownership_kind', 'classification', 'disposition', 'reason', 'queue_id',
        'previous_queue_status', 'queue_status_after', 'previous_close_reason', 'message_closed',
        'evidence', 'data_epoch', 'migrated_at']],
      ['backup_runs', ['request_id', 'request_owner_id', 'request_owner_token_version']],
    ];
    for (const [table, columns] of expectedColumns) {
      const rows = await tx.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1 AND column_name = ANY($2::text[])`,
        [table, columns]
      );
      if (rows.length !== columns.length) {
        throw new RestoreStageError('validate', 'RESTORE_REQUIRED_COLUMN_MISSING');
      }
    }
    const requiredIndexes = [
      'idx_chat_pdf_expiry', 'idx_chat_pdf_scope', 'uq_chat_pdf_bound',
      'idx_attention_active', 'idx_attention_active_session', 'idx_attention_session',
      'idx_attention_recent_source', 'idx_attention_pending_owner', 'idx_attention_ignored_owner',
      'idx_attention_groups_recent', 'idx_attention_groups_session_recent',
      'idx_attention_groups_search', 'idx_attention_legacy_checkpoints_epoch',
      'idx_context_worker', RESTORE_REQUEST_IDENTITY_INDEX,
    ];
    const indexRows = await tx.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = ANY($1::text[])`,
      [requiredIndexes]
    );
    if (indexRows.length !== requiredIndexes.length) {
      throw new RestoreStageError('validate', 'RESTORE_REQUIRED_INDEX_MISSING');
    }
    const constraintChecks: Array<[string, string, number]> = [
      ['_nbot_migrations', 'p', 1],
      ['backup_configs', 'p', 1],
      ['backup_runs', 'p', 1],
      ['chat_pdf_drafts', 'p', 1],
      ['chat_pdf_drafts', 'f', 3],
      ['code_attention_events', 'u', 1],
      ['code_attention_owner_state', 'p', 1],
      ['code_attention_group_cache_meta', 'p', 1],
      ['code_attention_group_cache_meta', 'f', 1],
      ['code_attention_group_cache_meta', 'c', 3],
      ['code_attention_recent_groups', 'p', 1],
      ['code_attention_recent_groups', 'f', 1],
      ['code_attention_recent_groups', 'c', 5],
      ['code_session_context_cache', 'p', 1],
      ['backup_restore_data_epoch', 'p', 1],
      ['backup_restore_data_epoch', 'c', 2],
      ['code_attention_permission_state', 'p', 1],
      ['code_attention_permission_state', 'c', 2],
      ['code_attention_legacy_checkpoints', 'p', 1],
      ['code_attention_legacy_checkpoints', 'f', 1],
      ['code_attention_legacy_checkpoints', 'c', 3],
      ['worker_device_pairing_requests', 'p', 1],
      ['worker_device_bindings', 'p', 1],
      ['worker_device_bindings', 'f', 2],
      ['worker_device_challenges', 'p', 1],
      ['worker_device_login_generations', 'p', 1],
      ['worker_device_stop_evidence_challenges', 'p', 1],
      ['worker_device_stop_evidence_receipts', 'p', 1],
      ['worker_device_input_migration_ledger', 'p', 1],
      ['worker_device_input_migration_ledger', 'u', 1],
    ];
    for (const [table, contype, minimum] of constraintChecks) {
      const [row] = await tx.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM pg_constraint
          WHERE conrelid = $1::regclass AND contype = $2`,
        [`public.${table}`, contype]
      );
      if (Number(row?.count ?? 0) < minimum) {
        throw new RestoreStageError('validate', 'RESTORE_REQUIRED_CONSTRAINT_MISSING');
      }
    }
    // 0053 保留审计表结构必须在恢复后仍完整存在，且恢复事务不得重跑其 DDL。
    if (!(await isRestoreRequestIdentitySchemaReady(tx))) {
      throw new RestoreStageError('validate', 'RESTORE_REQUEST_IDENTITY_SCHEMA_MISSING');
    }
  }

  private async hasBinary(bin: string): Promise<boolean> {
    try {
      await execFileAsync(bin, ['--version'], { timeout: 3000 });
      return true;
    } catch {
      return false;
    }
  }

  /** 调用原生 pg_dump --format=custom 输出二进制流（密码仅通过 PGPASSWORD 传入，严禁进命令行） */
  private async runPgDump(databaseUrl: string): Promise<Buffer> {
    const { sanitizedUrl, password } = splitPgUrlCredentials(databaseUrl);
    const { stdout } = await execFileAsync(
      'pg_dump',
      [
        '--format=custom',
        '--no-owner',
        '--no-acl',
        '--exclude-table=backup_configs',
        '--exclude-table=backup_runs',
        ...RESTORE_CONTROL_TABLES.map((table) => `--exclude-table=${table}`),
        '--exclude-table-data=public.chat_pdf_drafts',
        '--exclude-table-data=public.code_attention_group_cache_meta',
        '--exclude-table-data=public.code_attention_recent_groups',
        ...DERIVED_RESTORE_TABLES.map((table) => `--exclude-table-data=public.${table}`),
        sanitizedUrl,
      ],
      {
        encoding: 'buffer',
        maxBuffer: 256 * 1024 * 1024,
        timeout: 120_000,
        env: {
          ...process.env,
          ...(password ? { PGPASSWORD: password } : {}),
        },
      }
    );
    return stdout as unknown as Buffer;
  }

  /** 构造 S3/R2 或 WebDAV 对象完整 URL */
  private buildRemoteUrl(
    targetType: BackupTargetType,
    target: StoredBackupTargetConfig,
    objectKey: string
  ): URL {
    const base = target.endpoint.replace(/\/+$/, '');
    const cleanKey = objectKey.replace(/^\/+/, '');
    if (targetType === 's3_r2') {
      const cleanBucket = encodeURIComponent(target.bucket.trim());
      return new URL(`${base}/${cleanBucket}/${cleanKey}`);
    }
    return new URL(`${base}/${cleanKey}`);
  }

  /** 构造远端存储请求头（S3/R2 走 AWS SigV4；WebDAV 走 Basic 鉴权） */
  private buildStorageHeaders(params: {
    targetType: BackupTargetType;
    target: StoredBackupTargetConfig;
    method: 'PUT' | 'GET' | 'DELETE';
    url: URL;
    body: Buffer;
    contentType?: string;
  }): Record<string, string> {
    if (params.targetType === 's3_r2') {
      if (params.target.accessKey && params.target.secretKey) {
        return buildSigV4Headers({
          method: params.method,
          url: params.url,
          region: params.target.region || 'auto',
          accessKey: params.target.accessKey,
          secretKey: params.target.secretKey,
          body: params.body,
          contentType: params.contentType,
        });
      }
      return params.contentType ? { 'Content-Type': params.contentType } : {};
    }

    const headers: Record<string, string> = {};
    if (params.contentType) {
      headers['Content-Type'] = params.contentType;
    }
    if (params.target.username || params.target.password) {
      const basic = Buffer.from(
        `${params.target.username}:${params.target.password}`,
        'utf8'
      ).toString('base64');
      headers.Authorization = `Basic ${basic}`;
    }
    return headers;
  }

  /** WebDAV 上传前幂等创建各级前置目录（兼容坚果云 / Nextcloud，忽略 405 已存在） */
  private async ensureWebDavParentDirs(
    target: StoredBackupTargetConfig,
    objectKey: string
  ): Promise<void> {
    const parts = objectKey.replace(/^\/+/, '').split('/').filter(Boolean);
    if (parts.length <= 1) return;
    const base = target.endpoint.replace(/\/+$/, '');
    let currentPath = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      currentPath = currentPath ? `${currentPath}/${parts[i]}` : parts[i];
      const dirUrl = new URL(`${base}/${currentPath}/`);
      const headers = this.buildStorageHeaders({
        targetType: 'webdav',
        target,
        method: 'PUT',
        url: dirUrl,
        body: Buffer.alloc(0),
      });
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 5000);
      try {
        await fetch(dirUrl.toString(), {
          method: 'MKCOL',
          headers,
          signal: ac.signal,
        });
      } catch {
        // 幂等建目录容错：实际 PUT 结果会反映真实连通性
      } finally {
        clearTimeout(timer);
      }
    }
  }

  private async uploadObject(
    targetType: BackupTargetType,
    target: StoredBackupTargetConfig,
    objectKey: string,
    payload: Buffer
  ): Promise<void> {
    if (targetType === 'webdav') {
      await this.ensureWebDavParentDirs(target, objectKey);
    }
    const url = this.buildRemoteUrl(targetType, target, objectKey);
    const headers = this.buildStorageHeaders({
      targetType,
      target,
      method: 'PUT',
      url,
      body: payload,
      contentType: 'application/octet-stream',
    });

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.storageTimeoutMs);
    try {
      const res = await fetch(url.toString(), {
        method: 'PUT',
        headers,
        body: payload,
        signal: ac.signal,
      });
      if (!res.ok) {
        throw new Error(`远端存储上传失败（HTTP ${res.status}）`);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async pruneExpiredBackups(
    targetType: BackupTargetType,
    target: StoredBackupTargetConfig,
    retentionDays: number
  ): Promise<void> {
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    const expired = await this.dbContext.query<{ object_key: string }>(
      `SELECT DISTINCT object_key FROM backup_runs
       WHERE status = 'success'
         AND trigger_type != 'restore'
         AND object_key IS NOT NULL
         AND started_at < $1`,
      [cutoff]
    );
    for (const item of expired) {
      if (this.prunedKeys.has(item.object_key)) continue;
      const url = this.buildRemoteUrl(targetType, target, item.object_key);
      const headers = this.buildStorageHeaders({
        targetType,
        target,
        method: 'DELETE',
        url,
        body: Buffer.alloc(0),
      });
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 5000);
      try {
        const res = await fetch(url.toString(), {
          method: 'DELETE',
          headers,
          signal: ac.signal,
        });
        if (res.ok || res.status === 404) {
          this.prunedKeys.add(item.object_key);
        }
      } catch {
        // 清理失败不影响已完成备份
      } finally {
        clearTimeout(timer);
      }
    }
  }

  /** 启动轻量级 1 分钟巡检定时器（.unref() 不阻塞进程优雅退出） */
  private startScheduler(): void {
    this.schedulerTimer = setInterval(() => {
      if (this.closed || this.busy) return;
      void this.tickScheduler(new Date());
    }, 60_000);
    this.schedulerTimer.unref();
  }

  /** 执行单次定时计划核对（公开以便测试可控触发） */
  public async tickScheduler(now: Date): Promise<boolean> {
    if (this.closed || this.busy || this.maintenance.isBlocked) return false;
    const minuteKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()} ${now.getHours()}:${now.getMinutes()}`;
    if (minuteKey === this.lastCronMinuteKey) return false;

    const rows = await this.dbContext.query<{
      cron_expr: string;
      enabled: boolean;
    }>(`SELECT cron_expr, enabled FROM backup_configs WHERE id = 1`);
    const cfg = rows[0];
    if (!cfg || !cfg.enabled) return false;
    if (!matchesFiveFieldCron(cfg.cron_expr, now)) return false;

    this.lastCronMinuteKey = minuteKey;
    try {
      await this.runBackup('scheduled');
      return true;
    } catch {
      // 失败记录与主人告警已在 runBackup 内闭环
      return false;
    }
  }
}
