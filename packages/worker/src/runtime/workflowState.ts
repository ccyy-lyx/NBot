/**
 * 内置工作流本机启动状态（packages/worker）
 * 职责：
 * 1) 读写 `%NBOT_HOME%/workflows/coding_flow/active.json`，记录来源/版本/上游提交/检查时间/失败原因；
 * 2) 启动时按状态优先加载上次 GitHub 缓存或本地源目录，失败回退随仓内置；
 * 3) 只允许安全的版本目录名与工作流根内路径，防止状态文件被改成路径穿越。
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveCanonicalPath } from '../pathGuard.js';
import {
  resolveBuiltinCodingFlowDir,
  validateAndLoadWorkflowBundle,
  type LoadedWorkflowBundle,
} from '../workflowEngine.js';
import { resolveNbotHome } from './attachments.js';
import { isSafeWorkflowBundleVersion } from './workflowBundle.js';

export type WorkflowSourceKind = 'github' | 'cache' | 'builtin' | 'local';

/** Worker 本地 active.json 的状态结构（与 Hub DTO 的来源字段保持一致） */
export interface ActiveWorkflowState {
  sourceKind: WorkflowSourceKind;
  bundleVersion: string;
  sourcePath: string;
  upstreamRef: string | null;
  checkedAt: string;
  lastError: string | null;
}

export interface ActiveWorkflowStateReadResult {
  state: ActiveWorkflowState | null;
  warning: string | null;
}

export interface StartupWorkflowResult {
  bundle: LoadedWorkflowBundle;
  state: ActiveWorkflowState;
  warning: string | null;
}

const WORKFLOW_SOURCE_KINDS: readonly WorkflowSourceKind[] = [
  'github',
  'cache',
  'builtin',
  'local',
];

/** 工作流缓存根目录：所有版本目录都必须位于此目录内 */
export function resolveWorkflowCacheRoot(
  nbotHome: string = resolveNbotHome()
): string {
  return path.join(nbotHome, 'workflows', 'coding_flow');
}

/** active.json 固定路径 */
export function resolveActiveWorkflowStatePath(
  nbotHome: string = resolveNbotHome()
): string {
  return path.join(resolveWorkflowCacheRoot(nbotHome), 'active.json');
}

/** 版本目录名只允许字母数字开头，阻断 ..、盘符、分隔符、尾随点与 Windows 保留名 */
export function isSafeWorkflowVersion(version: string): boolean {
  return isSafeWorkflowBundleVersion(version);
}

function isWorkflowSourceKind(value: unknown): value is WorkflowSourceKind {
  return (
    typeof value === 'string' &&
    (WORKFLOW_SOURCE_KINDS as readonly string[]).includes(value)
  );
}

/** 只允许工作流缓存根内的路径，避免 active.json 被篡改后越界读写 */
function isInsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
}

/** 校验从 JSON 读出的状态；字段缺失或来源非法一律视为损坏 */
function parseActiveWorkflowState(
  value: unknown
): ActiveWorkflowState | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    !isWorkflowSourceKind(record.sourceKind) ||
    typeof record.bundleVersion !== 'string' ||
    !record.bundleVersion.trim() ||
    typeof record.sourcePath !== 'string' ||
    !record.sourcePath.trim() ||
    typeof record.checkedAt !== 'string' ||
    !record.checkedAt.trim()
  ) {
    return null;
  }
  if (
    (record.sourceKind === 'github' || record.sourceKind === 'cache') &&
    !isSafeWorkflowVersion(record.bundleVersion)
  ) {
    return null;
  }
  const upstreamRef =
    record.upstreamRef === null || record.upstreamRef === undefined
      ? null
      : typeof record.upstreamRef === 'string'
        ? record.upstreamRef
        : null;
  const lastError =
    record.lastError === null || record.lastError === undefined
      ? null
      : typeof record.lastError === 'string'
        ? record.lastError
        : null;
  return {
    sourceKind: record.sourceKind,
    bundleVersion: record.bundleVersion,
    sourcePath: record.sourcePath,
    upstreamRef,
    checkedAt: record.checkedAt,
    lastError,
  };
}

/** 读取本机状态；文件不存在返回空，损坏返回 warning 供启动时回退内置 */
export function readActiveWorkflowState(
  nbotHome: string = resolveNbotHome()
): ActiveWorkflowStateReadResult {
  const target = resolveActiveWorkflowStatePath(nbotHome);
  let raw: string;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { state: null, warning: null };
    }
    return {
      state: null,
      warning: '本机工作流状态文件无法读取，已回退随仓内置',
    };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const state = parseActiveWorkflowState(parsed);
    if (!state) {
      return {
        state: null,
        warning: '本机工作流状态文件格式不正确，已回退随仓内置',
      };
    }
    return { state, warning: null };
  } catch {
    return {
      state: null,
      warning: '本机工作流状态文件损坏，已回退随仓内置',
    };
  }
}

/** 原子写入状态：先写临时文件再替换，避免进程中断留下半截 JSON */
export function writeActiveWorkflowState(
  state: ActiveWorkflowState,
  nbotHome: string = resolveNbotHome()
): void {
  const target = resolveActiveWorkflowStatePath(nbotHome);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(
    dir,
    `.active-${process.pid}-${Date.now()}-${Math.random()
      .toString(16)
      .slice(2)}.tmp`
  );
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  try {
    fs.writeFileSync(temp, payload, 'utf8');
    try {
      fs.renameSync(temp, target);
    } catch (replaceError) {
      let targetStats: fs.Stats;
      try {
        targetStats = fs.lstatSync(target);
      } catch {
        throw replaceError;
      }
      if (!targetStats.isFile()) {
        throw new Error('active.json 路径已存在且不是普通文件，拒绝替换');
      }
      const backup = path.join(
        dir,
        `.active-backup-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`
      );
      fs.renameSync(target, backup);
      try {
        fs.renameSync(temp, target);
      } catch (replaceAfterBackupError) {
        fs.renameSync(backup, target);
        throw replaceAfterBackupError;
      }
      try {
        fs.rmSync(backup, { force: true });
      } catch {
        // 新状态已经完整落盘，备份清理失败不改变写入结果。
      }
    }
  } catch (err) {
    // 替换失败时保留上一次成功写入的 active.json。
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

/** 解析 GitHub/缓存版本目录；任何越界或非法版本都返回 null */
export function resolveCachedWorkflowDir(
  nbotHome: string,
  version: string
): string | null {
  if (!isSafeWorkflowVersion(version)) return null;
  const root = resolveCanonicalPath(resolveWorkflowCacheRoot(nbotHome));
  const candidate = resolveCanonicalPath(path.join(root, version));
  return isInsideRoot(root, candidate) ? candidate : null;
}

function loadBuiltinBundle(): LoadedWorkflowBundle {
  const result = validateAndLoadWorkflowBundle(resolveBuiltinCodingFlowDir());
  if (!result.ok) {
    throw new Error(`随仓内置工作流不可用：${result.reason}`);
  }
  return result.bundle;
}

export function makeBuiltinWorkflowState(
  bundle: LoadedWorkflowBundle,
  checkedAt: string
): ActiveWorkflowState {
  return {
    sourceKind: 'builtin',
    bundleVersion: bundle.bundleVersion,
    sourcePath: bundle.sourcePath,
    upstreamRef: null,
    checkedAt,
    lastError: null,
  };
}

export function makeLocalWorkflowState(
  bundle: LoadedWorkflowBundle,
  checkedAt: string
): ActiveWorkflowState {
  return {
    sourceKind: 'local',
    bundleVersion: bundle.bundleVersion,
    sourcePath: bundle.sourcePath,
    upstreamRef: null,
    checkedAt,
    lastError: null,
  };
}

export function makeGithubWorkflowState(
  bundle: LoadedWorkflowBundle,
  checkedAt: string,
  upstreamRef: string | null
): ActiveWorkflowState {
  return {
    sourceKind: 'github',
    bundleVersion: bundle.bundleVersion,
    sourcePath: bundle.sourcePath,
    upstreamRef,
    checkedAt,
    lastError: null,
  };
}

/**
 * 启动加载：优先上次 GitHub 缓存/本地源目录，失败回退随仓内置。
 * 启动过程绝不联网；回退原因写入 lastError，设置页可直接展示。
 */
export function loadStartupWorkflow(options: {
  nbotHome?: string;
  now?: () => Date;
} = {}): StartupWorkflowResult {
  const nbotHome = options.nbotHome ?? resolveNbotHome();
  const now = options.now ?? (() => new Date());
  const read = readActiveWorkflowState(nbotHome);

  const persist = (state: ActiveWorkflowState) => {
    try {
      writeActiveWorkflowState(state, nbotHome);
    } catch {
      // 启动时的状态回写失败不影响已验证的内存副本。
    }
  };

  const fallback = (warning: string | null): StartupWorkflowResult => {
    const bundle = loadBuiltinBundle();
    const state = makeBuiltinWorkflowState(bundle, now().toISOString());
    if (warning) state.lastError = warning;
    persist(state);
    return { bundle, state, warning };
  };

  if (!read.state) return fallback(read.warning);
  const state = read.state;

  if (state.sourceKind === 'builtin') {
    const bundle = loadBuiltinBundle();
    const effective: ActiveWorkflowState = {
      ...state,
      bundleVersion: bundle.bundleVersion,
      sourcePath: bundle.sourcePath,
    };
    if (state.bundleVersion !== effective.bundleVersion || state.sourcePath !== effective.sourcePath) {
      persist(effective);
    }
    return { bundle, state: effective, warning: null };
  }

  if (state.sourceKind === 'github' || state.sourceKind === 'cache') {
    const dir = resolveCachedWorkflowDir(nbotHome, state.bundleVersion);
    if (!dir) {
      return fallback(
        '上次 GitHub 缓存目录不存在或不安全，已回退随仓内置'
      );
    }
    const loaded = validateAndLoadWorkflowBundle(dir);
    if (!loaded.ok) {
      return fallback(
        `上次 GitHub 缓存不可用（${loaded.reason}），已回退随仓内置`
      );
    }
    if (loaded.bundle.bundleVersion !== state.bundleVersion) {
      return fallback('上次 GitHub 缓存内容与记录的版本不一致，已回退随仓内置');
    }
    const effective: ActiveWorkflowState = {
      ...state,
      sourceKind: 'cache',
      bundleVersion: loaded.bundle.bundleVersion,
      sourcePath: loaded.bundle.sourcePath,
    };
    persist(effective);
    return { bundle: loaded.bundle, state: effective, warning: null };
  }

  // local：本地源可能正处于部分更新状态，优先沿用上次成功刷新时固定的副本。
  const loaded = validateAndLoadWorkflowBundle(state.sourcePath);
  if (!loaded.ok) {
    const dir = resolveCachedWorkflowDir(nbotHome, state.bundleVersion);
    const previous = dir && validateAndLoadWorkflowBundle(dir);
    if (previous && previous.ok && previous.bundle.bundleVersion === state.bundleVersion) {
      const warning = `本地工作流源目录不可用（${loaded.reason}），已使用上次成功的只读副本`;
      const retained = { ...state, lastError: warning };
      persist(retained);
      return { bundle: previous.bundle, state: retained, warning };
    }
    return fallback(
      `本地工作流源目录不可用（${loaded.reason}），已回退随仓内置`
    );
  }
  const effective: ActiveWorkflowState = {
    ...state,
    bundleVersion: loaded.bundle.bundleVersion,
    sourcePath: loaded.bundle.sourcePath,
    lastError: null,
  };
  persist(effective);
  return { bundle: loaded.bundle, state: effective, warning: null };
}
