/**
 * Code 会话附件落盘与 provider 内容块转换（packages/worker）
 * 职责：
 * 1) 将 Hub 临时中转的图片/文本/PDF/JSON/Markdown/ZIP 附件安全落盘到 `%NBOT_HOME%/attachments/<sessionId>/<uuid><ext>`；
 * 2) 严格校验会话 ID、文件名、mime、大小与 Base64，阻断 ../、绝对路径、盘符与符号链接逃逸；
 * 3) 只在自己的附件根目录内读取/清理，绝不向目标项目 cwd 复制任何附件；
 * 4) 按 provider 能力输出 ACP 风格 image/resource/resource_link 内容块，文本超长时显式注明截断而非静默截断。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveCanonicalPath } from '../pathGuard.js';

/** 默认单附件上限：10MB（与 Hub 上传限制保持一致） */
export const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** 文本类附件内联上限（字符数）；超过时显式截断并附带说明，绝不静默截断 */
export const MAX_INLINE_TEXT_CHARS = 256 * 1024;

/** mime -> 落盘扩展名（白名单之外一律拒绝） */
const MIME_EXTENSION: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'text/plain': '.txt',
  'application/pdf': '.pdf',
  'application/json': '.json',
  'text/markdown': '.md',
  'application/zip': '.zip',
};

/** 常见别名归一化（不扩大白名单，只做等价映射） */
const MIME_ALIASES: Readonly<Record<string, string>> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'application/x-zip-compressed': 'application/zip',
  'application/x-json': 'application/json',
  'text/x-markdown': 'text/markdown',
};

/** 会话 ID 只允许字母数字开头、字母数字/下划线/中划线，长度 1-128，彻底排除分隔符与 .. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const WINDOWS_RESERVED_NAME_PATTERN =
  /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** 去掉控制字符（按 Unicode 码点遍历，避免正则控制字符触发 lint 规则） */
function stripControlChars(value: string): string {
  let result = '';
  for (const char of value) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint >= 0x20 && codePoint !== 0x7f) {
      result += char;
    }
  }
  return result;
}

/** 附件校验/落盘错误：带稳定错误码，便于 Hub 转成 400 人话提示 */
export class AttachmentError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AttachmentError';
    this.code = code;
  }
}

/** 附件元数据（与 TurnAttachment 保持一致的最小结构） */
export interface AttachmentMeta {
  id: string;
  name: string;
  mime: string;
  size: number;
  localPath: string;
}

/** 保存附件入参：dataBase64 与 sourcePath 必须二选一 */
export interface SaveAttachmentInput {
  name: string;
  mime: string;
  size: number;
  dataBase64?: string;
  sourcePath?: string;
}

export interface AttachmentStoreOptions {
  /** 附件根目录；默认 `%NBOT_HOME%/attachments` */
  baseDir?: string;
  /** 单附件上限；默认 10MB */
  maxBytes?: number;
  /** maxBytes 的兼容别名 */
  maxSize?: number;
  /** 测试可注入的环境变量（仅用于解析 NBOT_HOME） */
  env?: Record<string, string | undefined>;
}

/** ACP 风格 content block：图片 / 内联文本资源 / 资源链接 */
export type ProviderAttachmentBlock =
  | { type: 'image'; mimeType: string; data: string }
  | {
      type: 'resource_link';
      uri: string;
      name: string;
      mimeType: string;
      size?: number;
    }
  | {
      type: 'resource';
      resource: { uri: string; mimeType: string; text: string };
    };

/** 统一路径比较：Windows 下大小写不敏感，并去除多余尾分隔符 */
function normalizeForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const stripped = resolved.replace(/[\\/]+$/, '') || resolved;
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped;
}

/** 判断 candidate 是否与 root 相同或位于 root 之内（比较前应已 canonicalize） */
function isInsideRoot(root: string, candidate: string): boolean {
  const normRoot = normalizeForCompare(root);
  const normCandidate = normalizeForCompare(candidate);
  if (normCandidate === normRoot) return true;
  return normCandidate.startsWith(`${normRoot}${path.sep}`);
}

/**
 * 解析 NBot 数据根目录：优先环境变量 NBOT_HOME，否则使用 `~/.nbot`。
 * 目录不存在时自动创建，并返回规范化后的真实路径。
 */
export function resolveNbotHome(
  env: Record<string, string | undefined> = process.env
): string {
  const configured = env.NBOT_HOME?.trim();
  const home = configured
    ? path.resolve(configured)
    : path.join(os.homedir(), '.nbot');
  fs.mkdirSync(home, { recursive: true });
  return resolveCanonicalPath(home);
}

/** 校验并返回安全的会话 ID；拒绝路径分隔符、..、盘符与空白 */
function assertSafeSessionId(sessionId: string): string {
  if (typeof sessionId !== 'string') {
    throw new AttachmentError(
      'ATTACHMENT_INVALID_SESSION_ID',
      '附件会话 ID 不合法：必须为字符串'
    );
  }
  const trimmed = sessionId.trim();
  if (!SESSION_ID_PATTERN.test(trimmed)) {
    throw new AttachmentError(
      'ATTACHMENT_INVALID_SESSION_ID',
      '附件会话 ID 不合法：仅允许字母数字开头，且只包含字母、数字、下划线或中划线'
    );
  }
  return trimmed;
}

/**
 * 文件名净化：
 * - 只取 basename，避免客户端传入整段本机路径；
 * - 拒绝 `..`、绝对路径、Windows 盘符、UNC 与所有路径分隔符滥用；
 * - 替换 Windows 非法字符与设备保留名，去掉尾随空格/点，限制长度。
 */
function sanitizeAttachmentName(rawName: string): string {
  if (typeof rawName !== 'string') {
    throw new AttachmentError('ATTACHMENT_INVALID_NAME', '附件文件名不合法：必须为字符串');
  }

  const trimmed = stripControlChars(rawName.trim());
  if (!trimmed) {
    throw new AttachmentError('ATTACHMENT_INVALID_NAME', '附件文件名不能为空');
  }

  // 统一按 / 切分，兼容 Windows 客户端回传的反斜杠路径
  const slashNormalized = trimmed.replace(/\\/g, '/');

  // 拒绝绝对路径、盘符（C:、C:/）与 UNC / 根路径
  if (
    slashNormalized.startsWith('/') ||
    /^[A-Za-z]:/.test(slashNormalized) ||
    /^\/\//.test(slashNormalized)
  ) {
    throw new AttachmentError(
      'ATTACHMENT_INVALID_NAME',
      '附件文件名不合法：禁止绝对路径或盘符路径'
    );
  }

  const segments = slashNormalized.split('/');
  if (segments.some((segment) => segment === '..')) {
    throw new AttachmentError(
      'ATTACHMENT_INVALID_NAME',
      '附件文件名不合法：禁止包含 .. 路径穿越'
    );
  }

  // 只保留 basename，丢弃客户端误带的前置目录
  const base = segments.filter((segment) => segment && segment !== '.').pop();
  if (!base || base === '.' || base === '..') {
    throw new AttachmentError('ATTACHMENT_INVALID_NAME', '附件文件名不合法：缺少有效文件名');
  }

  let cleaned = base
    .replace(/[<>:"|?*]/g, '_')
    .replace(/[. ]+$/g, '');
  // 按码点截断，避免把 emoji 等代理对切成非法字符
  cleaned = Array.from(cleaned).slice(0, 180).join('');

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new AttachmentError('ATTACHMENT_INVALID_NAME', '附件文件名不合法');
  }

  if (WINDOWS_RESERVED_NAME_PATTERN.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }

  return cleaned;
}

/** mime 归一化：去参数、转小写并应用等价别名 */
function normalizeMime(rawMime: string): string {
  if (typeof rawMime !== 'string') {
    throw new AttachmentError('ATTACHMENT_MIME_NOT_ALLOWED', '附件类型不合法：mime 必须为字符串');
  }
  const normalized = rawMime.split(';')[0]?.trim().toLowerCase() ?? '';
  const mapped = MIME_ALIASES[normalized] ?? normalized;
  if (!MIME_EXTENSION[mapped]) {
    throw new AttachmentError(
      'ATTACHMENT_MIME_NOT_ALLOWED',
      `不支持的附件类型：${normalized || '(空)'}；仅允许 png/jpeg/webp/gif、text/plain、application/pdf、application/json、text/markdown、application/zip`
    );
  }
  return mapped;
}

/** 是否为可内联的图片 mime */
function isImageMime(mime: string): boolean {
  return mime.startsWith('image/');
}

/** 是否为可内联文本的 mime */
function isTextMime(mime: string): boolean {
  return (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/markdown'
  );
}

/** 严格 Base64 解码：兼容 data URL 前缀，拒绝非法字符与长度异常 */
function decodeBase64Payload(raw: string): Buffer {
  const withoutDataUrl = raw.replace(/^data:[^;,]+;base64,/i, '');
  const cleaned = withoutDataUrl.replace(/\s+/g, '');
  if (!cleaned) return Buffer.alloc(0);
  if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new AttachmentError(
      'ATTACHMENT_INVALID_BASE64',
      '附件内容不是合法的 Base64 数据'
    );
  }
  return Buffer.from(cleaned, 'base64');
}

/**
 * 附件仓库：所有读写与清理都限制在构造时确定的附件根目录内。
 * 默认根目录为 `%NBOT_HOME%/attachments`，绝不使用目标项目 cwd。
 */
export class AttachmentStore {
  private readonly root: string;
  private readonly maxBytes: number;

  constructor(options: AttachmentStoreOptions | string = {}) {
    const resolvedOptions: AttachmentStoreOptions =
      typeof options === 'string' ? { baseDir: options } : options;
    const defaultBase = path.join(
      resolveNbotHome(resolvedOptions.env),
      'attachments'
    );
    const baseDir = resolvedOptions.baseDir?.trim()
      ? path.resolve(resolvedOptions.baseDir.trim())
      : defaultBase;
    fs.mkdirSync(baseDir, { recursive: true });
    this.root = resolveCanonicalPath(baseDir);

    const maxBytes =
      resolvedOptions.maxBytes ??
      resolvedOptions.maxSize ??
      DEFAULT_MAX_ATTACHMENT_BYTES;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new AttachmentError(
        'ATTACHMENT_INVALID_LIMIT',
        '附件大小上限配置不合法：必须为正整数'
      );
    }
    this.maxBytes = maxBytes;
  }

  /** 附件根目录真实路径（测试与日志只读使用） */
  public get rootDir(): string {
    return this.root;
  }

  /** 附件根目录别名，语义与 rootDir 一致 */
  public get baseDir(): string {
    return this.root;
  }

  /** 解析并校验某个会话的附件目录，必要时创建；拒绝符号链接会话目录 */
  private resolveSessionDir(sessionId: string, create: boolean): string {
    const safeSessionId = assertSafeSessionId(sessionId);
    const candidate = path.join(this.root, safeSessionId);
    if (fs.existsSync(candidate)) {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink()) {
        throw new AttachmentError(
          'ATTACHMENT_PATH_ESCAPE',
          '附件会话目录不允许为符号链接'
        );
      }
    }
    if (create) {
      fs.mkdirSync(candidate, { recursive: true });
    }
    const canonical = resolveCanonicalPath(candidate);
    if (!isInsideRoot(this.root, canonical)) {
      throw new AttachmentError(
        'ATTACHMENT_PATH_ESCAPE',
        '附件会话目录越出 NBot 附件根目录，已拒绝'
      );
    }
    return canonical;
  }

  /** 校验任意附件元数据路径：必须真实位于附件根目录内且为普通文件 */
  private assertMetaFilePath(meta: AttachmentMeta): string {
    if (!meta || typeof meta.localPath !== 'string' || !meta.localPath.trim()) {
      throw new AttachmentError('ATTACHMENT_INVALID_PATH', '附件元数据缺少本地路径');
    }
    const canonical = resolveCanonicalPath(meta.localPath);
    if (!isInsideRoot(this.root, canonical)) {
      throw new AttachmentError(
        'ATTACHMENT_PATH_ESCAPE',
        '附件路径越出 NBot 附件根目录，已拒绝'
      );
    }
    const stat = fs.statSync(canonical);
    if (!stat.isFile()) {
      throw new AttachmentError('ATTACHMENT_INVALID_PATH', '附件路径不是普通文件');
    }
    return canonical;
  }

  /**
   * 保存附件：写入 `<base>/<sessionId>/<uuid><ext>`，先写同目录临时文件再原子 rename。
   * dataBase64 与 sourcePath 必须二选一，声明大小必须与实际大小一致。
   */
  public save(sessionId: string, input: SaveAttachmentInput): AttachmentMeta {
    const safeSessionId = assertSafeSessionId(sessionId);
    if (!input || typeof input !== 'object') {
      throw new AttachmentError('ATTACHMENT_INVALID_INPUT', '附件入参不合法');
    }

    const name = sanitizeAttachmentName(input.name);
    const mime = normalizeMime(input.mime);
    const declaredSize = input.size;

    if (!Number.isSafeInteger(declaredSize) || declaredSize < 0) {
      throw new AttachmentError(
        'ATTACHMENT_INVALID_SIZE',
        '附件大小不合法：必须为非负整数'
      );
    }
    if (declaredSize > this.maxBytes) {
      throw new AttachmentError(
        'ATTACHMENT_TOO_LARGE',
        `附件过大：${declaredSize} 字节，超过上限 ${this.maxBytes} 字节`
      );
    }

    const hasBase64 = typeof input.dataBase64 === 'string';
    const hasSourcePath =
      typeof input.sourcePath === 'string' && input.sourcePath.trim().length > 0;
    if (hasBase64 === hasSourcePath) {
      throw new AttachmentError(
        'ATTACHMENT_INVALID_INPUT',
        '附件入参必须且只能提供 dataBase64 或 sourcePath 之一'
      );
    }

    // 先完成内容解码/源文件大小校验，再创建会话目录，避免校验失败留下空目录
    let decodedBuffer: Buffer | null = null;
    let sourceFilePath: string | null = null;
    if (hasBase64) {
      decodedBuffer = decodeBase64Payload(input.dataBase64 as string);
      if (decodedBuffer.length !== declaredSize) {
        throw new AttachmentError(
          'ATTACHMENT_SIZE_MISMATCH',
          `附件大小与声明不一致：声明 ${declaredSize} 字节，实际 ${decodedBuffer.length} 字节`
        );
      }
    } else {
      sourceFilePath = path.resolve((input.sourcePath as string).trim());
      const sourceStat = fs.statSync(sourceFilePath);
      if (!sourceStat.isFile()) {
        throw new AttachmentError(
          'ATTACHMENT_INVALID_SOURCE',
          '附件源路径不是普通文件'
        );
      }
      if (sourceStat.size !== declaredSize) {
        throw new AttachmentError(
          'ATTACHMENT_SIZE_MISMATCH',
          `附件大小与声明不一致：声明 ${declaredSize} 字节，实际 ${sourceStat.size} 字节`
        );
      }
    }

    const sessionDir = this.resolveSessionDir(safeSessionId, true);
    const id = crypto.randomUUID();
    const ext = MIME_EXTENSION[mime] as string;
    const finalPath = path.join(sessionDir, `${id}${ext}`);
    const tempPath = path.join(sessionDir, `.tmp-${id}${ext}`);

    try {
      if (decodedBuffer) {
        fs.writeFileSync(tempPath, decodedBuffer, { mode: 0o600, flag: 'wx' });
      } else {
        fs.copyFileSync(
          sourceFilePath as string,
          tempPath,
          fs.constants.COPYFILE_EXCL
        );
      }

      try {
        fs.chmodSync(tempPath, 0o600);
      } catch {
        // Windows 或部分文件系统不支持 chmod，best effort 即可
      }

      // 同目录 rename 在 Windows / POSIX 上均为原子覆盖语义（目标 UUID 保证唯一）
      fs.renameSync(tempPath, finalPath);
    } catch (err) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // 清理临时文件失败不掩盖原始错误
      }
      throw err;
    }

    const canonical = resolveCanonicalPath(finalPath);
    if (!isInsideRoot(this.root, canonical)) {
      try {
        fs.rmSync(canonical, { force: true });
      } catch {
        // 忽略清理失败
      }
      throw new AttachmentError(
        'ATTACHMENT_PATH_ESCAPE',
        '附件落盘路径越出 NBot 附件根目录，已拒绝'
      );
    }

    return {
      id,
      name,
      mime,
      size: declaredSize,
      localPath: canonical,
    };
  }

  /** 读取附件字节；路径必须仍位于附件根目录内 */
  public read(meta: AttachmentMeta): Buffer {
    return fs.readFileSync(this.assertMetaFilePath(meta));
  }

  /** 删除指定会话的全部附件；仅允许删除附件根目录内的会话目录 */
  public removeSession(sessionId: string): boolean {
    const safeSessionId = assertSafeSessionId(sessionId);
    const dir = path.join(this.root, safeSessionId);
    if (!fs.existsSync(dir)) return false;

    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink()) {
      throw new AttachmentError(
        'ATTACHMENT_PATH_ESCAPE',
        '附件会话目录不允许为符号链接'
      );
    }
    const canonical = resolveCanonicalPath(dir);
    if (!isInsideRoot(this.root, canonical)) {
      throw new AttachmentError(
        'ATTACHMENT_PATH_ESCAPE',
        '附件会话目录越出 NBot 附件根目录，已拒绝'
      );
    }

    fs.rmSync(canonical, { recursive: true, force: true });
    return true;
  }

  /**
   * 清理早于 `now - maxAgeMs` 的附件文件：
   * - 只遍历附件根目录下的合法会话目录；
   * - 跳过符号链接，避免误删根目录之外的文件；
   * - 删除后剪掉空目录。
   */
  public cleanupOlderThan(
    maxAgeMs: number,
    now: number = Date.now()
  ): { removedFiles: number; removedSessions: string[] } {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
      throw new AttachmentError(
        'ATTACHMENT_INVALID_LIMIT',
        '清理时长不合法：必须为非负数毫秒'
      );
    }
    if (!Number.isFinite(now)) {
      throw new AttachmentError('ATTACHMENT_INVALID_LIMIT', '清理基准时间不合法');
    }

    const cutoff = now - maxAgeMs;
    const removedSessions: string[] = [];
    let removedFiles = 0;

    if (!fs.existsSync(this.root)) {
      return { removedFiles, removedSessions };
    }

    for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!SESSION_ID_PATTERN.test(entry.name)) continue;

      const sessionDir = path.join(this.root, entry.name);
      let sessionStat: fs.Stats;
      try {
        sessionStat = fs.lstatSync(sessionDir);
      } catch {
        continue;
      }
      if (sessionStat.isSymbolicLink() || !sessionStat.isDirectory()) continue;

      const canonical = resolveCanonicalPath(sessionDir);
      if (!isInsideRoot(this.root, canonical)) continue;

      const walk = (dir: string): void => {
        let children: fs.Dirent[];
        try {
          children = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const child of children) {
          const full = path.join(dir, child.name);
          let childStat: fs.Stats;
          try {
            childStat = fs.lstatSync(full);
          } catch {
            continue;
          }
          if (childStat.isSymbolicLink()) continue;

          // 即使文件系统把 junction 报告为目录，也必须在真实路径上再次确认未越界
          const canonicalChild = resolveCanonicalPath(full);
          if (!isInsideRoot(this.root, canonicalChild)) continue;

          if (childStat.isDirectory()) {
            walk(full);
            continue;
          }
          if (childStat.isFile() && childStat.mtimeMs < cutoff) {
            try {
              fs.unlinkSync(full);
              removedFiles += 1;
            } catch {
              // 单个文件删除失败不影响其余清理
            }
          }
        }
      };

      walk(canonical);
      this.pruneEmptyDirs(canonical);
      if (!fs.existsSync(canonical)) {
        removedSessions.push(entry.name);
      }
    }

    return { removedFiles, removedSessions };
  }

  /** 自底向上删除空目录；遇到符号链接或非空目录立即停止 */
  private pruneEmptyDirs(dir: string): void {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(dir);
    } catch {
      return;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;

    let children: fs.Dirent[];
    try {
      children = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const child of children) {
      if (!child.isDirectory() || child.isSymbolicLink()) continue;
      const childPath = path.join(dir, child.name);
      const canonicalChild = resolveCanonicalPath(childPath);
      if (!isInsideRoot(this.root, canonicalChild)) continue;
      this.pruneEmptyDirs(childPath);
    }

    try {
      if (
        isInsideRoot(this.root, dir) &&
        fs.readdirSync(dir).length === 0
      ) {
        fs.rmdirSync(dir);
      }
    } catch {
      // 非空或权限不足时保留目录
    }
  }

  /**
   * 转换为 provider 内容块：
   * - 图片且 provider 支持图片 -> image(base64)；
   * - 文本类 -> resource(resource.text)，超长显式注明截断；
   * - 其他（PDF/ZIP/不支持图片的通道）-> resource_link(file:// 绝对路径)。
   * 本方法只读附件，不会向目标项目 cwd 复制任何文件。
   */
  public toProviderBlock(
    meta: AttachmentMeta,
    providerSupportsImages: boolean
  ): ProviderAttachmentBlock {
    const filePath = this.assertMetaFilePath(meta);
    const mime = normalizeMime(meta.mime);
    const uri = pathToFileURL(filePath).href;

    if (isImageMime(mime) && providerSupportsImages) {
      return {
        type: 'image',
        mimeType: mime,
        data: fs.readFileSync(filePath).toString('base64'),
      };
    }

    if (isTextMime(mime)) {
      const raw = fs.readFileSync(filePath, 'utf8');
      let text = raw;
      if (raw.length > MAX_INLINE_TEXT_CHARS) {
        text =
          raw.slice(0, MAX_INLINE_TEXT_CHARS) +
          `\n\n[附件内容已截断：原文共 ${raw.length} 个字符，此处只内联前 ${MAX_INLINE_TEXT_CHARS} 个字符；完整内容请通过上面的 URI 读取]`;
      }
      return {
        type: 'resource',
        resource: { uri, mimeType: mime, text },
      };
    }

    return {
      type: 'resource_link',
      uri,
      name: meta.name,
      mimeType: mime,
      size: meta.size,
    };
  }
}
