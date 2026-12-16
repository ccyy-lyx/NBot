/**
 * B3-8：仓库规则文件只读扫描（packages/worker）
 * 规则正文仅在本机临时读取并比较；线上只传经脱敏的路径、时间、关系和固定摘要。
 */
import fs from 'node:fs/promises';
import { constants, lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import {
  CONTEXT_PROJECT_HINTS, CONTEXT_ROOT_FILES, CONTEXT_RULE_DIRS, CONTEXT_SCAN_LIMITS,
  ContextAddonSchema, ContextRulePathSchema, contextRuleId,
  type CodeContextFileDto, type CodeContextScanDto, type ContextFailure, type ContextScanRequest,
  type ContextScanSummary, type RuleRelation, type RuleSummary, type SkipReason, type Topic, type WorkflowItemId,
} from '@nbot/shared';
import type { PathGuard } from '../pathGuard.js';
import type { LoadedWorkflowBundle } from '../workflowEngine.js';

const ROOT_FILES = CONTEXT_ROOT_FILES;
const RULE_DIRS = CONTEXT_RULE_DIRS;
const MAX_FILES = CONTEXT_SCAN_LIMITS.files;

async function addFile(
  cwd: string,
  absolutePath: string,
  files: CodeContextFileDto[]
): Promise<void> {
  if (files.length >= MAX_FILES) return;
  try {
    const stat = await fs.lstat(absolutePath);
    if (!stat.isFile()) return;
    files.push({
      path: absolutePath,
      relativePath: path.relative(cwd, absolutePath).replaceAll('\\', '/'),
      size: stat.size,
      mtime: stat.mtime.toISOString(),
    });
  } catch {
    // 文件不存在/无权限时跳过
  }
}

async function addDirectory(
  cwd: string,
  relativeDir: string,
  files: CodeContextFileDto[]
): Promise<void> {
  const directory = path.join(cwd, relativeDir);
  try {
    const entries = await fs.readdir(directory, {
      withFileTypes: true,
      encoding: 'utf8',
    });
    for (const entry of entries) {
      if (files.length >= MAX_FILES) return;
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      await addFile(cwd, path.join(directory, entry.name), files);
    }
  } catch {
    // 目录不存在/无权限时跳过
  }
}

const PROJECT_PATH_HINTS = ['AGENTS.md', '.agents/rules/项目基线.md'] as const;

function sameResolvedPath(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * 项目路径提示的只读无链接探测：逐级确认不是软链/junction 且在授权范围内。
 * 任一层身份无法确认时省略该提示，避免把授权外或链接目标路径发给助手。
 */
export function probeProjectPathHints(
  cwd: string,
  guard?: PathGuard,
  stillAuthorized?: () => boolean
): string[] {
  try {
    if (!cwd.trim() || !path.isAbsolute(cwd)) return [];
    const requestedRoot = path.resolve(cwd);
    if (guard && (!guard.isPathAuthorized(requestedRoot) || (stillAuthorized && !stillAuthorized()))) return [];
    const drive = path.parse(requestedRoot).root;
    let cursor = drive;
    for (const segment of path.relative(drive, requestedRoot).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, segment);
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return [];
    }
    if (!sameResolvedPath(realpathSync(requestedRoot), requestedRoot)) return [];
    const verified: string[] = [];
    for (const relativePath of PROJECT_PATH_HINTS) {
      try {
        const segments = relativePath.split('/');
        let full = requestedRoot;
        let valid = true;
        for (const [index, segment] of segments.entries()) {
          full = path.join(full, segment);
          const stat = lstatSync(full);
          if (stat.isSymbolicLink() || (index < segments.length - 1 ? !stat.isDirectory() : !stat.isFile())) {
            valid = false;
            break;
          }
        }
        if (!valid || !sameResolvedPath(realpathSync(full), full)) continue;
        if (guard && (!guard.isPathAuthorized(full) || (stillAuthorized && !stillAuthorized()))) return [];
        verified.push(relativePath);
      } catch {
        // 不存在的候选按缺省省略；不可访问或链接同样不提示
      }
    }
    return verified;
  } catch {
    return [];
  }
}

export async function scanContextFiles(cwd: string): Promise<CodeContextScanDto> {
  const resolved = path.resolve(cwd);
  const files: CodeContextFileDto[] = [];
  for (const relative of ROOT_FILES) {
    await addFile(resolved, path.join(resolved, relative), files);
  }
  for (const relative of RULE_DIRS) {
    await addDirectory(resolved, relative, files);
  }
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return {
    cwd: resolved,
    files,
    scannedAt: new Date().toISOString(),
  };
}

/** Context RPC 只回固定失败码，异常中的本地路径留在 Worker。 */
export class ContextScanError extends Error {
  constructor(readonly failure: ContextFailure) { super(failure); }
}

/** 上下文扫描使用的受限文件系统入口；测试可包装后注入延迟、计数或精确时序故障。 */
export interface ContextScanDirHandle {
  read(): Promise<{ name: string; isDirectory(): boolean; isFile(): boolean } | null>;
  close(): Promise<void>;
}
export interface ContextScanFileHandle {
  stat(): Promise<BigIntStats>;
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}
export interface ContextScanIo {
  lstat(target: string): Promise<BigIntStats>;
  realpath(target: string): Promise<string>;
  opendir(target: string): Promise<ContextScanDirHandle>;
  open(target: string, flags: number): Promise<ContextScanFileHandle>;
}

/** 生产默认 IO：全部只读、限制为 bigint 元数据并且不执行任何外部程序。 */
export function createContextScanIo(): ContextScanIo {
  return {
    lstat: (target) => fs.lstat(target, { bigint: true }),
    realpath: (target) => fs.realpath(target),
    opendir: async (target) => {
      const handle = await fs.opendir(target, { encoding: 'utf8' });
      return {
        read: () => handle.read(),
        close: () => handle.close(),
      };
    },
    open: async (target, flags) => {
      const handle = await fs.open(target, flags);
      return {
        stat: () => handle.stat({ bigint: true }),
        read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
        close: () => handle.close(),
      };
    },
  };
}

/** 受控插桩点：在授权后固定锚点前、打开目录/文件前与读前触发，用于验证 TOCTOU 窗口仍被拒绝。 */
export interface ContextScanHooks {
  afterAuthorize?(): void | Promise<void>;
  beforeDirectoryOpen?(directory: string): void | Promise<void>;
  beforeDirectoryRead?(directory: string): void | Promise<void>;
  beforeFileOpen?(target: string): void | Promise<void>;
  beforeFileRead?(target: string): void | Promise<void>;
}

export interface ContextScanOptions {
  /** 取消信号：停机、断线或授权同步变化时由 Worker 传入。 */
  signal?: AbortSignal;
  /** 绝对截止时间（performance.now() 基准），缺省为开始时加 5 秒。 */
  deadline?: number;
  io?: ContextScanIo;
  hooks?: ContextScanHooks;
}

const limits = CONTEXT_SCAN_LIMITS;
const sameNode = (a: BigIntStats, b: BigIntStats) => a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
const sameNodeValues = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) =>
  a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
const sameFile = (a: BigIntStats, b: BigIntStats) => sameNode(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const unreadable = (reason: SkipReason) => Object.assign(new Error(reason), { skipReason: reason });
const skipReason = (error: unknown) => (error as { skipReason?: SkipReason }).skipReason ?? 'inaccessible';

type ClaimConstraint = { kind: 'exact'; days: number };
type Claim = { topic: Topic; object: string; range: 'all'; polarity: boolean; constraint: ClaimConstraint | null };

const required = /\b(?:run|must|always|required|require|keep|retain|preserve|format)\b|运行|执行|必须|应当|务必|保留|使用/i;
const forbidden = /\b(?:do not|don't|must not|never|no|without|prohibited|disable)\b|不得|严禁|禁止|不要|不(?:应|可|能|得|必|运行|执行|保留|测试|检查)/i;
const topics: Array<[Topic, RegExp]> = [
  ['precommit_check', /(?:提交前|提交之前|before (?:committing|(?:a |every )?commit)|pre[- ]commit)/i],
  ['log_retention', /(?:保留|保存|清理|删除|retain|keep|preserve|purge|delete).{0,35}(?:日志|\blogs?\b)|(?:日志|\blogs?\b).{0,35}(?:保留|保存|清理|删除|retain|keep|preserve|purge|delete)/i],
  ['formatting', /(?:prettier|格式化|\b(?:formatter|formatting)\b)/i],
  ['testing', /(?:测试|\btests?\b).{0,90}(?:验证|通过|完成|pass|before|completion)|(?:完成|运行|执行|run|pass|before).{0,90}(?:测试|\btests?\b)/i],
  ['workspace_writes', /(?:工作区|项目目录|workspace|project directory).{0,50}(?:写入|修改|\b(?:write|modify)\b)|(?:写入|修改|\b(?:write|modify)\b).{0,50}(?:工作区|项目目录|workspace|project directory)/i],
];

/** 中文简单数字（一～九十九）转数值；无法确认时返回 null。 */
function parseChineseNumber(raw: string): number | null {
  const digits: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw);
  if (raw === '十') return 10;
  if (raw.length === 1) return digits[raw] ?? null;
  if (raw.includes('十')) {
    const [tens, ones] = raw.split('十');
    const left = tens ? digits[tens] : 1;
    const right = ones ? digits[ones] : 0;
    if (left === undefined || right === undefined) return null;
    return left * 10 + right;
  }
  return null;
}

/** 规范化能确认单位与数值的保留期；月/年等不等长单位或上下限句一律标记为不确定。 */
function parseRetentionConstraint(line: string): { constraint: ClaimConstraint | null; uncertain: boolean } {
  const bounded = /(?:至少|最少|不低于|不少于|at\s+least|minimum|min\.?|最多|至多|不超过|不高于|at\s+most|maximum|max\.?)/i.test(line);
  const match = /([0-9]+|[一二两三四五六七八九十]+)\s*(天|日|周|星期|个月|月|年|days?|weeks?|months?|years?|d|w)(?![A-Za-z])/iu.exec(line);
  if (!match) {
    return { constraint: null, uncertain: bounded || /(?:恰好|正好|精确|exactly)/i.test(line) };
  }
  if (bounded) return { constraint: null, uncertain: true };
  const value = parseChineseNumber(match[1]);
  if (value === null || value <= 0) return { constraint: null, uncertain: true };
  const unit = match[2].toLowerCase();
  let days: number | null = null;
  if (unit === '天' || unit === '日' || /^(?:days?|d)$/.test(unit)) days = value;
  else if (unit === '周' || unit === '星期' || /^(?:weeks?|w)$/.test(unit)) days = value * 7;
  if (days === null || days <= 0 || days > 36_500) return { constraint: null, uncertain: true };
  return { constraint: { kind: 'exact', days }, uncertain: false };
}

type LogObject = 'audit_log' | 'access_log' | 'log';

/** 日志对象短语允许出现的命令/否定/量词等非修饰词；长词在前避免被短词截断。 */
const LOG_PREFIX_NOISE_ZH = /(?:不允许|不可以|不得|不要|不能|不可|不应|不准|不许|严禁|禁止|必须|应当|应该|务必|需要|均须|均需|一律|始终|总是|仍然|同时|并且|保留|留存|保存|清理|删除|清除|销毁|记录|所有|全部|任何|一切|各类|各种|每个|每一个|这些|那些|这个|那个|对于|关于|均|都|需|要|的|将|把|对|在|中|内|里|并|且|该|此)/g;
const LOG_PREFIX_NOISE_EN = /\b(?:do\s+not|don't|does\s+not|must\s+not|should\s+not|shall\s+not|cannot|can't|never|always|must|should|shall|required|require|requires|need|needs|keep|kept|retain|retained|retaining|preserve|preserved|preserving|save|saved|saving|purge|purged|purging|delete|deleted|deleting|remove|removed|removing|record|recorded|all|any|every|each|the|a|an|this|that|these|those|our|its|is|are|was|were|be|been|being|to|do|does|did|not|no|without|can|will|would|may|might|it|they|we|you)\b/gi;
const LOG_AFTER_ZH = /^(?:保留|保存|留存|清理|删除|清除|销毁|必须|应当|应该|务必|需要|需|要|严禁|禁止|不得|不要|不能|不允许|不可|不应|不准|不许|至少|最少|不低于|不少于|最多|至多|不超过|不高于|恰好|正好|精确|均|都|一律|始终|总是|等|的|在|于|中|内|里|记录|由|按|被|可|可以)/;
const LOG_AFTER_EN = new Set([
  'must', 'should', 'shall', 'are', 'is', 'was', 'were', 'will', 'would', 'can',
  'cannot', "can't", 'do', 'does', 'did', 'not', 'never', 'to', 'be', 'been',
  'retained', 'kept', 'preserved', 'purged', 'deleted', 'removed', 'for', 'by',
  'in', 'on', 'with', 'from', 'that', 'which', 'when', 'if', 'unless', 'only',
]);

/**
 * 解析日志对象短语：仅确认无修饰泛指日志、审计日志、访问日志。
 * 未知修饰、多对象、范围/条件不明或更长词包裹均返回 null，由上层记为部分未检查。
 */
function logObjectOf(line: string): { object: LogObject; certain: boolean } | null {
  const matches = [...line.matchAll(/日志|\blogs?\b/gi)];
  if (matches.length !== 1) return null;
  const match = matches[0]!;
  const token = match[0];
  const index = match.index ?? 0;
  const separators = ['，', ',', '。', '；', ';', '：', ':', '！', '!', '？', '?'];
  let clauseStart = 0;
  for (const separator of separators) {
    const position = line.lastIndexOf(separator, Math.max(index - 1, 0));
    if (position >= 0 && position < index && position + 1 > clauseStart) clauseStart = position + 1;
  }
  let clauseEnd = line.length;
  for (const separator of separators) {
    const position = line.indexOf(separator, index + token.length);
    if (position >= 0 && position < clauseEnd) clauseEnd = position;
  }
  const before = line.slice(clauseStart, index);
  const rest = line.slice(index + token.length, clauseEnd).trimStart();
  if (token === '日志') {
    if (/^[A-Za-z]/.test(rest)) return null;
    if (/^[\u4e00-\u9fff]/.test(rest) && !LOG_AFTER_ZH.test(rest)) return null;
  } else {
    if (/^[\u4e00-\u9fff]/.test(rest)) return null;
    const nextWord = /^([A-Za-z]+)/.exec(rest)?.[1]?.toLowerCase();
    if (nextWord && !LOG_AFTER_EN.has(nextWord)) return null;
  }
  const remaining = before
    .replace(LOG_PREFIX_NOISE_ZH, ' ')
    .replace(LOG_PREFIX_NOISE_EN, ' ')
    .replace(/[\s"'`()[\]{}<>:：,，。；;!?！？/\\|_-]+/g, '')
    .toLowerCase();
  if (!remaining) return { object: 'log', certain: true };
  if (remaining === '审计' || remaining === 'audit') return { object: 'audit_log', certain: true };
  if (remaining === '访问' || remaining === 'access') return { object: 'access_log', certain: true };
  return null;
}

function logPolarityOf(line: string): boolean {
  // 否定删除等同要求保留；明确禁止保留或要求清理才算反向断言。
  const deleteNegated = /(?:不得|禁止|不要|不能|严禁|不允许)\s*(?:清理|删除)|(?:must\s+not|do\s+not|never|don't)\s+(?:purge|delete)/i.test(line);
  const deletePositive = !deleteNegated && /(?:清理|删除|\b(?:purge|delete)\b)/i.test(line);
  const retainForbidden = /(?:不得|禁止|不要|不能|严禁|不允许)[^。；\n]{0,12}(?:保留|保存|记录)|(?:do\s+not|don't|must\s+not|never|cannot|can't)\s+(?:retain|keep|preserve)|(?:no|without)\s+(?:retaining|keeping|preserving)/i.test(line);
  return !(retainForbidden || deletePositive);
}

const sameConstraint = (left: Claim['constraint'], right: Claim['constraint']) => {
  if (left === null || right === null) return left === right;
  return left.kind === right.kind && left.days === right.days;
};

const claimKey = (claim: Claim) => JSON.stringify([claim.topic, claim.object, claim.range, claim.polarity, claim.constraint]);

/** 只识别有明确断言的条目。主题对应固定对象，限定条件、上下限或未识别语法一律保守略过。 */
function parseClaims(body: string): { claims: Claim[]; unknown: boolean; unknownScope: boolean } {
  const claims: Claim[] = [];
  let unknown = false;
  let unknownScope = false;
  let fence = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim().replace(/^(?:[-*+]\s+|\d+\.\s+)/, '').replaceAll('**', '');
    if (/^(?:```|~~~)/.test(line)) { fence = !fence; unknown = true; continue; }
    if (fence || !line || line.startsWith('#')) continue;
    // 通用包的这条规则专指生产调试输出，和普通日志保留策略分别比较。
    if (/^(?:严禁|禁止)[^。；]{0,20}生产代码保留调试打印(?:垃圾)?(?:[、。；]|$)|^生产代码(?:不得|禁止)保留调试打印[。；]?$/u.test(line)) {
      const claim: Claim = { topic: 'log_retention', object: 'production_debug_output', range: 'all', polarity: false, constraint: null };
      if (!claims.some((item) => claimKey(item) === claimKey(claim))) claims.push(claim);
      continue;
    }
    const candidates = topics.filter(([, pattern]) => pattern.test(line));
    if (!candidates.length) {
      unknown = true;
      continue;
    }
    if (candidates.length > 1) {
      // 一行命中多个主题时无法证明各断言的独立范围，整体保守略过。
      unknown = true;
      if (candidates.some(([candidate]) => candidate === 'log_retention')) unknownScope = true;
      continue;
    }
    const [topic] = candidates[0]!;
    const conditional = /\b(?:unless|except|only|if|when)\b|仅限|除非|如果|特定|某些|部分|若干|视情况|视场景|一般情况下|目录下|\*\*\/|`[^`]*[/\\][^`]*`/i.test(line);
    const retention = topic === 'log_retention' ? parseRetentionConstraint(line) : { constraint: null, uncertain: false };
    if (line.length > 240 || conditional || retention.uncertain ||
        (!required.test(line) && !forbidden.test(line)) ||
        (topic === 'precommit_check' && !/检查|验证|测试|\b(?:checks?|tests?|lint|typecheck)\b/i.test(line))) {
      unknown = true;
      continue;
    }
    // 日志对象区分无修饰泛指、审计与访问；未知修饰或多对象不得退化为泛指日志。
    let object: string;
    if (topic === 'precommit_check') {
      object = /\b(?:lint|typecheck)\b|类型检查|格式检查|测试|\btests?\b/i.exec(line)?.[0].toLowerCase() ?? topic;
    } else if (topic === 'log_retention') {
      const parsedObject = logObjectOf(line);
      if (!parsedObject) {
        unknown = true;
        unknownScope = true;
        continue;
      }
      object = parsedObject.object;
    } else {
      object = topic;
    }
    // 删除/禁止保留属于相反断言。
    const polarity = topic === 'log_retention' ? logPolarityOf(line) : !forbidden.test(line);
    const claim: Claim = { topic, object, range: 'all', polarity, constraint: retention.constraint };
    if (!claims.some((item) => claimKey(item) === claimKey(claim))) claims.push(claim);
  }
  return { claims, unknown, unknownScope };
}

/** 助手专有文件仅在相应助手使用。未确认 frontmatter 范围时只报告文件。 */
function classifyRule(relativePath: string, text: string, agent: ContextScanRequest['agentId']): {
  scope: RuleSummary['scope']; applicable: boolean; body: string;
} {
  if (relativePath.startsWith('.cursor/rules/')) {
    const header = /^\uFEFF?---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    const glob = header?.[1].split(/\r?\n/).find((line) => /^globs:/.test(line))?.slice('globs:'.length).trim();
    const global = header && /^alwaysApply:[ \t]*true[ \t]*$/m.test(header[1]) &&
      (glob === undefined || glob === '' || glob === '[]' || glob === '""' || glob === "''");
    return global ? { scope: 'agent', applicable: agent === 'cursor', body: text.slice(header[0].length) }
      : { scope: 'unknown', applicable: false, body: text };
  }
  if (/^\uFEFF?---\s*\r?\n/.test(text)) return { scope: 'unknown', applicable: false, body: text };
  if (relativePath === 'CLAUDE.md') return { scope: 'agent', applicable: agent === 'claude', body: text };
  if (relativePath === 'GEMINI.md') return { scope: 'agent', applicable: agent === 'agy', body: text };
  if (['.windsurfrules', '.clinerules', '.github/copilot-instructions.md'].includes(relativePath)) {
    return { scope: 'agent', applicable: false, body: text };
  }
  if (relativePath.startsWith('.agent/rules/')) return { scope: 'unknown', applicable: false, body: text };
  return { scope: 'project', applicable: true, body: text };
}

/** 授权范围内的只读、有预算摘要扫描。正文仅用于本次 Worker 内存比较。 */
export async function scanSessionContext(
  request: ContextScanRequest, guard: PathGuard, bundle: LoadedWorkflowBundle, stillAuthorized: () => boolean,
  options: ContextScanOptions = {},
): Promise<ContextScanSummary> {
  const requestedRoot = path.resolve(request.cwd);
  const io = options.io ?? createContextScanIo();
  const hooks = options.hooks;
  const deadline = options.deadline ?? (performance.now() + limits.durationMs);
  const signal = options.signal;
  const assertTime = () => {
    if (performance.now() >= deadline) throw new ContextScanError('CONTEXT_SCAN_TIMEOUT');
    if (signal?.aborted) throw new ContextScanError(String(signal.reason) === 'timeout' ? 'CONTEXT_SCAN_TIMEOUT' : 'CONTEXT_DIR_FORBIDDEN');
  };
  // 每次文件系统异步调用前后都检查绝对截止时间与取消信号，慢目录不能被记成预算内成功。
  const boundary = async <T>(operation: () => Promise<T>): Promise<T> => {
    assertTime();
    try {
      const result = await operation();
      assertTime();
      return result;
    } catch (error) {
      assertTime();
      throw error;
    }
  };
  // 打开资源类调用若在返回后才发现超时，必须先关闭句柄再抛错，避免泄漏目录或文件句柄。
  const openResource = async <T extends { close(): Promise<void> }>(operation: () => Promise<T>): Promise<T> => {
    assertTime();
    let resource: T;
    try {
      resource = await operation();
    } catch (error) {
      assertTime();
      throw error;
    }
    try {
      assertTime();
      return resource;
    } catch (error) {
      await resource.close().catch(() => undefined);
      throw error;
    }
  };
  const runHook = async (hook: ((target: string) => void | Promise<void>) | undefined, target: string) => {
    if (!hook) { assertTime(); return; }
    await boundary(async () => { await hook(target); });
  };
  const authSnapshot = guard.snapshot();
  const checkAuthorization = () => {
    if (!stillAuthorized() || !path.isAbsolute(request.cwd) || guard.getAuthorizationGeneration() !== authSnapshot.generation) {
      throw new ContextScanError('CONTEXT_DIR_FORBIDDEN');
    }
  };
  const walkAlias = async (): Promise<{ canonical: string; stat: BigIntStats }> => {
    const drive = path.parse(requestedRoot).root;
    let current = drive;
    let stat = await boundary(() => io.lstat(current));
    for (const segment of path.relative(drive, requestedRoot).split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      stat = await boundary(() => io.lstat(current));
      if (stat.isSymbolicLink()) throw unreadable('linked');
      if (!stat.isDirectory()) throw unreadable('inaccessible');
    }
    const canonical = await boundary(() => io.realpath(requestedRoot));
    return { canonical, stat };
  };

  assertTime();
  checkAuthorization();
  await boundary(async () => { await hooks?.afterAuthorize?.(); });
  assertTime();
  checkAuthorization();

  let root: string;
  let rootIdentity: { dev: bigint; ino: bigint };
  let matchedRoot: NonNullable<ReturnType<typeof authSnapshot.findRoot>>;
  const ancestorIdentities = new Map<string, { dev: bigint; ino: bigint }>();
  try {
    const anchor = await walkAlias();
    root = anchor.canonical;
    const canonicalStat = sameResolvedPath(root, requestedRoot)
      ? anchor.stat : await boundary(() => io.lstat(root));
    if (anchor.stat.isSymbolicLink() || canonicalStat.isSymbolicLink() ||
        !anchor.stat.isDirectory() || !canonicalStat.isDirectory() ||
        anchor.stat.ino === 0n || !sameNode(anchor.stat, canonicalStat)) {
      throw unreadable('linked');
    }
    // 首次固定规范根后，立刻用同一授权快照验证它属于真实授权根并记录根物理身份。
    const matched = authSnapshot.findRoot(root);
    if (!matched || matched.dev === null || matched.ino === null || matched.ino === 0n) {
      throw new ContextScanError('CONTEXT_DIR_FORBIDDEN');
    }
    matchedRoot = matched;
    const matchedStat = matchedRoot.canonical === root
      ? canonicalStat : await boundary(() => io.lstat(matchedRoot.canonical));
    if (matchedStat.isSymbolicLink() || !matchedStat.isDirectory() ||
        matchedStat.dev !== matchedRoot.dev || matchedStat.ino !== matchedRoot.ino) {
      throw new ContextScanError('CONTEXT_DIR_FORBIDDEN');
    }
    const canonicalReal = await boundary(() => io.realpath(root));
    if (!sameResolvedPath(canonicalReal, root)) throw unreadable('linked');
    rootIdentity = { dev: canonicalStat.dev, ino: canonicalStat.ino };
    // 授权根到扫描根之间的每级目录身份都固定；通常扫描根本身就是授权根。
    if (!sameResolvedPath(matchedRoot.canonical, root)) {
      const relativeFromRoot = path.relative(matchedRoot.canonical, root);
      if (relativeFromRoot === '..' || relativeFromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeFromRoot)) {
        throw new ContextScanError('CONTEXT_DIR_FORBIDDEN');
      }
      let cursor = matchedRoot.canonical;
      ancestorIdentities.set(cursor, { dev: matchedStat.dev, ino: matchedStat.ino });
      for (const segment of relativeFromRoot.split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, segment);
        const step = await boundary(() => io.lstat(cursor));
        if (step.isSymbolicLink() || !step.isDirectory() || step.ino === 0n) throw unreadable('linked');
        const real = await boundary(() => io.realpath(cursor));
        if (!sameResolvedPath(real, cursor)) throw unreadable('linked');
        if (sameResolvedPath(cursor, root)) {
          if (!sameNodeValues(rootIdentity, { dev: step.dev, ino: step.ino })) throw unreadable('linked');
        } else {
          ancestorIdentities.set(cursor, { dev: step.dev, ino: step.ino });
        }
      }
    }
  } catch (error) {
    if (error instanceof ContextScanError) throw error;
    throw new ContextScanError(skipReason(error) === 'linked' ? 'CONTEXT_DIR_FORBIDDEN' : 'CONTEXT_DIR_UNAVAILABLE');
  }

  const directoryIdentities = new Map<string, { dev: bigint; ino: bigint }>();
  directoryIdentities.set(root, rootIdentity);

  /** 复验 alias、规范根、授权根及受保护祖先物理身份与授权代际；任何不确定都拒绝继续。 */
  const verifyAnchor = async (): Promise<BigIntStats> => {
    assertTime();
    checkAuthorization();
    const rootStat = await boundary(() => io.lstat(root!));
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory() ||
        !sameNodeValues(rootIdentity!, { dev: rootStat.dev, ino: rootStat.ino })) {
      throw new ContextScanError('CONTEXT_DIR_FORBIDDEN');
    }
    const matchedStat = matchedRoot!.canonical === root
      ? rootStat : await boundary(() => io.lstat(matchedRoot!.canonical));
    if (matchedStat.isSymbolicLink() || !matchedStat.isDirectory() ||
        matchedStat.dev !== matchedRoot!.dev || matchedStat.ino !== matchedRoot!.ino) {
      throw new ContextScanError('CONTEXT_DIR_FORBIDDEN');
    }
    for (const [directory, identity] of ancestorIdentities) {
      const stat = await boundary(() => io.lstat(directory));
      if (stat.isSymbolicLink() || !stat.isDirectory() || !sameNodeValues(identity, { dev: stat.dev, ino: stat.ino })) {
        throw new ContextScanError('CONTEXT_DIR_FORBIDDEN');
      }
    }
    // alias 必须以同一物理身份指向已固定的规范根；短路径、大小写或链接替换都会在这里暴露。
    const aliasStat = sameResolvedPath(requestedRoot, root) ? rootStat : await boundary(() => io.lstat(requestedRoot));
    if (aliasStat.isSymbolicLink() || !aliasStat.isDirectory() ||
        !sameNodeValues(rootIdentity!, { dev: aliasStat.dev, ino: aliasStat.ino })) {
      throw new ContextScanError('CONTEXT_DIR_FORBIDDEN');
    }
    if (!authSnapshot.isAuthorizedCanonical(root)) throw new ContextScanError('CONTEXT_DIR_FORBIDDEN');
    checkAuthorization();
    return rootStat;
  };

  /** 逐级确认目标路径无链接、身份与记录一致且规范路径仍在授权根内。 */
  const inspectPath = async (target: string, directory: boolean): Promise<BigIntStats> => {
    const rootStat = await verifyAnchor();
    const relative = path.relative(root, target);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw unreadable('linked');
    const segments = relative ? relative.split(path.sep) : [];
    const cursorStart = root;
    let cursor = cursorStart;
    let stat = rootStat;
    if (stat.isSymbolicLink() || !stat.isDirectory() ||
        !sameNodeValues(rootIdentity, { dev: stat.dev, ino: stat.ino })) throw unreadable('linked');
    for (const [index, segment] of segments.entries()) {
      cursor = path.join(cursor, segment);
      stat = await boundary(() => io.lstat(cursor));
      if (stat.isSymbolicLink()) throw unreadable('linked');
      const expectDirectory = directory || index < segments.length - 1;
      if (expectDirectory ? !stat.isDirectory() : !stat.isFile()) throw unreadable('inaccessible');
      // 根路径已固定为规范真实路径；每级父目录均按设备/文件 ID 复验且非链接，因此拼接出的规范路径不会逃逸。
      if (expectDirectory) {
        if (stat.ino === 0n) throw unreadable('linked');
        const recorded = directoryIdentities.get(cursor);
        if (recorded && !sameNodeValues(recorded, { dev: stat.dev, ino: stat.ino })) throw unreadable('linked');
        if (!recorded) directoryIdentities.set(cursor, { dev: stat.dev, ino: stat.ino });
      }
    }
    if (!authSnapshot.isAuthorizedCanonical(cursor)) throw new ContextScanError('CONTEXT_DIR_FORBIDDEN');
    checkAuthorization();
    return stat;
  };

  const files: RuleSummary[] = [];
  const checked = new Set<string>();
  const skipped: ContextScanSummary['skipped'] = [];
  const candidates = new Set<string>(ROOT_FILES);
  const relations: RuleRelation[] = [];
  const rules: Array<{ rule: RuleSummary; claims: Claim[] }> = [];
  const verifiedPaths = new Set<string>();
  let entries = 0;
  let remaining = limits.totalBytes as number;
  const skip = (reason: SkipReason, relativePath: string | null = null) => {
    if (skipped.length < limits.reasons) skipped.push({ relativePath, reason });
  };

  for (const dir of RULE_DIRS) {
    assertTime();
    checkAuthorization();
    if (entries >= limits.directoryEntries) { skip('budget'); break; }
    const directory = path.join(root, dir);
    try {
      await runHook(hooks?.beforeDirectoryOpen, directory);
      assertTime();
      // 目录打开前复验路径、身份和授权，再真正打开枚举句柄。
      const identity = await inspectPath(directory, true);
      const handle = await openResource(() => io.opendir(directory));
      try {
        const opened = await inspectPath(directory, true);
        if (!sameNode(identity, opened)) throw unreadable('linked');
        while (entries < limits.directoryEntries) {
          assertTime();
          await runHook(hooks?.beforeDirectoryRead, directory);
          const current = await inspectPath(directory, true);
          if (!sameNode(identity, current)) throw unreadable('linked');
          const entry = await boundary(() => handle.read());
          if (!entry) break;
          entries++;
          const relativePath = `${dir}/${entry.name}`;
          if (entry.isDirectory() || entry.name.startsWith('.')) continue;
          if (!ContextRulePathSchema.safeParse(relativePath).success) { skip('unsupported_format'); continue; }
          candidates.add(relativePath);
        }
        if (entries >= limits.directoryEntries) { skip('budget', dir); break; }
      } finally {
        await handle.close().catch(() => undefined);
        assertTime();
      }
      checked.add(dir);
    } catch (error) {
      if (error instanceof ContextScanError) throw error;
      if (errorCode(error) !== 'ENOENT') skip(skipReason(error), dir);
    }
  }

  const readRule = async (relativePath: string): Promise<{ bytes: Buffer; stat: BigIntStats; readAt: string }> => {
    const target = path.join(root, relativePath);
    assertTime();
    // 打开前受控窗口再次复验；目录、根或别名被替换时在这里拒绝，绝不触发文件打开。
    await runHook(hooks?.beforeFileOpen, target);
    assertTime();
    checkAuthorization();
    const listed = await inspectPath(target, false);
    if (listed.size > BigInt(limits.fileBytes)) throw unreadable('oversize');
    const size = Number(listed.size);
    if (size > remaining) throw unreadable('budget');
    const noFollow = process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await openResource(() => io.open(target, constants.O_RDONLY | noFollow));
    try {
      const opened = await boundary(() => handle.stat());
      assertTime();
      checkAuthorization();
      // 打开后立即核对句柄 fstat 身份与先前路径身份；读取前循环还会再次复验路径与句柄。
      if (!opened.isFile() || !sameFile(listed, opened)) throw unreadable('linked');
      verifiedPaths.add(relativePath);
      const bytes = Buffer.alloc(size);
      for (let offset = 0; offset < size;) {
        assertTime();
        checkAuthorization();
        await runHook(hooks?.beforeFileRead, target);
        assertTime();
        checkAuthorization();
        // 每次读取前复验别名/根/中间路径/文件身份与授权代际，句柄身份也必须仍与打开时一致。
        const currentPath = await inspectPath(target, false);
        const currentHandle = await boundary(() => handle.stat());
        if (!sameFile(opened, currentHandle) || !sameFile(opened, currentPath)) throw unreadable('linked');
        const { bytesRead } = await boundary(() => handle.read(bytes, offset, Math.min(size - offset, 8192), offset));
        if (!bytesRead) throw unreadable('inaccessible');
        offset += bytesRead;
        remaining -= bytesRead;
      }
      assertTime();
      const readAt = new Date().toISOString();
      checkAuthorization();
      const finalPath = await inspectPath(target, false);
      const finalHandle = await boundary(() => handle.stat());
      if (!sameFile(opened, finalHandle) || !sameFile(opened, finalPath)) {
        verifiedPaths.delete(relativePath);
        throw unreadable('linked');
      }
      assertTime();
      return { bytes, stat: opened, readAt };
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

  for (const relativePath of [...candidates].sort().slice(0, limits.files)) {
    assertTime();
    if (remaining <= 0) { skip('budget'); break; }
    try {
      const { bytes, stat, readAt } = await readRule(relativePath);
      const fileMtime = stat.mtime.toISOString();
      const rule: RuleSummary = { id: contextRuleId(relativePath), relativePath, fileMtime, sizeBytes: bytes.length,
        read: { lastReadAt: readAt, purpose: 'scan' }, externalReadAt: null, scope: 'unknown' };
      files.push(rule);
      if (checked.size < limits.reasons) checked.add(relativePath);
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (text.includes('\0')) throw unreadable('unsupported_format');
      } catch {
        skip('unsupported_format', relativePath);
        continue;
      }
      const metadata = classifyRule(relativePath, text, request.agentId);
      rule.scope = metadata.scope;
      if (metadata.scope === 'unknown') skip('unknown_scope', relativePath);
      if (!metadata.applicable) continue;
      const { claims, unknown, unknownScope } = parseClaims(metadata.body);
      if (unknown) skip(unknownScope ? 'unknown_scope' : 'unsupported_format', relativePath);
      rules.push({ rule, claims });
    } catch (error) {
      verifiedPaths.delete(relativePath);
      if (error instanceof ContextScanError) throw error;
      if (errorCode(error) !== 'ENOENT') skip(errorCode(error) === 'ELOOP' ? 'linked' : skipReason(error), relativePath);
    }
  }
  assertTime();
  if (candidates.size > limits.files) skip('budget');

  const addRelation = (relation: RuleRelation) => {
    if (relations.length < limits.relations) relations.push(relation);
    else if (!skipped.some(({ reason, relativePath }) => reason === 'budget' && relativePath === null)) skip('budget');
  };
  const addonIds: WorkflowItemId[] = [];
  assertTime();
  if (request.workflowMode === 'nbot' && request.workflowSkill !== 'none') {
    if (request.workflowSkill === 'auto') {
      if (bundle.agentsMd) addonIds.push('builtin.entry');
    } else {
      if (bundle.skillDocs[request.workflowSkill]) addonIds.push(`builtin.skill:${request.workflowSkill}`);
      if (bundle.generalRulesMd) addonIds.push('builtin.general');
    }
    if (verifiedPaths.has(CONTEXT_PROJECT_HINTS['project.hint:agents'])) addonIds.push('project.hint:agents');
    if (verifiedPaths.has(CONTEXT_PROJECT_HINTS['project.hint:baseline'])) addonIds.push('project.hint:baseline');
  }
  const generalClaims = addonIds.includes('builtin.general') ? parseClaims(bundle.generalRulesMd).claims : [];
  assertTime();
  // 泛指的“日志”与具体审计/访问日志范围是否相交无法证明，存在这种组合时保守标记部分未检查。
  const hasSpecificLog = rules.some(({ claims }) => claims.some((claim) => claim.topic === 'log_retention' &&
    (claim.object === 'audit_log' || claim.object === 'access_log')));
  if (hasSpecificLog && rules.some(({ claims }) => claims.some((claim) => claim.topic === 'log_retention' && claim.object === 'log'))) {
    for (const { rule, claims } of rules) {
      if (claims.some((claim) => claim.topic === 'log_retention' && claim.object === 'log')) {
        if (!skipped.some((item) => item.relativePath === rule.relativePath && item.reason === 'unknown_scope')) {
          skip('unknown_scope', rule.relativePath);
        }
      }
    }
  }
  for (const [index, { rule, claims }] of rules.entries()) {
    assertTime();
    for (const { rule: other, claims: otherClaims } of rules.slice(index + 1)) {
      assertTime();
      const scope = rule.scope === 'agent' || other.scope === 'agent' ? 'agent' : 'project';
      for (const object of new Set(claims.map((claim) => claim.object))) {
        const left = claims.filter((claim) => claim.object === object);
        const right = otherClaims.filter((claim) => claim.object === object);
        if (left.length !== 1 || right.length !== 1) continue;
        const a = left[0];
        const b = right[0];
        if (a.topic !== b.topic || a.object !== b.object || a.range !== b.range) continue;
        const equivalent = a.polarity === b.polarity && sameConstraint(a.constraint, b.constraint);
        if (equivalent) {
          addRelation({ leftId: rule.id, rightId: other.id, topic: a.topic, scope, preferredId: null,
            kind: 'duplicate', basis: 'same_requirement' });
          continue;
        }
        // 只有极性相斥或明确的具体保留期互斥才标可能冲突；仅一方有数值约束时 conservatively 不猜冲突。
        const polarityConflict = a.polarity !== b.polarity;
        const exactConflict = a.constraint?.kind === 'exact' && b.constraint?.kind === 'exact' &&
          a.constraint.days !== b.constraint.days;
        if (polarityConflict || exactConflict) {
          addRelation({ leftId: rule.id, rightId: other.id, topic: a.topic, scope, preferredId: null,
            kind: 'possible_conflict', basis: 'external_priority_unverified' });
        }
      }
    }
    if (rule.relativePath !== 'AGENTS.md' && rule.relativePath !== CONTEXT_PROJECT_HINTS['project.hint:baseline']) continue;
    for (const { topic, object } of claims) {
      if (!generalClaims.some((claim) => claim.object === object) || claims.filter((claim) => claim.object === object).length !== 1) continue;
      addRelation({ leftId: rule.id, rightId: 'builtin.general', topic, scope: 'project', preferredId: rule.id,
        kind: 'overrides', basis: 'project_over_nbot' });
    }
  }
  assertTime();
  await verifyAnchor();
  assertTime();
  // 归纳和最终根复验之后仍须未到截止时间，超时绝不生成带新扫描时间的成功结果。
  assertTime();
  const addons = addonIds.map((id) => ContextAddonSchema.parse({ id, available: true, read: null }));
  const summary: ContextScanSummary = { lastScannedAt: new Date().toISOString(), coverage: skipped.length ? 'partial' : 'complete',
    files, checked: [...checked], skipped, relations, addons };
  // 长相对路径在关系中会重复出现。为 RPC 信封预留空间，必要时先舍弃尾部关系。
  while (Buffer.byteLength(JSON.stringify(summary)) > limits.rpcBytes - 512 && relations.length) {
    assertTime();
    relations.pop();
    summary.coverage = 'partial';
    if (!skipped.some(({ reason, relativePath }) => reason === 'budget' && relativePath === null)) skip('budget');
  }
  assertTime();
  return summary;
}
