/**
 * Tauri 2 桌面壳内置本机 Worker 的窄桥接（apps/web，事项 74 · M1/S4）
 * 职责：
 * 1. 只在 Tauri 桌面壳内探测并封装 5 个窄命令（会话同步/状态查询/普通重启/明确确认重配/同步失效）
 *    与 `nbot:worker-status` 状态事件；纯 Web、普通浏览器与手机（Capacitor）环境立即 no-op、零调用；
 * 2. 严格校验壳返回的信封与事件（camelCase 字段、状态枚举、非负整数 generation），畸形载荷一律丢弃；
 * 3. 只传递 AuthContext 当前登录快照与窗口桥接令牌，不接触也不持久化设备长期凭证或一次性连接票。
 */
import { isAndroidNative } from './nativeBridge';

/** 主窗口可订阅的壳状态事件名，载荷字段与 WorkerShellStatus 一致（camelCase）。 */
export const WORKER_STATUS_EVENT = 'nbot:worker-status';

/** 桌面壳对浮层暴露的脱敏状态枚举（禁止私自扩展开关名称以外的未知值当在线）。 */
export const WORKER_SHELL_STATES = [
  'needs_owner',
  'checking',
  'pairing',
  'connecting',
  'online',
  'offline',
  'needs_repair',
  'revoked',
  'storage_error',
  'error',
] as const;

export type WorkerShellState = (typeof WORKER_SHELL_STATES)[number];

const WORKER_SHELL_STATE_SET = new Set<string>(WORKER_SHELL_STATES);

/** 壳返回的脱敏状态；无主人权限时壳只给 state/reasonCode，不带 installId/connectionId。 */
export interface WorkerShellStatus {
  generation: number;
  installId?: string;
  connectionId?: string;
  state: WorkerShellState;
  reasonCode?: string;
  lastConfirmedAt?: string;
}

/** 主窗口桥接令牌：首次同步握手后由壳颁发，后续调用必须携带最新单调序号。 */
export interface BridgeToken {
  handle: string;
  sequence: number;
}

/** 5 个窄命令统一返回的信封：展平状态字段 + 下一次调用应使用的窗口桥接令牌。 */
export interface WorkerSessionEnvelope {
  status: WorkerShellStatus;
  bridge: BridgeToken;
}

/** AuthContext 当前登录快照（仅 Rust 内存用于复核 `/auth/me` 与签发/取票，不回显、不落前端状态）。 */
export interface WorkerSessionSnapshotInput {
  base: string;
  accessToken: string;
  userId: string;
  sid: string;
  role: 'owner' | 'family';
  dataEpoch: string;
  permissionGeneration: string;
  loginInstanceId: string;
  serviceGeneration: number;
}

export type WorkerCommandFailureCode =
  | 'unsupported'
  | 'stale_window'
  | 'invalid_response'
  | 'command_failed';

export interface WorkerCommandFailure {
  ok: false;
  code: WorkerCommandFailureCode;
  /** 已脱敏的通俗中文提示；unsupported 为空串。 */
  message: string;
}

export type WorkerCommandResult = { ok: true; value: WorkerSessionEnvelope } | WorkerCommandFailure;

type TauriInvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type TauriTransformCallbackFn = (callback: (payload: unknown) => void, once?: boolean) => number;
type TauriEventListenFn = (
  event: string,
  handler: (event: unknown) => void
) => Promise<() => void> | (() => void);

interface DesktopHostBridge {
  invoke: TauriInvokeFn;
  transformCallback?: TauriTransformCallbackFn;
  unregisterCallback?: (id: number) => void;
  eventListen?: TauriEventListenFn;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readOptionalText(
  record: Record<string, unknown>,
  key: string
): { ok: boolean; value?: string } {
  const value = record[key];
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== 'string' || !value.trim()) return { ok: false };
  return { ok: true, value };
}

/**
 * 解析并校验壳状态载荷：generation 必须是非负安全整数、state 必须在固定枚举内；
 * 可选字段只接受非空字符串，其它类型或空串一律视为畸形载荷，不覆盖界面状态。
 */
export function parseWorkerShellStatus(raw: unknown): WorkerShellStatus | null {
  if (!isRecord(raw)) return null;
  const generation = raw.generation;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) {
    return null;
  }
  const state = raw.state;
  if (typeof state !== 'string' || !WORKER_SHELL_STATE_SET.has(state)) return null;
  const installId = readOptionalText(raw, 'installId');
  const connectionId = readOptionalText(raw, 'connectionId');
  const reasonCode = readOptionalText(raw, 'reasonCode');
  const lastConfirmedAt = readOptionalText(raw, 'lastConfirmedAt');
  if (!installId.ok || !connectionId.ok || !reasonCode.ok || !lastConfirmedAt.ok) return null;
  const status: WorkerShellStatus = {
    generation,
    state: state as WorkerShellState,
  };
  if (installId.value !== undefined) status.installId = installId.value;
  if (connectionId.value !== undefined) status.connectionId = connectionId.value;
  if (reasonCode.value !== undefined) status.reasonCode = reasonCode.value;
  if (lastConfirmedAt.value !== undefined) status.lastConfirmedAt = lastConfirmedAt.value;
  return status;
}

/** 解析 5 个命令的返回信封：状态字段展平在顶层，另带 bridgeHandle / bridgeSequence。 */
export function parseWorkerSessionEnvelope(raw: unknown): WorkerSessionEnvelope | null {
  if (!isRecord(raw)) return null;
  const status = parseWorkerShellStatus(raw);
  if (!status) return null;
  if (typeof raw.bridgeHandle !== 'string') return null;
  if (
    typeof raw.bridgeSequence !== 'number' ||
    !Number.isSafeInteger(raw.bridgeSequence) ||
    raw.bridgeSequence < 0
  ) {
    return null;
  }
  return {
    status,
    bridge: { handle: raw.bridgeHandle, sequence: raw.bridgeSequence },
  };
}

/** 解析状态事件：兼容直接载荷与 Tauri 事件的 `{ event, id, payload }` 包装。 */
export function parseWorkerStatusEvent(raw: unknown): WorkerShellStatus | null {
  if (isRecord(raw) && 'payload' in raw) {
    return parseWorkerShellStatus(raw.payload);
  }
  return parseWorkerShellStatus(raw);
}

function resolveDesktopHost(): DesktopHostBridge | null {
  if (typeof window === 'undefined') return null;
  const scope = window as unknown as {
    Capacitor?: { isNativePlatform?: () => boolean };
    __TAURI_INTERNALS__?: {
      invoke?: TauriInvokeFn;
      transformCallback?: TauriTransformCallbackFn;
      unregisterCallback?: (id: number) => void;
    };
    __TAURI__?: {
      core?: { invoke?: TauriInvokeFn };
      event?: { listen?: TauriEventListenFn };
    };
  };
  // 手机原生壳（Capacitor）与纯 Web 绝不触发桌面本机代理。
  try {
    if (scope.Capacitor?.isNativePlatform?.() || isAndroidNative()) return null;
  } catch {
    // 探测异常按非桌面端处理
  }
  const eventListen = scope.__TAURI__?.event?.listen;
  const globalEvent = eventListen
    ? eventListen.bind(scope.__TAURI__!.event)
    : undefined;
  const internals = scope.__TAURI_INTERNALS__;
  if (internals && typeof internals.invoke === 'function') {
    return {
      invoke: internals.invoke.bind(internals),
      ...(typeof internals.transformCallback === 'function'
        ? { transformCallback: internals.transformCallback.bind(internals) }
        : {}),
      ...(typeof internals.unregisterCallback === 'function'
        ? { unregisterCallback: internals.unregisterCallback.bind(internals) }
        : {}),
      ...(globalEvent ? { eventListen: globalEvent } : {}),
    };
  }
  const core = scope.__TAURI__?.core;
  if (core && typeof core.invoke === 'function') {
    return {
      invoke: core.invoke.bind(core),
      ...(globalEvent ? { eventListen: globalEvent } : {}),
    };
  }
  return null;
}

/** 当前宿主是否为 Tauri 桌面壳（纯 Web / 手机端返回 false，且不触发任何壳调用）。 */
export function isDesktopWorkerSupported(): boolean {
  return resolveDesktopHost() !== null;
}

function sanitizeInvokeError(error: unknown): WorkerCommandFailure {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const message = raw.trim();
  if (/窗口会话已失效|刷新页面后重试/.test(message)) {
    return { ok: false, code: 'stale_window', message: '当前窗口会话已失效，请刷新页面后重试' };
  }
  if (/需要主人登录/.test(message)) {
    return { ok: false, code: 'command_failed', message: '需要主人登录后才能管理这台电脑的本地代理' };
  }
  // 壳侧命令错误均为面向用户的通俗中文；其它原始异常统一收敛，避免把技术细节带到界面。
  if (message && message.length <= 120 && /[\u4e00-\u9fff]/.test(message)) {
    return { ok: false, code: 'command_failed', message };
  }
  return { ok: false, code: 'command_failed', message: '本机代理暂时无法响应，请稍后重试' };
}

async function invokeWorkerCommand(
  command: string,
  args: Record<string, unknown>,
  options?: { allowEmptyBridge?: boolean }
): Promise<WorkerCommandResult> {
  const host = resolveDesktopHost();
  if (!host) return { ok: false, code: 'unsupported', message: '' };
  try {
    const raw = await host.invoke(command, args);
    const envelope = parseWorkerSessionEnvelope(raw);
    if (!envelope || (!options?.allowEmptyBridge && !envelope.bridge.handle)) {
      return {
        ok: false,
        code: 'invalid_response',
        message: '本机代理返回了无法识别的状态，请稍后重试',
      };
    }
    return { ok: true, value: envelope };
  } catch (error) {
    return sanitizeInvokeError(error);
  }
}

function bridgeArg(bridge?: BridgeToken | null): Record<string, unknown> {
  if (!bridge || !bridge.handle) return {};
  return { bridge: { handle: bridge.handle, sequence: bridge.sequence } };
}

/**
 * 同步当前登录快照；首次不传 bridge 视为新窗口握手，同主体同 sid 续期由壳仅更新 access token。
 * 快照内 accessToken 只交给壳内存复核，调用结果不会回传任何凭据。
 */
export function syncWorkerSession(
  snapshot: WorkerSessionSnapshotInput,
  bridge?: BridgeToken | null
): Promise<WorkerCommandResult> {
  const payload: Record<string, unknown> = {
    base: snapshot.base,
    accessToken: snapshot.accessToken,
    userId: snapshot.userId,
    sid: snapshot.sid,
    role: snapshot.role,
    dataEpoch: snapshot.dataEpoch,
    permissionGeneration: snapshot.permissionGeneration,
    loginInstanceId: snapshot.loginInstanceId,
    serviceGeneration: snapshot.serviceGeneration,
  };
  if (bridge && bridge.handle) {
    payload.bridgeHandle = bridge.handle;
    payload.bridgeSequence = bridge.sequence;
  }
  return invokeWorkerCommand('sync_worker_session', { snapshot: payload });
}

/** 只读查询当前脱敏壳状态（携带窗口桥接令牌，旧窗口或跳号由壳拒绝）。 */
export function getWorkerRuntimeStatus(
  bridge?: BridgeToken | null
): Promise<WorkerCommandResult> {
  return invokeWorkerCommand('get_worker_runtime_status', bridgeArg(bridge));
}

/** 普通重启本机托管代理：复用同一配对与安装身份，重复点击由壳收敛到原进程。 */
export function restartWorkerRuntime(
  bridge?: BridgeToken | null
): Promise<WorkerCommandResult> {
  return invokeWorkerCommand('restart_worker_runtime', bridgeArg(bridge));
}

/** 主人明确确认后的重新配对/修复入口；壳会先封旧代并进入等待中枢确认态。 */
export function confirmWorkerPairing(
  bridge?: BridgeToken | null
): Promise<WorkerCommandResult> {
  return invokeWorkerCommand('confirm_worker_pairing', bridgeArg(bridge));
}

/** 退出/换号/切服/权限变化时的同步失效通知：立即封旧代并回收托管进程树。 */
export function invalidateWorkerSession(
  bridge?: BridgeToken | null,
  reason?: string | null
): Promise<WorkerCommandResult> {
  const args: Record<string, unknown> = bridgeArg(bridge);
  if (typeof reason === 'string' && reason.trim()) {
    args.reason = reason.trim();
  }
  return invokeWorkerCommand('invalidate_worker_session', args, {
    allowEmptyBridge: true,
  });
}

function subscribeViaGlobalEvent(
  listen: TauriEventListenFn,
  listener: (status: WorkerShellStatus) => void
): () => void {
  let disposed = false;
  let unlisten: (() => void) | null = null;
  try {
    const maybe = listen(WORKER_STATUS_EVENT, (event) => {
      if (disposed) return;
      const status = parseWorkerStatusEvent(event);
      if (status) listener(status);
    });
    if (maybe && typeof (maybe as Promise<unknown>).then === 'function') {
      void (maybe as Promise<() => void>)
        .then((off) => {
          if (disposed) {
            try {
              off();
            } catch {
              // 已卸载后的解除订阅异常按已关闭处理
            }
            return;
          }
          unlisten = off;
        })
        .catch(() => undefined);
    } else if (typeof maybe === 'function') {
      unlisten = maybe;
    }
  } catch {
    return () => undefined;
  }
  return () => {
    if (disposed) return;
    disposed = true;
    if (unlisten) {
      const off = unlisten;
      unlisten = null;
      try {
        off();
      } catch {
        // 忽略解除订阅异常
      }
    }
  };
}

/**
 * 订阅 `nbot:worker-status` 脱敏状态事件；返回幂等解除订阅函数。
 * 非桌面环境立即返回空操作，不调用任何 Tauri 命令或回调注册。
 */
export function subscribeWorkerStatus(
  listener: (status: WorkerShellStatus) => void
): () => void {
  const host = resolveDesktopHost();
  if (!host) return () => undefined;
  if (host.eventListen) {
    return subscribeViaGlobalEvent(host.eventListen, listener);
  }
  const { invoke, transformCallback, unregisterCallback } = host;
  if (typeof transformCallback !== 'function') return () => undefined;

  let disposed = false;
  let eventId: number | null = null;
  const callbackId = transformCallback((raw: unknown) => {
    if (disposed) return;
    const status = parseWorkerStatusEvent(raw);
    if (status) listener(status);
  }, false);

  void invoke('plugin:event|listen', {
    event: WORKER_STATUS_EVENT,
    target: { kind: 'Any' },
    handler: callbackId,
  })
    .then((rawId) => {
      const id = typeof rawId === 'number' ? rawId : null;
      if (disposed) {
        // 迟到注册：卸载后才返回事件 ID，立即解除订阅并回收回调。
        unregisterCallback?.(callbackId);
        if (id !== null) {
          void invoke('plugin:event|unlisten', {
            event: WORKER_STATUS_EVENT,
            eventId: id,
          }).catch(() => undefined);
        }
        return;
      }
      eventId = id;
    })
    .catch(() => {
      unregisterCallback?.(callbackId);
    });

  return () => {
    if (disposed) return;
    disposed = true;
    unregisterCallback?.(callbackId);
    if (eventId !== null) {
      const id = eventId;
      eventId = null;
      void invoke('plugin:event|unlisten', {
        event: WORKER_STATUS_EVENT,
        eventId: id,
      }).catch(() => undefined);
    }
  };
}
