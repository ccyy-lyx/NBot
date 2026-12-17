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

export interface ApprovalNotificationParams {
  approvalId: string;
  sessionId: string;
  title: string;
  body: string;
  attentionSnapshotRef?: string;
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

/** 退出或换账号时清理通知快照，避免将旧主人的会话范围留给其他账号。 */
export function clearNotificationAttentionSnapshots(): void {
  try { window.localStorage.removeItem(notificationSnapshotKey); } catch { /* 受限存储按无缓存处理。 */ }
}

/** 发送本地待审批系统提醒（安卓端走 Capacitor LocalNotifications，浏览器端降级 Web Notification） */
export async function showApprovalNotification(
  params: ApprovalNotificationParams
): Promise<boolean> {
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
            id: hashNotificationId(params.approvalId),
            title: params.title,
            body: params.body,
            extra: {
              route: '/code',
              sessionId: params.sessionId,
              approvalId: params.approvalId,
              ...(params.attentionSnapshotRef ? { attentionSnapshotRef: params.attentionSnapshotRef } : {}),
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
    window.Notification?.permission === 'granted'
  ) {
    try {
      new window.Notification(params.title, {
        body: params.body,
        tag: params.approvalId,
      });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** 注册安卓本地通知点击回调：点击 Code 审批提醒后直达对应会话 */
export function registerNotificationClickHandler(
  onOpenCodeSession: (sessionId: string) => void,
  onBeforeOpen?: (sessionId: string, snapshotRef: string | null) => void,
): () => void {
  const nativePlugin = getCapacitor()?.Plugins?.LocalNotifications;
  if (!isAndroidNative() || !nativePlugin?.addListener) {
    return () => undefined;
  }

  let disposed = false;
  let cleanupHandle: { remove: () => Promise<void> | void } | null = null;

  try {
    const maybePromise = nativePlugin.addListener(
      'localNotificationActionPerformed',
      (event) => {
        const extra = event?.notification?.extra;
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
            cleanupHandle = handle;
          }
        })
        .catch(() => undefined);
    } else if (maybePromise && typeof (maybePromise as { remove?: unknown }).remove === 'function') {
      cleanupHandle = maybePromise as { remove: () => void };
    }
  } catch {
    return () => undefined;
  }

  return () => {
    disposed = true;
    if (cleanupHandle) {
      void cleanupHandle.remove();
      cleanupHandle = null;
    }
  };
}
