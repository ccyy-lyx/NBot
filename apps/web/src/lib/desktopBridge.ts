/**
 * Tauri 2 桌面端前端桥接层（apps/web，M6 S14）
 * 职责：
 * 1. 自动识别 Tauri 2 桌面壳环境（isTauriDesktop），浏览器与安卓端零依赖安全返回 false；
 * 2. 封装 `pick_project_directory()` 系统原生文件夹选择器与 `get_worker_runtime_status()` 状态查询；
 * 3. 提供一键「选择本地目录并注册到云端 authorized_projects」的组合方法，同步手机端立即可见。
 */
import type { AuthorizedProjectDto } from '@nbot/shared';
import { legacyClaimableProjectId, type NBotApiClient } from './api';
import type { WorkerShellStatus } from './desktopWorker';

export type DesktopWorkerState = 'starting' | 'running' | 'stopped' | 'error';

export interface DesktopWorkerRuntimeStatus {
  state: DesktopWorkerState;
  restartCount: number;
  pid: number | null;
  lastError: string | null;
}

interface TauriInvokeBridge {
  invoke<T = unknown>(
    cmd: string,
    args?: Record<string, unknown>
  ): Promise<T>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInvokeBridge;
    __TAURI__?: {
      core?: TauriInvokeBridge;
    };
  }
}

function resolveTauriInvoke(): TauriInvokeBridge['invoke'] | null {
  if (typeof window === 'undefined') return null;
  if (typeof window.__TAURI_INTERNALS__?.invoke === 'function') {
    return window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__);
  }
  if (typeof window.__TAURI__?.core?.invoke === 'function') {
    return window.__TAURI__.core.invoke.bind(window.__TAURI__.core);
  }
  return null;
}

/** 判断当前是否运行在 Tauri 2 桌面壳环境（手机 Capacitor 原生壳即使被注入 Tauri 对象也返回 false） */
export function isTauriDesktop(): boolean {
  if (typeof window === 'undefined') return false;
  const capacitor = (
    window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }
  ).Capacitor;
  try {
    if (capacitor?.isNativePlatform?.()) return false;
  } catch {
    // 原生平台探测异常按非手机处理，继续按 Tauri 宿主判断
  }
  return resolveTauriInvoke() !== null;
}

/** 从 Windows 或 POSIX 绝对路径提取可读项目目录名称 */
export function extractFolderDisplayName(absPath: string): string {
  const cleaned = absPath.trim().replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned || 'local-project';
}

const CANONICAL_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 桌面本机目录授权目标判定：纯 Web/手机保持 remote；桌面只有已确认本机才 ready，否则 blocked。 */
export type LocalDirectoryTargetState =
  | { kind: 'remote' }
  | { kind: 'ready'; installId: string }
  | { kind: 'blocked'; message: string };

/** 判定所需的最小桌面视图（DesktopWorkerView 结构兼容，避免桥接层反向依赖 Hook）。 */
export interface LocalDirectoryTargetView {
  supported: boolean;
  localOnline: boolean;
  windowStale: boolean;
  status: WorkerShellStatus | null;
}

/** 桌面本机目录入口缺少已确认目标时的阻断错误，message 为可直接展示的通俗中文。 */
export class LocalDirectoryTargetBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalDirectoryTargetBlockedError';
  }
}

/**
 * S11 回修：桌面本机目录入口必须携带经中枢确认的本机完整 installId；
 * 未确认/离线/已停用或身份不明时返回明确阻断文案，绝不退回无选择器请求。
 * 纯 Web 与手机远程入口返回 remote，保持既有 CLI/单候选兼容路径不变。
 */
export function resolveLocalDirectoryTarget(
  view: LocalDirectoryTargetView | null | undefined,
  desktopEnv: boolean
): LocalDirectoryTargetState {
  if (!desktopEnv) return { kind: 'remote' };
  if (!view || !view.supported) {
    return {
      kind: 'blocked',
      message: '本机待确认：请先登录主人账号并等待这台电脑完成配对确认后再授权本地目录',
    };
  }
  if (view.windowStale) {
    return {
      kind: 'blocked',
      message: '本机待确认：窗口会话已失效，请刷新页面后重试',
    };
  }
  const installId =
    typeof view.status?.installId === 'string'
      ? view.status.installId.trim().toLowerCase()
      : '';
  if (view.localOnline && CANONICAL_UUID_PATTERN.test(installId)) {
    return { kind: 'ready', installId };
  }
  switch (view.status?.state) {
    case 'pairing':
      return {
        kind: 'blocked',
        message: '本机待确认：配对申请已提交，请等待中枢确认这台电脑上线后再授权本地目录',
      };
    case 'revoked':
    case 'needs_repair':
      return {
        kind: 'blocked',
        message: '本机待确认：这台电脑已停用或需要重新配对，完成确认后才能授权本地目录',
      };
    case 'offline':
      return {
        kind: 'blocked',
        message: '本机离线：请先恢复本机连接并等待中枢确认后再授权本地目录',
      };
    case 'online':
      return {
        kind: 'blocked',
        message: '本机待确认：正在等待中枢确认这台电脑在线，请稍后重试',
      };
    case 'error':
    case 'storage_error':
      return {
        kind: 'blocked',
        message: '本机离线或不可用：请先修复本机连接后再授权本地目录',
      };
    default:
      return {
        kind: 'blocked',
        message: '本机待确认：正在确认这台电脑的状态，请稍后重试',
      };
  }
}

/** 唤起系统原生文件夹选择器；用户取消或非桌面端环境均安全返回 null */
export async function pickProjectDirectory(): Promise<string | null> {
  const invoke = resolveTauriInvoke();
  if (!invoke) return null;
  const selected = await invoke<string | null>('pick_project_directory');
  if (typeof selected !== 'string' || !selected.trim()) {
    return null;
  }
  return selected.trim();
}

/** 查询 Tauri 边车托管的本地 Node Worker 运行状态 */
export async function getWorkerRuntimeStatus(): Promise<DesktopWorkerRuntimeStatus | null> {
  const invoke = resolveTauriInvoke();
  if (!invoke) return null;
  try {
    const res = await invoke<DesktopWorkerRuntimeStatus>(
      'get_worker_runtime_status'
    );
    return res ?? null;
  } catch {
    return null;
  }
}

/** 触发重启 Tauri 边车托管的本地 Node Worker 并返回最新状态 */
export async function restartWorkerRuntime(): Promise<DesktopWorkerRuntimeStatus | null> {
  const invoke = resolveTauriInvoke();
  if (!invoke) return null;
  try {
    const res = await invoke<DesktopWorkerRuntimeStatus>(
      'restart_worker_runtime'
    );
    return res ?? null;
  } catch {
    return null;
  }
}

/** V5-WIN-02：添加目录命中旧命令行遗留同路径工作区时的确认上下文（供上层弹出接管确认）。 */
export interface LegacyProjectClaimableInfo {
  projectId: string;
  name: string;
  absPath: string;
  installId: string;
}

export interface PickAndAuthorizeOptions {
  installId?: string | null;
  /**
   * 桌面浮层本机目录入口在打开选择器前与真正提交前复核当前本机身份；
   * 返回 blocked 时抛错并中止，绝不退回无选择器请求；缺省保持旧兼容行为。
   */
  verifyLocalTarget?: () => LocalDirectoryTargetState;
  /** 命中 409 LEGACY_PROJECT_CLAIMABLE 时回调确认上下文并返回 null（不改动任何数据）。 */
  onLegacyClaimable?: (info: LegacyProjectClaimableInfo) => void;
}

function normalizeTargetInstallId(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** 解析并复核提交目标；blocked 或无目标桌面调用在发出任何选择器/网络请求前即中止。 */
function resolveAuthorizeInstallId(
  options: PickAndAuthorizeOptions | undefined,
  fallback: string,
  desktopLocal: boolean
): string {
  let installId = fallback;
  if (options?.verifyLocalTarget) {
    const state = options.verifyLocalTarget();
    if (state.kind === 'blocked') {
      throw new LocalDirectoryTargetBlockedError(state.message);
    }
    if (state.kind === 'ready') {
      installId = state.installId;
    }
  }
  if (desktopLocal && !installId) {
    throw new LocalDirectoryTargetBlockedError(
      '本机待确认：桌面目录授权必须携带已确认的本机安装编号，请先完成本机配对并等待中枢确认'
    );
  }
  return installId;
}

/** 在桌面端选择本地文件夹并自动注册到云端 authorized_projects 白名单 */
export async function pickAndAuthorizeProject(
  api: NBotApiClient,
  target?: PickAndAuthorizeOptions
): Promise<AuthorizedProjectDto | null> {
  const desktopLocal = isTauriDesktop();
  const initialInstallId = normalizeTargetInstallId(target?.installId);
  // 未确认本机身份时禁止打开系统选择器，更不能省掉目标发起请求。
  resolveAuthorizeInstallId(target, initialInstallId, desktopLocal);
  const absPath = await pickProjectDirectory();
  if (!absPath) return null;
  // 选择器返回后、真正提交前再次核验当前本机身份；状态切换导致未确认时中止提交。
  const submitInstallId = resolveAuthorizeInstallId(target, initialInstallId, desktopLocal);
  const name = extractFolderDisplayName(absPath);
  try {
    return await api.createAuthorizedProject({
      name,
      absPath,
      ...(submitInstallId ? { installId: submitInstallId } : {}),
    });
  } catch (error) {
    // 旧命令行遗留同路径工作区：交上层确认是否由目标电脑接管，此处零改动、零授权。
    const claimProjectId = legacyClaimableProjectId(error);
    if (claimProjectId && submitInstallId && target?.onLegacyClaimable) {
      target.onLegacyClaimable({
        projectId: claimProjectId,
        name,
        absPath,
        installId: submitInstallId,
      });
      return null;
    }
    throw error;
  }
}
