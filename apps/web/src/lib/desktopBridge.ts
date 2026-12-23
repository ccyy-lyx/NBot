/**
 * Tauri 2 桌面端前端桥接层（apps/web，M6 S14）
 * 职责：
 * 1. 自动识别 Tauri 2 桌面壳环境（isTauriDesktop），浏览器与安卓端零依赖安全返回 false；
 * 2. 封装 `pick_project_directory()` 系统原生文件夹选择器与 `get_worker_runtime_status()` 状态查询；
 * 3. 提供一键「选择本地目录并注册到云端 authorized_projects」的组合方法，同步手机端立即可见。
 */
import type { AuthorizedProjectDto } from '@nbot/shared';
import type { NBotApiClient } from './api';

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

/** 判断当前是否运行在 Tauri 2 桌面壳环境 */
export function isTauriDesktop(): boolean {
  return resolveTauriInvoke() !== null;
}

/** 从 Windows 或 POSIX 绝对路径提取可读项目目录名称 */
export function extractFolderDisplayName(absPath: string): string {
  const cleaned = absPath.trim().replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned || 'local-project';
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

/** 在桌面端选择本地文件夹并自动注册到云端 authorized_projects 白名单 */
export async function pickAndAuthorizeProject(
  api: NBotApiClient,
  target?: { installId?: string | null }
): Promise<AuthorizedProjectDto | null> {
  const absPath = await pickProjectDirectory();
  if (!absPath) return null;
  const name = extractFolderDisplayName(absPath);
  const installId =
    typeof target?.installId === 'string'
      ? target.installId.trim().toLowerCase()
      : '';
  return api.createAuthorizedProject({
    name,
    absPath,
    ...(installId ? { installId } : {}),
  });
}
