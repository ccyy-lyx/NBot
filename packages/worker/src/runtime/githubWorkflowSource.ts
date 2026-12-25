/**
 * 内置 coding_flow 的 GitHub 手动更新拉取（packages/worker）
 * 职责：
 * 1) 只从固定仓库 main 拉取 `AGENTS.md` 与 `.agents/**` 受管文件；
 * 2) 先取提交短号与文件树，再按提交 SHA 拉原始文件，保证同一次检查内容一致；
 * 3) 严格限制 15 秒总超时、5MB 总大小、1MB 单文件，并拒绝符号链接/子模块/路径穿越；
 * 4) 失败抛出带稳定错误码与中文人话的 GithubWorkflowError，绝不半套写入缓存。
 */
import { CODING_FLOW_REQUIRED_FILES } from '@nbot/shared';
import { inspectWorkflowReferences } from '../workflowReferences.js';

/** 便于测试注入的最小 fetch 形态（与 Node 全局 fetch 兼容） */
export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

/** 下载完成的单个受管文件 */
export interface GithubWorkflowFile {
  path: string;
  content: Buffer;
}

/** 一次 GitHub 检查得到的完整快照（尚未写缓存） */
export interface GithubWorkflowSnapshot {
  commitSha: string;
  treeSha: string;
  files: GithubWorkflowFile[];
  totalBytes: number;
}

export interface GithubWorkflowFetchOptions {
  /** 测试注入；默认使用 Node 全局 fetch。生产入口固定仓库与 main，不开放覆盖 */
  fetchImpl?: FetchLike;
  /** 整次检查总超时，默认 15 秒（含元数据与全部文件） */
  timeoutMs?: number;
  /** 总大小上限，默认 5MB */
  maxBytes?: number;
  /** 单文件上限，默认 1MB */
  maxFileBytes?: number;
  /** 文件下载并发数，默认 4 */
  concurrency?: number;
  /** 测试可注入的时间源 */
  now?: () => number;
}

/** 带稳定错误码与中文人话的 GitHub 拉取错误 */
export class GithubWorkflowError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'GithubWorkflowError';
    this.code = code;
  }
}

export const GITHUB_WORKFLOW_DEFAULT_REPO = 'ccyy-lyx/coding_flow';
export const GITHUB_WORKFLOW_DEFAULT_BRANCH = 'main';
export const GITHUB_WORKFLOW_DEFAULT_TIMEOUT_MS = 15_000;
export const GITHUB_WORKFLOW_DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
export const GITHUB_WORKFLOW_DEFAULT_MAX_FILE_BYTES = 1024 * 1024;

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_RAW_BASE = 'https://raw.githubusercontent.com';
const DEFAULT_CONCURRENCY = 4;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_MANAGED_FILES = 500;
const SHA_PATTERN = /^[0-9a-f]{40,64}$/i;
const WINDOWS_RESERVED_NAME_PATTERN =
  /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** 检测控制字符，避免 no-control-regex 规则并阻断路径注入 */
function hasControlCharacters(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** 校验单个相对路径片段，阻断 ../、绝对路径、盘符、反斜杠与 NUL */
function assertSafeWorkflowPath(relativePath: string): void {
  if (
    !relativePath ||
    relativePath.includes('\u0000') ||
    relativePath.includes('\\') ||
    relativePath.startsWith('/') ||
    /^[A-Za-z]:/.test(relativePath)
  ) {
    throw new GithubWorkflowError(
      'GITHUB_WORKFLOW_UNSAFE_PATH',
      `上游包含不安全路径，已拒绝：${relativePath}`
    );
  }
  for (const segment of relativePath.split('/')) {
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      hasControlCharacters(segment) ||
      /[<>:"|?*]/.test(segment) ||
      WINDOWS_RESERVED_NAME_PATTERN.test(segment) ||
      /[. ]$/.test(segment)
    ) {
      throw new GithubWorkflowError(
        'GITHUB_WORKFLOW_UNSAFE_PATH',
        `上游包含不安全路径，已拒绝：${relativePath}`
      );
    }
  }
}

/** 只同步顶层 AGENTS.md 与 .agents/ 下全部受管文件；其余内容直接忽略 */
function isManagedWorkflowPath(relativePath: string): boolean {
  return (
    relativePath === 'AGENTS.md' || relativePath.startsWith('.agents/')
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function timeoutError(): GithubWorkflowError {
  return new GithubWorkflowError(
    'GITHUB_WORKFLOW_TIMEOUT',
    '网络超时（15 秒），已保留当前版本'
  );
}

function networkError(): GithubWorkflowError {
  return new GithubWorkflowError(
    'GITHUB_WORKFLOW_NETWORK',
    '无法连接 GitHub，请检查网络后重试'
  );
}

/** 把 GitHub HTTP 状态映射为可读原因，避免把英文堆栈抛给设置页 */
function httpError(status: number, context: string): GithubWorkflowError {
  if (status === 403 || status === 429) {
    return new GithubWorkflowError(
      'GITHUB_WORKFLOW_RATE_LIMITED',
      'GitHub 接口限流或拒绝访问，请稍后重试'
    );
  }
  if (status === 404) {
    return new GithubWorkflowError(
      'GITHUB_WORKFLOW_NOT_FOUND',
      '仓库或 main 分支不存在'
    );
  }
  return new GithubWorkflowError(
    'GITHUB_WORKFLOW_UPSTREAM_ERROR',
    `GitHub 返回 HTTP ${status}（${context}）`
  );
}

function remainingMs(deadline: number, now: () => number): number {
  return deadline - now();
}

/** 浏览器/Node 的 AbortError、DOMException 与自定义超时都归为超时 */
function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

interface TimedResponse {
  response: Response;
  /** 清掉总超时计时器；必须在 body 读取完成后调用 */
  dispose: () => void;
}

/**
 * 单次请求带剩余总超时。
 * 关键：计时器保持到调用方读完 body 才释放，避免“响应头到了但 body 慢”绕过 15 秒限制。
 */
async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  deadline: number,
  now: () => number
): Promise<TimedResponse> {
  const remaining = remainingMs(deadline, now);
  if (remaining <= 0) throw timeoutError();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remaining);
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
  };

  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    return { response, dispose };
  } catch (err) {
    dispose();
    if (controller.signal.aborted || isAbortError(err)) throw timeoutError();
    throw networkError();
  }
}

/** 流式读取响应体并限制大小；Content-Length 与累计字节双重兜底 */
async function readResponseBuffer(
  response: Response,
  maxBytes: number,
  onTooLarge: () => GithubWorkflowError
): Promise<Buffer> {
  const contentLengthRaw = response.headers.get('content-length');
  if (contentLengthRaw) {
    const contentLength = Number(contentLengthRaw);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // 取消失败不掩盖大小超限错误
      }
      throw onTooLarge();
    }
  }

  const body = response.body;
  if (!body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw onTooLarge();
    return buffer;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw onTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 读取失败时锁可能已释放
    }
  }
  return Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk)),
    total
  );
}

/** 拉取并解析 JSON 元数据；坏包、超限与 HTTP 错误都给出稳定错误码 */
async function fetchJson(
  fetchImpl: FetchLike,
  url: string,
  deadline: number,
  now: () => number,
  context: string
): Promise<unknown> {
  const timed = await fetchWithTimeout(
    fetchImpl,
    url,
    {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'NBot-Worker',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    },
    deadline,
    now
  );
  try {
    if (!timed.response.ok) {
      throw httpError(timed.response.status, context);
    }
    const buffer = await readResponseBuffer(
      timed.response,
      MAX_JSON_BYTES,
      () =>
        new GithubWorkflowError(
          'GITHUB_WORKFLOW_BAD_PACKAGE',
          '上游元数据超过 2MB 上限'
        )
    );
    try {
      return JSON.parse(buffer.toString('utf8')) as unknown;
    } catch {
      throw new GithubWorkflowError(
        'GITHUB_WORKFLOW_BAD_PACKAGE',
        '上游返回的数据格式不正确'
      );
    }
  } catch (err) {
    if (err instanceof GithubWorkflowError) throw err;
    if (isAbortError(err)) throw timeoutError();
    throw networkError();
  } finally {
    timed.dispose();
  }
}

/** 按提交 SHA 拉原始文件，保证同一次检查不会混入 main 的新提交 */
async function fetchRawFile(
  fetchImpl: FetchLike,
  repo: string,
  commitSha: string,
  relativePath: string,
  maxFileBytes: number,
  deadline: number,
  now: () => number
): Promise<Buffer> {
  const encodedPath = relativePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const url = `${GITHUB_RAW_BASE}/${repo}/${commitSha}/${encodedPath}`;
  const timed = await fetchWithTimeout(
    fetchImpl,
    url,
    { headers: { 'User-Agent': 'NBot-Worker' } },
    deadline,
    now
  );
  try {
    if (!timed.response.ok) throw httpError(timed.response.status, relativePath);
    return await readResponseBuffer(timed.response, maxFileBytes, () =>
      new GithubWorkflowError(
        'GITHUB_WORKFLOW_FILE_TOO_LARGE',
        `上游单文件超过 1MB 上限：${relativePath}`
      )
    );
  } catch (err) {
    if (err instanceof GithubWorkflowError) throw err;
    if (isAbortError(err)) throw timeoutError();
    throw networkError();
  } finally {
    timed.dispose();
  }
}

/** 小并发池：避免 27 个文件串行拖过 15 秒，也避免瞬时打爆网络 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      for (;;) {
        const index = cursor++;
        if (index >= items.length) return;
        results[index] = await worker(items[index]);
      }
    }
  );
  await Promise.all(runners);
  return results;
}

interface GithubTreeEntry {
  path: string;
  type: string;
  mode: string | null;
  size: number | null;
}

/** 从 GitHub tree 响应中筛出受管文件，并在下载前完成路径与类型安全检查 */
function parseManagedTreeEntries(rawTree: unknown[]): GithubTreeEntry[] {
  const byPath = new Map<string, GithubTreeEntry>();
  const foldedPaths = new Set<string>();

  for (const rawEntry of rawTree) {
    const entry = asRecord(rawEntry);
    const relativePath = asString(entry?.path);
    if (!entry || !relativePath || !isManagedWorkflowPath(relativePath)) {
      continue;
    }

    const type = asString(entry.type);
    const mode = asString(entry.mode);
    if (type === 'tree') continue;

    assertSafeWorkflowPath(relativePath);

    if (type === 'commit' || mode === '160000') {
      throw new GithubWorkflowError(
        'GITHUB_WORKFLOW_SUBMODULE',
        `上游包含子模块，已拒绝：${relativePath}`
      );
    }
    if (mode === '120000') {
      throw new GithubWorkflowError(
        'GITHUB_WORKFLOW_SYMLINK',
        `上游包含符号链接，已拒绝：${relativePath}`
      );
    }
    if (type !== 'blob') {
      throw new GithubWorkflowError(
        'GITHUB_WORKFLOW_BAD_PACKAGE',
        `上游包含不支持的文件类型，已拒绝：${relativePath}`
      );
    }

    const size = typeof entry.size === 'number' && entry.size >= 0 ? entry.size : null;
    if (byPath.size >= MAX_MANAGED_FILES) {
      throw new GithubWorkflowError(
        'GITHUB_WORKFLOW_TOO_MANY_FILES',
        `上游受管文件超过 ${MAX_MANAGED_FILES} 个上限`
      );
    }
    const folded = relativePath.toLowerCase();
    if (byPath.has(relativePath) || foldedPaths.has(folded)) {
      throw new GithubWorkflowError(
        'GITHUB_WORKFLOW_BAD_PACKAGE',
        `上游文件清单包含重复路径：${relativePath}`
      );
    }
    foldedPaths.add(folded);
    byPath.set(relativePath, { path: relativePath, type, mode, size });
  }

  const entries = [...byPath.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  );
  const present = new Set(entries.map((entry) => entry.path));
  const missing = CODING_FLOW_REQUIRED_FILES.filter(
    (required) => !present.has(required)
  );
  if (missing.length > 0) {
    throw new GithubWorkflowError(
      'GITHUB_WORKFLOW_MISSING_CORE',
      `上游缺少 ${missing.length} 个必备核心文件（${missing.join('、')}）`
    );
  }

  return entries;
}

/**
 * 拉取固定仓库 main 的受管工作流快照（不写缓存、不切内存）。
 * 调用方拿到 files 后写入临时目录，再交给 WorkflowBundleMount.prepare 做二次校验与落盘。
 */
export async function fetchGithubWorkflowSnapshot(
  options: GithubWorkflowFetchOptions = {}
): Promise<GithubWorkflowSnapshot> {
  // 生产入口固定仓库与 main；不读取外部配置，避免被误传成任意 URL
  const repo = GITHUB_WORKFLOW_DEFAULT_REPO;
  const branch = GITHUB_WORKFLOW_DEFAULT_BRANCH;

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? GITHUB_WORKFLOW_DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? GITHUB_WORKFLOW_DEFAULT_MAX_BYTES;
  const maxFileBytes =
    options.maxFileBytes ?? GITHUB_WORKFLOW_DEFAULT_MAX_FILE_BYTES;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const now = options.now ?? Date.now;
  const deadline = now() + timeoutMs;

  // 1) 取 main 的提交短号与 tree SHA；提交 SHA 用于固定后续原始文件版本
  const commitPayload = await fetchJson(
    fetchImpl,
    `${GITHUB_API_BASE}/repos/${repo}/commits/${branch}`,
    deadline,
    now,
    'commits'
  );
  const commitRecord = asRecord(commitPayload);
  const commitSha = asString(commitRecord?.sha);
  const treeSha = asString(
    asRecord(asRecord(commitRecord?.commit)?.tree)?.sha
  );
  if (
    !commitSha ||
    !SHA_PATTERN.test(commitSha) ||
    !treeSha ||
    !SHA_PATTERN.test(treeSha)
  ) {
    throw new GithubWorkflowError(
      'GITHUB_WORKFLOW_BAD_PACKAGE',
      '上游返回的提交或文件树信息不完整'
    );
  }

  // 2) 取完整文件树；GitHub 截断时宁可失败也不做局部同步
  const treePayload = await fetchJson(
    fetchImpl,
    `${GITHUB_API_BASE}/repos/${repo}/git/trees/${treeSha}?recursive=1`,
    deadline,
    now,
    'trees'
  );
  const treeRecord = asRecord(treePayload);
  if (treeRecord?.truncated === true) {
    throw new GithubWorkflowError(
      'GITHUB_WORKFLOW_TREE_TRUNCATED',
      '上游文件树过大，无法完整读取'
    );
  }
  const rawTree = Array.isArray(treeRecord?.tree) ? treeRecord.tree : [];
  const entries = parseManagedTreeEntries(rawTree);

  const estimatedBytes = entries.reduce(
    (sum, entry) => sum + (entry.size ?? 0),
    0
  );
  if (estimatedBytes > maxBytes) {
    throw new GithubWorkflowError(
      'GITHUB_WORKFLOW_TOO_LARGE',
      '上游包体超过 5MB 上限'
    );
  }

  // 3) 按提交 SHA 下载受管文件；总大小与单文件上限同时兜底
  let totalBytes = 0;
  const files = await mapWithConcurrency(entries, concurrency, async (entry) => {
    if (entry.size !== null && entry.size > maxFileBytes) {
      throw new GithubWorkflowError(
        'GITHUB_WORKFLOW_FILE_TOO_LARGE',
        `上游单文件超过 1MB 上限：${entry.path}`
      );
    }
    const content = await fetchRawFile(
      fetchImpl,
      repo,
      commitSha,
      entry.path,
      maxFileBytes,
      deadline,
      now
    );
    if (content.length > maxFileBytes) {
      throw new GithubWorkflowError(
        'GITHUB_WORKFLOW_FILE_TOO_LARGE',
        `上游单文件超过 1MB 上限：${entry.path}`
      );
    }
    totalBytes += content.length;
    if (totalBytes > maxBytes) {
      throw new GithubWorkflowError(
        'GITHUB_WORKFLOW_TOO_LARGE',
        '上游包体超过 5MB 上限'
      );
    }
    return { path: entry.path, content };
  });

  const byPath = new Map(files.map((file) => [file.path, file.content]));
  const { missingFiles } = inspectWorkflowReferences((file) => byPath.get(file)?.toString('utf8'));
  if (missingFiles.length > 0) {
    throw new GithubWorkflowError(
      'GITHUB_WORKFLOW_BAD_PACKAGE',
      `上游工作流缺少或无法读取必备文件（${missingFiles.join('、')}），已保留当前版本`
    );
  }
  return { commitSha, treeSha, files, totalBytes };
}
