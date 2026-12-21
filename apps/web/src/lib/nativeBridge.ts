/**
 * Capacitor 7 安卓原生能力与浏览器双端桥接层（apps/web，M6 S13）
 * 职责：
 * 1. 自动识别 Capacitor 原生安卓运行环境（isAndroidNative），浏览器端平滑降级 Web API，零硬依赖崩溃；
 * 2. 安卓原生按住说话录音（capacitor-voice-recorder）：权限被拒时返回通俗中文提示，绝不闪退；
 * 3. 安卓本地系统通知（@capacitor/local-notifications）：收到 Code 待审批提醒时弹窗通知，点击直达对应会话。
 */

/** Capacitor 运行时全局桥接最小类型（避免浏览器打包引入原生插件硬依赖） */
export interface CapacitorVoiceRecorderPlugin {
  requestAudioRecordingPermission(): Promise<{ value: boolean }>;
  startRecording(): Promise<{ value: boolean }>;
  stopRecording(): Promise<{
    value: {
      recordDataBase64: string;
      msDuration: number;
      mimeType?: string;
    };
  }>;
}

export interface CapacitorLocalNotificationsPlugin {
  checkPermissions?: () => Promise<{ display: string }>;
  requestPermissions(): Promise<{ display: string }>;
  schedule(options: {
    notifications: Array<{
      id: number;
      title: string;
      body: string;
      extra?: Record<string, unknown>;
    }>;
  }): Promise<unknown>;
  addListener?(
    eventName: 'localNotificationActionPerformed',
    listener: (event: {
      notification?: { extra?: Record<string, unknown> };
    }) => void
  ): Promise<{ remove: () => Promise<void> | void }> | { remove: () => void };
}

export interface CapacitorRuntimeBridge {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  Plugins?: {
    VoiceRecorder?: CapacitorVoiceRecorderPlugin;
    LocalNotifications?: CapacitorLocalNotificationsPlugin;
  };
}

declare global {
  interface Window {
    Capacitor?: CapacitorRuntimeBridge;
  }
}

export type NativePlatform = 'android' | 'ios' | 'web';

export interface NativeVoiceResult {
  ok: true;
  blob: Blob;
  durationMs: number;
}

export interface NativeVoiceFailure {
  ok: false;
  userMessage: string;
}

export type NativeVoiceStopOutcome = NativeVoiceResult | NativeVoiceFailure;

function getCapacitor(): CapacitorRuntimeBridge | null {
  if (typeof window === 'undefined') return null;
  return window.Capacitor ?? null;
}

/** 获取当前宿主平台类型 */
export function getNativePlatform(): NativePlatform {
  const cap = getCapacitor();
  if (!cap?.isNativePlatform?.()) return 'web';
  const p = cap.getPlatform?.();
  if (p === 'android') return 'android';
  if (p === 'ios') return 'ios';
  return 'web';
}

/** 判断是否运行在 Capacitor 安卓原生壳内 */
export function isAndroidNative(): boolean {
  return getNativePlatform() === 'android';
}

/** 将 Base64 音频安全解码为标准 Blob（兼容浏览器与 jsdom） */
function base64ToBlob(base64: string, mimeType: string): Blob {
  const clean = base64.replace(/^data:[^;]+;base64,/, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

/** 在安卓原生端启动麦克风录音（权限被拒返回友好中文提示，不抛出未捕获异常） */
export async function startNativeVoiceRecording(): Promise<
  { ok: true } | NativeVoiceFailure
> {
  const plugin = getCapacitor()?.Plugins?.VoiceRecorder;
  if (!isAndroidNative() || !plugin) {
    return {
      ok: false,
      userMessage: '当前环境未启用原生录音插件，请直接打字发送',
    };
  }
  try {
    const perm = await plugin.requestAudioRecordingPermission();
    if (!perm?.value) {
      return {
        ok: false,
        userMessage: '未获得麦克风权限，请在手机系统设置中开启录音权限或直接打字发送',
      };
    }
    const started = await plugin.startRecording();
    if (!started?.value) {
      return {
        ok: false,
        userMessage: '麦克风正被占用，暂时无法录音，请稍后重试或直接打字发送',
      };
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      userMessage: '无法启动手机录音，请检查麦克风权限或直接打字发送',
    };
  }
}

/** 在安卓原生端停止麦克风录音并转换为 Blob 音频 */
export async function stopNativeVoiceRecording(): Promise<NativeVoiceStopOutcome> {
  const plugin = getCapacitor()?.Plugins?.VoiceRecorder;
  if (!isAndroidNative() || !plugin) {
    return {
      ok: false,
      userMessage: '语音录音已中断，请重试或直接打字发送',
    };
  }
  try {
    const res = await plugin.stopRecording();
    const data = res?.value;
    if (!data?.recordDataBase64) {
      return { ok: false, userMessage: '未听清，请重试' };
    }
    const mime = data.mimeType || 'audio/mp4';
    const blob = base64ToBlob(data.recordDataBase64, mime);
    return {
      ok: true,
      blob,
      durationMs: Math.max(0, Number(data.msDuration) || 0),
    };
  } catch {
    return {
      ok: false,
      userMessage: '结束录音失败，请重试或直接打字发送',
    };
  }
}

/** 构造用于 Android LocalNotifications 的稳定正整数通知 ID */
function hashNotificationId(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) {
    h = (h * 31 + seed.charCodeAt(i)) | 0;
  }
  return Math.abs(h % 2_000_000_000) || 1;
}

/** S24：系统通知只接受固定白名单种类，禁止把原 DTO 的自由标题或正文带出权限边界。 */
export type NotificationKind = 'approval' | 'question';

const notificationSummaries: Record<NotificationKind, { title: string; body: string }> = {
  approval: { title: '有新的审批等待处理', body: '请打开 NBot 查看并处理这条审批。' },
  question: { title: '有新的提问等待回答', body: '请打开 NBot 查看并回答这条提问。' },
};

export function normalizeNotificationKind(value: unknown): NotificationKind | null {
  return value === 'approval' || value === 'question' ? value : null;
}

/** 由通知出口按 kind 生成固定中文摘要，不含任何 DTO 标题、命令、路径、项目名或会话标识。 */
export function fixedNotificationSummary(kind: NotificationKind): { title: string; body: string } {
  const summary = notificationSummaries[kind];
  return { title: summary.title, body: summary.body };
}

export interface NotificationCapability {
  channel: 'android' | 'tauri' | 'web' | 'none';
  supported: boolean;
  permission: 'granted' | 'denied' | 'default' | 'unsupported';
  canNotify: boolean;
}

/** Tauri 2 桌面壳注入的通知桥接适配器；所有字段只允许固定摘要与不透明引用。 */
export interface TauriNotificationBridge {
  isPermissionGranted(): Promise<boolean> | boolean;
  /**
   * 可选：真实通知权限态。桌面壳核对 Windows 系统/应用通知设置后返回；
   * 缺省时由 isPermissionGranted 映射为 granted/default。
   */
  permissionState?():
    | Promise<'granted' | 'denied' | 'default' | 'unsupported'>
    | 'granted' | 'denied' | 'default' | 'unsupported';
  requestPermission?(): Promise<'granted' | 'denied' | 'default'> | 'granted' | 'denied' | 'default';
  notify(options: {
    title: string;
    body: string;
    data: { kind: NotificationKind; targetRef: string };
  }): Promise<void> | void;
  onAction?(
    listener: (payload: { data?: { kind?: unknown; targetRef?: unknown } }) => void
  ): Promise<() => void> | (() => void);
}

declare global {
  interface Window {
    __TAURI_NOTIFICATION__?: TauriNotificationBridge;
  }
}

/** Tauri 2 桌面壳仅暴露给主窗口的窄通知命令与事件；载荷白名单由壳与前端双重校验。 */
const TAURI_NOTIFICATION_PERMISSION_COMMAND = 'notification_permission_state';
const TAURI_NOTIFICATION_NOTIFY_COMMAND = 'notification_notify';
const TAURI_NOTIFICATION_TAKE_ACTION_COMMAND = 'notification_take_pending_action';
const TAURI_NOTIFICATION_ACTION_EVENT = 'nbot:notification-action';

type TauriInvokeLike = {
  invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
};

type TauriInternalsLike = TauriInvokeLike & {
  transformCallback?: (callback: (payload: unknown) => void, once?: boolean) => number;
  unregisterCallback?: (id: number) => void;
};

function getTauriInternals(): TauriInternalsLike | null {
  if (typeof window === 'undefined') return null;
  const scope = window as unknown as {
    __TAURI_INTERNALS__?: TauriInternalsLike;
    __TAURI__?: { core?: TauriInternalsLike };
  };
  if (scope.__TAURI_INTERNALS__ && typeof scope.__TAURI_INTERNALS__.invoke === 'function') {
    return scope.__TAURI_INTERNALS__;
  }
  const core = scope.__TAURI__?.core;
  if (core && typeof core.invoke === 'function') return core;
  return null;
}

/** 壳回传动作只允许 `{ kind, targetRef }` 两字段；其余字段一律丢弃。 */
function readTauriActionPayload(raw: unknown): { kind: NotificationKind; targetRef: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const kind = normalizeNotificationKind(record.kind);
  const targetRef = typeof record.targetRef === 'string' && isOpaqueTargetRef(record.targetRef)
    ? record.targetRef
    : null;
  if (!kind || !targetRef) return null;
  return { kind, targetRef };
}

/**
 * 构造真实桌面壳 IPC 适配器：
 * - 权限探测调用壳命令 notification_permission_state（Windows 上核对系统/应用通知设置，绝不信任插件固定 granted）；
 * - 发送只提交 kind/targetRef，标题正文与 extra 由 Rust 侧固定生成；
 * - 点击回传订阅壳事件 nbot:notification-action，事件只作为“暂存动作可取”的信号，再通过
 *   notification_take_pending_action 原子取走一次；回调早于监听时由壳暂存等待首次接收。
 */
function createTauriIpcNotificationBridge(invoke: NonNullable<TauriInvokeLike['invoke']>): TauriNotificationBridge {
  return {
    permissionState: async () => {
      const raw = await invoke<unknown>(TAURI_NOTIFICATION_PERMISSION_COMMAND);
      if (raw === 'granted') return 'granted';
      if (raw === 'denied') return 'denied';
      return 'unsupported';
    },
    isPermissionGranted: async () => (await invoke<unknown>(TAURI_NOTIFICATION_PERMISSION_COMMAND)) === 'granted',
    requestPermission: async () => {
      const raw = await invoke<unknown>(TAURI_NOTIFICATION_PERMISSION_COMMAND);
      if (raw === 'granted') return 'granted';
      if (raw === 'denied') return 'denied';
      return 'default';
    },
    notify: async ({ data }) => {
      const kind = normalizeNotificationKind(data.kind);
      if (!kind || !isOpaqueTargetRef(data.targetRef)) throw new Error('invalid notification payload');
      // 只提交固定种类与不透明引用；标题、正文与 extra 由 Rust 壳再生成并白名单校验。
      await invoke(TAURI_NOTIFICATION_NOTIFY_COMMAND, { kind, targetRef: data.targetRef });
    },
    onAction: (listener) => {
      const internals = getTauriInternals();
      const transform = internals?.transformCallback?.bind(internals);
      if (!internals || !transform) return () => undefined;
      let disposed = false;
      let eventId: number | null = null;
      let draining = false;
      let pendingDrain = false;
      const deliver = (raw: unknown) => {
        if (disposed) return;
        const payload = readTauriActionPayload(raw);
        if (!payload) return;
        listener({ data: payload });
      };
      const drain = async () => {
        if (disposed) return;
        if (draining) {
          pendingDrain = true;
          return;
        }
        draining = true;
        try {
          do {
            pendingDrain = false;
            const raw = await invoke(TAURI_NOTIFICATION_TAKE_ACTION_COMMAND);
            if (disposed) return;
            deliver(raw);
          } while (pendingDrain && !disposed);
        } catch {
          // 壳命令暂不可用按无待取动作处理；不伪造点击。
        } finally {
          draining = false;
        }
      };
      const callbackId = transform(() => { void drain(); }, false);
      void invoke('plugin:event|listen', {
        event: TAURI_NOTIFICATION_ACTION_EVENT,
        target: { kind: 'Any' },
        handler: callbackId,
      })
        .then((id) => {
          if (disposed) {
            // 迟到注册：卸载后监听结果才返回，立即解除订阅并回收回调。
            void invoke('plugin:event|unlisten', { event: TAURI_NOTIFICATION_ACTION_EVENT, eventId: id })
              .catch(() => undefined);
            internals.unregisterCallback?.(callbackId);
            return;
          }
          eventId = typeof id === 'number' ? id : null;
          // 监听就绪后补取早于监听暂存的单次点击（只消费一次）。
          void drain();
        })
        .catch(() => {
          internals.unregisterCallback?.(callbackId);
        });
      return () => {
        if (disposed) return;
        disposed = true;
        internals.unregisterCallback?.(callbackId);
        if (eventId !== null) {
          const id = eventId;
          eventId = null;
          void invoke('plugin:event|unlisten', { event: TAURI_NOTIFICATION_ACTION_EVENT, eventId: id })
            .catch(() => undefined);
        }
      };
    },
  };
}

function getTauriNotificationBridge(): TauriNotificationBridge | null {
  if (typeof window === 'undefined') return null;
  const direct = window.__TAURI_NOTIFICATION__;
  if (direct && typeof direct.notify === 'function' && typeof direct.isPermissionGranted === 'function') {
    return direct;
  }
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  return createTauriIpcNotificationBridge(internals.invoke.bind(internals));
}

/** 先判浏览器/壳权限与能力，再决定是否需要稳定版本或计数请求；这里绝不主动弹权限框。 */
export async function notificationCapability(): Promise<NotificationCapability> {
  const nativePlugin = getCapacitor()?.Plugins?.LocalNotifications;
  if (isAndroidNative() && nativePlugin) {
    try {
      const checked = nativePlugin.checkPermissions ? await nativePlugin.checkPermissions() : null;
      const display = checked?.display;
      const permission =
        display === 'granted' ? 'granted' : display === 'denied' ? 'denied' : 'default';
      return { channel: 'android', supported: true, permission, canNotify: permission === 'granted' };
    } catch {
      return { channel: 'android', supported: false, permission: 'unsupported', canNotify: false };
    }
  }
  const tauriBridge = getTauriNotificationBridge();
  if (tauriBridge) {
    try {
      if (tauriBridge.permissionState) {
        const state = await tauriBridge.permissionState();
        // 桌面壳核对系统/应用通知设置；禁用、拒绝或未知一律不可发送。
        if (state === 'granted') {
          return { channel: 'tauri', supported: true, permission: 'granted', canNotify: true };
        }
        if (state === 'denied') {
          return { channel: 'tauri', supported: true, permission: 'denied', canNotify: false };
        }
        if (state === 'default') {
          return { channel: 'tauri', supported: true, permission: 'default', canNotify: false };
        }
        return { channel: 'tauri', supported: false, permission: 'unsupported', canNotify: false };
      }
      const granted = await tauriBridge.isPermissionGranted();
      return {
        channel: 'tauri',
        supported: true,
        permission: granted ? 'granted' : 'default',
        canNotify: granted,
      };
    } catch {
      return { channel: 'tauri', supported: false, permission: 'unsupported', canNotify: false };
    }
  }
  if (
    typeof window !== 'undefined' &&
    'Notification' in window &&
    typeof window.Notification === 'function'
  ) {
    const raw = window.Notification.permission;
    const permission = raw === 'granted' ? 'granted' : raw === 'denied' ? 'denied' : 'default';
    return { channel: 'web', supported: true, permission, canNotify: permission === 'granted' };
  }
  return { channel: 'none', supported: false, permission: 'unsupported', canNotify: false };
}

export interface NotificationTargetBinding {
  apiBase: string;
  serviceGeneration: number;
  userId: string;
  role: string;
  loginInstanceId: string;
  sid: string;
  dataEpoch: string;
  permissionGeneration: string;
}

export interface NotificationTargetInput {
  kind: NotificationKind;
  sessionId: string;
  itemId: string;
  revision: string | null;
  binding: NotificationTargetBinding;
}

export interface NotificationTargetRecord extends NotificationTargetInput {
  ref: string;
  createdAt: number;
}

export type NotificationTargetResolution =
  | { ok: true; target: NotificationTargetRecord }
  | { ok: false; reason: 'missing' | 'stale' | 'invalid' };

export interface NotificationClickPayload {
  targetRef: string;
  kind: NotificationKind | null;
}

const notificationTargetStoreKey = 'nbot.codeAttention.notificationTargets';
/** 兼容旧命名：与 notificationCapability 等价的权限与能力查询。 */
export const getNotificationCapability = notificationCapability;

export const MAX_NOTIFICATION_TARGETS = 1000;

/**
 * 生成不透明短引用：只接受 Web Crypto 安全随机源。
 * 缺少安全随机源时返回 null（调用方安全失败：零映射、零发送），绝不退回 Math.random()。
 */
function opaqueTargetRef(): string | null {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi || typeof cryptoApi.getRandomValues !== 'function') return null;
  const bytes = new Uint8Array(12);
  cryptoApi.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `nt_${btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

function isOpaqueTargetRef(ref: unknown): ref is string {
  return typeof ref === 'string' && /^nt_[A-Za-z0-9_-]{8,64}$/.test(ref);
}

export function notificationBindingKey(binding: NotificationTargetBinding | null | undefined): string | null {
  if (!binding) return null;
  const values: unknown[] = [
    binding.apiBase,
    binding.serviceGeneration,
    binding.userId,
    binding.role,
    binding.loginInstanceId,
    binding.sid,
    binding.dataEpoch,
    binding.permissionGeneration,
  ];
  if (values.some((value) => typeof value !== 'string' && typeof value !== 'number')) return null;
  if (!binding.apiBase.trim() && binding.apiBase !== '') return null;
  if (!binding.userId.trim() || !binding.role.trim() || !binding.loginInstanceId.trim()) return null;
  if (typeof binding.serviceGeneration !== 'number' || !Number.isInteger(binding.serviceGeneration) || binding.serviceGeneration < 0) {
    return null;
  }
  return JSON.stringify(values);
}

function sameNotificationBinding(
  left: NotificationTargetBinding | null | undefined,
  right: NotificationTargetBinding | null | undefined
): boolean {
  const leftKey = notificationBindingKey(left);
  const rightKey = notificationBindingKey(right);
  return leftKey !== null && rightKey !== null && leftKey === rightKey;
}

function readNotificationTargets(): NotificationTargetRecord[] {
  try {
    const raw = window.localStorage.getItem(notificationTargetStoreKey);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is NotificationTargetRecord => {
      if (!entry || typeof entry !== 'object') return false;
      const record = entry as Partial<NotificationTargetRecord>;
      return (
        isOpaqueTargetRef(record.ref) &&
        normalizeNotificationKind(record.kind) !== null &&
        typeof record.sessionId === 'string' &&
        typeof record.itemId === 'string' &&
        (record.revision === null || typeof record.revision === 'string') &&
        notificationBindingKey(record.binding as NotificationTargetBinding | null) !== null
      );
    });
  } catch {
    return [];
  }
}

function writeNotificationTargets(entries: NotificationTargetRecord[]): boolean {
  try {
    window.localStorage.setItem(notificationTargetStoreKey, JSON.stringify(entries));
    return true;
  } catch {
    return false;
  }
}

/** 保存不透明短引用到原事项的本地映射；最多 1,000 条，超限安全淘汰最旧项。 */
export function rememberNotificationTarget(input: NotificationTargetInput): string | null {
  const kind = normalizeNotificationKind(input.kind);
  const bindingKey = notificationBindingKey(input.binding);
  if (!kind || !bindingKey || !input.sessionId || !input.itemId) return null;
  const entries = readNotificationTargets();
  const existing = new Set(entries.map((entry) => entry.ref));
  let ref = opaqueTargetRef();
  if (!ref) return null;
  for (let attempt = 0; existing.has(ref) && attempt < 4; attempt += 1) {
    const next = opaqueTargetRef();
    if (!next) return null;
    ref = next;
  }
  if (existing.has(ref)) return null;
  entries.push({
    ref,
    kind,
    sessionId: input.sessionId,
    itemId: input.itemId,
    revision: input.revision,
    binding: { ...input.binding },
    createdAt: Date.now(),
  });
  const bounded = entries.length > MAX_NOTIFICATION_TARGETS
    ? entries.slice(entries.length - MAX_NOTIFICATION_TARGETS)
    : entries;
  return writeNotificationTargets(bounded) ? ref : null;
}

/** 点击时按当前服务、账号、登录、权限代与数据代校验引用；跨主体/跨代引用直接判失效。 */
export function resolveNotificationTarget(
  ref: string | null,
  currentBinding: NotificationTargetBinding | null
): NotificationTargetResolution {
  if (!isOpaqueTargetRef(ref)) return { ok: false, reason: 'invalid' };
  if (!notificationBindingKey(currentBinding)) return { ok: false, reason: 'invalid' };
  const entries = readNotificationTargets();
  const index = entries.findIndex((entry) => entry.ref === ref);
  if (index < 0) return { ok: false, reason: 'missing' };
  const target = entries[index];
  if (!target) return { ok: false, reason: 'missing' };
  if (!sameNotificationBinding(target.binding, currentBinding)) {
    // 跨主体或跨代引用不得复用，顺带清掉失效映射。
    entries.splice(index, 1);
    writeNotificationTargets(entries);
    return { ok: false, reason: 'stale' };
  }
  return { ok: true, target };
}

/** 退出、换号、切服、同号重登、撤权或换代时清空不匹配的旧映射。 */
export function syncNotificationTargetBinding(currentBinding: NotificationTargetBinding | null): void {
  const currentKey = notificationBindingKey(currentBinding);
  if (!currentKey) {
    clearNotificationTargets();
    return;
  }
  const entries = readNotificationTargets();
  const kept = entries.filter((entry) => notificationBindingKey(entry.binding) === currentKey);
  if (kept.length !== entries.length) writeNotificationTargets(kept);
}

function notificationIdentityKey(binding: NotificationTargetBinding): string | null {
  if (!notificationBindingKey(binding)) return null;
  return JSON.stringify([
    binding.apiBase,
    binding.serviceGeneration,
    binding.userId,
    binding.role,
    binding.loginInstanceId,
    binding.sid,
    binding.dataEpoch,
  ]);
}

/**
 * 权限代尚未确认的冷启暂态：只清退已知身份/代际（服务、账号、角色、登录实例、sid、数据代）
 * 失配的旧项，保留同一登录的映射、冻结版本与待消费点击；权威权限代到达后再做完整核对。
 */
export function syncNotificationTargetIdentity(currentBinding: NotificationTargetBinding | null): void {
  const currentIdentity = currentBinding ? notificationIdentityKey(currentBinding) : null;
  if (!currentIdentity) {
    clearNotificationTargets();
    return;
  }
  const entries = readNotificationTargets();
  const kept = entries.filter((entry) => notificationIdentityKey(entry.binding) === currentIdentity);
  if (kept.length !== entries.length) writeNotificationTargets(kept);
}

export function clearNotificationTargets(): void {
  try { window.localStorage.removeItem(notificationTargetStoreKey); } catch { /* 受限存储按无映射处理。 */ }
}

/** 只读核对不透明引用映射是否仍存在且与当前绑定一致；不改写本地映射，供最终投递前同步复核。 */
export function isNotificationTargetCurrent(
  ref: string | null,
  currentBinding: NotificationTargetBinding | null
): boolean {
  if (!isOpaqueTargetRef(ref)) return false;
  if (!notificationBindingKey(currentBinding)) return false;
  const entries = readNotificationTargets();
  const target = entries.find((entry) => entry.ref === ref);
  return Boolean(target && sameNotificationBinding(target.binding, currentBinding));
}

export function notificationTargetCount(): number {
  return readNotificationTargets().length;
}

export interface ApprovalNotificationParams {
  approvalId?: string;
  sessionId?: string;
  /** 旧调用方的自由文本；S24 起通知出口忽略它，只按 kind 生成固定摘要。 */
  title?: string;
  body?: string;
  attentionSnapshotRef?: string;
  kind?: NotificationKind;
  targetRef?: string;
}

/** 本地通知保存发出前的服务端版本，冷启动点击时仍可固定原访问边界。 */
export interface NotificationAttentionSnapshot {
  revision: string;
  ownerId: string;
  sessionId: string;
  apiBase: string;
}

const notificationSnapshotKey = 'nbot.codeAttention.notificationSnapshots';

/** 通知只携带随机引用，版本和账号范围留在本应用的私有存储中。 */
export function rememberNotificationAttentionSnapshot(snapshot: NotificationAttentionSnapshot): string | null {
  try {
    const raw = window.localStorage.getItem(notificationSnapshotKey);
    const stored: Array<{ ref: string; snapshot: NotificationAttentionSnapshot }> = raw ? JSON.parse(raw) : [];
    const entries = Array.isArray(stored) ? stored.slice(-999) : [];
    const ref = crypto.randomUUID();
    entries.push({ ref, snapshot });
    window.localStorage.setItem(notificationSnapshotKey, JSON.stringify(entries));
    return ref;
  } catch {
    return null;
  }
}

/** 读取本机保存的通知快照；无记录时不能把通知数据当成服务端版本。 */
export function readNotificationAttentionSnapshot(ref: string | null): NotificationAttentionSnapshot | null {
  if (!ref) return null;
  try {
    const raw = window.localStorage.getItem(notificationSnapshotKey);
    const entries: Array<{ ref: string; snapshot: NotificationAttentionSnapshot }> = raw ? JSON.parse(raw) : [];
    return Array.isArray(entries) ? entries.find((item) => item.ref === ref)?.snapshot ?? null : null;
  } catch {
    return null;
  }
}

/**
 * 退出、换账号或切服时清理旧版通知快照；`nt_` 不透明引用映射改由 App 的不透明绑定生命周期清退：
 * 冷启同登录恢复（AuthContext 安装持久会话）不得误删有效映射，权威身份/权限代就绪后再核对或清退。
 */
export function clearNotificationAttentionSnapshots(): void {
  try { window.localStorage.removeItem(notificationSnapshotKey); } catch { /* 受限存储按无缓存处理。 */ }
}

let activeNotificationClickHandler: ((payload: NotificationClickPayload) => void) | null = null;

/** 浏览器/壳点击统一走这里，只携带不透明引用与固定种类。 */
function dispatchNotificationClick(payload: NotificationClickPayload): void {
  activeNotificationClickHandler?.(payload);
}

/** S24 新通知出口：固定白名单摘要 + 不透明短引用，三个出口统一脱敏。 */
export async function showCodeAttentionNotification(input: {
  kind: NotificationKind;
  targetRef: string;
  /**
   * 可选同步有效性判定：入口与最终权限探测返回后各复核一次；
   * 返回 false（或回调抛错）立即中止，零平台发送、零副作用。
   */
  shouldDeliver?: () => boolean;
}): Promise<boolean> {
  const kind = normalizeNotificationKind(input.kind);
  if (!kind || !isOpaqueTargetRef(input.targetRef)) return false;
  const shouldDeliver = typeof input.shouldDeliver === 'function' ? input.shouldDeliver : null;
  const isDeliverable = () => {
    if (!shouldDeliver) return true;
    try {
      return shouldDeliver();
    } catch {
      // 判定本身异常按已失效处理，宁可不发也不向旧主体投递。
      return false;
    }
  };
  if (!isDeliverable()) return false;
  const targetRef = input.targetRef;
  const summary = fixedNotificationSummary(kind);
  const capability = await notificationCapability();
  if (!capability.canNotify) return false;
  // 最终权限探测返回后再次同步复核：等待期间换号、撤权、切服、换代或卸载，立即中止零投递。
  if (!isDeliverable()) return false;
  if (capability.channel === 'android') {
    const nativePlugin = getCapacitor()?.Plugins?.LocalNotifications;
    if (!nativePlugin) return false;
    try {
      await nativePlugin.schedule({
        notifications: [
          {
            id: hashNotificationId(targetRef),
            title: summary.title,
            body: summary.body,
            extra: { route: '/code', kind, targetRef },
          },
        ],
      });
      return true;
    } catch {
      return false;
    }
  }
  if (capability.channel === 'tauri') {
    const bridge = getTauriNotificationBridge();
    if (!bridge) return false;
    try {
      await bridge.notify({
        title: summary.title,
        body: summary.body,
        data: { kind, targetRef },
      });
      return true;
    } catch {
      return false;
    }
  }
  if (capability.channel === 'web') {
    try {
      const notification = new window.Notification(summary.title, {
        body: summary.body,
        tag: targetRef,
        data: { kind, targetRef },
      });
      notification.onclick = () => {
        dispatchNotificationClick({ targetRef, kind });
        notification.close();
      };
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** 兼容旧调用的通知出口：无论入参带什么自由文本，输出一律使用固定摘要。 */
export async function showApprovalNotification(
  params: ApprovalNotificationParams
): Promise<boolean> {
  const kind = normalizeNotificationKind(params.kind);
  if (kind && typeof params.targetRef === 'string' && params.targetRef) {
    return showCodeAttentionNotification({ kind, targetRef: params.targetRef });
  }
  const summary = fixedNotificationSummary(kind ?? 'approval');
  const nativePlugin = getCapacitor()?.Plugins?.LocalNotifications;
  if (isAndroidNative() && nativePlugin) {
    try {
      const checked = nativePlugin.checkPermissions
        ? await nativePlugin.checkPermissions()
        : null;
      const perm =
        checked?.display === 'granted'
          ? checked
          : await nativePlugin.requestPermissions();
      if (perm?.display !== 'granted') {
        return false;
      }
      await nativePlugin.schedule({
        notifications: [
          {
            id: hashNotificationId(params.approvalId ?? params.sessionId ?? 'legacy'),
            title: summary.title,
            body: summary.body,
            extra: {
              route: '/code',
              // 仅旧版已送达通知的兼容路由保留 sessionId；新出口只写不透明 targetRef。
              ...(typeof params.sessionId === 'string' && params.sessionId
                ? { sessionId: params.sessionId }
                : {}),
            },
          },
        ],
      });
      return true;
    } catch {
      return false;
    }
  }

  // 浏览器端平滑降级 Web Notification（无权限或不支持时静默忽略）
  if (
    typeof window !== 'undefined' &&
    'Notification' in window &&
    typeof window.Notification === 'function' &&
    window.Notification.permission === 'granted'
  ) {
    try {
      new window.Notification(summary.title, {
        body: summary.body,
        tag: 'nbot-legacy',
      });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** 注册通知点击回调：新出口只回传不透明 targetRef 与 kind，旧出口保留原 sessionId 路由。 */
export function registerNotificationClickHandler(
  onOpenCodeSession: (sessionId: string) => void,
  onBeforeOpen?: (sessionId: string, snapshotRef: string | null) => void,
  onTargetClick?: (payload: NotificationClickPayload) => void
): () => void {
  const previousClickHandler = activeNotificationClickHandler;
  const handleTargetClick = (payload: NotificationClickPayload) => {
    const kind = normalizeNotificationKind(payload.kind);
    if (!isOpaqueTargetRef(payload.targetRef)) return;
    onTargetClick?.({ targetRef: payload.targetRef, kind });
  };
  activeNotificationClickHandler = handleTargetClick;
  const restoreBrowserHandler = () => {
    if (activeNotificationClickHandler === handleTargetClick) {
      activeNotificationClickHandler = previousClickHandler;
    }
  };

  const nativePlugin = getCapacitor()?.Plugins?.LocalNotifications;
  let removeNativeListener: (() => void) | null = null;
  let removeTauriListener: (() => void) | null = null;
  let disposed = false;
  const onWindowClick = (event: Event) => {
    if (disposed || !onTargetClick) return;
    const detail = (event as CustomEvent<{ targetRef?: unknown; kind?: unknown }>).detail;
    if (typeof detail?.targetRef !== 'string' || !detail.targetRef) return;
    handleTargetClick({ targetRef: detail.targetRef, kind: normalizeNotificationKind(detail.kind) });
  };
  if (typeof window !== 'undefined') window.addEventListener('nbot:notification-click', onWindowClick);

  if (isAndroidNative() && nativePlugin?.addListener) {
    try {
      const maybePromise = nativePlugin.addListener(
        'localNotificationActionPerformed',
        (event) => {
          const extra = event?.notification?.extra;
          const targetRef = typeof extra?.targetRef === 'string' ? extra.targetRef : '';
          if (targetRef) {
            handleTargetClick({
              targetRef,
              kind: normalizeNotificationKind(extra?.kind),
            });
            return;
          }
          const sid = typeof extra?.sessionId === 'string' ? extra.sessionId : '';
          if (sid) {
            const ref = typeof extra?.attentionSnapshotRef === 'string' ? extra.attentionSnapshotRef : null;
            onBeforeOpen?.(sid, ref);
            onOpenCodeSession(sid);
          }
        }
      );

      if (maybePromise && typeof (maybePromise as Promise<unknown>).then === 'function') {
        void (maybePromise as Promise<{ remove: () => Promise<void> | void }>)
          .then((handle) => {
            if (disposed) {
              void handle.remove();
            } else {
              removeNativeListener = () => { void handle.remove(); };
            }
          })
          .catch(() => undefined);
      } else if (maybePromise && typeof (maybePromise as { remove?: unknown }).remove === 'function') {
        const handle = maybePromise as { remove: () => void };
        removeNativeListener = () => handle.remove();
      }
    } catch {
      removeNativeListener = null;
    }
  }

  const tauriBridge = getTauriNotificationBridge();
  if (tauriBridge?.onAction) {
    try {
      const listener = (payload: { data?: { kind?: unknown; targetRef?: unknown } }) => {
        const targetRef = typeof payload?.data?.targetRef === 'string' ? payload.data.targetRef : '';
        if (!targetRef) return;
        handleTargetClick({ targetRef, kind: normalizeNotificationKind(payload?.data?.kind) });
      };
      const maybeHandle = tauriBridge.onAction(listener);
      if (maybeHandle && typeof (maybeHandle as Promise<unknown>).then === 'function') {
        void (maybeHandle as Promise<() => void>)
          .then((handle) => {
            if (disposed) void handle();
            else removeTauriListener = () => { void handle(); };
          })
          .catch(() => undefined);
      } else if (typeof maybeHandle === 'function') {
        removeTauriListener = maybeHandle;
      }
    } catch {
      removeTauriListener = null;
    }
  }

  return () => {
    disposed = true;
    restoreBrowserHandler();
    if (typeof window !== 'undefined') window.removeEventListener('nbot:notification-click', onWindowClick);
    if (removeNativeListener) {
      removeNativeListener();
      removeNativeListener = null;
    }
    if (removeTauriListener) {
      removeTauriListener();
      removeTauriListener = null;
    }
  };
}
