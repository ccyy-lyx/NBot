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
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { FastifyBaseLogger } from 'fastify';
import {
  ErrorCode,
  redactSensitiveText,
  type BackupConfigDto,
  type BackupConfigReq,
  type BackupRunDto,
  type BackupRunStatus,
  type BackupTargetType,
  type BackupTriggerType,
} from '@nbot/shared';
import {
  applyPendingMigrationsInTx,
  DEFAULT_MIGRATIONS_DIR,
  listMigrationFiles,
  type DbContext,
  type DbTx,
} from '../db/index.js';
import {
  decryptBuffer,
  decryptSecret,
  encryptBuffer,
  encryptSecret,
  maskApiKey,
  sha256Hex,
} from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import type { ClientHub } from '../ws/clientHub.js';

const execFileAsync = promisify(execFile);

/** 加密备份二进制魔数头（8 字节），用于快速识别合法密文包 */
const BACKUP_MAGIC = Buffer.from('NBOTBK01', 'ascii');

/** 远端对象上传/下载默认超时（30s） */
const DEFAULT_STORAGE_TIMEOUT_MS = 30_000;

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
  'code_messages',
  'code_approvals',
  'code_attention_owner_state',
  'code_attention_events',
  'code_session_context_cache',
  'code_attention_meta',
  'workflow_bundle_state',
  'notification_channels',
] as const;

/** 0049 及更早的原生归档不包含这些新版新增表；恢复前按依赖逆序逐表精确处理。 */
const RESTORE_COMPAT_DROP_TABLES = [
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
  exportedAt: string;
  tables?: Record<string, Array<Record<string, unknown>>>;
  pgDumpBase64?: string;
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
  withPdfRestoreCleanup?: (restore: () => Promise<void>) => Promise<void>;
  /** 可选：自定义迁移目录（单测注入恢复中途迁移故障） */
  migrationsDir?: string;
}

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : String(v);
}

function toRunDto(row: BackupRunRow): BackupRunDto {
  return {
    id: row.id,
    triggerType: row.trigger_type,
    status: row.status,
    objectKey: row.object_key,
    sizeBytes:
      row.size_bytes === null || row.size_bytes === undefined
        ? null
        : Number(row.size_bytes),
    sha256Hex: row.sha256_hex,
    errorDetail: row.error_detail,
    startedAt: toIso(row.started_at),
    finishedAt: row.finished_at ? toIso(row.finished_at) : null,
  };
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

type RestoreScriptBlock =
  | { kind: 'sql'; text: string }
  | { kind: 'copy'; command: string; data: string };

/** 调用 pg_restore 处理 stdin 归档并限制 stdout 大小、超时与错误输出。 */
function runPgRestoreCommand(
  args: string[],
  input: Buffer,
  timeoutMs: number,
  maxOutputBytes: number,
  label: string
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn('pg_restore', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let settled = false;
    const output: Buffer[] = [];
    let outputBytes = 0;
    let stderr = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      reject(error);
    };
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      outputBytes += chunk.byteLength;
      if (outputBytes > maxOutputBytes) {
        fail(new Error(`${label} output exceeded ${maxOutputBytes} bytes`));
        return;
      }
      output.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 2048) stderr += chunk.toString('utf8').slice(0, 2048 - stderr.length);
    });
    child.on('error', (error) => fail(error));
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(output));
      else reject(new Error(`${label} exited with code ${code}: ${stderr.trim()}`));
    });
    child.stdin.on('error', () => {
      // 子进程提前退出关闭管道时忽略 EPIPE，以退出码为准
    });
    child.stdin.end(input);
  });
}

function parseArchiveTableNames(toc: string): Set<string> {
  const tables = new Set<string>();
  for (const line of toc.split(/\r?\n/)) {
    const match = /\bTABLE\s+public\s+([A-Za-z0-9_]+)\b/.exec(line);
    if (match) tables.add(match[1]!);
  }
  return tables;
}

/** 将 pg_restore 生成的 SQL 文本拆成普通 SQL 块与 COPY FROM STDIN 数据块。 */
function parseRestoreScriptBlocks(script: string): RestoreScriptBlock[] {
  const blocks: RestoreScriptBlock[] = [];
  const copyHeader = /^COPY\s+[^\r\n]+\s+FROM\s+stdin;\r?$/gm;
  let cursor = 0;
  while (true) {
    copyHeader.lastIndex = cursor;
    const match = copyHeader.exec(script);
    if (!match) {
      if (cursor < script.length) blocks.push({ kind: 'sql', text: script.slice(cursor) });
      break;
    }
    if (match.index > cursor) {
      blocks.push({ kind: 'sql', text: script.slice(cursor, match.index) });
    }
    const command = match[0].replace(/\r$/, '');
    let dataStart = match.index + match[0].length;
    if (script[dataStart] === '\r') dataStart++;
    if (script[dataStart] === '\n') dataStart++;
    let lineStart = dataStart;
    let dataEnd = -1;
    let afterEnd = -1;
    while (lineStart <= script.length) {
      const newline = script.indexOf('\n', lineStart);
      const lineEnd = newline === -1 ? script.length : newline;
      const line = script.slice(lineStart, lineEnd).replace(/\r$/, '');
      if (line === '\\.') {
        dataEnd = lineStart;
        afterEnd = newline === -1 ? script.length : newline + 1;
        break;
      }
      if (newline === -1) break;
      lineStart = newline + 1;
    }
    if (dataEnd < 0) throw new Error('Unterminated COPY block in restore script');
    blocks.push({ kind: 'copy', command, data: script.slice(dataStart, dataEnd) });
    cursor = afterEnd;
  }
  return blocks;
}

function decodeCopyText(value: string): string {
  return value.replace(/\\([0-7]{1,3}|.)/g, (_all, escaped: string) => {
    if (/^[0-7]{1,3}$/.test(escaped)) return String.fromCharCode(Number.parseInt(escaped, 8));
    switch (escaped) {
      case 'b': return '\b';
      case 'f': return '\f';
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      case 'v': return '\v';
      case '\\': return '\\';
      default: return escaped;
    }
  });
}

function extractArchivedMigrationFiles(blocks: RestoreScriptBlock[]): string[] {
  const files: string[] = [];
  for (const block of blocks) {
    if (block.kind !== 'copy') continue;
    const match = /^COPY\s+(?:"?public"?\.)?"?_nbot_migrations"?\s*\(([^)]+)\)\s+FROM\s+stdin;$/i.exec(block.command);
    if (!match) continue;
    const columns = match[1]!.split(',').map((column) => column.trim().replace(/^"|"$/g, '').toLowerCase());
    const index = columns.indexOf('filename');
    if (index < 0) throw new Error('Invalid _nbot_migrations archive layout');
    for (const line of block.data.split('\n')) {
      if (!line) continue;
      const fields = line.split('\t');
      const raw = fields[index];
      if (raw === undefined) throw new Error('Invalid _nbot_migrations archive row');
      files.push(decodeCopyText(raw));
    }
  }
  return files;
}

async function executeRestoreScriptBlocks(tx: DbTx, blocks: RestoreScriptBlock[]): Promise<void> {
  for (const block of blocks) {
    if (block.kind === 'sql') {
      // pg_restore 新版会在脚本首尾输出 psql 元命令，不是服务端 SQL；只剔除这两个固定控制行。
      const sqlText = block.text
        .replace(/^\\restrict [^\r\n]*\r?$/gm, '')
        .replace(/^\\unrestrict [^\r\n]*\r?$/gm, '');
      if (sqlText.trim()) await tx.exec(sqlText);
      continue;
    }
    if (!tx.copyFromStdin) throw new Error('Current database driver does not support COPY FROM STDIN');
    await tx.copyFromStdin(block.command, block.data);
  }
}

export class BackupService {
  private readonly dbContext: DbContext;
  private readonly clientHub: ClientHub;
  private readonly logger: FastifyBaseLogger;
  private readonly masterKey?: string;
  private readonly backupKey?: string;
  private readonly databaseUrl?: string;
  private readonly storageTimeoutMs: number;
  private readonly withPdfRestoreCleanup?: BackupServiceOptions['withPdfRestoreCleanup'];
  private readonly migrationsDir: string;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private lastCronMinuteKey = '';
  private readonly prunedKeys = new Set<string>();
  private busy = false;
  private closed = false;

  constructor(options: BackupServiceOptions) {
    this.withPdfRestoreCleanup = options.withPdfRestoreCleanup;
    this.migrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
    this.dbContext = options.dbContext;
    this.clientHub = options.clientHub;
    this.logger = options.logger;
    this.masterKey = options.masterKey;
    this.backupKey = options.backupKey;
    this.databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
    this.storageTimeoutMs =
      options.storageTimeoutMs ?? DEFAULT_STORAGE_TIMEOUT_MS;

    if (options.enableScheduler !== false) {
      this.startScheduler();
    }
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
      `SELECT id, target_type, config_enc, cron_expr, retention_days, enabled, updated_at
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
      `SELECT id, target_type, config_enc, cron_expr, retention_days, enabled, updated_at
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

  /** 查询最近的备份/恢复执行历史 */
  public async listRuns(limit = 20): Promise<{
    items: BackupRunDto[];
    lastFailedRun: BackupRunDto | null;
  }> {
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 100);
    const rows = await this.dbContext.query<BackupRunRow>(
      `SELECT id, trigger_type, status, object_key, size_bytes, sha256_hex, error_detail, started_at, finished_at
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
    return { items, lastFailedRun };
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
    if (this.busy) {
      throw new AppError({
        statusCode: 409,
        code: ErrorCode.CONFLICT,
        message: 'Another backup or restore task is currently running',
        userMessage: '已有备份或恢复任务正在执行中，请稍候完成后再试',
      });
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
         RETURNING id, trigger_type, status, object_key, size_bytes, sha256_hex, error_detail, started_at, finished_at`,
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

  /** 从远端下载加密备份 -> 严格校验完整性与 GCM 认证标签 -> 原子恢复数据库 */
  public async restoreBackup(objectKey: string): Promise<BackupRunDto> {
    if (this.busy) {
      throw new AppError({
        statusCode: 409,
        code: ErrorCode.CONFLICT,
        message: 'Another backup or restore task is currently running',
        userMessage: '已有备份或恢复任务正在执行中，请稍候完成后再试',
      });
    }

    this.busy = true;
    let targetForScrub: StoredBackupTargetConfig | null = null;
    let runId: string | null = null;

    try {
      const { row: cfgRow, target } = await this.loadDecryptedConfig();
      targetForScrub = target;
      const encKey = this.resolveBackupKey();

      const inserted = await this.dbContext.query<{ id: string }>(
        `INSERT INTO backup_runs (trigger_type, status, object_key)
         VALUES ('restore', 'running', $1)
         RETURNING id`,
        [objectKey]
      );
      runId = inserted[0].id;

      // 1. 先从远端下载完整密文，此时严禁触碰当前数据库任何业务表
      const encryptedBlob = await this.downloadObject(
        cfgRow.target_type,
        target,
        objectKey
      );
      const actualSha = sha256Hex(encryptedBlob);

      // 2. 严格前置完整性校验：魔数头 -> 历史 SHA-256（若本库有记录） -> AES-256-GCM 解密认证标签 -> Gzip 解压 -> 结构校验
      if (
        encryptedBlob.length <= BACKUP_MAGIC.length + 28 ||
        !encryptedBlob.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)
      ) {
        throw new AppError({
          statusCode: 422,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Backup file magic header invalid or corrupted',
          userMessage: '备份文件格式损坏或已被篡改，已中止恢复，当前数据完好未动',
        });
      }

      const prevRecords = await this.dbContext.query<{ sha256_hex: string | null }>(
        `SELECT sha256_hex FROM backup_runs
         WHERE object_key = $1 AND status = 'success' AND trigger_type != 'restore' AND sha256_hex IS NOT NULL
         ORDER BY started_at DESC
         LIMIT 1`,
        [objectKey]
      );
      const expectedSha = prevRecords[0]?.sha256_hex;
      if (expectedSha && expectedSha !== actualSha) {
        throw new AppError({
          statusCode: 422,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Backup SHA-256 integrity mismatch before decryption',
          userMessage: '备份文件 SHA-256 校验不通过（可能已损坏或被篡改），已拒绝恢复且未改动本地数据',
        });
      }

      let envelope: LogicalBackupEnvelope;
      try {
        const compressed = decryptBuffer(
          encryptedBlob.subarray(BACKUP_MAGIC.length),
          encKey
        );
        const jsonBuf = gunzipSync(compressed);
        envelope = JSON.parse(jsonBuf.toString('utf8')) as LogicalBackupEnvelope;
      } catch {
        throw new AppError({
          statusCode: 422,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Backup AES-256-GCM decryption or authentication tag verification failed',
          userMessage:
            '备份解密校验失败（文件可能已被篡改或备份密钥不匹配），已拒绝恢复，当前数据完好未动',
        });
      }

      if (
        !envelope ||
        (envelope.format !== 'nbot_logical_v1' && envelope.format !== 'pg_custom')
      ) {
        throw new AppError({
          statusCode: 422,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Unsupported backup payload format',
          userMessage: '无法识别的备份内容格式，已拒绝恢复',
        });
      }

      // 3. 完整性全部通过后，再执行原子恢复
      if (envelope.format === 'pg_custom' && !envelope.pgDumpBase64) {
        throw new AppError({
          statusCode: 422,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Missing pg_custom binary payload',
          userMessage: '备份内缺少 PostgreSQL 归档载荷，已中止恢复',
        });
      }
      const restore = () => envelope.format === 'pg_custom'
        ? this.restorePgCustomDump(Buffer.from(envelope.pgDumpBase64!, 'base64'))
        : this.restoreLogicalTables(envelope.tables ?? {});
      if (this.withPdfRestoreCleanup) await this.withPdfRestoreCleanup(restore);
      else await restore();

      const updated = await this.dbContext.query<BackupRunRow>(
        `UPDATE backup_runs
         SET status = 'success',
             size_bytes = $1,
             sha256_hex = $2,
             finished_at = NOW()
         WHERE id = $3
         RETURNING id, trigger_type, status, object_key, size_bytes, sha256_hex, error_detail, started_at, finished_at`,
        [encryptedBlob.byteLength, actualSha, runId]
      );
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
      }
      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError({
        statusCode: 500,
        code: ErrorCode.INTERNAL_ERROR,
        message: `Backup restore failed: ${safeDetail}`,
        userMessage: `从备份恢复失败：${safeDetail}`,
      });
    } finally {
      this.busy = false;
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
        const rows = await tx.query<Record<string, unknown>>(
          `SELECT * FROM ${table}`
        );
        tables[table] = rows.map((row) => {
          const clean: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(row)) {
            clean[k] = v instanceof Date ? v.toISOString() : v;
          }
          return clean;
        });
      }
    });
    return {
      format: 'nbot_logical_v1',
      exportedAt: new Date().toISOString(),
      tables,
    };
  }

  /** 在单一事务内原子恢复全部业务表（保留 backup_configs 与 backup_runs 运维审计记录） */
  private async restoreLogicalTables(
    tables: Record<string, Array<Record<string, unknown>>>
  ): Promise<void> {
    await this.dbContext.withTransaction(async (tx) => {
      // 按外键逆序清空现有业务表
      for (const table of [...LOGICAL_TABLES_ORDERED].reverse()) {
        await tx.query(`DELETE FROM ${table}`);
      }

      // 按外键正向顺序写回各表数据
      for (const table of LOGICAL_TABLES_ORDERED) {
        if (!VALID_TABLE_SET.has(table)) continue;
        const rows = tables[table];
        if (!Array.isArray(rows) || rows.length === 0) continue;

        for (const row of rows) {
          const cols = Object.keys(row).filter((c) => VALID_IDENT_RE.test(c));
          if (cols.length === 0) continue;
          const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
          const values = cols.map((c) => {
            const val = row[c];
            if (val === undefined) return null;
            if (
              val !== null &&
              typeof val === 'object' &&
              !(val instanceof Date)
            ) {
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
      // 旧逻辑快照可能缺少收件箱元数据表；同一事务内幂等补默认行，已有快照值优先保留。
      await tx.query(
        `INSERT INTO code_attention_meta (singleton) VALUES (TRUE)
         ON CONFLICT (singleton) DO NOTHING`
      );
    });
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
        '--exclude-table-data=public.chat_pdf_drafts',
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

  /** 解析归档 TOC 与迁移登记，先校验版本与结构一致性，再进入数据库事务。 */
  private async inspectNativeArchive(dumpBuf: Buffer): Promise<{
    blocks: RestoreScriptBlock[];
    archivedFiles: string[];
    pendingFiles: string[];
  }> {
    const [tocBuffer, scriptBuffer] = await Promise.all([
      runPgRestoreCommand(['--list'], dumpBuf, 30_000, 4 * 1024 * 1024, 'pg_restore --list'),
      runPgRestoreCommand(['--clean', '--if-exists', '--no-owner', '--no-acl', '--file=-'], dumpBuf,
        120_000, 256 * 1024 * 1024, 'pg_restore'),
    ]);
    const tables = parseArchiveTableNames(tocBuffer.toString('utf8'));
    const blocks = parseRestoreScriptBlocks(scriptBuffer.toString('utf8'));
    const archived = extractArchivedMigrationFiles(blocks);
    const known = await listMigrationFiles(this.migrationsDir);
    const incompatible = (message: string) => new AppError({
      statusCode: 422,
      code: ErrorCode.VALIDATION_ERROR,
      message,
      userMessage: '备份归档损坏或与当前版本不兼容，已拒绝恢复，当前数据完好未动',
    });
    if (archived.length === 0) throw incompatible('Backup archive has no migration records');
    const unique = [...new Set(archived)];
    if (unique.length !== archived.length) throw incompatible('Duplicate migration records in backup archive');
    unique.sort();
    if (unique.length > known.length || unique.some((file, index) => file !== known[index])) {
      throw incompatible('Unknown or non-contiguous migration records in backup archive');
    }
    for (const table of ['_nbot_migrations', 'users', 'conversations', 'chat_messages',
      'worker_nodes', 'authorized_projects', 'code_sessions']) {
      if (!tables.has(table)) throw incompatible(`Backup archive is missing required table ${table}`);
    }
    const archivedSet = new Set(unique);
    const expectedTables: Array<[string, string]> = [
      ['0050_chat_pdf_drafts.sql', 'chat_pdf_drafts'],
      ['0051_code_attention.sql', 'code_attention_meta'],
      ['0051_code_attention.sql', 'code_attention_events'],
      ['0051_code_attention.sql', 'code_attention_owner_state'],
      ['0052_code_context_cache.sql', 'code_session_context_cache'],
    ];
    for (const [migration, table] of expectedTables) {
      if (archivedSet.has(migration) !== tables.has(table)) {
        throw incompatible(`Backup archive migration ${migration} does not match table ${table}`);
      }
    }
    return { blocks, archivedFiles: unique, pendingFiles: known.slice(unique.length) };
  }

  /** 在单一 PostgreSQL 连接与事务内执行原生归档 SQL、白名单依赖清理与缺失迁移补跑。 */
  private async restorePgCustomDump(dumpBuf: Buffer): Promise<void> {
    if (
      this.dbContext.driver !== 'postgres' ||
      !this.databaseUrl ||
      !(await this.hasBinary('pg_restore'))
    ) {
      throw new AppError({
        statusCode: 500,
        code: ErrorCode.INTERNAL_ERROR,
        message: 'pg_restore unavailable for pg_custom archive',
        userMessage: '当前运行环境缺少 pg_restore 工具，无法恢复 pg_custom 格式备份',
      });
    }

    let archive: Awaited<ReturnType<BackupService['inspectNativeArchive']>>;
    try {
      archive = await this.inspectNativeArchive(dumpBuf);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError({
        statusCode: 422,
        code: ErrorCode.VALIDATION_ERROR,
        message: `Invalid pg_custom archive: ${error instanceof Error ? error.message : String(error)}`,
        userMessage: '备份归档损坏或无法读取，已拒绝恢复，当前数据完好未动',
      });
    }
    const knownFiles = await listMigrationFiles(this.migrationsDir);
    await this.dbContext.withTransaction(async (tx) => {
      // 白名单表名与依赖逆序全部写死，不拼接归档对象名，也不用泛化 CASCADE。
      for (const table of RESTORE_COMPAT_DROP_TABLES) {
        await tx.exec(`DROP TABLE IF EXISTS public.${table}`);
      }
      await executeRestoreScriptBlocks(tx, archive.blocks);
      // 归档脚本会把会话 search_path 清空；补迁移前恢复 public 模式，避免无模式限定 DDL 失败。
      await tx.exec("SELECT pg_catalog.set_config('search_path', 'public', false)");
      const restoredRows = await tx.query<{ filename: string }>(
        'SELECT filename FROM _nbot_migrations ORDER BY filename'
      );
      const restored = restoredRows.map((row) => row.filename);
      if (restored.length !== archive.archivedFiles.length
        || restored.some((file, index) => file !== archive.archivedFiles[index])) {
        throw new Error('Restored migration records do not match archive metadata');
      }
      const applied = await applyPendingMigrationsInTx(tx, this.migrationsDir);
      if (applied.length !== archive.pendingFiles.length
        || applied.some((file, index) => file !== archive.pendingFiles[index])) {
        throw new Error('Pending migration execution did not match expected archive version');
      }
      const finalRows = await tx.query<{ filename: string }>(
        'SELECT filename FROM _nbot_migrations ORDER BY filename'
      );
      const finalFiles = finalRows.map((row) => row.filename);
      if (finalFiles.length !== knownFiles.length
        || finalFiles.some((file, index) => file !== knownFiles[index])) {
        throw new Error('Database migrations are incomplete after restore');
      }
    });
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

  private async downloadObject(
    targetType: BackupTargetType,
    target: StoredBackupTargetConfig,
    objectKey: string
  ): Promise<Buffer> {
    const url = this.buildRemoteUrl(targetType, target, objectKey);
    const headers = this.buildStorageHeaders({
      targetType,
      target,
      method: 'GET',
      url,
      body: Buffer.alloc(0),
    });

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.storageTimeoutMs);
    try {
      const res = await fetch(url.toString(), {
        method: 'GET',
        headers,
        signal: ac.signal,
      });
      if (!res.ok) {
        throw new Error(`远端备份文件下载失败（HTTP ${res.status}）`);
      }
      return Buffer.from(await res.arrayBuffer());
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
    if (this.closed || this.busy) return false;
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
