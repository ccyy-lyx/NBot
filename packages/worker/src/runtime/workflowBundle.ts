/**
 * 内置 coding_flow 工作流目录只读挂载（packages/worker）
 * 职责：
 * 1) 将内置 coding_flow 复制到 `%NBOT_HOME%/workflows/coding_flow/<bundleVersion>/`，校验必备文件后 best effort 只读；
 * 2) 拒绝路径穿越、符号链接与非法版本目录名，绝不写入目标项目；
 * 3) provider 支持额外目录时返回只读挂载目录，不支持时提供完整文本注入（不截断）；
 * 4) 提供零污染断言助手，确保目标项目不会出现 `AGENTS.md` / `.agents/`。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUILTIN_WORKFLOW_SKILLS,
  CODING_FLOW_PROJECT_BASELINE,
  type WorkflowItemId,
  type WorkflowSkillId,
  type WorkflowSkillMeta,
} from '@nbot/shared';
import { resolveCanonicalPath } from '../pathGuard.js';
import {
  buildWorkflowWrappedPrompt,
  isUtf16WorkflowBuffer,
  isWorkflowTextFile,
  normalizeWorkflowText,
  validateAndLoadWorkflowBundle,
  verifyWorkflowWrappedExclusions,
} from '../workflowEngine.js';
import { resolveNbotHome } from './attachments.js';

/** 目标项目零污染红线文件：根 AGENTS.md 与 .agents/ 目录 */
const PROJECT_RULE_ENTRY = 'AGENTS.md';
const PROJECT_RULE_DIR = '.agents';
const AGENTS_FILE = 'AGENTS.md';

/** 复制工作流时忽略的无关目录/缓存 */
const IGNORED_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.DS_Store',
]);

/** 工作流版本目录名：只允许字母数字开头，避免 ..、盘符、分隔符与尾随点 */
const BUNDLE_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * 旧版本缓存清理策略（P1-2 收尾）：
 * - 当前版本与 active.json 指向的版本永不删除；
 * - 其余版本按修改时间倒序保留最近 2 份；
 * - 超出保留份数且超过 30 天的目录才删除，避免误删仍在被长会话引用的目录。
 */
const WORKFLOW_CACHE_RETAIN_VERSIONS = 2;
const WORKFLOW_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const WINDOWS_RESERVED_NAME_PATTERN =
  /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** 工作流目录错误：带稳定错误码，便于 Worker 转成人话提示 */
export class WorkflowBundleError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'WorkflowBundleError';
    this.code = code;
  }
}

/** 随包资源相对路径合法性：仅允许 `worker/` 下的普通路径段，拒绝盘符、反斜杠、控制字符与上级目录。 */
function isSafeBundledResourcePath(value: string): boolean {
  if (!value.startsWith('worker/')) return false;
  const segments = value.split('/');
  return (
    segments.length > 1 &&
    segments.every(
      (segment) =>
        segment.length > 0 &&
        segment !== '.' &&
        segment !== '..' &&
        !/[\\:]/.test(segment) &&
        !Array.from(segment).some((ch) => ch.charCodeAt(0) < 0x20)
    )
  );
}

/**
 * 定位内置 coding_flow 工作流源目录（随包发布态按 `worker/bundle-manifest.json` 清单定址）：
 * - 随包单文件 `worker.mjs` 中：清单与入口同目录，`workflow.path` 相对资源根（`worker/` 的上级目录）；
 *   清单缺失、路径非法或目录不完整时抛出带修复提示的 WorkflowBundleError，绝不静默指向仓库或其它目录；
 * - 开发/单测态：按源目录相对位置回退工作区 `packages/shared/builtin-coding-flow`。
 */
export function resolveBundledCodingFlowDir(): string {
  let selfPath = '';
  try {
    selfPath = fileURLToPath(import.meta.url);
  } catch {
    selfPath = '';
  }
  const selfName = selfPath ? path.basename(selfPath).toLowerCase() : '';
  if (selfName === 'worker.mjs') {
    const workerDir = path.dirname(selfPath);
    const manifestPath = path.join(workerDir, 'bundle-manifest.json');
    let workflowPath = '';
    try {
      const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
        workflow?: { path?: unknown };
      };
      workflowPath = typeof raw.workflow?.path === 'string' ? raw.workflow.path : '';
    } catch {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_INVALID_SOURCE',
        '随包内置工作流清单不可读，请修复或重新安装 NBot 桌面端'
      );
    }
    if (!isSafeBundledResourcePath(workflowPath)) {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_INVALID_SOURCE',
        '随包内置工作流清单路径非法，请修复或重新安装 NBot 桌面端'
      );
    }
    const resourceRoot = path.dirname(workerDir);
    const resolved = path.resolve(resourceRoot, ...workflowPath.split('/'));
    if (!fs.existsSync(path.join(resolved, AGENTS_FILE))) {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_INVALID_SOURCE',
        '随包内置工作流目录缺失或损坏，请修复或重新安装 NBot 桌面端'
      );
    }
    return resolved;
  }
  // 开发/单测：workflowBundle 位于 packages/worker/src/runtime 或 packages/worker/dist/runtime。
  const currentDir = selfPath ? path.dirname(selfPath) : process.cwd();
  const candidates = [
    path.resolve(currentDir, '../../../shared/builtin-coding-flow'),
    path.resolve(currentDir, '../../shared/builtin-coding-flow'),
    path.resolve(process.cwd(), 'packages/shared/builtin-coding-flow'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, AGENTS_FILE))) return candidate;
  }
  return candidates[0];
}

/** prepare 返回的只读工作流挂载信息 */
export interface PreparedWorkflowBundle {
  /** 只读挂载目录（位于 NBot 数据目录） */
  dir: string;
  /** 实际版本目录名 */
  version: string;
  /** 10 项内置技能元数据（含 auto / none） */
  skills: WorkflowSkillMeta[];
}

export interface WorkflowBundleMountOptions {
  /** NBot 数据根目录；默认按 NBOT_HOME / ~/.nbot 解析 */
  nbotHome?: string;
  /** 测试可注入的环境变量（仅用于解析 NBOT_HOME） */
  env?: Record<string, string | undefined>;
}

/** provider 额外目录能力描述；不同 runtime 可用不同字段表达 */
export interface WorkflowProviderCapabilities {
  additionalDirectories?: boolean;
  supportsAdditionalDirectories?: boolean;
  supportsWorkflowDirectory?: boolean;
  features?: {
    additionalDirectories?: boolean;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** 完整文本注入选项 */
export interface WorkflowPromptInjectionOptions {
  workflowSkill?: WorkflowSkillId;
  /** 主人原始任务指令；原样附在最后 */
  userPrompt?: string;
  /** 当前目标项目路径，仅用于提示，不会被写入 */
  cwd?: string;
  /** 目标项目已有自有规则文件（只读探测结果），用于强调项目优先 */
  detectedProjectRules?: string[];
  /** 本次任务冻结的排除项；替代文本同样不得重新暴露被排除内容或路径 */
  excludedIds?: readonly WorkflowItemId[];
}

/** 完整文本注入结果（对齐既有 buildWorkflowWrappedPrompt 的 finalPrompt 字段） */
export interface WorkflowPromptInjection {
  finalPrompt: string;
  appliedSkill: WorkflowSkillId;
  workflowDir: string;
  entryPath: string;
  resourcePaths: string[];
}

/** 统一路径比较：Windows 下大小写不敏感，并去除多余尾分隔符 */
function normalizeForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const stripped = resolved.replace(/[\\/]+$/, '') || resolved;
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped;
}

/** candidate 是否与 root 相同或位于 root 之内 */
function isInsideRoot(root: string, candidate: string): boolean {
  const normRoot = normalizeForCompare(root);
  const normCandidate = normalizeForCompare(candidate);
  if (normCandidate === normRoot) return true;
  return normCandidate.startsWith(`${normRoot}${path.sep}`);
}

/** 校验工作流版本目录名；拒绝 ..、绝对路径、盘符与 Windows 尾随点 */
function assertSafeBundleVersion(rawVersion: string): string {
  if (typeof rawVersion !== 'string') {
    throw new WorkflowBundleError(
      'WORKFLOW_BUNDLE_INVALID_VERSION',
      '工作流版本号不合法：必须为字符串'
    );
  }
  const version = rawVersion.trim();
  if (
    !BUNDLE_VERSION_PATTERN.test(version) ||
    version === '.' ||
    version === '..' ||
    version.endsWith('.') ||
    WINDOWS_RESERVED_NAME_PATTERN.test(version)
  ) {
    throw new WorkflowBundleError(
      'WORKFLOW_BUNDLE_INVALID_VERSION',
      '工作流版本号不合法：只允许字母数字开头，且仅包含字母、数字、点、下划线或中划线'
    );
  }
  return version;
}

/** 供状态文件等其他模块复用的版本目录名校验（不抛异常） */
export function isSafeWorkflowBundleVersion(rawVersion: string): boolean {
  try {
    assertSafeBundleVersion(rawVersion);
    return true;
  } catch {
    return false;
  }
}

/** 校验单个相对路径片段，彻底阻断 ../、绝对路径、盘符与分隔符注入 */
function assertSafeRelativeEntry(entryName: string): string {
  if (
    !entryName ||
    entryName === '.' ||
    entryName === '..' ||
    entryName.includes('/') ||
    entryName.includes('\\') ||
    path.isAbsolute(entryName) ||
    /^[A-Za-z]:/.test(entryName) ||
    entryName.includes('\u0000')
  ) {
    throw new WorkflowBundleError(
      'WORKFLOW_BUNDLE_PATH_TRAVERSAL',
      `工作流目录包含非法路径片段：${entryName}`
    );
  }
  return entryName;
}

/** 递归恢复可写权限（Windows 只读属性需要先恢复才能安全删除/刷新） */
function makeWritableRecursive(target: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;

  if (stat.isDirectory()) {
    let children: fs.Dirent[] = [];
    try {
      children = fs.readdirSync(target, { withFileTypes: true });
    } catch {
      // 读取失败时尽力恢复目录权限
    }
    for (const child of children) {
      if (child.isSymbolicLink()) continue;
      makeWritableRecursive(path.join(target, child.name));
    }
    try {
      fs.chmodSync(target, 0o755);
    } catch {
      // 文件系统不支持 chmod 时忽略
    }
    return;
  }

  try {
    fs.chmodSync(target, 0o644);
  } catch {
    // 文件系统不支持 chmod 时忽略
  }
}

/** 递归设置只读权限：文件 0444、目录 0555，best effort */
function applyReadOnlyRecursive(target: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;

  if (stat.isDirectory()) {
    let children: fs.Dirent[] = [];
    try {
      children = fs.readdirSync(target, { withFileTypes: true });
    } catch {
      // 读取失败时只设置本目录
    }
    for (const child of children) {
      if (child.isSymbolicLink()) continue;
      applyReadOnlyRecursive(path.join(target, child.name));
    }
    try {
      fs.chmodSync(target, 0o555);
    } catch {
      // Windows / 部分文件系统不支持目录 chmod 时忽略
    }
    return;
  }

  try {
    fs.chmodSync(target, 0o444);
  } catch {
    // Windows / 部分文件系统不支持 chmod 时忽略
  }
}

/** 判断 provider 能力是否声明支持额外目录（兼容多种字段写法） */
function supportsAdditionalDirectories(
  capabilities?: WorkflowProviderCapabilities | null
): boolean {
  if (!capabilities || typeof capabilities !== 'object') return false;
  const caps = capabilities as Record<string, unknown>;
  if (
    caps.additionalDirectories === true ||
    caps.supportsAdditionalDirectories === true ||
    caps.additionalDirectoriesSupported === true ||
    caps.supportsWorkflowDirectory === true
  ) {
    return true;
  }
  const features = caps.features;
  if (features && typeof features === 'object') {
    return (features as Record<string, unknown>).additionalDirectories === true;
  }
  return false;
}

/** 目标项目相对路径归一化：统一斜杠、去 ./ 前缀、大小写不敏感 */
function normalizeProjectRelativePath(relativePath: string): string {
  return relativePath
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/**
 * 工作流只读挂载管理器：
 * - 数据目录固定为 `%NBOT_HOME%/workflows/coding_flow`；
 * - 永不接收目标项目路径作为写入目标，因此不可能污染目标仓库。
 */
export class WorkflowBundleMount {
  private readonly workflowsRoot: string;
  private prepared: PreparedWorkflowBundle | null = null;

  constructor(options: WorkflowBundleMountOptions | string = {}) {
    const resolvedOptions: WorkflowBundleMountOptions =
      typeof options === 'string' ? { nbotHome: options } : options;
    let home: string;
    if (resolvedOptions.nbotHome?.trim()) {
      const absHome = path.resolve(resolvedOptions.nbotHome.trim());
      fs.mkdirSync(absHome, { recursive: true });
      home = resolveCanonicalPath(absHome);
    } else {
      home = resolveNbotHome(resolvedOptions.env);
    }

    const root = path.join(home, 'workflows', 'coding_flow');
    fs.mkdirSync(root, { recursive: true });
    this.workflowsRoot = resolveCanonicalPath(root);
  }

  /** 只读挂载根目录（仅便于测试/日志） */
  public get rootDir(): string {
    return this.workflowsRoot;
  }

  /** 当前已 prepare 的挂载目录；未准备时为 null */
  public get mountedDir(): string | null {
    return this.prepared?.dir ?? null;
  }

  /**
   * 准备只读工作流目录：
   * - 调用既有 validateAndLoadWorkflowBundle 校验核心文件及其引用；
   * - 复制到 `%NBOT_HOME%/workflows/coding_flow/<version>/`（仅 AGENTS.md 与 .agents/）；
   * - 同版本同内容复用，内容变化或目录损坏时刷新；
   * - 拒绝符号链接/非法路径片段，源目录保持只读不修改。
   */
  public prepare(sourceDir: string, bundleVersion?: string): PreparedWorkflowBundle {
    if (typeof sourceDir !== 'string' || !sourceDir.trim()) {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_INVALID_SOURCE',
        '工作流源目录不能为空'
      );
    }

    const validation = validateAndLoadWorkflowBundle(sourceDir);
    if (!validation.ok) {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_INVALID_SOURCE',
        validation.reason
      );
    }

    const lexicalSource = path.resolve(sourceDir);
    const lexicalStat = fs.lstatSync(lexicalSource);
    if (lexicalStat.isSymbolicLink()) {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_PATH_TRAVERSAL',
        '工作流源目录本身不允许为符号链接，已拒绝'
      );
    }

    const sourceRoot = resolveCanonicalPath(lexicalSource);
    const sourceStat = fs.lstatSync(sourceRoot);
    if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_INVALID_SOURCE',
        '工作流源路径必须为普通目录，禁止符号链接'
      );
    }

    const sourceHash = validation.bundle.bundleVersion;
    const version =
      typeof bundleVersion === 'string' && bundleVersion.trim()
        ? assertSafeBundleVersion(bundleVersion)
        : sourceHash;

    // 源目录整树哈希兼做安全遍历：遇到符号链接/非法条目立即拒绝
    const sourceTreeHash = this.computeTreeHash(sourceRoot);
    const target = this.resolveVersionDir(version);

    const reused = this.tryReuse(target, version, sourceTreeHash);
    if (reused) {
      this.prepared = reused;
      this.pruneOldVersionsBestEffort(reused.version);
      return reused;
    }

    this.refresh(target, sourceRoot, sourceHash);

    const loaded = validateAndLoadWorkflowBundle(target);
    if (!loaded.ok) {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_INVALID_BUNDLE',
        `工作流目录刷新后校验失败：${loaded.reason}`
      );
    }

    const bundle: PreparedWorkflowBundle = {
      dir: resolveCanonicalPath(target),
      version,
      skills: loaded.bundle.skills,
    };
    this.prepared = bundle;
    this.pruneOldVersionsBestEffort(version);
    return bundle;
  }

  /**
   * 清理旧工作流版本缓存（best effort，绝不阻塞 prepare / 启动）。
   * 返回实际删除与保留的版本目录名，便于测试与日志。
   */
  public pruneOldVersions(currentVersion?: string): {
    removed: string[];
    kept: string[];
  } {
    const removed: string[] = [];
    const kept: string[] = [];
    const protectedVersions = new Set<string>();

    if (currentVersion && isSafeWorkflowBundleVersion(currentVersion)) {
      protectedVersions.add(currentVersion);
    }
    if (this.prepared && isSafeWorkflowBundleVersion(this.prepared.version)) {
      protectedVersions.add(this.prepared.version);
    }
    const activeVersion = this.readActiveVersion();
    if (activeVersion) protectedVersions.add(activeVersion);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.workflowsRoot, { withFileTypes: true });
    } catch {
      return { removed, kept };
    }

    const candidates: Array<{ name: string; dir: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!isSafeWorkflowBundleVersion(entry.name)) continue;
      const dir = path.join(this.workflowsRoot, entry.name);
      try {
        const stat = fs.lstatSync(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
        candidates.push({ name: entry.name, dir, mtimeMs: stat.mtimeMs });
      } catch {
        // 目录在枚举后消失或不可读：跳过，不影响其他版本
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let retained = 0;
    for (const candidate of candidates) {
      if (protectedVersions.has(candidate.name)) {
        kept.push(candidate.name);
        continue;
      }

      retained += 1;
      const withinRetainCount = retained <= WORKFLOW_CACHE_RETAIN_VERSIONS;
      const withinMaxAge =
        Date.now() - candidate.mtimeMs < WORKFLOW_CACHE_MAX_AGE_MS;
      if (withinRetainCount || withinMaxAge) {
        kept.push(candidate.name);
        continue;
      }

      try {
        makeWritableRecursive(candidate.dir);
        fs.rmSync(candidate.dir, { recursive: true, force: true });
        removed.push(candidate.name);
      } catch {
        // Windows 文件占用等场景保留目录，下次再试
        kept.push(candidate.name);
      }
    }

    return { removed, kept };
  }

  /** 读取 active.json 中的版本号；损坏或缺失时返回 null，不影响清理 */
  private readActiveVersion(): string | null {
    try {
      const raw = fs.readFileSync(
        path.join(this.workflowsRoot, 'active.json'),
        'utf8'
      );
      const parsed = JSON.parse(raw) as { bundleVersion?: unknown };
      const version = parsed?.bundleVersion;
      return typeof version === 'string' && isSafeWorkflowBundleVersion(version)
        ? version
        : null;
    } catch {
      return null;
    }
  }

  private pruneOldVersionsBestEffort(currentVersion: string): void {
    try {
      this.pruneOldVersions(currentVersion);
    } catch {
      // 缓存清理失败不影响本次 prepare
    }
  }

  /**
   * provider 是否支持额外目录：
   * - 支持则返回只读工作流目录数组；
   * - 不支持或尚未 prepare 则返回空数组（调用方回退完整文本注入）。
   */
  public additionalDirectoriesSupported(
    providerCapabilities?: WorkflowProviderCapabilities | null,
    excludedIds: readonly WorkflowItemId[] = []
  ): string[] {
    // 整份工作流目录包含所有技能说明；有排除项时不能作为额外目录暴露给助手。
    if (!this.prepared || excludedIds.length > 0) return [];
    return supportsAdditionalDirectories(providerCapabilities)
      ? [this.prepared.dir]
      : [];
  }

  /** 独立挂载调用沿用 auto 附通用底线的约定，正文、资源清单、排除核验和发送预算与 Worker 共用。 */
  public buildPromptInjection(
    bundle: PreparedWorkflowBundle,
    options: WorkflowPromptInjectionOptions = {}
  ): WorkflowPromptInjection {
    const skill = options.workflowSkill ?? 'auto';
    if (!BUILTIN_WORKFLOW_SKILLS.some((item) => item.id === skill)) {
      throw new WorkflowBundleError('WORKFLOW_BUNDLE_INVALID_SKILL', `未知工作流技能：${String(skill)}`);
    }
    const entryPath = path.join(bundle.dir, AGENTS_FILE);
    const userPrompt = options.userPrompt ?? '';
    if (skill === 'none') {
      return { finalPrompt: userPrompt, appliedSkill: skill, workflowDir: bundle.dir, entryPath, resourcePaths: [] };
    }
    const loaded = validateAndLoadWorkflowBundle(bundle.dir);
    if (!loaded.ok) {
      throw new WorkflowBundleError('WORKFLOW_BUNDLE_INVALID_BUNDLE', loaded.reason);
    }
    const wrapped = buildWorkflowWrappedPrompt({
      cwd: options.cwd ?? '',
      workflowSkill: skill,
      userPrompt,
      bundle: { ...loaded.bundle, bundleVersion: bundle.version },
      verifiedProjectRules: options.detectedProjectRules ?? [],
      excludedIds: options.excludedIds,
      includeAutoRules: true,
    });
    if (verifyWorkflowWrappedExclusions(wrapped, options.excludedIds ?? [], { workflowSkill: skill, workflowMode: 'nbot' })) {
      throw new WorkflowBundleError('CONTEXT_EXCLUSION_UNSUPPORTED', '工作流无法安全排除选定内容，已停止发送');
    }
    return {
      finalPrompt: wrapped.finalPrompt,
      appliedSkill: skill,
      workflowDir: bundle.dir,
      entryPath,
      resourcePaths: wrapped.resourcePaths,
    };
  }

  /**
   * 零污染断言助手：比较目标项目前置/后置文件列表，
   * 一旦发现新增根 AGENTS.md 或 .agents/ 下的文件立即抛错。
   * 返回本次新增的相对路径（未触发红线时）。
   */
  public assertNoProjectPollution(
    beforeFiles: string[],
    afterFiles: string[]
  ): string[] {
    const before = new Set(beforeFiles.map(normalizeProjectRelativePath));
    const added = afterFiles.filter(
      (file) => !before.has(normalizeProjectRelativePath(file))
    );

    const polluted = added.filter((file) => {
      const normalized = normalizeProjectRelativePath(file);
      return (
        normalized === PROJECT_RULE_ENTRY.toLowerCase() ||
        normalized === PROJECT_RULE_DIR ||
        normalized.startsWith(`${PROJECT_RULE_DIR}/`)
      );
    });

    if (polluted.length > 0) {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_PROJECT_POLLUTION',
        `检测到目标项目被写入工作流文件（零污染红线被破坏）：${polluted.join('、')}`
      );
    }

    return added;
  }

  /** 计算并校验版本目标目录，确保始终位于工作流根目录内 */
  private resolveVersionDir(version: string): string {
    const candidate = path.join(this.workflowsRoot, version);
    const canonical = resolveCanonicalPath(candidate);
    if (!isInsideRoot(this.workflowsRoot, canonical)) {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_PATH_TRAVERSAL',
        '工作流版本目录越出 NBot 工作流根目录，已拒绝'
      );
    }
    return candidate;
  }

  /** 尝试复用已有版本目录：要求目录完整且整树内容哈希与源完全一致 */
  private tryReuse(
    target: string,
    version: string,
    sourceTreeHash: string
  ): PreparedWorkflowBundle | null {
    if (!fs.existsSync(target)) return null;

    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_PATH_TRAVERSAL',
        '工作流版本目录不允许为符号链接'
      );
    }
    if (!stat.isDirectory()) {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_INVALID_BUNDLE',
        '工作流版本路径已被非目录文件占用，已拒绝刷新'
      );
    }

    const validation = validateAndLoadWorkflowBundle(target);
    if (!validation.ok) return null;

    let targetTreeHash: string;
    try {
      targetTreeHash = this.computeTreeHash(target);
    } catch {
      // 目标目录出现符号链接/异常条目时视为不可复用，后续刷新会安全重建
      return null;
    }
    if (targetTreeHash !== sourceTreeHash) return null;

    return {
      dir: resolveCanonicalPath(target),
      version,
      skills: validation.bundle.skills,
    };
  }

  /** 先校验临时副本，再切换同名目录。切换失败时恢复旧副本。 */
  private refresh(target: string, sourceRoot: string, expectedHash: string): void {
    if (!isInsideRoot(this.workflowsRoot, resolveCanonicalPath(target))) {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_PATH_TRAVERSAL',
        '工作流版本目录越出 NBot 工作流根目录，已拒绝'
      );
    }

    if (fs.existsSync(target)) {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) {
        throw new WorkflowBundleError(
          'WORKFLOW_BUNDLE_PATH_TRAVERSAL',
          '工作流版本目录不允许为符号链接'
        );
      }
      if (!stat.isDirectory()) {
        throw new WorkflowBundleError(
          'WORKFLOW_BUNDLE_INVALID_BUNDLE',
          '工作流版本路径已被非目录文件占用，已拒绝刷新'
        );
      }
    }

    const hadPreviousTarget = fs.existsSync(target);

    const tempDir = path.join(
      this.workflowsRoot,
      `.tmp-${crypto.randomUUID()}`
    );

    try {
      fs.mkdirSync(tempDir, { recursive: true });
      this.copyBundle(sourceRoot, tempDir);

      // 先校验临时目录，避免把缺文件/被篡改的副本挂载给 provider
      const tempValidation = validateAndLoadWorkflowBundle(tempDir);
      if (!tempValidation.ok) {
        throw new WorkflowBundleError(
          'WORKFLOW_BUNDLE_INVALID_BUNDLE',
          `工作流临时副本校验失败：${tempValidation.reason}`
        );
      }

      if (tempValidation.bundle.bundleVersion !== expectedHash) {
        throw new WorkflowBundleError(
          'WORKFLOW_BUNDLE_INVALID_BUNDLE',
          '工作流复制期间源文件已变化，请刷新后重试'
        );
      }
      const previous = hadPreviousTarget
        ? path.join(this.workflowsRoot, `.previous-${crypto.randomUUID()}`)
        : null;
      if (previous) fs.renameSync(target, previous);
      try {
        fs.renameSync(tempDir, target);
      } catch (err) {
        if (previous) fs.renameSync(previous, target);
        throw err;
      }
      applyReadOnlyRecursive(target);
      if (previous) {
        makeWritableRecursive(previous);
        try {
          fs.rmSync(previous, { recursive: true, force: true });
        } catch {
          // 旧副本可能仍被占用，清理失败不改变已成功切换的版本。
        }
      }
    } catch (err) {
      makeWritableRecursive(tempDir);
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // 清理临时目录失败不掩盖原始错误
      }
      throw err;
    }
  }

  /** 只复制 AGENTS.md 与 .agents/，并拒绝任何符号链接/特殊文件/非法路径片段 */
  private copyBundle(sourceRoot: string, destRoot: string): void {
    this.copyEntry(sourceRoot, destRoot, AGENTS_FILE);
    this.copyEntry(sourceRoot, destRoot, PROJECT_RULE_DIR);
  }

  private copyEntry(
    sourceRoot: string,
    destRoot: string,
    relativePath: string
  ): void {
    const segments = relativePath.split('/').map(assertSafeRelativeEntry);
    const sourcePath = path.join(sourceRoot, ...segments);
    const destPath = path.join(destRoot, ...segments);

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(sourcePath);
    } catch {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_INVALID_BUNDLE',
        `工作流必备文件缺失：${relativePath}`
      );
    }

    if (stat.isSymbolicLink()) {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_PATH_TRAVERSAL',
        `工作流源目录包含符号链接，已拒绝：${relativePath}`
      );
    }

    const canonicalSource = resolveCanonicalPath(sourcePath);
    if (!isInsideRoot(sourceRoot, canonicalSource)) {
      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_PATH_TRAVERSAL',
        `工作流源文件越出源目录，已拒绝：${relativePath}`
      );
    }

    if (stat.isDirectory()) {
      fs.mkdirSync(destPath, { recursive: true });
      const children = fs.readdirSync(sourcePath, { withFileTypes: true });
      for (const child of children) {
        assertSafeRelativeEntry(child.name);
        if (
          IGNORED_SEGMENTS.has(child.name) ||
          child.name.endsWith('.pyc') ||
          `${relativePath}/${child.name}` === CODING_FLOW_PROJECT_BASELINE
        ) {
          continue;
        }
        if (child.isSymbolicLink()) {
          throw new WorkflowBundleError(
            'WORKFLOW_BUNDLE_PATH_TRAVERSAL',
            `工作流源目录包含符号链接，已拒绝：${relativePath}/${child.name}`
          );
        }
        const childRelativePath = `${relativePath}/${child.name}`;
        if (child.isDirectory() || child.isFile()) {
          this.copyEntry(sourceRoot, destRoot, childRelativePath);
          continue;
        }
        throw new WorkflowBundleError(
          'WORKFLOW_BUNDLE_INVALID_BUNDLE',
          `工作流源目录包含不支持的文件类型：${childRelativePath}`
        );
      }
      return;
    }

    if (stat.isFile()) {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      if (isWorkflowTextFile(relativePath)) {
        const raw = fs.readFileSync(canonicalSource);
        if (!isUtf16WorkflowBuffer(raw)) {
          fs.writeFileSync(
            destPath,
            normalizeWorkflowText(raw.toString('utf8')),
            'utf8'
          );
        } else {
          fs.writeFileSync(destPath, raw);
        }
      } else {
        fs.copyFileSync(canonicalSource, destPath);
      }
      try {
        fs.chmodSync(destPath, 0o644);
      } catch {
        // 复制后的权限恢复失败不阻塞（最终会统一设为只读）
      }
      return;
    }

    throw new WorkflowBundleError(
      'WORKFLOW_BUNDLE_INVALID_BUNDLE',
      `工作流源目录包含不支持的文件类型：${relativePath}`
    );
  }

  /**
   * 计算 AGENTS.md + .agents/ 整树内容哈希（相对路径 + 文件内容）。
   * 遍历时同步执行安全校验：拒绝符号链接、路径穿越与特殊文件。
   */
  private computeTreeHash(rootDir: string): string {
    const hash = crypto.createHash('sha256');
    const root = resolveCanonicalPath(rootDir);

    const visit = (fullPath: string, relativePath: string): void => {
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new WorkflowBundleError(
          'WORKFLOW_BUNDLE_PATH_TRAVERSAL',
          `工作流目录包含符号链接，已拒绝：${relativePath}`
        );
      }

      const canonical = resolveCanonicalPath(fullPath);
      if (!isInsideRoot(root, canonical)) {
        throw new WorkflowBundleError(
          'WORKFLOW_BUNDLE_PATH_TRAVERSAL',
          `工作流文件越出工作流根目录，已拒绝：${relativePath}`
        );
      }

      if (stat.isDirectory()) {
        hash.update(`D:${relativePath}\0`);
        const children = fs
          .readdirSync(fullPath, { withFileTypes: true })
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const child of children) {
          assertSafeRelativeEntry(child.name);
          if (
            IGNORED_SEGMENTS.has(child.name) ||
            child.name.endsWith('.pyc') ||
            `${relativePath}/${child.name}` === CODING_FLOW_PROJECT_BASELINE
          ) {
            continue;
          }
          if (child.isSymbolicLink()) {
            throw new WorkflowBundleError(
              'WORKFLOW_BUNDLE_PATH_TRAVERSAL',
              `工作流目录包含符号链接，已拒绝：${relativePath}/${child.name}`
            );
          }
          visit(path.join(fullPath, child.name), `${relativePath}/${child.name}`);
        }
        return;
      }

      if (stat.isFile()) {
        hash.update(`F:${relativePath}\0`);
        const raw = fs.readFileSync(fullPath);
        if (isWorkflowTextFile(relativePath) && !isUtf16WorkflowBuffer(raw)) {
          hash.update(normalizeWorkflowText(raw.toString('utf8')));
        } else {
          hash.update(raw);
        }
        hash.update('\0');
        return;
      }

      throw new WorkflowBundleError(
        'WORKFLOW_BUNDLE_INVALID_BUNDLE',
        `工作流目录包含不支持的文件类型：${relativePath}`
      );
    };

    // 与复制白名单保持一致：只纳入顶层 AGENTS.md 与 .agents/
    for (const topLevel of [AGENTS_FILE, PROJECT_RULE_DIR]) {
      visit(path.join(root, topLevel), topLevel);
    }

    return hash.digest('hex');
  }
}
