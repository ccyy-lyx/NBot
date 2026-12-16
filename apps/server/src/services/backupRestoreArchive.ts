/**
 * 原生大归档的流式认证解包、目录/迁移预检与 pg_restore 回放（apps/server，S12/R2-11）。
 * 所有外部归档解析均有界：下载密文、认证流、解包、私有暂存与回放缓冲互不整包驻留内存；
 * 任何格式/目录/语法/版本不符均在进入恢复事务前或回滚点被拒绝。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip } from 'node:zlib';
import { randomBytes, randomUUID } from 'node:crypto';
import { createAesGcmStreamDecipher } from '../lib/crypto.js';
import {
  RestoreStageError,
  type PostgresRestoreSession,
  type RestoreFaultHooks,
} from '../db/backupRestoreConnection.js';
import {
  RestoreSqlReplayer,
  type RestoreExecutionMetrics,
  type RestoreSqlExecutor,
} from './backupRestoreSql.js';

/** 原生归档解码后的二进制字节上限（导出端与恢复端一致）。 */
export const RESTORE_MAX_PG_ARCHIVE_BYTES = 256 * 1024 * 1024;
/** 外层加密包以及解压后的 JSON 载荷容量上界（含 Base64、JSON 与 gzip 合法上界）。 */
export const RESTORE_MAX_OUTER_BYTES = 512 * 1024 * 1024;
const BACKUP_MAGIC = Buffer.from('NBOTBK01', 'ascii');
const PG_RESTORE_LIST_MAX_BYTES = 4 * 1024 * 1024;
const PG_RESTORE_LIST_MAX_MS = 30_000;
const PG_RESTORE_STDERR_LIMIT = 2048;

const MSG_BAD_MAGIC = '备份文件格式损坏或已被篡改，已中止恢复，当前数据完好未动';
const MSG_DECRYPT = '备份解密校验失败（文件可能已被篡改或备份密钥不匹配），已拒绝恢复，当前数据完好未动';
const MSG_PAYLOAD = '无法识别的备份内容格式，已拒绝恢复，当前数据完好未动';
const MSG_ARCHIVE_INVALID = '备份归档损坏、超出预检容量或与当前版本不兼容，已拒绝恢复，当前数据完好未动';
const MSG_LOGICAL_INVALID = '备份内容格式损坏，已拒绝恢复，当前数据完好未动';

/** 恢复预检阶段可安全外显为 422 校验失败的固定类别错误。 */
export class RestoreValidationError extends Error {
  constructor(
    public readonly reason: string,
    public readonly userMessage: string
  ) {
    super(reason);
    this.name = 'RestoreValidationError';
  }
}

// ---------------------------------------------------------------------------
// 私有暂存目录与启动清理
// ---------------------------------------------------------------------------

const STAGING_ROOT = path.join(os.tmpdir(), 'nbot-restore-staging-v1');
const activeStagingDirs = new Set<string>();

/** 单次恢复的私有目录（0o700），密钥只在当前进程内存中生成，不落盘。 */
export class RestoreStagingArea {
  private cleaned = false;

  private constructor(
    public readonly dir: string,
    public readonly key: Buffer
  ) {}

  static async create(): Promise<RestoreStagingArea> {
    try {
      await fsp.mkdir(STAGING_ROOT, { recursive: true, mode: 0o700 });
      const dir = await fsp.mkdtemp(path.join(STAGING_ROOT, `r-${process.pid}-`));
      try {
        await fsp.chmod(dir, 0o700);
      } catch {
        // Windows 下无 POSIX 权限位，由私有目录与 ACL 继承兜底
      }
      activeStagingDirs.add(dir);
      return new RestoreStagingArea(dir, randomBytes(32));
    } catch {
      throw new RestoreStageError('precheck', 'RESTORE_STAGING_FAILED');
    }
  }

  path(name: string): string {
    return path.join(this.dir, name);
  }

  async remove(name: string): Promise<void> {
    await fsp.rm(this.path(name), { recursive: true, force: true });
  }

  async cleanup(): Promise<void> {
    if (this.cleaned) return;
    this.cleaned = true;
    try {
      await fsp.rm(this.dir, { recursive: true, force: true });
    } catch {
      // 清理失败不覆盖恢复结果，遗留目录由下次启动清理兜底
    } finally {
      activeStagingDirs.delete(this.dir);
    }
  }
}

/**
 * 启动时清理上次崩溃/强杀遗留的暂存目录；跳过本进程仍在使用的目录和仍存活的其它进程目录。
 */
export async function cleanupStaleRestoreStaging(): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(STAGING_ROOT, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const fullPath = path.join(STAGING_ROOT, entry.name);
    if (activeStagingDirs.has(fullPath)) continue;
    const pidMatch = /^r-(\d+)-/.exec(entry.name);
    let stale = true;
    if (pidMatch) {
      const pid = Number(pidMatch[1]);
      if (pid === process.pid) {
        stale = false;
      } else {
        try {
          process.kill(pid, 0);
          stale = false;
        } catch (error) {
          stale = (error as NodeJS.ErrnoException).code === 'ESRCH';
        }
      }
    }
    if (!stale) continue;
    try {
      await fsp.rm(fullPath, { recursive: true, force: true });
      removed += 1;
    } catch {
      // 清理失败不影响启动
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// 流式外层认证、解包与 JSON 信封解析
// ---------------------------------------------------------------------------

export interface DecodedBackupEnvelope {
  format: 'pg_custom' | 'nbot_logical_v1';
  exportedAt: string | null;
  archivePath: string | null;
  archiveBytes: number;
  tablesJsonPath: string | null;
  tablesJsonBytes: number;
}

async function writeAll(handle: fsp.FileHandle, data: Buffer): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const result = await handle.write(data, offset, data.length - offset);
    if (result.bytesWritten <= 0) throw new Error('short write');
    offset += result.bytesWritten;
  }
}

/** 有界 JSON 信封流解析器：只提取受支持字段，pgDumpBase64 增量解码到私有归档文件。 */
class EnvelopeJsonParser {
  private decoderState:
    | 'start'
    | 'key'
    | 'inKey'
    | 'colon'
    | 'value'
    | 'inSmallString'
    | 'inBase64'
    | 'inCapture'
    | 'comma'
    | 'done' = 'start';
  private currentKey = '';
  private keyChars = '';
  private smallChars = '';
  private smallRole: 'format' | 'exportedAt' | null = null;
  private escapeMode: 0 | 1 | 2 = 0;
  private unicodeHex = '';
  private seenKeys = new Set<string>();
  private formatValue: string | null = null;
  private exportedAtValue: string | null = null;
  private archiveHandle: fsp.FileHandle | null = null;
  private archivePath: string | null = null;
  private archiveBytes = 0;
  private base64Remainder = '';
  private base64PaddingPending: string | null = null;
  private base64RawChars = 0;
  private base64OutParts: Buffer[] = [];
  private tablesHandle: fsp.FileHandle | null = null;
  private tablesPath: string | null = null;
  private tablesBytes = 0;
  private captureDepth = 0;
  private captureStarted = false;
  private captureInString = false;
  private captureEscape = false;
  private captureChunk = '';
  private aborted = false;

  constructor(private readonly staging: RestoreStagingArea) {}

  async feed(text: string): Promise<void> {
    let i = 0;
    while (i < text.length) {
      if (this.escapeMode !== 0 && this.isStringState()) {
        const ch = text[i]!;
        i += 1;
        await this.consumeEscapeChar(ch);
        continue;
      }
      switch (this.decoderState) {
        case 'start': {
          skipJsonWhitespace(text, i);
          const ch = text[i];
          if (ch === undefined) {
            i = text.length;
            break;
          }
          if (ch !== '{') throw this.invalid('Envelope JSON must start with object');
          i += 1;
          this.decoderState = 'key';
          break;
        }
        case 'key': {
          i = skipJsonWhitespace(text, i);
          const ch = text[i];
          if (ch === undefined) {
            i = text.length;
            break;
          }
          if (ch === '}') {
            i += 1;
            this.decoderState = 'done';
            break;
          }
          if (ch !== '"') throw this.invalid('Envelope JSON key invalid');
          this.keyChars = '';
          this.decoderState = 'inKey';
          i += 1;
          break;
        }
        case 'inKey':
        case 'inSmallString': {
          const ch = text[i]!;
          i += 1;
          if (this.decoderState === 'inKey' && ch === '"') {
            if (this.keyChars.length === 0 || this.keyChars.length > 64) throw this.invalid('Envelope JSON key invalid');
            if (!['format', 'exportedAt', 'tables', 'pgDumpBase64'].includes(this.keyChars)) {
              throw this.invalid('Envelope JSON field unsupported');
            }
            if (this.seenKeys.has(this.keyChars)) throw this.invalid('Envelope JSON duplicate field');
            this.seenKeys.add(this.keyChars);
            this.currentKey = this.keyChars;
            this.decoderState = 'colon';
            break;
          }
          if (this.decoderState === 'inSmallString' && ch === '"') {
            if (this.smallChars.length > 256) throw this.invalid('Envelope JSON field too long');
            if (this.smallRole === 'format') this.formatValue = this.smallChars;
            if (this.smallRole === 'exportedAt') this.exportedAtValue = this.smallChars;
            this.decoderState = 'comma';
            break;
          }
          if (ch === '\\') {
            this.escapeMode = 1;
            break;
          }
          if (ch.charCodeAt(0) < 0x20) throw this.invalid('Envelope JSON control character');
          if (this.decoderState === 'inKey') {
            if (this.keyChars.length >= 64) throw this.invalid('Envelope JSON key too long');
            this.keyChars += ch;
          } else {
            if (this.smallChars.length >= 256) throw this.invalid('Envelope JSON field too long');
            this.smallChars += ch;
          }
          break;
        }
        case 'colon': {
          i = skipJsonWhitespace(text, i);
          const ch = text[i];
          if (ch === undefined) {
            i = text.length;
            break;
          }
          if (ch !== ':') throw this.invalid('Envelope JSON colon missing');
          i += 1;
          this.decoderState = 'value';
          break;
        }
        case 'value': {
          i = skipJsonWhitespace(text, i);
          const ch = text[i];
          if (ch === undefined) {
            i = text.length;
            break;
          }
          if (this.currentKey === 'format' || this.currentKey === 'exportedAt') {
            if (ch !== '"') throw this.invalid('Envelope JSON string field expected');
            this.smallChars = '';
            this.smallRole = this.currentKey;
            this.decoderState = 'inSmallString';
            i += 1;
            break;
          }
          if (this.currentKey === 'pgDumpBase64') {
            if (ch !== '"') throw this.invalid('Envelope base64 field expected');
            this.archivePath = this.staging.path(`archive-${randomUUID()}.dump`);
            try {
              this.archiveHandle = await fsp.open(this.archivePath, 'wx', 0o600);
            } catch {
              throw this.invalid('Unable to create private archive staging file');
            }
            this.base64Remainder = '';
            this.base64PaddingPending = null;
            this.base64RawChars = 0;
            this.base64OutParts = [];
            this.decoderState = 'inBase64';
            i += 1;
            break;
          }
          if (this.currentKey === 'tables') {
            if (ch !== '{' && ch !== '[') throw this.invalid('Logical backup tables payload invalid');
            this.tablesPath = this.staging.path(`tables-${randomUUID()}.json`);
            try {
              this.tablesHandle = await fsp.open(this.tablesPath, 'wx', 0o600);
            } catch {
              throw this.invalid('Unable to create private logical staging file');
            }
            this.captureDepth = 0;
            this.captureStarted = false;
            this.captureInString = false;
            this.captureEscape = false;
            this.captureChunk = '';
            this.tablesBytes = 0;
            this.decoderState = 'inCapture';
            break;
          }
          throw this.invalid('Envelope JSON field unexpected');
        }
        case 'inBase64': {
          // 批量扫描连续 base64 字符，避免大归档逐字符 JS 循环。
          let special = text.length;
          for (let j = i; j < text.length; j += 1) {
            const code = text.charCodeAt(j);
            if (text[j] === '"' || text[j] === '\\' || code < 0x20) {
              special = j;
              break;
            }
          }
          if (special > i) {
            await this.processBase64Run(text.slice(i, special));
            i = special;
            if (i >= text.length) break;
          }
          const ch = text[i]!;
          if (ch === '"') {
            await this.finishBase64();
            i += 1;
            break;
          }
          if (ch === '\\') {
            this.escapeMode = 1;
            i += 1;
            break;
          }
          throw this.invalid('Envelope base64 control character');
        }
        case 'inCapture': {
          // 逻辑备份 tables 按原始 JSON 文本暂存，随后沿用既有表范围校验与写回。
          const ch = text[i]!;
          i += 1;
          await this.consumeCaptureChar(ch);
          break;
        }
        case 'comma': {
          i = skipJsonWhitespace(text, i);
          const ch = text[i];
          if (ch === undefined) {
            i = text.length;
            break;
          }
          if (ch === ',') {
            i += 1;
            this.decoderState = 'key';
            break;
          }
          if (ch === '}') {
            i += 1;
            this.decoderState = 'done';
            break;
          }
          throw this.invalid('Envelope JSON separator invalid');
        }
        case 'done': {
          i = skipJsonWhitespace(text, i);
          if (i < text.length) throw this.invalid('Envelope JSON trailing data');
          break;
        }
      }
    }
    if (this.decoderState === 'inCapture' && this.captureChunk.length > 0) {
      await this.flushCapture();
    }
    if (this.base64OutParts.length > 0) {
      await this.flushBase64Output();
    }
  }

  private isStringState(): boolean {
    return this.decoderState === 'inKey' || this.decoderState === 'inSmallString' || this.decoderState === 'inBase64';
  }

  private async consumeEscapeChar(ch: string): Promise<void> {
    if (this.escapeMode === 1) {
      if (ch === 'u') {
        this.escapeMode = 2;
        this.unicodeHex = '';
        return;
      }
      this.escapeMode = 0;
      let decoded: string;
      switch (ch) {
        case '"': decoded = '"'; break;
        case '\\': decoded = '\\'; break;
        case '/': decoded = '/'; break;
        case 'b': decoded = '\b'; break;
        case 'f': decoded = '\f'; break;
        case 'n': decoded = '\n'; break;
        case 'r': decoded = '\r'; break;
        case 't': decoded = '\t'; break;
        default: throw this.invalid('Envelope JSON escape invalid');
      }
      await this.appendDecodedEscapeChar(decoded);
      return;
    }
    if (!/^[0-9a-fA-F]$/.test(ch)) throw this.invalid('Envelope JSON unicode escape invalid');
    this.unicodeHex += ch;
    if (this.unicodeHex.length === 4) {
      const decoded = String.fromCharCode(Number.parseInt(this.unicodeHex, 16));
      this.escapeMode = 0;
      await this.appendDecodedEscapeChar(decoded);
    }
  }

  private async appendDecodedEscapeChar(decoded: string): Promise<void> {
    if (this.decoderState === 'inKey') {
      if (this.keyChars.length >= 64) throw this.invalid('Envelope JSON key too long');
      this.keyChars += decoded;
      return;
    }
    if (this.decoderState === 'inSmallString') {
      if (this.smallChars.length >= 256) throw this.invalid('Envelope JSON field too long');
      this.smallChars += decoded;
      return;
    }
    if (this.decoderState === 'inBase64') {
      await this.processBase64Run(decoded);
      return;
    }
  }

  private async processBase64Run(run: string): Promise<void> {
    if (run.length === 0) return;
    if (!/^[A-Za-z0-9+/=]+$/.test(run)) throw this.invalid('Envelope base64 characters invalid');
    this.base64RawChars += run.length;
    if (this.base64RawChars > Math.ceil(RESTORE_MAX_PG_ARCHIVE_BYTES / 3) * 4 + 8) {
      throw new RestoreValidationError('archive_too_large', MSG_ARCHIVE_INVALID);
    }
    if (this.base64PaddingPending !== null) {
      if (!/^=+$/.test(run)) throw this.invalid('Envelope base64 padding invalid');
      this.base64PaddingPending += run;
      if (this.base64PaddingPending.length > 4) throw this.invalid('Envelope base64 padding invalid');
      return;
    }
    const combined = this.base64Remainder + run;
    this.base64Remainder = '';
    const eq = combined.indexOf('=');
    if (eq >= 0) {
      const prefix = combined.slice(0, eq);
      const padding = combined.slice(eq);
      if (!/^=+$/.test(padding)) throw this.invalid('Envelope base64 padding invalid');
      const fullGroups = prefix.length - (prefix.length % 4);
      if (fullGroups > 0) {
        this.base64OutParts.push(Buffer.from(prefix.slice(0, fullGroups), 'base64'));
        await this.flushBase64OutputIfNeeded();
      }
      const tail = prefix.slice(fullGroups) + padding;
      if (tail.length < 4) {
        this.base64PaddingPending = tail;
      } else {
        if (tail.length !== 4 || !/^[A-Za-z0-9+/]{2}={2}$|^[A-Za-z0-9+/]{3}=$/.test(tail)) {
          throw this.invalid('Envelope base64 padding invalid');
        }
        this.base64OutParts.push(Buffer.from(tail, 'base64'));
        await this.flushBase64OutputIfNeeded();
        this.base64PaddingPending = '';
      }
      return;
    }
    const usable = combined.length - (combined.length % 4);
    if (usable > 0) {
      this.base64OutParts.push(Buffer.from(combined.slice(0, usable), 'base64'));
      await this.flushBase64OutputIfNeeded();
    }
    this.base64Remainder = combined.slice(usable);
  }

  private async flushBase64OutputIfNeeded(): Promise<void> {
    let total = 0;
    for (const part of this.base64OutParts) total += part.length;
    if (total >= 32 * 1024) await this.flushBase64Output();
  }

  private async flushBase64Output(): Promise<void> {
    if (this.base64OutParts.length === 0) return;
    const data = this.base64OutParts.length === 1 ? this.base64OutParts[0]! : Buffer.concat(this.base64OutParts);
    this.base64OutParts = [];
    if (this.archiveBytes + data.length > RESTORE_MAX_PG_ARCHIVE_BYTES) {
      throw new RestoreValidationError('archive_too_large', MSG_ARCHIVE_INVALID);
    }
    if (!this.archiveHandle) throw this.invalid('Envelope base64 state invalid');
    await writeAll(this.archiveHandle, data);
    this.archiveBytes += data.length;
  }

  private async finishBase64(): Promise<void> {
    if (this.base64PaddingPending !== null) {
      if (this.base64PaddingPending.length > 0) {
        if (
          this.base64PaddingPending.length !== 4 ||
          !/^[A-Za-z0-9+/]{2}={2}$|^[A-Za-z0-9+/]{3}=$/.test(this.base64PaddingPending)
        ) {
          throw this.invalid('Envelope base64 padding invalid');
        }
        this.base64OutParts.push(Buffer.from(this.base64PaddingPending, 'base64'));
      }
      this.base64PaddingPending = null;
    }
    if (this.base64Remainder.length > 0) throw this.invalid('Envelope base64 length invalid');
    await this.flushBase64Output();
    if (this.archiveHandle) {
      await this.archiveHandle.close().catch(() => undefined);
      this.archiveHandle = null;
    }
    this.decoderState = 'comma';
  }

  private async consumeCaptureChar(ch: string): Promise<void> {
    if (!this.captureStarted) {
      if (ch !== '{' && ch !== '[') throw this.invalid('Logical backup tables payload invalid');
      this.captureStarted = true;
      this.captureDepth = 1;
      this.captureChunk += ch;
      return;
    }
    if (this.captureInString) {
      this.captureChunk += ch;
      if (this.captureEscape) {
        this.captureEscape = false;
      } else if (ch === '\\') {
        this.captureEscape = true;
      } else if (ch === '"') {
        this.captureInString = false;
      }
      return;
    }
    if (ch === '"') {
      this.captureInString = true;
      this.captureChunk += ch;
      return;
    }
    if (ch === '{' || ch === '[') {
      this.captureDepth += 1;
      this.captureChunk += ch;
      return;
    }
    if (ch === '}' || ch === ']') {
      this.captureDepth -= 1;
      this.captureChunk += ch;
      if (this.captureDepth === 0) {
        await this.flushCapture();
        if (this.tablesHandle) {
          await this.tablesHandle.close().catch(() => undefined);
          this.tablesHandle = null;
        }
        this.decoderState = 'comma';
      }
      return;
    }
    this.captureChunk += ch;
  }

  private async flushCapture(): Promise<void> {
    if (this.captureChunk.length === 0) return;
    if (!this.tablesHandle) throw this.invalid('Logical backup tables state invalid');
    const buffer = Buffer.from(this.captureChunk, 'utf8');
    this.captureChunk = '';
    await writeAll(this.tablesHandle, buffer);
    this.tablesBytes += buffer.length;
  }

  async finish(): Promise<DecodedBackupEnvelope> {
    if (this.decoderState !== 'done') throw this.invalid('Envelope JSON incomplete');
    if (this.currentKey === '' && this.seenKeys.size === 0) throw this.invalid('Envelope JSON empty');
    if (this.formatValue !== 'pg_custom' && this.formatValue !== 'nbot_logical_v1') {
      throw new RestoreValidationError('unsupported_format', MSG_PAYLOAD);
    }
    if (this.formatValue === 'pg_custom') {
      if (!this.archivePath || this.archiveHandle !== null) throw this.invalid('Missing pg_custom binary payload');
      if (this.tablesHandle) {
        await this.tablesHandle.close().catch(() => undefined);
        this.tablesHandle = null;
      }
      return {
        format: 'pg_custom',
        exportedAt: this.exportedAtValue,
        archivePath: this.archivePath,
        archiveBytes: this.archiveBytes,
        tablesJsonPath: null,
        tablesJsonBytes: 0,
      };
    }
    if (!this.tablesPath) throw new RestoreValidationError('logical_payload_invalid', MSG_LOGICAL_INVALID);
    if (this.tablesHandle) {
      await this.tablesHandle.close().catch(() => undefined);
      this.tablesHandle = null;
    }
    if (this.archiveHandle) {
      await this.archiveHandle.close().catch(() => undefined);
      this.archiveHandle = null;
    }
    return {
      format: 'nbot_logical_v1',
      exportedAt: this.exportedAtValue,
      archivePath: null,
      archiveBytes: 0,
      tablesJsonPath: this.tablesPath,
      tablesJsonBytes: this.tablesBytes,
    };
  }

  async abort(): Promise<void> {
    if (this.aborted) return;
    this.aborted = true;
    if (this.archiveHandle) {
      await this.archiveHandle.close().catch(() => undefined);
      this.archiveHandle = null;
    }
    if (this.tablesHandle) {
      await this.tablesHandle.close().catch(() => undefined);
      this.tablesHandle = null;
    }
  }

  private invalid(reason: string): RestoreValidationError {
    return new RestoreValidationError(reason, MSG_PAYLOAD);
  }
}

function skipJsonWhitespace(text: string, index: number): number {
  let i = index;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') i += 1;
    else break;
  }
  return i;
}

async function verifyOuterAuthentication(
  outerPath: string,
  backupKey: string,
  iv: Buffer,
  authTag: Buffer
): Promise<void> {
  const stream = fs.createReadStream(outerPath, { start: 36, highWaterMark: 64 * 1024 });
  try {
    const decipher = createAesGcmStreamDecipher(backupKey, iv, authTag);
    for await (const chunk of stream) {
      decipher.update(chunk as Buffer);
    }
    decipher.final();
  } catch {
    stream.destroy();
    throw new RestoreValidationError('decrypt_failed', MSG_DECRYPT);
  }
}

/**
 * 读取已下载的外层密文文件：先认证标签，再流式解密/gunzip 并解析 JSON 信封。
 * 认证失败或格式不符不会进入解包后的归档工具调用。
 */
export async function decodeBackupEnvelopeFromFile(options: {
  outerPath: string;
  backupKey: string;
  staging: RestoreStagingArea;
}): Promise<DecodedBackupEnvelope> {
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(options.outerPath);
  } catch {
    throw new RestoreValidationError('outer_missing', MSG_PAYLOAD);
  }
  if (stat.size > RESTORE_MAX_OUTER_BYTES) {
    throw new RestoreValidationError('outer_too_large', '备份文件超过当前恢复预检容量，已拒绝恢复，当前数据完好未动');
  }
  if (stat.size <= 36) {
    throw new RestoreValidationError('bad_magic', MSG_BAD_MAGIC);
  }
  const header = Buffer.alloc(36);
  const handle = await fsp.open(options.outerPath, 'r');
  try {
    let read = 0;
    while (read < 36) {
      const result = await handle.read(header, read, 36 - read, read);
      if (result.bytesRead <= 0) throw new Error('short header');
      read += result.bytesRead;
    }
  } catch {
    await handle.close().catch(() => undefined);
    throw new RestoreValidationError('bad_magic', MSG_BAD_MAGIC);
  }
  await handle.close().catch(() => undefined);
  if (!header.subarray(0, 8).equals(BACKUP_MAGIC)) {
    throw new RestoreValidationError('bad_magic', MSG_BAD_MAGIC);
  }
  const iv = header.subarray(8, 20);
  const tag = header.subarray(20, 36);
  await verifyOuterAuthentication(options.outerPath, options.backupKey, iv, tag);

  const parser = new EnvelopeJsonParser(options.staging);
  let output: PassThrough | null = null;
  let streamDone: Promise<void> | null = null;
  try {
    const decipher = createAesGcmStreamDecipher(options.backupKey, iv, tag);
    const decipherTransform = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        try {
          const plain = decipher.update(chunk);
          if (plain.length > 0) this.push(plain);
          callback();
        } catch (error) {
          callback(error instanceof Error ? error : new Error('decrypt stream failed'));
        }
      },
      flush(callback) {
        try {
          const plain = decipher.final();
          if (plain.length > 0) this.push(plain);
          callback();
        } catch (error) {
          callback(error instanceof Error ? error : new Error('decrypt stream failed'));
        }
      },
    });
    let decompressedBytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        decompressedBytes += chunk.length;
        if (decompressedBytes > RESTORE_MAX_OUTER_BYTES) {
          callback(new RestoreValidationError('payload_too_large', '备份文件超过当前恢复预检容量，已拒绝恢复，当前数据完好未动'));
          return;
        }
        callback(null, chunk);
      },
    });
    output = new PassThrough({ highWaterMark: 64 * 1024 });
    streamDone = pipeline(
      fs.createReadStream(options.outerPath, { start: 36, highWaterMark: 64 * 1024 }),
      decipherTransform,
      createGunzip({ chunkSize: 64 * 1024 }),
      limiter,
      output
    );
    streamDone.catch(() => undefined);
    const decoder = new StringDecoder('utf8');
    for await (const chunk of output) {
      await parser.feed(decoder.write(chunk as Buffer));
    }
    const tail = decoder.end();
    if (tail.length > 0) await parser.feed(tail);
    await streamDone;
  } catch (error) {
    if (output) output.destroy();
    if (streamDone) {
      try {
        await streamDone;
      } catch {
        // pipeline 错误已由上面的 catch 记录
      }
    }
    await parser.abort();
    if (error instanceof RestoreValidationError) throw error;
    throw new RestoreValidationError('payload_invalid', MSG_PAYLOAD);
  }
  try {
    return await parser.finish();
  } catch (error) {
    await parser.abort();
    throw error;
  }
}

// ---------------------------------------------------------------------------
// 原生归档目录与迁移元数据预检
// ---------------------------------------------------------------------------

interface PgRestoreCaptureResult {
  stdout: Buffer;
  stderrBytes: number;
}

function runPgRestoreCapture(
  args: string[],
  options: { timeoutMs: number; maxOutputBytes: number; label: string }
): Promise<PgRestoreCaptureResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn('pg_restore', args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
    } catch {
      reject(new Error('pg_restore spawn failed'));
      return;
    }
    let settled = false;
    const output: Buffer[] = [];
    let outputBytes = 0;
    let stderrBytes = 0;
    let stderrTailBytes = 0;
    let stderrTailSample = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // 忽略
      }
      reject(new Error(`${options.label} timed out`));
    }, Math.max(1, options.timeoutMs));
    timer.unref?.();
    const finishError = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGKILL');
      } catch {
        // 忽略
      }
      reject(new Error(message));
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      outputBytes += chunk.length;
      if (outputBytes > options.maxOutputBytes) {
        finishError(`${options.label} output exceeded limit`);
        return;
      }
      output.push(Buffer.from(chunk));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      // 持续抽走错误流并只保留至多 2 KiB 的归类窗口，不输出或记录原串。
      if (stderrTailBytes < PG_RESTORE_STDERR_LIMIT) {
        const part = chunk.subarray(0, PG_RESTORE_STDERR_LIMIT - stderrTailBytes);
        stderrTailSample += part.toString('utf8');
        stderrTailBytes += part.length;
      }
    });
    child.on('error', () => finishError(`${options.label} spawn error`));
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const stderrClass = classifyToolStderr(stderrTailSample);
        reject(new Error(`${options.label} exited with code ${code} (${stderrBytes}/${stderrTailBytes}/${stderrClass})`));
        return;
      }
      resolve({ stdout: Buffer.concat(output, outputBytes), stderrBytes });
    });
  });
}

interface ParsedToc {
  tables: Set<string>;
  tableData: Set<string>;
  entries: number;
  dumpVersion: string;
}

/** 对受限 2 KiB 错误片段做固定枚举归类，绝不把原串写入日志或响应。 */
function classifyToolStderr(sample: string): string {
  if (!sample) return 'empty';
  if (/terminated|could not|fatal|error/i.test(sample)) return 'fatal';
  return 'other';
}

function invalidArchive(reason: string): RestoreValidationError {
  return new RestoreValidationError(reason, MSG_ARCHIVE_INVALID);
}

function parseToc(text: string): ParsedToc {
  const tables = new Set<string>();
  const tableData = new Set<string>();
  const constraintTables = new Set<string>();
  let formatOk = false;
  let dumpVersion = '';
  let integerOk = false;
  let offsetOk = false;
  let entries = 0;
  const knownKinds = [
    'TABLE DATA',
    'FK CONSTRAINT',
    'SEQUENCE OWNED BY',
    'SEQUENCE SET',
    'MATERIALIZED VIEW DATA',
    'TABLE ATTACH',
    'INDEX ATTACH',
  ];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    if (line.startsWith(';')) {
      const formatMatch = /^;\s+Format:\s+(\S+)/.exec(line);
      if (formatMatch) formatOk = formatMatch[1] === 'CUSTOM';
      const versionMatch = /^;\s+Dump Version:\s+(\S+)/.exec(line);
      if (versionMatch) dumpVersion = versionMatch[1]!;
      if (/^;\s+Integer:\s+4\s+bytes/.test(line)) integerOk = true;
      if (/^;\s+Offset:\s+8\s+bytes/.test(line)) offsetOk = true;
      continue;
    }
    const match = /^\d+;\s+\d+\s+\d+\s+(.+)$/.exec(line);
    if (!match) throw invalidArchive('Invalid archive TOC line');
    const tokens = match[1]!.trim().split(/\s+/);
    let kind = tokens[0] ?? '';
    let rest = tokens.slice(1);
    for (const candidate of knownKinds) {
      const parts = candidate.split(' ');
      if (parts.every((part, idx) => tokens[idx] === part)) {
        kind = candidate;
        rest = tokens.slice(parts.length);
        break;
      }
    }
    entries += 1;
    const requirePublicSchema = (schema: string | undefined) => {
      if (schema !== 'public') throw invalidArchive(`Archive object schema unsupported: ${kind}`);
    };
    if (kind === 'TABLE' || kind === 'TABLE DATA') {
      requirePublicSchema(rest[0]);
      const name = rest[1];
      if (!name || !/^[a-z_][a-z0-9_]*$/.test(name)) throw invalidArchive('Invalid archive table name');
      if (name === 'backup_configs' || name === 'backup_runs') {
        throw invalidArchive('Archive unexpectedly contains retained table');
      }
      if (kind === 'TABLE') tables.add(name);
      else tableData.add(name);
      continue;
    }
    if (kind === 'CONSTRAINT' || kind === 'FK CONSTRAINT') {
      requirePublicSchema(rest[0]);
      const table = rest[1];
      if (!table || !/^[a-z_][a-z0-9_]*$/.test(table)) throw invalidArchive('Invalid archive constraint table');
      constraintTables.add(table);
      continue;
    }
    if (kind === 'INDEX') {
      requirePublicSchema(rest[0]);
      if (!rest[1]) throw invalidArchive('Invalid archive index entry');
      continue;
    }
    if (kind === 'SEQUENCE' || kind === 'SEQUENCE OWNED BY' || kind === 'SEQUENCE SET' || kind === 'DEFAULT') {
      requirePublicSchema(rest[0]);
      if (!rest[1]) throw invalidArchive('Invalid archive object entry');
      continue;
    }
    if (kind === 'FUNCTION') {
      requirePublicSchema(rest[0]);
      if (!rest[1]) throw invalidArchive('Invalid archive function entry');
      continue;
    }
    if (kind === 'EXTENSION') {
      if (rest[0] !== '-' || rest[1]?.toLowerCase() !== 'pg_trgm') {
        throw invalidArchive('Archive extension unsupported');
      }
      continue;
    }
    if (kind === 'COMMENT') {
      if (rest[0] !== '-' && rest[0] !== 'public') throw invalidArchive('Archive comment schema unsupported');
      continue;
    }
    throw invalidArchive(`Archive object type unsupported: ${kind}`);
  }
  if (!formatOk || !integerOk || !offsetOk || !/^1\.(1[2-5])-\d+$/.test(dumpVersion)) {
    throw invalidArchive('Archive header format or version unsupported');
  }
  if (entries === 0) throw invalidArchive('Archive TOC is empty');
  for (const table of constraintTables) {
    if (!tables.has(table)) throw invalidArchive('Archive constraint references missing table');
  }
  for (const table of tableData) {
    if (!tables.has(table)) throw invalidArchive('Archive table data references missing table');
  }
  return { tables, tableData, entries, dumpVersion };
}

function copyUnescape(value: string): string {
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

/** 解析仅针对 _nbot_migrations 的 pg_restore 数据输出，严格限制为连续、唯一、已排序前缀。 */
function parseMigrationPreflightOutput(
  text: string,
  knownFiles: string[]
): string[] {
  let restrictToken: string | null = null;
  let unrestrictToken: string | null = null;
  let copyColumns: string[] | null = null;
  let copyCount = 0;
  const rows: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    if (copyColumns) {
      if (line === '\\.') {
        copyColumns = null;
        continue;
      }
      const fields = line.split('\t');
      if (fields.length !== copyColumns.length) throw invalidArchive('Invalid migration metadata row');
      const values: Record<string, string> = {};
      for (let idx = 0; idx < copyColumns.length; idx += 1) {
        values[copyColumns[idx]!] = copyUnescape(fields[idx] ?? '');
      }
      const filename = values.filename ?? '';
      const appliedAt = values.applied_at ?? '';
      if (
        filename.length === 0 ||
        filename.length > 128 ||
        !/^\d{4}_[a-z0-9_]+\.sql$/.test(filename) ||
        !/^[\x20-\x7e]{1,64}$/.test(appliedAt)
      ) {
        throw invalidArchive('Invalid migration metadata content');
      }
      rows.push(filename);
      continue;
    }
    if (line === '' || line.startsWith('--')) continue;
    const restrict = /^\\restrict ([A-Za-z0-9+/=_-]{1,128})$/.exec(line);
    if (restrict) {
      if (restrictToken !== null || unrestrictToken !== null) throw invalidArchive('Unpaired migration metadata control');
      restrictToken = restrict[1]!;
      continue;
    }
    const unrestrict = /^\\unrestrict ([A-Za-z0-9+/=_-]{1,128})$/.exec(line);
    if (unrestrict) {
      if (restrictToken === null || unrestrictToken !== null || unrestrict[1] !== restrictToken) {
        throw invalidArchive('Unpaired migration metadata control');
      }
      unrestrictToken = unrestrict[1]!;
      continue;
    }
    if (/^SET\s+/.test(line)) {
      if (!/^SET\s+(statement_timeout|lock_timeout|idle_in_transaction_session_timeout|client_encoding|standard_conforming_strings|check_function_bodies|xmloption|client_min_messages|row_security|default_tablespace|default_table_access_method)\b[^;]*;$/.test(line)) {
        throw invalidArchive('Unexpected SET in migration metadata output');
      }
      continue;
    }
    if (/^SELECT pg_catalog\.set_config\('search_path', '', false\);$/.test(line)) continue;
    const copyMatch = /^COPY public\._nbot_migrations \(([^)]+)\) FROM stdin;$/.exec(line);
    if (copyMatch) {
      if (copyCount > 0) throw invalidArchive('Duplicate migration metadata block');
      const columns = copyMatch[1]!.split(',').map((col) => col.trim().replace(/^"|"$/g, '').toLowerCase());
      if (!columns.includes('filename') || !columns.includes('applied_at')) {
        throw invalidArchive('Invalid migration metadata columns');
      }
      if (columns.length > 3) throw invalidArchive('Migration metadata columns exceed limit');
      copyColumns = columns;
      copyCount += 1;
      continue;
    }
    throw invalidArchive('Unexpected content in migration metadata output');
  }
  if (copyColumns) throw invalidArchive('Unterminated migration metadata COPY');
  if (copyCount !== 1) throw invalidArchive('Migration metadata block missing');
  if (restrictToken === null || unrestrictToken !== restrictToken) {
    throw invalidArchive('Migration metadata control unpaired');
  }
  if (rows.length === 0) throw invalidArchive('Backup archive has no migration records');
  const unique = new Set(rows);
  if (unique.size !== rows.length) throw invalidArchive('Duplicate migration records in backup archive');
  const sorted = [...unique].sort();
  if (sorted.length > knownFiles.length || sorted.some((file, index) => file !== knownFiles[index])) {
    throw invalidArchive('Unknown or non-contiguous migration records in backup archive');
  }
  return sorted;
}

function validateTocAgainstMigrations(
  toc: ParsedToc,
  archivedFiles: string[]
): void {
  for (const table of ['_nbot_migrations', 'users', 'conversations', 'chat_messages',
    'worker_nodes', 'authorized_projects', 'code_sessions']) {
    if (!toc.tables.has(table)) throw invalidArchive(`Backup archive is missing required table ${table}`);
  }
  const archivedSet = new Set(archivedFiles);
  const expectedTables: Array<[string, string]> = [
    ['0050_chat_pdf_drafts.sql', 'chat_pdf_drafts'],
    ['0051_code_attention.sql', 'code_attention_meta'],
    ['0051_code_attention.sql', 'code_attention_events'],
    ['0051_code_attention.sql', 'code_attention_owner_state'],
    ['0052_code_context_cache.sql', 'code_session_context_cache'],
  ];
  for (const [migration, table] of expectedTables) {
    if (archivedSet.has(migration) !== toc.tables.has(table)) {
      throw invalidArchive(`Backup archive migration ${migration} does not match table ${table}`);
    }
  }
  for (const table of toc.tables) {
    if (table === 'chat_pdf_drafts') continue;
    if (!toc.tableData.has(table)) {
      throw invalidArchive(`Backup archive is missing table data entry for ${table}`);
    }
  }
}

export interface NativeArchivePreflight {
  archivePath: string;
  archiveBytes: number;
  archivedFiles: string[];
  pendingFiles: string[];
  tocEntries: number;
}

/** 原生归档预检：固定参数 pg_restore --list 校验目录/对象/模式/版本，再仅提取迁移表数据校验前缀。 */
export async function preflightNativeArchive(options: {
  archivePath: string;
  archiveBytes: number;
  knownFiles: string[];
  remainingPerfMs: () => number;
}): Promise<NativeArchivePreflight> {
  if (options.archiveBytes > RESTORE_MAX_PG_ARCHIVE_BYTES) {
    throw invalidArchive('Compressed pg_custom archive exceeds precheck capacity');
  }
  let tocText: string;
  try {
    const listTimeout = Math.min(PG_RESTORE_LIST_MAX_MS, Math.max(1, options.remainingPerfMs()));
    const listResult = await runPgRestoreCapture(['--list', options.archivePath], {
      timeoutMs: listTimeout,
      maxOutputBytes: PG_RESTORE_LIST_MAX_BYTES,
      label: 'pg_restore --list',
    });
    tocText = listResult.stdout.toString('utf8');
  } catch (error) {
    if (error instanceof RestoreValidationError) throw error;
    throw invalidArchive('Invalid or oversized pg_custom archive');
  }
  const toc = parseToc(tocText);
  const metadataBudget = Math.max(16 * 1024, options.knownFiles.length * 512 + 4096);
  let migrationText: string;
  try {
    const migrationTimeout = Math.min(PG_RESTORE_LIST_MAX_MS, Math.max(1, options.remainingPerfMs()));
    const migrationResult = await runPgRestoreCapture(
      ['--data-only', '--table', '_nbot_migrations', '--no-owner', '--no-acl', '--file=-', options.archivePath],
      {
        timeoutMs: migrationTimeout,
        maxOutputBytes: metadataBudget,
        label: 'pg_restore migrations',
      }
    );
    migrationText = migrationResult.stdout.toString('utf8');
  } catch (error) {
    if (error instanceof RestoreValidationError) throw error;
    throw invalidArchive('Invalid migration metadata in pg_custom archive');
  }
  const archivedFiles = parseMigrationPreflightOutput(migrationText, options.knownFiles);
  validateTocAgainstMigrations(toc, archivedFiles);
  return {
    archivePath: options.archivePath,
    archiveBytes: options.archiveBytes,
    archivedFiles,
    pendingFiles: options.knownFiles.slice(archivedFiles.length),
    tocEntries: toc.entries,
  };
}

// ---------------------------------------------------------------------------
// 原生归档流式 pg_restore 回放
// ---------------------------------------------------------------------------

export interface ReplayNativeArchiveOptions {
  archivePath: string;
  executor: RestoreSqlExecutor;
  session: PostgresRestoreSession;
  stagingDir: string;
  stagingKey: Buffer;
  metrics: RestoreExecutionMetrics;
  remainingPerfMs: () => number;
  refreshTxTimeouts?: (remainingMs: number) => Promise<void>;
  faults?: RestoreFaultHooks;
  onChildSpawned?: (pid: number | null) => void;
}

/**
 * 固定参数启动 pg_restore --clean --if-exists --no-owner --no-acl --file=-，
 * stdout 经增量 SQL 回放器流入专用连接；失败/取消时停流、回收子进程并等待退出。
 */
export async function replayNativeArchive(options: ReplayNativeArchiveOptions): Promise<void> {
  const args = ['--clean', '--if-exists', '--no-owner', '--no-acl', '--file=-', options.archivePath];
  let child: ChildProcess;
  try {
    child = spawn('pg_restore', args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
  } catch {
    throw new RestoreStageError('replay', 'RESTORE_PG_RESTORE_FAILED');
  }
  options.onChildSpawned?.(child.pid ?? null);
  let stderrBytes = 0;
  let stderrSampleBytes = 0;
  let stderrTailSample = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length;
    // 持续抽走错误流并只保留至多 2 KiB 的脱敏归类窗口，绝不记录原串或 SQL。
    if (stderrSampleBytes < PG_RESTORE_STDERR_LIMIT) {
      const part = chunk.subarray(0, PG_RESTORE_STDERR_LIMIT - stderrSampleBytes);
      stderrTailSample += part.toString('utf8');
      stderrSampleBytes += part.length;
    }
  });

  let exitInfo: { code: number | null; signal: NodeJS.Signals | null; error?: Error } | null = null;
  const childDone = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolve) => {
    child.once('error', (error) => {
      if (exitInfo) return;
      exitInfo = { code: null, signal: null, error };
      resolve(exitInfo);
    });
    child.once('close', (code, signal) => {
      if (exitInfo) return;
      exitInfo = { code, signal };
      resolve(exitInfo);
    });
  });

  const replayer = new RestoreSqlReplayer({
    executor: options.executor,
    stagingDir: options.stagingDir,
    stagingKey: options.stagingKey,
    metrics: options.metrics,
    remainingPerfMs: options.remainingPerfMs,
    refreshTxTimeouts: options.refreshTxTimeouts,
    faults: options.faults,
    onChildKillRequested: () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // 忽略子进程已退出
      }
    },
    onDropConnectionRequested: () => {
      options.session.destroy();
    },
  });

  let pipelineError: unknown = null;
  let killedByCleanup = false;
  try {
    if (!child.stdout) throw new RestoreStageError('replay', 'RESTORE_PG_RESTORE_FAILED');
    await pipeline(child.stdout, replayer);
  } catch (error) {
    pipelineError = error;
    killedByCleanup = true;
    try {
      child.kill('SIGKILL');
    } catch {
      // 忽略
    }
  }
  await replayer.abortActive().catch(() => undefined);

  let finalExit = exitInfo as { code: number | null; signal: NodeJS.Signals | null; error?: Error } | null;
  if (!finalExit) {
    const timer = new Promise<'timeout'>((resolve) => {
      const handle = setTimeout(() => resolve('timeout'), 5000);
      handle.unref?.();
    });
    const winner = await Promise.race([childDone.then(() => 'done' as const), timer]);
    if (winner === 'timeout') {
      try {
        child.kill('SIGKILL');
      } catch {
        // 忽略
      }
      await childDone;
    }
    finalExit = exitInfo as { code: number | null; signal: NodeJS.Signals | null; error?: Error } | null;
  }
  options.metrics.pgRestoreStderrBytes += stderrBytes;
  const stderrClass = classifyToolStderr(stderrTailSample);

  if (pipelineError) {
    if (pipelineError instanceof RestoreStageError) {
      if (
        !killedByCleanup &&
        finalExit &&
        finalExit.code !== 0 &&
        pipelineError.code === 'RESTORE_PG_RESTORE_FAILED'
      ) {
        throw pipelineError;
      }
      if (
        !killedByCleanup &&
        finalExit &&
        (finalExit.code !== 0 || Boolean(finalExit.error)) &&
        (pipelineError.code === 'RESTORE_COPY_UNTERMINATED' ||
          pipelineError.code === 'RESTORE_SQL_UNTERMINATED_STATEMENT' ||
          pipelineError.code === 'RESTORE_META_COMMAND_UNPAIRED')
      ) {
        throw new RestoreStageError('replay', 'RESTORE_PG_RESTORE_FAILED');
      }
      throw pipelineError;
    }
    throw new RestoreStageError('replay', 'RESTORE_SQL_FAILED');
  }
  if (!finalExit || finalExit.error || finalExit.code !== 0) {
    throw new RestoreStageError('replay', 'RESTORE_PG_RESTORE_FAILED');
  }
  // 可观察诊断只保留计数/枚举，不输出 stderr 原文。
  void stderrClass;
}
