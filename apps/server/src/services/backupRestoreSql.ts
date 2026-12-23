/**
 * 原生备份恢复的增量 SQL 词法与分段回放（apps/server，S12/R2-11）。
 * 职责：按字节识别顶层语句、字符串/标识符/注释/dollar quote 与 COPY 数据结束行，
 * 把超 1 MiB 普通语句写入私有加密暂存并在同一专用连接上分块回放，严格校验归档语法。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  RestoreStageError,
  type PostgresCopyIngestHandle,
  type RestoreFaultHooks,
  type StagedStatementReader,
} from '../db/backupRestoreConnection.js';

/** 普通语句超过该阈值后转入私有加密暂存，不再留在内存。 */
export const RESTORE_STAGE_THRESHOLD_BYTES = 1024 * 1024;
/** PostgreSQL 16 单条 simple-query 协议消息的安全容量上限（近似 1 GiB）。 */
export const RESTORE_MAX_STAGED_STATEMENT_BYTES = 1024 * 1024 * 1024 - 1024;
/** 暂存文件每个加密帧的明文上限，同时也是分块读取/网络发送的单元。 */
const STAGED_FRAME_PLAINTEXT_BYTES = 64 * 1024;
const STAGED_HEADER_BYTES = 16;
const STAGED_MAGIC = Buffer.from('NBOTSTG1', 'ascii');
const STAGED_MAX_FRAME_BYTES = 1024 * 1024;

/** 逻辑备份当前归档版本：2 起时间列使用 UTC、带 Z、固定 6 位微秒的 ISO-8601 文本。 */
export const LOGICAL_ARCHIVE_VERSION = 2;
/** 旧逻辑备份没有 archiveVersion 字段，按版本 1 兼容读取。 */
export const LEGACY_LOGICAL_ARCHIVE_VERSION = 1;
/** 旧逻辑归档缺时间字段或时间文本有歧义时统一的固定校验提示。 */
export const LOGICAL_BACKUP_INVALID_MESSAGE = '备份内容格式损坏，已拒绝恢复，当前数据完好未动';
/** 固定校验失败的技术标识，不带出原始时间值，避免日志泄露业务数据。 */
export const LOGICAL_TEMPORAL_VALIDATION_MESSAGE = 'Logical backup temporal data is missing or ambiguous';

function quoteSqlIdentifier(columnName: string): string {
  return `"${columnName.replaceAll('"', '""')}"`;
}

/**
 * 把 timestamptz 列导出为带时区且保留微秒的无歧义 UTC 文本。
 * 使用 AT TIME ZONE 'UTC' + to_char，完全不受源库 DateStyle 与 TimeZone 影响。
 */
export function timestamptzText(columnName: string): string {
  return `to_char(${quoteSqlIdentifier(columnName)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

/** 按列数据类型生成逻辑导出的时间投影表达式；非时间列返回 null 走原始列。 */
export function logicalTemporalExportExpression(columnName: string, dataType: string): string | null {
  const quoted = quoteSqlIdentifier(columnName);
  switch (dataType) {
    case 'timestamp with time zone':
      return timestamptzText(columnName);
    case 'timestamp without time zone':
      return `to_char(${quoted}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`;
    case 'date':
      return `to_char(${quoted}, 'YYYY-MM-DD')`;
    case 'time without time zone':
      return `to_char(${quoted}, 'HH24:MI:SS.US')`;
    case 'time with time zone':
      return `to_char(${quoted}, 'HH24:MI:SS.USOF')`;
    default:
      return null;
  }
}

const CANONICAL_TIMESTAMPTZ_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;
const LEGACY_TIMESTAMPTZ_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/;
const CANONICAL_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})$/;
const LEGACY_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_NO_TZ_PATTERN = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{6}))?$/;
const TIME_WITH_TZ_PATTERN =
  /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/;

function validDateParts(year: string, month: string, day: string): boolean {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!Number.isInteger(y) || m < 1 || m > 12 || d < 1) return false;
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!;
  return d <= daysInMonth;
}

function validClockParts(hour: string, minute: string, second: string): boolean {
  const h = Number(hour);
  const min = Number(minute);
  const sec = Number(second);
  return h <= 23 && min <= 59 && sec <= 59;
}

function validOffset(offset: string | undefined): boolean {
  if (!offset) return true;
  if (offset === 'Z') return true;
  const match = /^([+-])(\d{2})(?::?(\d{2}))?$/.exec(offset);
  if (!match) return false;
  const hours = Number(match[2]);
  const minutes = match[3] === undefined ? 0 : Number(match[3]);
  return hours <= 15 && minutes <= 59;
}

/**
 * 校验逻辑归档时间文本：当前版本 2 只接受固定规范文本；
 * 旧版版本 1 仅接受 YYYY-MM-DD 顺序且带明确时区的无歧义文本，其余固定判为无效。
 */
export function isUnambiguousLogicalTemporalText(
  dataType: string,
  value: unknown,
  archiveVersion: number
): boolean {
  if (typeof value !== 'string') return false;
  const strict = archiveVersion >= LOGICAL_ARCHIVE_VERSION;
  if (dataType === 'timestamp with time zone') {
    const match = (strict ? CANONICAL_TIMESTAMPTZ_PATTERN : LEGACY_TIMESTAMPTZ_PATTERN).exec(value);
    if (!match) return false;
    return validDateParts(match[1]!, match[2]!, match[3]!) &&
      validClockParts(match[4]!, match[5]!, match[6]!) &&
      (strict || validOffset(match[8]));
  }
  if (dataType === 'timestamp without time zone') {
    const match = (strict ? CANONICAL_TIMESTAMP_PATTERN : LEGACY_TIMESTAMP_PATTERN).exec(value);
    if (!match) return false;
    return validDateParts(match[1]!, match[2]!, match[3]!) &&
      validClockParts(match[4]!, match[5]!, match[6]!);
  }
  if (dataType === 'date') {
    const match = DATE_PATTERN.exec(value);
    return Boolean(match) && validDateParts(match![1]!, match![2]!, match![3]!);
  }
  if (dataType === 'time without time zone') {
    const match = TIME_NO_TZ_PATTERN.exec(value);
    return Boolean(match) && validClockParts(match![1]!, match![2]!, match![3]!);
  }
  if (dataType === 'time with time zone') {
    const match = TIME_WITH_TZ_PATTERN.exec(value);
    return Boolean(match) && validClockParts(match![1]!, match![2]!, match![3]!) &&
      validOffset(match![5]);
  }
  return true;
}

/** 归档内这些表的 TABLE DATA 一律跳过（保留表定义），不回放派生或临时草稿数据。 */
export const RESTORE_DATA_EXCLUDED_TABLES = new Set([
  'chat_pdf_drafts',
  'code_attention_recent_groups',
  'code_attention_group_cache_meta',
]);

/** 这些保留表/配置不得由归档替换或删除。 */
export const RESTORE_RETAINED_TABLES = new Set(['backup_configs', 'backup_runs']);

/** 恢复执行期的受控计数与流量证据（不包含 SQL、COPY 内容或凭据）。 */
export interface RestoreExecutionMetrics {
  archiveBytes: number;
  archiveFormat: 'pg_custom' | 'nbot_logical_v1' | null;
  archiveOutputBytes: number;
  sqlStatementCount: number;
  sqlStatementBytes: number;
  skippedSqlStatementCount: number;
  stagedStatementCount: number;
  stagedStatementBytes: number;
  maxStagedStatementBytes: number;
  stagedChunkCount: number;
  stagedSendChunkCount: number;
  stagedSendBackpressureWaits: number;
  copyBlockCount: number;
  skippedCopyBlockCount: number;
  copyDataBytes: number;
  skippedCopyDataBytes: number;
  copyBackpressureWaits: number;
  maxCopyBufferedBytes: number;
  pgRestoreStderrBytes: number;
}

export function createEmptyRestoreMetrics(): RestoreExecutionMetrics {
  return {
    archiveBytes: 0,
    archiveFormat: null,
    archiveOutputBytes: 0,
    sqlStatementCount: 0,
    sqlStatementBytes: 0,
    skippedSqlStatementCount: 0,
    stagedStatementCount: 0,
    stagedStatementBytes: 0,
    maxStagedStatementBytes: 0,
    stagedChunkCount: 0,
    stagedSendChunkCount: 0,
    stagedSendBackpressureWaits: 0,
    copyBlockCount: 0,
    skippedCopyBlockCount: 0,
    copyDataBytes: 0,
    skippedCopyDataBytes: 0,
    copyBackpressureWaits: 0,
    maxCopyBufferedBytes: 0,
    pgRestoreStderrBytes: 0,
  };
}

/**
 * 私有加密暂存文件：帧格式为 4 字节明文长度 + 12 字节随机 IV + 密文 + 16 字节 GCM 标签。
 * 供超 1 MiB 普通语句、已解码原生归档和逻辑 JSON 复用，磁盘上始终只有进程内密钥加密的帧。
 */
export class StagedStatementFile {
  readonly path: string;
  private fd: number | null = null;
  private chunkIndex = 0;
  private bytesWritten = 0;

  constructor(
    filePath: string,
    private readonly key: Buffer,
    private readonly options: { maxBytes: number; stage: string } = {
      maxBytes: RESTORE_MAX_STAGED_STATEMENT_BYTES,
      stage: 'replay',
    }
  ) {
    this.path = filePath;
  }

  static create(
    filePath: string,
    key: Buffer,
    options?: { maxBytes?: number; stage?: string }
  ): StagedStatementFile {
    const file = new StagedStatementFile(filePath, key, {
      maxBytes: options?.maxBytes ?? RESTORE_MAX_STAGED_STATEMENT_BYTES,
      stage: options?.stage ?? 'replay',
    });
    try {
      file.fd = fs.openSync(filePath, 'wx+', 0o600);
      // 头部先占位并推进写偏移，结束时再在偏移 0 回填总明文长度。
      fs.writeSync(file.fd, Buffer.alloc(STAGED_HEADER_BYTES));
    } catch {
      file.deleteSync();
      throw new RestoreStageError(file.options.stage, 'RESTORE_STAGING_FAILED');
    }
    return file;
  }

  append(plaintext: Buffer): void {
    if (!this.fd || this.fd < 0) throw new RestoreStageError(this.options.stage, 'RESTORE_STAGING_FAILED');
    if (plaintext.length === 0) return;
    let offset = 0;
    while (offset < plaintext.length) {
      const end = Math.min(plaintext.length, offset + STAGED_FRAME_PLAINTEXT_BYTES);
      const piece = plaintext.subarray(offset, end);
      if (this.bytesWritten + piece.length > this.options.maxBytes) {
        throw new RestoreStageError(this.options.stage, 'RESTORE_STAGING_LIMIT');
      }
      try {
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', this.key, iv);
        cipher.setAAD(Buffer.from(`NBOTSTG1:${this.chunkIndex}`, 'utf8'));
        const ciphertext = Buffer.concat([cipher.update(piece), cipher.final()]);
        const tag = cipher.getAuthTag();
        const lengthHeader = Buffer.alloc(4);
        lengthHeader.writeUInt32BE(piece.length, 0);
        fs.writeSync(this.fd, lengthHeader);
        fs.writeSync(this.fd, iv);
        fs.writeSync(this.fd, ciphertext);
        fs.writeSync(this.fd, tag);
      } catch (error) {
        if (error instanceof RestoreStageError) throw error;
        throw new RestoreStageError(this.options.stage, 'RESTORE_STAGING_FAILED');
      }
      this.chunkIndex += 1;
      this.bytesWritten += piece.length;
      offset = end;
    }
  }

  finalize(): void {
    if (!this.fd || this.fd < 0) return;
    try {
      const header = Buffer.alloc(STAGED_HEADER_BYTES);
      STAGED_MAGIC.copy(header, 0);
      header.writeBigUInt64BE(BigInt(this.bytesWritten), 8);
      fs.writeSync(this.fd, header, 0, STAGED_HEADER_BYTES, 0);
      fs.closeSync(this.fd);
    } catch {
      this.deleteSync();
      throw new RestoreStageError(this.options.stage, 'RESTORE_STAGING_FAILED');
    } finally {
      this.fd = null;
    }
  }

  deleteSync(): void {
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        // 忽略关闭异常
      }
      this.fd = null;
    }
    try {
      fs.rmSync(this.path, { force: true });
    } catch {
      // 清理失败由暂存目录统一清理兜底
    }
  }

  async openReader(metrics?: RestoreExecutionMetrics): Promise<StagedStatementReader> {
    const stage = this.options.stage;
    const maxBytes = this.options.maxBytes;
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(this.path, 'r');
    } catch {
      // 暂存文件打不开属于本地暂存故障，必须走可重试 500，不能当成备份损坏 422。
      throw new RestoreStageError(stage, 'RESTORE_STAGING_FAILED');
    }
    const header = Buffer.alloc(STAGED_HEADER_BYTES);
    try {
      await readExact(handle, header, 0, STAGED_HEADER_BYTES, 0);
    } catch (error) {
      await handle.close().catch(() => undefined);
      if (error instanceof RestoreStageError) throw error;
      throw new RestoreStageError(stage, 'RESTORE_STAGING_CORRUPT');
    }
    if (!header.subarray(0, 8).equals(STAGED_MAGIC)) {
      await handle.close().catch(() => undefined);
      throw new RestoreStageError(stage, 'RESTORE_STAGING_CORRUPT');
    }
    const totalBig = header.readBigUInt64BE(8);
    if (totalBig > BigInt(maxBytes)) {
      await handle.close().catch(() => undefined);
      throw new RestoreStageError(stage, 'RESTORE_STAGING_CORRUPT');
    }
    const totalBytes = Number(totalBig);
    const key = this.key;
    return {
      totalBytes,
      async streamPlaintext(onChunk: (chunk: Buffer) => Promise<void>): Promise<void> {
        let position = STAGED_HEADER_BYTES;
        let seenPlain = 0;
        let chunkIndex = 0;
        try {
          while (seenPlain < totalBytes) {
            const frameHeader = Buffer.alloc(4);
            await readExact(handle, frameHeader, 0, 4, position);
            position += 4;
            const plainLen = frameHeader.readUInt32BE(0);
            if (plainLen <= 0 || plainLen > STAGED_MAX_FRAME_BYTES) {
              throw new RestoreStageError(stage, 'RESTORE_STAGING_CORRUPT');
            }
            const payload = Buffer.alloc(plainLen + 12 + 16);
            await readExact(handle, payload, 0, payload.length, position);
            position += payload.length;
            const iv = payload.subarray(0, 12);
            const ciphertext = payload.subarray(12, 12 + plainLen);
            const tag = payload.subarray(12 + plainLen, 12 + plainLen + 16);
            let plain: Buffer;
            try {
              const decipher = createDecipheriv('aes-256-gcm', key, iv);
              decipher.setAAD(Buffer.from(`NBOTSTG1:${chunkIndex}`, 'utf8'));
              decipher.setAuthTag(tag);
              plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
            } catch {
              throw new RestoreStageError(stage, 'RESTORE_STAGING_CORRUPT');
            }
            if (plain.length !== plainLen) {
              throw new RestoreStageError(stage, 'RESTORE_STAGING_CORRUPT');
            }
            seenPlain += plainLen;
            chunkIndex += 1;
            if (metrics) metrics.stagedChunkCount += 1;
            await onChunk(plain);
          }
          if (seenPlain !== totalBytes) {
            throw new RestoreStageError(stage, 'RESTORE_STAGING_CORRUPT');
          }
        } catch (error) {
          if (error instanceof RestoreStageError) throw error;
          throw new RestoreStageError(stage, 'RESTORE_STAGING_CORRUPT');
        }
      },
      async close(): Promise<void> {
        await handle.close().catch(() => undefined);
      },
    };
  }
}

async function readExact(
  handle: fsp.FileHandle,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number
): Promise<void> {
  let readTotal = 0;
  while (readTotal < length) {
    const result = await handle.read(buffer, offset + readTotal, length - readTotal, position + readTotal);
    if (result.bytesRead <= 0) throw new Error('unexpected EOF');
    readTotal += result.bytesRead;
  }
}

/** 单条语句字节累加器：内存 ≤1 MiB，超过即溢出到私有加密暂存文件。 */
class StatementAccumulator {
  private readonly frame = Buffer.allocUnsafe(64 * 1024);
  private framePos = 0;
  private readonly chunks: Buffer[] = [];
  private memoryBytes = 0;
  private readonly headBytes: number[] = [];
  private staging: StagedStatementFile | null = null;
  private totalBytes = 0;
  private fileCounter = 0;

  constructor(
    private readonly stagingDir: string,
    private readonly stagingKey: Buffer
  ) {}

  appendByte(byte: number): void {
    this.frame[this.framePos] = byte;
    this.framePos += 1;
    this.totalBytes += 1;
    if (this.headBytes.length < 4096) this.headBytes.push(byte);
    if (this.framePos === this.frame.length) this.flushFrame();
    if (!this.staging && this.memoryBytes + this.framePos > RESTORE_STAGE_THRESHOLD_BYTES) {
      this.flushFrame();
      this.spillToStaging();
    }
  }

  private flushFrame(): void {
    if (this.framePos === 0) return;
    const slice = this.frame.subarray(0, this.framePos);
    if (this.staging) {
      this.staging.append(slice);
      this.memoryBytes = 0;
    } else {
      const copy = Buffer.from(slice);
      this.chunks.push(copy);
      this.memoryBytes += copy.length;
    }
    this.framePos = 0;
  }

  private spillToStaging(): void {
    if (this.staging) return;
    this.fileCounter += 1;
    const filePath = path.join(
      this.stagingDir,
      `stmt-${process.pid}-${Date.now().toString(36)}-${this.fileCounter}-${randomBytes(4).toString('hex')}.stg`
    );
    const staged = StagedStatementFile.create(filePath, this.stagingKey);
    try {
      for (const chunk of this.chunks) staged.append(chunk);
    } catch (error) {
      staged.deleteSync();
      throw error;
    }
    this.chunks.length = 0;
    this.memoryBytes = 0;
    this.staging = staged;
  }

  get hasBytes(): boolean {
    return this.totalBytes > 0;
  }

  take(): { kind: 'empty' } | { kind: 'memory'; text: string; byteLength: number } | {
    kind: 'staged';
    file: StagedStatementFile;
    head: string;
    byteLength: number;
  } {
    const total = this.totalBytes;
    if (total === 0) return { kind: 'empty' };
    const head = Buffer.from(this.headBytes).toString('utf8');
    if (this.staging) {
      const file = this.staging;
      this.flushFrame();
      try {
        file.finalize();
      } catch (error) {
        file.deleteSync();
        this.reset();
        throw error;
      }
      this.staging = null;
      this.reset(false);
      return { kind: 'staged', file, head, byteLength: total };
    }
    this.flushFrame();
    const buffer = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, total);
    const text = buffer.toString('utf8');
    this.reset(false);
    return { kind: 'memory', text, byteLength: total };
  }

  discard(): void {
    if (this.staging) {
      this.staging.deleteSync();
      this.staging = null;
    }
    this.reset(false);
  }

  private reset(resetCounter = true): void {
    this.framePos = 0;
    this.chunks.length = 0;
    this.memoryBytes = 0;
    this.headBytes.length = 0;
    this.totalBytes = 0;
    if (!resetCounter) {
      // 文件序号在同一恢复内保持递增，避免重名。
    }
  }
}

// ---------------------------------------------------------------------------
// SQL 语句分类与安全策略
// ---------------------------------------------------------------------------

interface SqlToken {
  type: 'word' | 'ident' | 'string' | 'symbol';
  value: string;
}

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      let value = '';
      while (i < len) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (sql[i] === '\\' && sql[i + 1] !== undefined) {
          value += sql[i + 1];
          i += 2;
          continue;
        }
        value += sql[i];
        i += 1;
      }
      tokens.push({ type: 'string', value });
      continue;
    }
    if (ch === '"') {
      i += 1;
      let value = '';
      while (i < len) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        value += sql[i];
        i += 1;
      }
      tokens.push({ type: 'ident', value });
      continue;
    }
    if (ch === '$') {
      const match = /^\$([A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(sql.slice(i));
      if (match) {
        // dollar quote 内容对分类无需解析；停在字符串 token，避免把函数体当作语句。
        tokens.push({ type: 'string', value: '' });
        break;
      }
      tokens.push({ type: 'symbol', value: '$' });
      i += 1;
      continue;
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$\u0080-\uffff]/.test(sql[j]!)) j += 1;
      tokens.push({ type: 'word', value: sql.slice(i, j) });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_.]/.test(sql[j]!)) j += 1;
      tokens.push({ type: 'word', value: sql.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === ':' && sql[i + 1] === ':') {
      tokens.push({ type: 'symbol', value: '::' });
      i += 2;
      continue;
    }
    tokens.push({ type: 'symbol', value: ch });
    i += 1;
  }
  return tokens;
}

function tokenLower(token: SqlToken | undefined): string {
  return token ? token.value.toLowerCase() : '';
}

function isWord(token: SqlToken | undefined, value: string): boolean {
  return token?.type === 'word' && token.value.toLowerCase() === value;
}

function isSymbol(token: SqlToken | undefined, value: string): boolean {
  return token?.type === 'symbol' && token.value === value;
}

function restoreError(code: string): never {
  throw new RestoreStageError('replay', code);
}

function normalizeObjectName(name: string): { schema: string; name: string } {
  const parts = name.trim().split('.');
  if (parts.length > 2) restoreError('RESTORE_OBJECT_NAME_INVALID');
  const clean = (part: string): string => part.trim().replace(/^"|"$/g, '').toLowerCase();
  if (parts.length === 2) return { schema: clean(parts[0]!), name: clean(parts[1]!) };
  return { schema: 'public', name: clean(parts[0]!) };
}

/** 解析表名引用（word/ident . word/ident），返回规范化名称与消耗的 token 数。 */
function parseQualifiedName(
  tokens: SqlToken[],
  start: number
): { schema: string; name: string; next: number } | null {
  const first = tokens[start];
  if (!first || (first.type !== 'word' && first.type !== 'ident')) return null;
  if (isSymbol(tokens[start + 1], '.')) {
    const second = tokens[start + 2];
    if (!second || (second.type !== 'word' && second.type !== 'ident')) return null;
    return {
      schema: first.value.toLowerCase(),
      name: second.value.toLowerCase(),
      next: start + 3,
    };
  }
  return { schema: 'public', name: first.value.toLowerCase(), next: start + 1 };
}

function assertPublicObject(schema: string, name: string): void {
  if (schema !== 'public') restoreError('RESTORE_OBJECT_SCHEMA_UNSUPPORTED');
  if (RESTORE_RETAINED_TABLES.has(name)) restoreError('RESTORE_RETAINED_TABLE');
}

function assertOnlyPublicQualified(tokens: SqlToken[]): void {
  for (let i = 0; i < tokens.length - 2; i += 1) {
    const first = tokens[i]!;
    if ((first.type === 'word' || first.type === 'ident') && isSymbol(tokens[i + 1], '.')) {
      const next = tokens[i + 2]!;
      if (next.type === 'word' || next.type === 'ident') {
        const schema = first.value.toLowerCase();
        if (schema !== 'public') restoreError('RESTORE_OBJECT_SCHEMA_UNSUPPORTED');
      }
    }
  }
}

const ARCHIVE_TIMEOUT_GUCS = new Set([
  'statement_timeout',
  'lock_timeout',
  'idle_in_transaction_session_timeout',
  'idle_session_timeout',
  'transaction_timeout',
]);

/** S13：0058 绑定撤销触发器的规范名称、列与执行函数；只放行原定义，不接受任何变体。 */
const RESTORE_ALLOWED_TRIGGER_TABLE = 'worker_device_bindings';
const RESTORE_ALLOWED_TRIGGER_NAME = 'worker_device_bindings_node_detach';
const RESTORE_ALLOWED_TRIGGER_COLUMN = 'node_id';
const RESTORE_ALLOWED_TRIGGER_FUNCTION = 'worker_device_bindings_revoke_on_node_detach';

/** 按 PostgreSQL 标识符语义匹配规范小写名：未加引号折叠小写，加引号保持原值精确匹配。 */
function isPgIdentifier(token: SqlToken | undefined, canonical: string): boolean {
  if (!token) return false;
  if (token.type === 'word') return token.value.toLowerCase() === canonical;
  return token.type === 'ident' && token.value === canonical;
}

/** 仅匹配未加引号的 SQL 关键字；引号包裹后按标识符处理，不能冒充关键字。 */
function isPgKeyword(token: SqlToken | undefined, keyword: string): boolean {
  return token?.type === 'word' && token.value.toLowerCase() === keyword;
}

/** 白名单要求显式 public.<对象名> 限定，返回下一个待检 token 下标。 */
function consumePublicQualified(tokens: SqlToken[], start: number, name: string): number | null {
  if (!isPgIdentifier(tokens[start], 'public') || !isSymbol(tokens[start + 1], '.')) return null;
  if (!isPgIdentifier(tokens[start + 2], name)) return null;
  return start + 3;
}

/** 精确匹配 0058 的 WHEN (((old.node_id IS NOT NULL) AND (new.node_id IS NULL))) 条件。 */
function consumeAllowedTriggerWhen(tokens: SqlToken[], start: number): number | null {
  if (!isSymbol(tokens[start], '(') || !isSymbol(tokens[start + 1], '(') || !isSymbol(tokens[start + 2], '(')) {
    return null;
  }
  if (
    !isPgKeyword(tokens[start + 3], 'old')
    || !isSymbol(tokens[start + 4], '.')
    || !isPgIdentifier(tokens[start + 5], RESTORE_ALLOWED_TRIGGER_COLUMN)
    || !isPgKeyword(tokens[start + 6], 'is')
    || !isPgKeyword(tokens[start + 7], 'not')
    || !isPgKeyword(tokens[start + 8], 'null')
    || !isSymbol(tokens[start + 9], ')')
  ) {
    return null;
  }
  if (
    !isPgKeyword(tokens[start + 10], 'and')
    || !isSymbol(tokens[start + 11], '(')
    || !isPgKeyword(tokens[start + 12], 'new')
    || !isSymbol(tokens[start + 13], '.')
    || !isPgIdentifier(tokens[start + 14], RESTORE_ALLOWED_TRIGGER_COLUMN)
    || !isPgKeyword(tokens[start + 15], 'is')
    || !isPgKeyword(tokens[start + 16], 'null')
    || !isSymbol(tokens[start + 17], ')')
    || !isSymbol(tokens[start + 18], ')')
    || !isSymbol(tokens[start + 19], ')')
  ) {
    return null;
  }
  return start + 20;
}

/** 只放行 0058 规范化 CREATE TRIGGER；语句必须以单个分号精确收尾且无尾随 token。 */
function isAllowedTriggerCreate(tokens: SqlToken[]): boolean {
  if (!isPgKeyword(tokens[0], 'create') || !isPgKeyword(tokens[1], 'trigger')) return false;
  if (!isPgIdentifier(tokens[2], RESTORE_ALLOWED_TRIGGER_NAME)) return false;
  if (
    !isPgKeyword(tokens[3], 'before')
    || !isPgKeyword(tokens[4], 'update')
    || !isPgKeyword(tokens[5], 'of')
    || !isPgIdentifier(tokens[6], RESTORE_ALLOWED_TRIGGER_COLUMN)
    || !isPgKeyword(tokens[7], 'on')
  ) {
    return false;
  }
  let cursor = consumePublicQualified(tokens, 8, RESTORE_ALLOWED_TRIGGER_TABLE);
  if (cursor === null) return false;
  for (const keyword of ['for', 'each', 'row', 'when']) {
    if (!isPgKeyword(tokens[cursor], keyword)) return false;
    cursor += 1;
  }
  cursor = consumeAllowedTriggerWhen(tokens, cursor);
  if (cursor === null) return false;
  if (!isPgKeyword(tokens[cursor], 'execute') || !isPgKeyword(tokens[cursor + 1], 'function')) return false;
  cursor = consumePublicQualified(tokens, cursor + 2, RESTORE_ALLOWED_TRIGGER_FUNCTION);
  if (cursor === null) return false;
  return (
    isSymbol(tokens[cursor], '(')
    && isSymbol(tokens[cursor + 1], ')')
    && isSymbol(tokens[cursor + 2], ';')
    && cursor + 3 === tokens.length
  );
}

/** 只放行 0058 触发器清理语句 DROP TRIGGER [IF EXISTS] ... ON public.<表>;。 */
function isAllowedTriggerDrop(tokens: SqlToken[]): boolean {
  if (!isPgKeyword(tokens[0], 'drop') || !isPgKeyword(tokens[1], 'trigger')) return false;
  let cursor = 2;
  if (isPgKeyword(tokens[cursor], 'if') && isPgKeyword(tokens[cursor + 1], 'exists')) cursor += 2;
  if (!isPgIdentifier(tokens[cursor], RESTORE_ALLOWED_TRIGGER_NAME)) return false;
  if (!isPgKeyword(tokens[cursor + 1], 'on')) return false;
  const next = consumePublicQualified(tokens, cursor + 2, RESTORE_ALLOWED_TRIGGER_TABLE);
  if (next === null) return false;
  return isSymbol(tokens[next], ';') && next + 1 === tokens.length;
}

const CONTROLLED_ARCHIVE_GUCS = new Set(['row_security', 'search_path', 'standard_conforming_strings', 'client_encoding']);
const ALLOWED_ARCHIVE_GUCS = new Set([
  ...ARCHIVE_TIMEOUT_GUCS,
  ...CONTROLLED_ARCHIVE_GUCS,
  'check_function_bodies',
  'xmloption',
  'client_min_messages',
  'default_tablespace',
  'default_table_access_method',
  'escape_string_warning',
  'synchronize_seqscans',
  'quote_all_identifiers',
]);

export type RestoreStatementDecision =
  | { kind: 'skip' }
  | { kind: 'execute' }
  | { kind: 'copy'; command: string; table: string; excluded: boolean };

/** 逐条校验归档语句；只允许 pg_dump 常见 DDL/设置/COPY 与针对本次重建序列的 setval。 */
export class RestoreSqlPolicy {
  private readonly createdSequences = new Set<string>();

  classifyMemory(sqlText: string): RestoreStatementDecision {
    const tokens = tokenizeSql(sqlText);
    if (tokens.length === 0) return { kind: 'skip' };
    return this.classifyTokens(tokens, false);
  }

  classifyStagedHead(headText: string): RestoreStatementDecision {
    const tokens = tokenizeSql(headText);
    if (tokens.length === 0) return restoreError('RESTORE_UNSUPPORTED_STAGED_STATEMENT');
    return this.classifyTokens(tokens, true);
  }

  private classifyTokens(tokens: SqlToken[], stagedOnly: boolean): RestoreStatementDecision {
    const first = tokenLower(tokens[0]);
    const hasCascade = tokens.some((token) => token.type === 'word' && token.value.toLowerCase() === 'cascade');
    if (hasCascade && first === 'drop') restoreError('RESTORE_UNSUPPORTED_CASCADE');

    if (first === 'set') {
      if (stagedOnly) restoreError('RESTORE_UNSUPPORTED_STAGED_STATEMENT');
      let idx = 1;
      if (isWord(tokens[idx], 'local') || isWord(tokens[idx], 'session')) idx += 1;
      const gucToken = tokens[idx];
      if (!gucToken || gucToken.type !== 'word') restoreError('RESTORE_UNSUPPORTED_SETTING');
      const guc = gucToken.value.toLowerCase();
      if (guc === 'transaction' || guc === 'role' || guc === 'authorization' || guc === 'constraints') {
        restoreError('RESTORE_UNSUPPORTED_SETTING');
      }
      if (!ALLOWED_ARCHIVE_GUCS.has(guc)) restoreError('RESTORE_UNSUPPORTED_SETTING');
      if (!isSymbol(tokens[idx + 1], '=') && !isWord(tokens[idx + 1], 'to')) {
        restoreError('RESTORE_UNSUPPORTED_SETTING');
      }
      if (ARCHIVE_TIMEOUT_GUCS.has(guc) || CONTROLLED_ARCHIVE_GUCS.has(guc)) return { kind: 'skip' };
      assertOnlyPublicQualified(tokens);
      return { kind: 'execute' };
    }

    if (first === 'select') {
      if (stagedOnly) restoreError('RESTORE_UNSUPPORTED_STAGED_STATEMENT');
      const fnToken = tokens[3];
      if (!(isWord(tokens[1], 'pg_catalog') && isSymbol(tokens[2], '.') && fnToken?.type === 'word')) {
        restoreError('RESTORE_UNSUPPORTED_STATEMENT');
      }
      const fn = fnToken.value.toLowerCase();
      if (fn === 'set_config') {
        if (!isSymbol(tokens[4], '(') || tokens[5]?.type !== 'string') {
          restoreError('RESTORE_UNSUPPORTED_SETTING');
        }
        const guc = tokens[5]!.value.toLowerCase();
        if (ARCHIVE_TIMEOUT_GUCS.has(guc) || CONTROLLED_ARCHIVE_GUCS.has(guc)) return { kind: 'skip' };
        restoreError('RESTORE_UNSUPPORTED_SETTING');
      }
      if (fn === 'setval') {
        if (!isSymbol(tokens[4], '(') || tokens[5]?.type !== 'string') {
          restoreError('RESTORE_SEQUENCE_INVALID');
        }
        const target = normalizeObjectName(tokens[5]!.value);
        if (target.schema !== 'public' || !this.createdSequences.has(target.name)) {
          restoreError('RESTORE_SEQUENCE_NOT_CREATED');
        }
        return { kind: 'execute' };
      }
      restoreError('RESTORE_UNSUPPORTED_STATEMENT');
    }

    if (first === 'copy') {
      if (stagedOnly) restoreError('RESTORE_UNSUPPORTED_STAGED_STATEMENT');
      const target = parseQualifiedName(tokens, 1);
      if (!target) restoreError('RESTORE_COPY_INVALID');
      assertPublicObject(target.schema, target.name);
      let idx = target.next;
      const columns: string[] = [];
      if (isSymbol(tokens[idx], '(')) {
        idx += 1;
        let expectColumn = true;
        while (idx < tokens.length) {
          const token = tokens[idx]!;
          if (isSymbol(token, ')')) {
            idx += 1;
            break;
          }
          if (expectColumn) {
            if (token.type !== 'word' && token.type !== 'ident') restoreError('RESTORE_COPY_INVALID');
            columns.push(token.value);
            expectColumn = false;
          } else {
            if (!isSymbol(token, ',')) restoreError('RESTORE_COPY_INVALID');
            expectColumn = true;
          }
          idx += 1;
        }
        if (expectColumn) restoreError('RESTORE_COPY_INVALID');
      }
      if (!isWord(tokens[idx], 'from') || !isWord(tokens[idx + 1], 'stdin')) {
        restoreError('RESTORE_COPY_INVALID');
      }
      idx += 2;
      if (!isSymbol(tokens[idx], ';')) restoreError('RESTORE_COPY_INVALID');
      if (idx !== tokens.length - 1) restoreError('RESTORE_COPY_INVALID');
      if (tokens.some((token) => isWord(token, 'program') || isWord(token, 'to'))) {
        restoreError('RESTORE_COPY_INVALID');
      }
      const qualified = target.schema === 'public' ? `public.${target.name}` : `${target.schema}.${target.name}`;
      const columnList = columns.length > 0 ? ` (${columns.join(', ')})` : '';
      return {
        kind: 'copy',
        command: `COPY ${qualified}${columnList} FROM stdin;`,
        table: target.name,
        excluded: RESTORE_DATA_EXCLUDED_TABLES.has(target.name),
      };
    }

    if (first === 'create') {
      // S13：仅精确放行 0058 规范触发器定义，其他 CREATE 语句沿用原白名单。
      if (isWord(tokens[1], 'trigger')) {
        if (!isAllowedTriggerCreate(tokens)) restoreError('RESTORE_UNSUPPORTED_STATEMENT');
        return { kind: 'execute' };
      }
      let idx = 1;
      let kind = tokenLower(tokens[idx]);
      if (kind === 'or' && isWord(tokens[idx + 1], 'replace')) {
        idx += 2;
        kind = tokenLower(tokens[idx]);
      }
      if (kind === 'unique') {
        idx += 1;
        if (!isWord(tokens[idx], 'index')) restoreError('RESTORE_UNSUPPORTED_STATEMENT');
        if (stagedOnly) {
          assertOnlyPublicQualified(tokens);
          return { kind: 'execute' };
        }
        assertOnlyPublicQualified(tokens);
        return { kind: 'execute' };
      }
      if (kind === 'index') {
        assertOnlyPublicQualified(tokens);
        return { kind: 'execute' };
      }
      if (kind === 'extension') {
        if (stagedOnly) restoreError('RESTORE_UNSUPPORTED_STAGED_STATEMENT');
        let cursor = idx + 1;
        if (isWord(tokens[cursor], 'if') && isWord(tokens[cursor + 1], 'not') && isWord(tokens[cursor + 2], 'exists')) {
          cursor += 3;
        }
        const extension = tokens[cursor];
        if (!extension || extension.type !== 'word' || extension.value.toLowerCase() !== 'pg_trgm') {
          restoreError('RESTORE_EXTENSION_UNSUPPORTED');
        }
        return { kind: 'execute' };
      }
      if (kind === 'table') {
        let cursor = idx + 1;
        if (isWord(tokens[cursor], 'if') && isWord(tokens[cursor + 1], 'not') && isWord(tokens[cursor + 2], 'exists')) {
          cursor += 3;
        }
        const name = parseQualifiedName(tokens, cursor);
        if (!name) restoreError('RESTORE_OBJECT_NAME_INVALID');
        assertPublicObject(name.schema, name.name);
        assertOnlyPublicQualified(tokens);
        return { kind: 'execute' };
      }
      if (kind === 'sequence') {
        if (stagedOnly) restoreError('RESTORE_UNSUPPORTED_STAGED_STATEMENT');
        let cursor = idx + 1;
        if (isWord(tokens[cursor], 'if') && isWord(tokens[cursor + 1], 'not') && isWord(tokens[cursor + 2], 'exists')) {
          cursor += 3;
        }
        const name = parseQualifiedName(tokens, cursor);
        if (!name) restoreError('RESTORE_OBJECT_NAME_INVALID');
        assertPublicObject(name.schema, name.name);
        this.createdSequences.add(name.name);
        return { kind: 'execute' };
      }
      if (kind === 'function') {
        const name = parseQualifiedName(tokens, idx + 1);
        if (name) assertPublicObject(name.schema, name.name);
        assertOnlyPublicQualified(tokens);
        return { kind: 'execute' };
      }
      restoreError('RESTORE_UNSUPPORTED_OBJECT');
    }

    if (first === 'alter') {
      if (stagedOnly) restoreError('RESTORE_UNSUPPORTED_STAGED_STATEMENT');
      const targetKind = tokenLower(tokens[1]);
      let cursor = 2;
      if (targetKind === 'table') {
        while (
          (isWord(tokens[cursor], 'if') && isWord(tokens[cursor + 1], 'exists')) ||
          isWord(tokens[cursor], 'only')
        ) {
          cursor += isWord(tokens[cursor], 'only') ? 1 : 2;
        }
        const name = parseQualifiedName(tokens, cursor);
        if (!name) restoreError('RESTORE_OBJECT_NAME_INVALID');
        assertPublicObject(name.schema, name.name);
        const action = tokenLower(tokens[name.next]);
        if (!['add', 'drop', 'alter'].includes(action)) restoreError('RESTORE_UNSUPPORTED_STATEMENT');
        if (action === 'drop' && hasCascade) restoreError('RESTORE_UNSUPPORTED_CASCADE');
        for (const token of tokens) {
          if (
            token.type === 'word' &&
            ['owner', 'rename', 'disable', 'enable', 'inherit', 'schema'].includes(token.value.toLowerCase())
          ) {
            restoreError('RESTORE_UNSUPPORTED_STATEMENT');
          }
        }
        assertOnlyPublicQualified(tokens);
        return { kind: 'execute' };
      }
      if (targetKind === 'sequence') {
        if (isWord(tokens[cursor], 'if') && isWord(tokens[cursor + 1], 'exists')) cursor += 2;
        const name = parseQualifiedName(tokens, cursor);
        if (!name) restoreError('RESTORE_OBJECT_NAME_INVALID');
        assertPublicObject(name.schema, name.name);
        if (!this.createdSequences.has(name.name)) restoreError('RESTORE_SEQUENCE_NOT_CREATED');
        if (!isWord(tokens[name.next], 'owned')) restoreError('RESTORE_UNSUPPORTED_STATEMENT');
        assertOnlyPublicQualified(tokens);
        return { kind: 'execute' };
      }
      restoreError('RESTORE_UNSUPPORTED_STATEMENT');
    }

    if (first === 'drop') {
      if (stagedOnly) restoreError('RESTORE_UNSUPPORTED_STAGED_STATEMENT');
      // S13：仅精确放行 0058 规范触发器清理语句，其他 DROP 沿用原白名单。
      if (isWord(tokens[1], 'trigger')) {
        if (!isAllowedTriggerDrop(tokens)) restoreError('RESTORE_UNSUPPORTED_STATEMENT');
        return { kind: 'execute' };
      }
      const targetKind = tokenLower(tokens[1]);
      let cursor = 2;
      if (isWord(tokens[cursor], 'if') && isWord(tokens[cursor + 1], 'exists')) cursor += 2;
      if (targetKind === 'extension') {
        const extension = tokens[cursor];
        if (!extension || extension.type !== 'word' || extension.value.toLowerCase() !== 'pg_trgm') {
          restoreError('RESTORE_EXTENSION_UNSUPPORTED');
        }
        return { kind: 'execute' };
      }
      if (targetKind === 'table' || targetKind === 'index' || targetKind === 'sequence' || targetKind === 'function') {
        const name = parseQualifiedName(tokens, cursor);
        if (!name) restoreError('RESTORE_OBJECT_NAME_INVALID');
        assertPublicObject(name.schema, name.name);
        assertOnlyPublicQualified(tokens);
        return { kind: 'execute' };
      }
      restoreError('RESTORE_UNSUPPORTED_STATEMENT');
    }

    if (first === 'comment') {
      if (stagedOnly) restoreError('RESTORE_UNSUPPORTED_STAGED_STATEMENT');
      if (!isWord(tokens[1], 'on')) restoreError('RESTORE_UNSUPPORTED_STATEMENT');
      const targetKind = tokenLower(tokens[2]);
      if (!['extension', 'table', 'column', 'constraint', 'index', 'sequence', 'function'].includes(targetKind)) {
        restoreError('RESTORE_UNSUPPORTED_STATEMENT');
      }
      assertOnlyPublicQualified(tokens);
      return { kind: 'execute' };
    }

    if (
      ['begin', 'start', 'commit', 'rollback', 'end', 'abort', 'savepoint', 'release', 'prepare'].includes(first)
    ) {
      restoreError('RESTORE_ARCHIVE_SELF_COMMIT');
    }
    restoreError('RESTORE_UNSUPPORTED_STATEMENT');
  }
}

// ---------------------------------------------------------------------------
// 流式回放器
// ---------------------------------------------------------------------------

export interface RestoreSqlExecutor {
  executeStatement(sqlText: string): Promise<void>;
  executeStagedStatement(
    reader: StagedStatementReader,
    options: { deadlineAt: number; onBackpressure?: () => void; onChunkSent?: (bytes: number) => void }
  ): Promise<void>;
  startCopyStream(
    command: string,
    observer?: { onBackpressure?: () => void; onBuffered?: (bytes: number) => void }
  ): PostgresCopyIngestHandle;
}

export interface RestoreSqlReplayerOptions {
  executor: RestoreSqlExecutor;
  stagingDir: string;
  stagingKey: Buffer;
  metrics: RestoreExecutionMetrics;
  remainingPerfMs: () => number;
  refreshTxTimeouts?: (remainingMs: number) => Promise<void>;
  faults?: RestoreFaultHooks;
  onChildKillRequested?: () => void;
  onDropConnectionRequested?: () => void;
  onStatementStart?: () => void;
}

type LexerState =
  | 'normal'
  | 'dashPending'
  | 'slashPending'
  | 'lineComment'
  | 'blockComment'
  | 'singleQuote'
  | 'singleQuoteMaybeEnd'
  | 'doubleQuote'
  | 'doubleQuoteMaybeEnd'
  | 'dollarTag'
  | 'dollarQuote'
  | 'metaLine'
  | 'copyAwaitLineEnd'
  | 'copyData';

interface PendingCopy {
  command: string;
  table: string;
  excluded: boolean;
}

/** 增量 SQL 回放 Writable：接受 pg_restore stdout，顺序执行或流式 COPY，全程 64 KiB 级回压。 */
export class RestoreSqlReplayer extends Writable {
  private readonly policy = new RestoreSqlPolicy();
  private readonly accumulator: StatementAccumulator;
  private state: LexerState = 'normal';
  private atLineStart = true;
  private statementTokenSeen = false;
  private prev1 = 0;
  private prev2 = 0;
  private singleEscapeString = false;
  private singleBackslashNext = false;
  private blockPrev = 0;
  private blockDepth = 0;
  private dollarTagBytes: number[] = [];
  private dollarDelimiter: number[] = [];
  private dollarMatchPos = 0;
  private metaBytes: number[] = [];
  private restrictToken: string | null = null;
  private unrestrictToken: string | null = null;
  private everSawStatement = false;
  private copyInfo: PendingCopy | null = null;
  private copyAwaitCR = false;
  private copyHandle: PostgresCopyIngestHandle | null = null;
  private copyLineState: 0 | 1 | 2 | 3 | 4 = 0;
  private triggeredFaults = new Set<string>();
  private lastTimeoutRefreshAt = Date.now();

  constructor(private readonly options: RestoreSqlReplayerOptions) {
    super({ highWaterMark: 64 * 1024 });
    this.accumulator = new StatementAccumulator(options.stagingDir, options.stagingKey);
  }

  /** 回放超过 2 秒时按当前剩余预算刷新事务内 statement_timeout 与 lock_timeout。 */
  private async refreshTxTimeoutsIfNeeded(): Promise<void> {
    this.checkDeadline();
    if (!this.options.refreshTxTimeouts) return;
    const now = Date.now();
    if (now - this.lastTimeoutRefreshAt < 2000) return;
    this.lastTimeoutRefreshAt = now;
    await this.options.refreshTxTimeouts(Math.max(1, this.options.remainingPerfMs()));
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.processChunk(chunk).then(
      () => callback(),
      (error) => callback(error instanceof Error ? error : new Error('restore sql replay failed'))
    );
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.finish().then(
      () => callback(),
      (error) => callback(error instanceof Error ? error : new Error('restore sql replay finalize failed'))
    );
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    void this.abortActive().finally(() => callback(error));
  }

  /** 主动停止当前流式 COPY 并清理尚未提交的暂存语句文件。 */
  async abortActive(): Promise<void> {
    if (this.copyHandle) {
      try {
        this.copyHandle.abort(new Error('restore replayer aborted'));
      } catch {
        // 忽略
      }
      this.copyHandle = null;
    }
    this.accumulator.discard();
  }

  private checkDeadline(): void {
    if (this.options.remainingPerfMs() <= 0) {
      throw new RestoreStageError('deadline', 'RESTORE_WORK_DEADLINE');
    }
  }

  private maybeTriggerFault(key: string, configured: number | undefined, current: number, handler: () => void): boolean {
    if (configured === undefined || this.triggeredFaults.has(key)) return false;
    if (current < configured) return false;
    this.triggeredFaults.add(key);
    handler();
    return true;
  }

  private async processChunk(chunk: Buffer): Promise<void> {
    this.checkDeadline();
    this.options.metrics.archiveOutputBytes += chunk.length;
    const faults = this.options.faults;
    if (
      this.maybeTriggerFault(
        'killChild',
        faults?.killPgRestoreAfterArchiveBytes,
        this.options.metrics.archiveOutputBytes,
        () => this.options.onChildKillRequested?.()
      )
    ) {
      throw new RestoreStageError('replay', 'RESTORE_PG_RESTORE_FAILED');
    }

    let i = 0;
    while (i < chunk.length) {
      this.checkDeadline();
      if (this.state === 'copyData') {
        const progress = await this.consumeCopyData(chunk, i);
        i = progress.nextIndex;
        if (progress.terminated) {
          await this.finishCopyBlock();
          this.resetAfterCopy();
        }
        continue;
      }
      if (this.state === 'copyAwaitLineEnd') {
        const byte = chunk[i]!;
        if (this.copyAwaitCR) {
          if (byte !== 0x0a) restoreError('RESTORE_COPY_HEADER_INVALID');
          this.copyAwaitCR = false;
          this.state = 'copyData';
          this.copyLineState = 0;
          i += 1;
          await this.beginCopyData();
          continue;
        }
        if (byte === 0x0d) {
          this.copyAwaitCR = true;
          i += 1;
          continue;
        }
        if (byte === 0x0a) {
          this.state = 'copyData';
          this.copyLineState = 0;
          i += 1;
          await this.beginCopyData();
          continue;
        }
        restoreError('RESTORE_COPY_HEADER_INVALID');
      }

      const byte = chunk[i]!;
      const wasLineStart = this.atLineStart;
      this.atLineStart = byte === 0x0a;
      if (this.state === 'metaLine') {
        this.metaBytes.push(byte);
        if (this.metaBytes.length > 300) restoreError('RESTORE_META_COMMAND_INVALID');
        i += 1;
        if (byte === 0x0a) {
          await this.finishMetaLine();
        }
        continue;
      }

      if (this.state === 'normal') {
        if (wasLineStart && byte === 0x5c && !this.statementTokenSeen) {
          // 只允许位于顶层、语句之间的 pg_restore 控制行；清掉其前只含注释/空白的缓存。
          this.accumulator.discard();
          this.state = 'metaLine';
          this.metaBytes = [byte];
          this.atLineStart = false;
          i += 1;
          continue;
        }
        this.accumulator.appendByte(byte);
        i += 1;
        await this.consumeNormalByte(byte);
        continue;
      }

      this.accumulator.appendByte(byte);
      i += 1;
      await this.consumeNonNormalSqlByte(byte);
    }
  }

  private async consumeNormalByte(byte: number): Promise<void> {
    switch (this.state) {
      case 'normal': {
        if (byte === 0x2d) {
          this.state = 'dashPending';
          this.resetPrev();
          return;
        }
        if (byte === 0x2f) {
          this.state = 'slashPending';
          this.resetPrev();
          return;
        }
        if (byte === 0x27) {
          const escape = (this.prev1 === 0x45 || this.prev1 === 0x65) && !isIdentifierByte(this.prev2);
          this.state = 'singleQuote';
          this.singleEscapeString = escape;
          this.singleBackslashNext = false;
          this.resetPrev();
          this.statementTokenSeen = true;
          return;
        }
        if (byte === 0x22) {
          this.state = 'doubleQuote';
          this.resetPrev();
          this.statementTokenSeen = true;
          return;
        }
        if (byte === 0x24) {
          this.state = 'dollarTag';
          this.dollarTagBytes = [byte];
          this.resetPrev();
          this.statementTokenSeen = true;
          return;
        }
        if (byte === 0x3b) {
          this.resetPrev();
          await this.finalizeStatement();
          return;
        }
        if (!isWhitespaceByte(byte)) this.statementTokenSeen = true;
        if (!isWhitespaceByte(byte)) {
          this.prev2 = this.prev1;
          this.prev1 = byte;
        } else {
          this.resetPrev();
        }
        return;
      }
      default:
        return;
    }
  }

  private async consumeNonNormalSqlByte(byte: number): Promise<void> {
    switch (this.state) {
      case 'dashPending': {
        if (byte === 0x2d) {
          this.state = 'lineComment';
          this.resetPrev();
          return;
        }
        this.statementTokenSeen = true;
        this.state = 'normal';
        // 当前字节重新按普通状态处理（未找到 -- 注释，前一 '-' 是普通 SQL 内容）。
        await this.consumeNormalByte(byte);
        return;
      }
      case 'slashPending': {
        if (byte === 0x2a) {
          this.state = 'blockComment';
          this.blockDepth = 1;
          this.blockPrev = 0;
          this.resetPrev();
          return;
        }
        this.statementTokenSeen = true;
        this.state = 'normal';
        await this.consumeNormalByte(byte);
        return;
      }
      case 'dollarTag': {
        const firstTagChar = this.dollarTagBytes.length === 1;
        const validStart =
          (byte >= 0x41 && byte <= 0x5a) ||
          (byte >= 0x61 && byte <= 0x7a) ||
          byte === 0x5f ||
          byte >= 0x80;
        const validPart = validStart || (byte >= 0x30 && byte <= 0x39);
        if (byte === 0x24) {
          this.dollarDelimiter = this.dollarTagBytes.length === 1
            ? [0x24, 0x24]
            : [...this.dollarTagBytes, 0x24];
          this.state = 'dollarQuote';
          this.dollarMatchPos = 0;
          this.resetPrev();
          return;
        }
        if ((firstTagChar && validStart) || (!firstTagChar && validPart)) {
          if (this.dollarTagBytes.length >= 64) {
            this.state = 'normal';
            await this.consumeNormalByte(byte);
            return;
          }
          this.dollarTagBytes.push(byte);
          return;
        }
        this.state = 'normal';
        await this.consumeNormalByte(byte);
        return;
      }
      case 'lineComment': {
        if (byte === 0x0a) this.state = 'normal';
        return;
      }
      case 'blockComment': {
        if (this.blockPrev === 0x2f && byte === 0x2a) {
          this.blockDepth += 1;
        } else if (this.blockPrev === 0x2a && byte === 0x2f) {
          this.blockDepth -= 1;
          if (this.blockDepth === 0) {
            this.state = 'normal';
            this.blockPrev = 0;
            return;
          }
        }
        this.blockPrev = byte;
        return;
      }
      case 'singleQuote': {
        if (this.singleBackslashNext) {
          this.singleBackslashNext = false;
          return;
        }
        if (this.singleEscapeString && byte === 0x5c) {
          this.singleBackslashNext = true;
          return;
        }
        if (byte === 0x27) this.state = 'singleQuoteMaybeEnd';
        return;
      }
      case 'singleQuoteMaybeEnd': {
        if (byte === 0x27) {
          this.state = 'singleQuote';
          return;
        }
        this.state = 'normal';
        this.resetPrev();
        await this.consumeNormalByte(byte);
        return;
      }
      case 'doubleQuote': {
        if (byte === 0x22) this.state = 'doubleQuoteMaybeEnd';
        return;
      }
      case 'doubleQuoteMaybeEnd': {
        if (byte === 0x22) {
          this.state = 'doubleQuote';
          return;
        }
        this.state = 'normal';
        this.resetPrev();
        await this.consumeNormalByte(byte);
        return;
      }
      case 'dollarQuote': {
        const delimiter = this.dollarDelimiter;
        if (this.dollarMatchPos > 0) {
          if (byte === delimiter[this.dollarMatchPos]) {
            this.dollarMatchPos += 1;
            if (this.dollarMatchPos === delimiter.length) {
              this.state = 'normal';
              this.dollarMatchPos = 0;
              this.resetPrev();
            }
            return;
          }
          this.dollarMatchPos = byte === 0x24 ? 1 : 0;
          return;
        }
        if (byte === 0x24) this.dollarMatchPos = 1;
        return;
      }
      default:
        return;
    }
  }

  private resetPrev(): void {
    this.prev1 = 0;
    this.prev2 = 0;
  }

  private async finishMetaLine(): Promise<void> {
    let end = this.metaBytes.length;
    if (end > 0 && this.metaBytes[end - 1] === 0x0a) end -= 1;
    if (end > 0 && this.metaBytes[end - 1] === 0x0d) end -= 1;
    const line = Buffer.from(this.metaBytes.slice(0, end)).toString('utf8');
    this.metaBytes = [];
    this.state = 'normal';
    this.atLineStart = true;
    this.statementTokenSeen = false;
    const restrict = /^\\restrict ([A-Za-z0-9+/=_-]{1,128})$/.exec(line);
    if (restrict) {
      if (this.restrictToken !== null || this.unrestrictToken !== null || this.everSawStatement) {
        restoreError('RESTORE_META_COMMAND_INVALID');
      }
      this.restrictToken = restrict[1]!;
      return;
    }
    const unrestrict = /^\\unrestrict ([A-Za-z0-9+/=_-]{1,128})$/.exec(line);
    if (unrestrict) {
      if (this.restrictToken === null || this.unrestrictToken !== null || unrestrict[1] !== this.restrictToken) {
        restoreError('RESTORE_META_COMMAND_UNPAIRED');
      }
      this.unrestrictToken = unrestrict[1]!;
      return;
    }
    restoreError('RESTORE_UNSUPPORTED_META_COMMAND');
  }

  private async finalizeStatement(): Promise<void> {
    const statement = this.accumulator.take();
    this.statementTokenSeen = false;
    this.resetPrev();
    if (statement.kind === 'empty') return;
    if (this.unrestrictToken !== null) restoreError('RESTORE_STATEMENT_AFTER_UNRESTRICT');
    if (this.restrictToken === null) restoreError('RESTORE_META_COMMAND_UNPAIRED');
    this.everSawStatement = true;
    this.options.onStatementStart?.();

    if (statement.kind === 'memory') {
      const decision = this.policy.classifyMemory(statement.text);
      this.options.metrics.sqlStatementBytes += statement.byteLength;
      if (decision.kind === 'skip') {
        this.options.metrics.skippedSqlStatementCount += 1;
        return;
      }
      this.options.metrics.sqlStatementCount += 1;
      if (decision.kind === 'copy') {
        this.copyInfo = { command: decision.command, table: decision.table, excluded: decision.excluded };
        this.state = 'copyAwaitLineEnd';
        this.copyAwaitCR = false;
        return;
      }
      await this.refreshTxTimeoutsIfNeeded();
      await this.options.executor.executeStatement(statement.text);
      return;
    }

    // 超过 1 MiB 的合法普通语句：词法识别结束后由加密暂存文件分块回放到同一连接。
    const decision = this.policy.classifyStagedHead(statement.head);
    this.options.metrics.sqlStatementBytes += statement.byteLength;
    if (decision.kind !== 'execute') {
      statement.file.deleteSync();
      restoreError('RESTORE_UNSUPPORTED_STAGED_STATEMENT');
    }
    if (this.restrictToken === null) {
      statement.file.deleteSync();
      restoreError('RESTORE_META_COMMAND_UNPAIRED');
    }
    this.options.metrics.sqlStatementCount += 1;
    this.options.metrics.stagedStatementCount += 1;
    this.options.metrics.stagedStatementBytes += statement.byteLength;
    this.options.metrics.maxStagedStatementBytes = Math.max(
      this.options.metrics.maxStagedStatementBytes,
      statement.byteLength
    );
    try {
      await this.refreshTxTimeoutsIfNeeded();
      const reader = await statement.file.openReader(this.options.metrics);
      const deadlineAt = Date.now() + Math.max(1, this.options.remainingPerfMs());
      await this.options.executor.executeStagedStatement(reader, {
        deadlineAt,
        onBackpressure: () => {
          this.options.metrics.stagedSendBackpressureWaits += 1;
        },
        onChunkSent: (bytes) => {
          if (bytes > 0) this.options.metrics.stagedSendChunkCount += 1;
        },
      });
    } finally {
      statement.file.deleteSync();
    }
  }

  private async beginCopyData(): Promise<void> {
    if (!this.copyInfo) restoreError('RESTORE_COPY_INVALID');
    await this.refreshTxTimeoutsIfNeeded();
    if (!this.copyInfo.excluded) {
      this.copyHandle = this.options.executor.startCopyStream(this.copyInfo.command, {
        onBackpressure: () => {
          this.options.metrics.copyBackpressureWaits += 1;
        },
        onBuffered: (bytes) => {
          this.options.metrics.maxCopyBufferedBytes = Math.max(
            this.options.metrics.maxCopyBufferedBytes,
            bytes
          );
        },
      });
    } else {
      this.copyHandle = null;
    }
  }

  private async emitCopyData(slice: Buffer): Promise<void> {
    if (slice.length === 0) return;
    this.checkDeadline();
    if (!this.copyInfo) restoreError('RESTORE_COPY_INVALID');
    if (this.copyInfo.excluded || !this.copyHandle) {
      this.options.metrics.skippedCopyDataBytes += slice.length;
      return;
    }
    this.options.metrics.copyDataBytes += slice.length;
    await this.copyHandle.write(slice);
    this.options.metrics.maxCopyBufferedBytes = Math.max(
      this.options.metrics.maxCopyBufferedBytes,
      this.copyHandle.bufferedBytes()
    );
    const currentBytes = this.options.metrics.copyDataBytes;
    if (
      this.maybeTriggerFault(
        'destroyCopy',
        this.options.faults?.destroyCopyStreamAfterDataBytes,
        currentBytes,
        () => {
          this.copyHandle?.abort(new Error('injected copy stream failure'));
        }
      )
    ) {
      throw new RestoreStageError('replay', 'RESTORE_COPY_FAILED');
    }
    if (
      this.maybeTriggerFault(
        'cancelCopy',
        this.options.faults?.cancelRestoreAfterCopyBytes,
        currentBytes,
        () => undefined
      )
    ) {
      throw new RestoreStageError('replay', 'RESTORE_CANCELLED');
    }
    if (
      this.maybeTriggerFault(
        'dropConnection',
        this.options.faults?.dropRestoreConnectionAfterCopyBytes,
        currentBytes,
        () => this.options.onDropConnectionRequested?.()
      )
    ) {
      throw new RestoreStageError('replay', 'RESTORE_CONNECTION_LOST');
    }
  }

  private async consumeCopyData(chunk: Buffer, start: number): Promise<{ nextIndex: number; terminated: boolean }> {
    let i = start;
    while (i < chunk.length) {
      if (this.copyLineState === 0) {
        if (chunk[i] === 0x5c) {
          this.copyLineState = 1;
          i += 1;
          continue;
        }
        this.copyLineState = 4;
        continue;
      }
      if (this.copyLineState === 4) {
        const newline = chunk.indexOf(0x0a, i);
        if (newline === -1) {
          await this.emitCopyData(chunk.subarray(i));
          i = chunk.length;
        } else {
          await this.emitCopyData(chunk.subarray(i, newline + 1));
          i = newline + 1;
          this.copyLineState = 0;
        }
        continue;
      }
      if (this.copyLineState === 1) {
        if (chunk[i] === 0x2e) {
          this.copyLineState = 2;
          i += 1;
          continue;
        }
        await this.emitCopyData(Buffer.from([0x5c]));
        this.copyLineState = 4;
        continue;
      }
      if (this.copyLineState === 2) {
        if (chunk[i] === 0x0a) {
          i += 1;
          return { nextIndex: i, terminated: true };
        }
        if (chunk[i] === 0x0d) {
          this.copyLineState = 3;
          i += 1;
          continue;
        }
        await this.emitCopyData(Buffer.from([0x5c, 0x2e]));
        this.copyLineState = 4;
        continue;
      }
      if (this.copyLineState === 3) {
        if (chunk[i] === 0x0a) {
          i += 1;
          return { nextIndex: i, terminated: true };
        }
        await this.emitCopyData(Buffer.from([0x5c, 0x2e, 0x0d]));
        this.copyLineState = 4;
        continue;
      }
    }
    return { nextIndex: i, terminated: false };
  }

  private async finishCopyBlock(): Promise<void> {
    const excluded = this.copyInfo?.excluded ?? false;
    const handle = this.copyHandle;
    this.copyHandle = null;
    if (excluded || !handle) {
      this.options.metrics.skippedCopyBlockCount += 1;
      return;
    }
    try {
      await handle.end();
    } catch (error) {
      if (error instanceof RestoreStageError) throw error;
      throw new RestoreStageError('replay', 'RESTORE_COPY_FAILED');
    }
    this.options.metrics.copyBlockCount += 1;
  }

  private resetAfterCopy(): void {
    this.copyInfo = null;
    this.copyAwaitCR = false;
    this.copyLineState = 0;
    this.state = 'normal';
    this.atLineStart = true;
    this.statementTokenSeen = false;
    this.resetPrev();
  }

  private async finish(): Promise<void> {
    if (this.state === 'copyData') {
      if (this.copyLineState === 2) {
        // 精确结尾行 `\.` 出现在流末尾且没有后续换行时，同样视为 COPY 正常结束。
        await this.finishCopyBlock();
        this.resetAfterCopy();
      } else {
        restoreError('RESTORE_COPY_UNTERMINATED');
      }
    }
    if (this.state === 'copyAwaitLineEnd') restoreError('RESTORE_COPY_HEADER_INVALID');
    if (this.state === 'metaLine') restoreError('RESTORE_META_COMMAND_INVALID');
    if (this.state === 'lineComment') {
      this.state = 'normal';
    } else if (this.state === 'dashPending' || this.state === 'slashPending') {
      this.state = 'normal';
      this.statementTokenSeen = true;
    } else if (this.state !== 'normal') {
      restoreError('RESTORE_SQL_UNTERMINATED_STATEMENT');
    }
    if (this.accumulator.hasBytes) {
      if (this.statementTokenSeen) restoreError('RESTORE_SQL_UNTERMINATED_STATEMENT');
      this.accumulator.discard();
    }
    if (this.restrictToken === null || this.unrestrictToken !== this.restrictToken) {
      restoreError('RESTORE_META_COMMAND_UNPAIRED');
    }
  }
}

function isWhitespaceByte(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === 0x0c || byte === 0x0b;
}

function isIdentifierByte(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    (byte >= 0x30 && byte <= 0x39) ||
    byte === 0x5f ||
    byte >= 0x80
  );
}
