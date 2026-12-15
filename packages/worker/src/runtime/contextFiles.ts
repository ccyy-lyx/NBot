/**
 * B3-8：仓库规则文件只读扫描（packages/worker）
 * 只返回路径、大小与修改时间，不读取/上传内容；用于 Code 会话「本次加载 → 仓库规则」透视。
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

const limits = CONTEXT_SCAN_LIMITS;
const sameNode = (a: BigIntStats, b: BigIntStats) => a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
const sameFile = (a: BigIntStats, b: BigIntStats) => sameNode(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const samePath = (a: string, b: string) => path.relative(a, b) === '';
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const unreadable = (reason: SkipReason) => Object.assign(new Error(reason), { skipReason: reason });
const skipReason = (error: unknown) => (error as { skipReason?: SkipReason }).skipReason ?? 'inaccessible';

/** 逐级确认目录与文件身份，junction 和软链即使指回授权目录也跳过。 */
async function inspectPath(root: string, target: string, directory: boolean): Promise<BigIntStats> {
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw unreadable('linked');
  const segments = relative ? relative.split(path.sep) : [];
  let cursor = root;
  let stat = await fs.lstat(cursor, { bigint: true });
  if (stat.isSymbolicLink()) throw unreadable('linked');
  if (!stat.isDirectory()) throw unreadable('inaccessible');
  for (const [index, segment] of segments.entries()) {
    cursor = path.join(cursor, segment);
    stat = await fs.lstat(cursor, { bigint: true });
    if (stat.isSymbolicLink()) throw unreadable('linked');
    if ((directory || index < segments.length - 1) ? !stat.isDirectory() : !stat.isFile()) throw unreadable('inaccessible');
  }
  if (!samePath(await fs.realpath(cursor), target)) throw unreadable('linked');
  return stat;
}

type Claim = { topic: Topic; object: string; polarity: boolean };
const required = /\b(?:run|must|always|required|require|keep|retain|preserve|format)\b|运行|执行|必须|应当|务必|保留|使用/i;
const forbidden = /\b(?:do not|don't|must not|never|no|without|prohibited|disable)\b|不得|严禁|禁止|不要|不(?:应|可|能|得|必|运行|执行|保留|测试|检查)/i;
const topics: Array<[Topic, RegExp]> = [
  ['precommit_check', /(?:提交前|提交之前|before (?:committing|(?:a |every )?commit)|pre[- ]commit)/i],
  ['log_retention', /(?:保留|保存|清理|retain|keep|preserve|purge|delete).{0,35}(?:日志|\blogs?\b)|(?:日志|\blogs?\b).{0,35}(?:保留|保存|清理|retain|keep|preserve|purge|delete)/i],
  ['formatting', /(?:prettier|格式化|\b(?:formatter|formatting)\b)/i],
  ['testing', /(?:测试|\btests?\b).{0,90}(?:验证|通过|完成|pass|before|completion)|(?:完成|运行|执行|run|pass|before).{0,90}(?:测试|\btests?\b)/i],
  ['workspace_writes', /(?:工作区|项目目录|workspace|project directory).{0,50}(?:写入|修改|\b(?:write|modify)\b)|(?:写入|修改|\b(?:write|modify)\b).{0,50}(?:工作区|项目目录|workspace|project directory)/i],
];

/** 只识别有明确断言的条目。主题对应固定对象，限定条件或未识别语法一律略过。 */
function parseClaims(body: string): { claims: Claim[]; unknown: boolean } {
  const claims: Claim[] = [];
  let unknown = false;
  let fence = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim().replace(/^(?:[-*+]\s+|\d+\.\s+)/, '').replaceAll('**', '');
    if (/^(?:```|~~~)/.test(line)) { fence = !fence; unknown = true; continue; }
    if (fence || !line || line.startsWith('#')) continue;
    // 通用包的这条规则专指生产调试输出，和普通日志保留策略分别比较。
    if (/^(?:严禁|禁止)在生产代码保留调试打印(?:垃圾)?(?:[、。；]|$)|^生产代码(?:不得|禁止)保留调试打印[。；]?$/u.test(line)) {
      claims.push({ topic: 'log_retention', object: 'production_debug_output', polarity: false });
      continue;
    }
    const candidates = topics.filter(([, pattern]) => pattern.test(line));
    const [topic] = candidates[0] ?? [];
    if (!topic || line.length > 240 || /\b(?:unless|except|only|if|when)\b|仅限|除非|如果|特定|目录下|\*\*\/|`[^`]*[/\\][^`]*`/i.test(line) ||
        (!required.test(line) && !forbidden.test(line)) ||
        (topic === 'precommit_check' && !/检查|验证|测试|\b(?:checks?|tests?|lint|typecheck)\b/i.test(line))) {
      unknown = true;
      continue;
    }
    // 删除日志和禁止保留日志属于同一断言，其他主题按显式否定词区分。
    const polarity = !forbidden.test(line) && !(topic === 'log_retention' && /清理|删除|\b(?:purge|delete)\b/i.test(line));
    const object = topic === 'precommit_check'
      ? /\b(?:lint|typecheck)\b|类型检查|格式检查|测试|\btests?\b/i.exec(line)?.[0].toLowerCase() ?? topic
      : topic;
    if (!claims.some((claim) => claim.object === object && claim.polarity === polarity)) claims.push({ topic, object, polarity });
  }
  return { claims, unknown };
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
): Promise<ContextScanSummary> {
  const requestedRoot = path.resolve(request.cwd);
  const deadline = performance.now() + limits.durationMs;
  // 正文读取结束后仍留出时间归纳已读内容和复验根目录。
  const readDeadline = deadline - 300;
  const checkAuthorization = () => {
    if (!stillAuthorized() || !path.isAbsolute(request.cwd) || !guard.isPathAuthorized(requestedRoot)) {
      throw new ContextScanError('CONTEXT_DIR_FORBIDDEN');
    }
  };
  // Windows 的短文件名和长文件名可指向同一目录。先逐级排除链接，再固定系统返回的路径。
  checkAuthorization();
  const getAnchor = async () => {
    const drive = path.parse(requestedRoot).root;
    let current = drive;
    for (const segment of path.relative(drive, requestedRoot).split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) throw unreadable('linked');
      if (!stat.isDirectory()) throw unreadable('inaccessible');
    }
    return fs.realpath(requestedRoot);
  };
  const root = await getAnchor().catch((error: unknown) => {
    throw new ContextScanError(skipReason(error) === 'linked' ? 'CONTEXT_DIR_FORBIDDEN' : 'CONTEXT_DIR_UNAVAILABLE');
  });
  const rootIdentity = await inspectPath(root, root, true).catch((error: unknown) => {
    throw new ContextScanError(skipReason(error) === 'linked' ? 'CONTEXT_DIR_FORBIDDEN' : 'CONTEXT_DIR_UNAVAILABLE');
  });
  const checkRoot = async (recheckAlias = false) => {
    checkAuthorization();
    const current = await inspectPath(root, root, true).catch(() => null);
    const anchor = recheckAlias ? await getAnchor().catch(() => null) : root;
    checkAuthorization();
    if (!current || !sameNode(rootIdentity, current) || !anchor || !samePath(anchor, root)) {
      throw new ContextScanError('CONTEXT_DIR_FORBIDDEN');
    }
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
  const expired = () => performance.now() >= readDeadline;

  for (const dir of RULE_DIRS) {
    if (expired() || entries >= limits.directoryEntries) { skip('budget'); break; }
    const directory = path.join(root, dir);
    try {
      await checkRoot();
      const identity = await inspectPath(root, directory, true);
      const handle = await fs.opendir(directory);
      try {
        if (!sameNode(identity, await inspectPath(root, directory, true))) throw unreadable('linked');
        while (entries < limits.directoryEntries && !expired()) {
          const entry = await handle.read();
          if (!entry) break;
          entries++;
          const relativePath = `${dir}/${entry.name}`;
          if (entry.isDirectory() || entry.name.startsWith('.')) continue;
          if (!ContextRulePathSchema.safeParse(relativePath).success) { skip('unsupported_format'); continue; }
          candidates.add(relativePath);
        }
        if (entries >= limits.directoryEntries || expired()) skip('budget', dir);
      } finally {
        await handle.close();
      }
      checked.add(dir);
    } catch (error) {
      if (error instanceof ContextScanError) throw error;
      if (errorCode(error) !== 'ENOENT') skip(skipReason(error), dir);
    }
  }

  const readRule = async (relativePath: string): Promise<{ bytes: Buffer; stat: BigIntStats; readAt: string }> => {
    const target = path.join(root, relativePath);
    await checkRoot();
    const listed = await inspectPath(root, target, false);
    if (listed.size > BigInt(limits.fileBytes)) throw unreadable('oversize');
    const size = Number(listed.size);
    if (size > remaining || expired()) throw unreadable('budget');
    const noFollow = process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await fs.open(target, constants.O_RDONLY | noFollow);
    try {
      const opened = await handle.stat({ bigint: true });
      await checkRoot();
      if (!opened.isFile() || !sameFile(listed, opened) || !sameFile(opened, await inspectPath(root, target, false))) throw unreadable('linked');
      verifiedPaths.add(relativePath);
      const bytes = Buffer.alloc(size);
      for (let offset = 0; offset < size;) {
        checkAuthorization();
        if (expired()) throw unreadable('budget');
        const { bytesRead } = await handle.read(bytes, offset, Math.min(size - offset, 8192), offset);
        if (!bytesRead) throw unreadable('inaccessible');
        offset += bytesRead;
        remaining -= bytesRead;
      }
      const readAt = new Date().toISOString();
      await checkRoot();
      if (!sameFile(opened, await handle.stat({ bigint: true })) || !sameFile(opened, await inspectPath(root, target, false))) {
        verifiedPaths.delete(relativePath);
        throw unreadable('linked');
      }
      return { bytes, stat: opened, readAt };
    } finally {
      await handle.close();
    }
  };

  for (const relativePath of [...candidates].sort().slice(0, limits.files)) {
    if (expired() || remaining <= 0) { skip('budget'); break; }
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
      const { claims, unknown } = parseClaims(metadata.body);
      if (unknown) skip('unsupported_format', relativePath);
      rules.push({ rule, claims });
    } catch (error) {
      verifiedPaths.delete(relativePath);
      if (error instanceof ContextScanError) throw error;
      if (errorCode(error) !== 'ENOENT') skip(errorCode(error) === 'ELOOP' ? 'linked' : skipReason(error), relativePath);
    }
  }
  if (candidates.size > limits.files) skip('budget');

  const addRelation = (relation: RuleRelation) => {
    if (relations.length < limits.relations) relations.push(relation);
    else if (!skipped.some(({ reason, relativePath }) => reason === 'budget' && relativePath === null)) skip('budget');
  };
  const addonIds: WorkflowItemId[] = [];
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
  for (const [index, { rule, claims }] of rules.entries()) {
    if (performance.now() >= deadline) { skip('budget'); break; }
    for (const { rule: other, claims: otherClaims } of rules.slice(index + 1)) {
      const scope = rule.scope === 'agent' || other.scope === 'agent' ? 'agent' : 'project';
      for (const object of new Set(claims.map((claim) => claim.object))) {
        const left = claims.filter((claim) => claim.object === object);
        const right = otherClaims.filter((claim) => claim.object === object);
        if (left.length !== 1 || right.length !== 1) continue;
        const same = left[0].polarity === right[0].polarity;
        addRelation({ leftId: rule.id, rightId: other.id, topic: left[0].topic, scope, preferredId: null,
          kind: same ? 'duplicate' : 'possible_conflict', basis: same ? 'same_requirement' : 'external_priority_unverified' });
      }
    }
    if (rule.relativePath !== 'AGENTS.md' && rule.relativePath !== CONTEXT_PROJECT_HINTS['project.hint:baseline']) continue;
    for (const { topic, object } of claims) {
      if (!generalClaims.some((claim) => claim.object === object) || claims.filter((claim) => claim.object === object).length !== 1) continue;
      addRelation({ leftId: rule.id, rightId: 'builtin.general', topic, scope: 'project', preferredId: rule.id,
        kind: 'overrides', basis: 'project_over_nbot' });
    }
  }
  await checkRoot(true);
  const addons = addonIds.map((id) => ContextAddonSchema.parse({ id, available: true, read: null }));
  const summary: ContextScanSummary = { lastScannedAt: new Date().toISOString(), coverage: skipped.length ? 'partial' : 'complete',
    files, checked: [...checked], skipped, relations, addons };
  // 长相对路径在关系中会重复出现。为 RPC 信封预留空间，必要时先舍弃尾部关系。
  while (Buffer.byteLength(JSON.stringify(summary)) > limits.rpcBytes - 512 && relations.length) {
    relations.pop();
    summary.coverage = 'partial';
    if (!skipped.some(({ reason, relativePath }) => reason === 'budget' && relativePath === null)) skip('budget');
  }
  return summary;
}
