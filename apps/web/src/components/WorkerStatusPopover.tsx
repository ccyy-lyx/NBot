/**
 * 电脑在线态与 7 大外部代码助手状态悬浮浮层（apps/web，仅主人挂载）
 * 职责：
 * 1. 在 Tauri 桌面端展示当前中枢地址、本机识别状态、连接状态（仅壳状态与当前中枢核验一致才显示「本机在线」）、
 *    通俗原因与上次确认时间；主人可显式重启/重新配对，家人与未登录状态不展示主人详情或控制按钮；
 * 2. needs_repair / revoked 只提供明确确认重配入口，先进入等待中枢确认态，再依中枢确认与专属状态查询上线；
 * 3. 手机、纯 Web 与非桌面入口沿用远端电脑在线态/7 大助手展示，可选已配对电脑作当前操作目标，不触发任何本机代理命令；
 * 4. V5-WIN-02：统一挂在左侧栏左下角头像旁，弹窗按视口向上/向右展开并用 fixed 定位避免被侧栏或窄高度窗口裁切。
 */
import { ChevronDown, FolderPlus, Laptop, Plus, RefreshCw } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  CODE_AGENT_IDS,
  type CodeAgentId,
  type CodeWorkspaceStatusDto,
  type WorkerDeviceStatus,
} from '@nbot/shared';
import { useOptionalAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';
import {
  describeWorkerDeviceListError,
  buildWorkerInstallIdLabels,
} from '../hooks/useChatWorkerTarget';
import type { DesktopWorkerHubCheck, DesktopWorkerView } from '../hooks/useDesktopWorker';
import type { WorkerShellStatus } from '../lib/desktopWorker';
import { normalizeCodeInstallId } from '../lib/codeStatusSource';
import {
  REMOTE_NO_ONLINE_COMPUTER_HINT,
  UNCONNECTED_HOSTNAME_PLACEHOLDER,
  workerOfflinePillLabel,
  workerOnlinePillLabel,
  WORKER_PERMIT_PENDING_HINT,
} from '../lib/codeWorkerCopy';
import {
  getWorkerRuntimeStatus,
  isTauriDesktop,
  LocalDirectoryTargetBlockedError,
  resolveLocalDirectoryTarget,
  restartWorkerRuntime,
  type DesktopWorkerRuntimeStatus,
} from '../lib/desktopBridge';
import {
  WorkerDeviceList,
  type WorkerDeviceRevokeOutcome,
} from './WorkerDevicePicker';

export interface WorkerStatusPopoverProps {
  status: CodeWorkspaceStatusDto | null;
  /** V5-WIN-02 r9：当前目标是否已确认可派发（同快照 online && canDispatch===true）；未传时兼容按 online 判定。 */
  dispatchReady?: boolean;
  onCreateSession: (params: {
    projectId: string;
    agentId: CodeAgentId;
    title?: string;
  }) => Promise<void>;
  /** S14 仅在 Tauri 2 桌面壳环境触发系统原生文件夹选择器授权本地项目目录 */
  onAuthorizeLocalDir?: (target?: { installId?: string }) => Promise<void>;
  /** V5-WIN-02 远程（浏览器/手机）模式：已配对电脑列表与当前操作目标。 */
  remoteDevices?: WorkerDeviceStatus[] | null;
  remoteDevicesLoading?: boolean;
  remoteDevicesError?: string | null;
  selectedRemoteInstallId?: string | null;
  remoteOnlineCount?: number;
  onSelectRemoteDevice?: (installId: string | null) => void;
  onRefreshRemoteDevices?: () => void;
  /**
   * V5-WIN-02 r10（M3-ENG-10）：接管确认模态框打开期间挂起浮层关闭监听与复焦逻辑。
   * 为 true 时彻底移除 document 上的 Escape / mousedown 外部点击监听，收起浮层面板，
   * 且绝不在打开/关闭转换中抢占模态框焦点；模态框负责把焦点还给侧栏触发按钮。
   */
  suspendDismiss?: boolean;
}

type BadgeTone = 'ok' | 'warn' | 'danger' | 'neutral';

const badgeToneStyles: Record<BadgeTone, CSSProperties> = {
  ok: { backgroundColor: 'var(--green-soft)', color: 'var(--green)' },
  warn: { backgroundColor: 'var(--warn-bg)', color: 'var(--warn-text)' },
  danger: { backgroundColor: 'var(--red-soft)', color: 'var(--red)' },
  neutral: { backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' },
};

/** V5-WIN-02 r9（M3-ENG-10）：浮层打开时可见且可聚焦的控件选择器。 */
const POPOVER_FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function formatHubAddress(base: string): string {
  const trimmed = base.trim();
  if (trimmed) return trimmed;
  try {
    if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
      const origin = window.location.origin;
      if (/^https?:\/\//i.test(origin) && !/tauri\.localhost/i.test(origin)) return origin;
    }
  } catch {
    // 地址展示降级为固定文案
  }
  return '当前中枢';
}

function formatConfirmedAt(value: string | undefined): string | null {
  if (!value) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  try {
    return new Date(time).toLocaleString('zh-CN');
  } catch {
    return null;
  }
}

/** 壳状态 + 中枢专属查询的通俗原因；只输出脱敏文案，不直接展示 reasonCode。 */
function localReasonHint(status: WorkerShellStatus): string {
  const reason = status.reasonCode ?? '';
  switch (status.state) {
    case 'needs_owner':
      if (reason === 'login_expired' || reason === 'session_invalid' || reason === 'session_mismatch') {
        return '登录状态已失效，请重新登录主人账号。';
      }
      if (reason === 'hub_forbidden') return '当前账号无权管理这台电脑，请使用主人账号。';
      return '需要主人登录后才能启用本机代理。';
    case 'checking':
      return '正在核验当前登录与这台电脑的配对状态。';
    case 'pairing':
      return '配对申请已提交，等待中枢确认；确认前这台电脑不能接单。';
    case 'connecting':
      return '正在启动本机代理，等待当前中枢确认本机上线。';
    case 'offline':
      if (reason === 'network_unreachable') return '网络不可用，请检查网络后重试本机连接。';
      if (reason === 'hub_unavailable') return '当前中枢暂时无法响应，请稍后重试本机连接。';
      if (reason === 'connection_lost') return '与当前中枢的连接已断开，请重试本机连接。';
      return '本机当前离线，请稍后重试本机连接。';
    case 'needs_repair':
      if (reason === 'credential_lost') return '本机保存的配对凭证已丢失，需要主人确认后重新配对。';
      if (reason === 'data_epoch_changed') {
        return '当前中枢数据已恢复或更换数据代，原配对记录已失效。需要主人明确确认并核对原记录后才会重新配对；旧凭证与旧项目授权不会转给新安装。';
      }
      if (reason === 'first_pairing_pending_confirm' || reason === 'pairing_confirm_required') {
        return '首次配对申请暂未得到中枢确认；系统会沿原申请继续核对，不会新开设备或新密钥。可稍后重试，或由主人明确确认取消原申请后再重新配对。';
      }
      if (reason === 'pairing_cancelled') return '上次配对申请已取消，需要主人重新确认配对。';
      if (reason === 'device_not_found') {
        return '当前中枢未确认这台电脑的配对记录（可能无权查看或属于其他账号）；本机会保留原绑定，不会自动重配或新开设备。请确认当前是原主人账号与正确中枢后重试。';
      }
      return '这台电脑需要主人明确确认后重新配对；普通重启不能恢复。';
    case 'revoked':
      return '这台电脑的配对已被停用，普通重启不能恢复；需要主人明确确认后重新配对。';
    case 'storage_error':
      return '本机安全存储不可用，暂时不能保存配对凭证；请修复本机安全存储后重试。';
    case 'error':
      if (reason === 'hub_upgrade_required') return '当前中枢与桌面端版本不兼容，请更新到配套版本后重试。';
      if (reason === 'worker_missing' || reason === 'worker_spawn_failed' || reason === 'worker_exited') {
        return '本机代理组件缺失或已异常退出，请修复或重新安装桌面端后重试。';
      }
      return '本机代理启动失败，请稍后重试或修复桌面安装包。';
    default:
      return '正在等待本机代理返回状态。';
  }
}

function localStatusLabel(
  status: WorkerShellStatus | null,
  localOnline: boolean,
  hubCheck: DesktopWorkerHubCheck
): string {
  if (!status) return '正在连接这台电脑…';
  switch (status.state) {
    case 'online':
      if (localOnline) return '本机在线';
      if (hubCheck === 'pending' || hubCheck === 'idle') return '正在核验本机连接…';
      if (hubCheck === 'mismatch') return '等待中枢确认';
      return '暂无法确认在线';
    case 'checking':
      return '正在核验登录…';
    case 'pairing':
      return '等待中枢确认…';
    case 'connecting':
      return '正在连接中枢…';
    case 'offline':
      return '本机离线';
    case 'needs_owner':
      return '需主人登录';
    case 'needs_repair':
      if (status.reasonCode === 'first_pairing_pending_confirm' || status.reasonCode === 'pairing_confirm_required') {
        return '首次配对待确认';
      }
      if (status.reasonCode === 'device_not_found') return '未确认本机记录';
      if (status.reasonCode === 'data_epoch_changed') return '需主人重新配对';
      return '需主人确认重配';
    case 'revoked':
      return '已停用';
    case 'storage_error':
      return '本机安全存储异常';
    case 'error':
      return '本机代理异常';
    default:
      return '正在识别本机…';
  }
}

function localStatusHint(
  status: WorkerShellStatus | null,
  localOnline: boolean,
  hubCheck: DesktopWorkerHubCheck,
  hubError: string | null
): string {
  if (!status) return '正在等待本机代理完成核验与中枢确认；确认前这台电脑不能接单。';
  if (status.state === 'online') {
    if (localOnline) return '当前中枢已确认这台电脑在线，可以接收分配到本机已授权目录的工作。';
    if (!status.installId || !status.connectionId) return '在线状态缺少安装或连接标识，仍在等待当前中枢确认。';
    if (hubCheck === 'pending' || hubCheck === 'idle') return '正在向当前中枢核验这台电脑的在线连接。';
    if (hubCheck === 'mismatch') return '当前中枢尚未确认这台电脑在线；其他电脑在线不代表这台电脑已上线。';
    return hubError || '暂时无法核验本机连接，请稍后重新检查。';
  }
  return localReasonHint(status);
}

function localPillLabel(
  status: WorkerShellStatus | null,
  localOnline: boolean,
  hubCheck: DesktopWorkerHubCheck
): string {
  if (!status) return '正在识别本机';
  switch (status.state) {
    case 'online':
      if (localOnline) return '本机在线';
      return hubCheck === 'mismatch' ? '本机待确认' : '本机连接中';
    case 'checking':
    case 'pairing':
    case 'connecting':
      return '本机连接中';
    case 'needs_owner':
      return '需主人登录';
    case 'needs_repair':
      if (status.reasonCode === 'first_pairing_pending_confirm' || status.reasonCode === 'pairing_confirm_required') {
        return '首次配对待确认';
      }
      if (status.reasonCode === 'device_not_found') return '待核对本机记录';
      if (status.reasonCode === 'data_epoch_changed') return '需重新配对';
      return '本机需重配';
    case 'revoked':
      return '本机已停用';
    case 'storage_error':
    case 'error':
      return '本机异常';
    case 'offline':
      return '本机离线';
    default:
      return '正在识别本机';
  }
}

function localBadgeTone(
  status: WorkerShellStatus | null,
  localOnline: boolean,
  hubCheck: DesktopWorkerHubCheck
): BadgeTone {
  if (!status) return 'neutral';
  if (status.state === 'online') {
    if (localOnline) return 'ok';
    return hubCheck === 'pending' || hubCheck === 'idle' ? 'neutral' : 'warn';
  }
  if (status.state === 'needs_owner') return 'danger';
  if (status.state === 'needs_repair' || status.state === 'revoked') return 'warn';
  if (status.state === 'checking' || status.state === 'pairing' || status.state === 'connecting') {
    return 'neutral';
  }
  return 'danger';
}

function localWorkerSummary(worker: DesktopWorkerView): {
  status: WorkerShellStatus | null;
  localOnline: boolean;
  hubCheck: DesktopWorkerHubCheck;
} {
  return {
    status: worker.status,
    localOnline: worker.localOnline,
    hubCheck: worker.hubCheck,
  };
}

export function WorkerStatusPopover({
  status,
  dispatchReady,
  onCreateSession,
  onAuthorizeLocalDir,
  remoteDevices = null,
  remoteDevicesLoading = false,
  remoteDevicesError = null,
  selectedRemoteInstallId = null,
  remoteOnlineCount,
  onSelectRemoteDevice,
  onRefreshRemoteDevices,
  suspendDismiss = false,
}: WorkerStatusPopoverProps) {
  const [open, setOpen] = useState(false);
  // V5-WIN-02 r10：渲染期同步最新挂起状态，确保 document 监听在 effect 清理前也能立刻退让。
  const suspendDismissRef = useRef(suspendDismiss);
  suspendDismissRef.current = suspendDismiss;
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [selectedAgentId, setSelectedAgentId] = useState<CodeAgentId>('codex');
  const [creating, setCreating] = useState(false);
  const [authorizingDir, setAuthorizingDir] = useState(false);
  const [restartingSidecar, setRestartingSidecar] = useState(false);
  const [sidecarStatus, setSidecarStatus] =
    useState<DesktopWorkerRuntimeStatus | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const creatingRef = useRef(false);
  const desktopEnv = isTauriDesktop();
  const auth = useOptionalAuth();
  const worker = auth?.desktopWorker ?? null;
  // S11 回修：托盘浮层的本机目录入口按最新桌面视图判定；未确认时不得触发选择器或无目标请求。
  const workerRef = useRef(worker);
  workerRef.current = worker;
  const desktopEnvRef = useRef(desktopEnv);
  desktopEnvRef.current = desktopEnv;
  const localDirectoryTarget = resolveLocalDirectoryTarget(worker, desktopEnv);
  const legacyDesktopMode = desktopEnv && auth === null;
  const authHydrating = Boolean(auth?.authHydrating);
  const isOwnerAuth = Boolean(auth?.user && auth.user.role === 'owner');
  const isDeniedAuth = Boolean(auth && !auth.authHydrating && !isOwnerAuth);
  // V5-WIN-02：桌面本地模式由 desktopWorker.localMode（壳支持 + 已装载主人身份）统一判定。
  const localMode = Boolean(worker?.localMode);
  const apiClient = auth?.api ?? null;
  const ownerDeviceIdentityKey =
    localMode && auth?.user && auth.loginInstanceId
      ? JSON.stringify([
          auth.apiBase,
          auth.serviceGeneration,
          auth.loginInstanceId,
          auth.user.id,
          auth.authGeneration,
        ])
      : null;

  const [deviceDirectory, setDeviceDirectory] = useState<{
    identityKey: string | null;
    devices: WorkerDeviceStatus[] | null;
    loading: boolean;
    error: string | null;
  }>({ identityKey: null, devices: null, loading: false, error: null });
  const deviceDirectoryKeyRef = useRef<string | null>(ownerDeviceIdentityKey);
  deviceDirectoryKeyRef.current = ownerDeviceIdentityKey;
  const deviceDirectorySeqRef = useRef(0);

  const refreshOwnerDevices = useCallback(async () => {
    const key = deviceDirectoryKeyRef.current;
    if (!key || !apiClient) return;
    const seq = ++deviceDirectorySeqRef.current;
    setDeviceDirectory((previous) =>
      previous.identityKey === key
        ? { ...previous, loading: true, error: null }
        : { identityKey: key, devices: null, loading: true, error: null }
    );
    try {
      const result = await apiClient.listWorkerDevices();
      if (
        deviceDirectoryKeyRef.current !== key ||
        deviceDirectorySeqRef.current !== seq
      ) {
        return;
      }
      const items = Array.isArray(result?.items) ? result.items : [];
      setDeviceDirectory({
        identityKey: key,
        devices: items,
        loading: false,
        error: null,
      });
    } catch (error) {
      if (
        deviceDirectoryKeyRef.current !== key ||
        deviceDirectorySeqRef.current !== seq
      ) {
        return;
      }
      setDeviceDirectory((previous) => ({
        identityKey: key,
        devices: previous.identityKey === key ? previous.devices : null,
        loading: false,
        error: describeWorkerDeviceListError(error),
      }));
    }
  }, [apiClient]);

  // 打开浮层或主人身份切换时按当前身份重建列表；旧身份迟到响应按身份键与序号丢弃。
  useEffect(() => {
    if (ownerDeviceIdentityKey === null) {
      deviceDirectorySeqRef.current += 1;
      setDeviceDirectory((previous) =>
        previous.identityKey === null &&
        previous.devices === null &&
        !previous.loading &&
        previous.error === null
          ? previous
          : { identityKey: null, devices: null, loading: false, error: null }
      );
      return;
    }
    if (!open || !apiClient) return;
    void refreshOwnerDevices();
    return () => {
      deviceDirectorySeqRef.current += 1;
    };
  }, [open, ownerDeviceIdentityKey, apiClient, refreshOwnerDevices]);

  const visibleDeviceDirectory =
    ownerDeviceIdentityKey !== null &&
    deviceDirectory.identityKey === ownerDeviceIdentityKey
      ? deviceDirectory
      : null;
  const visibleDevices = visibleDeviceDirectory?.devices ?? null;
  const visibleDeviceLoading =
    visibleDeviceDirectory?.loading ??
    Boolean(open && ownerDeviceIdentityKey !== null);
  const visibleDeviceError = visibleDeviceDirectory?.error ?? null;

  const handleRevokeDevice = useCallback(
    async (
      installId: string,
      expectedRevision: number
    ): Promise<WorkerDeviceRevokeOutcome> => {
      const key = deviceDirectoryKeyRef.current;
      if (!key || !apiClient) {
        return { status: 'error', message: '需要主人登录后才能管理已配对电脑' };
      }
      try {
        const updated = await apiClient.revokeWorkerDevice(
          installId,
          expectedRevision
        );
        if (deviceDirectoryKeyRef.current !== key) {
          return { status: 'error', message: '登录状态已变化，请重新操作' };
        }
        setDeviceDirectory((previous) =>
          previous.identityKey === key && previous.devices
            ? {
                ...previous,
                devices: previous.devices.map((item) =>
                  item.installId.toLowerCase() === updated.installId.toLowerCase()
                    ? updated
                    : item
                ),
                error: null,
              }
            : previous
        );
        return { status: 'success', message: null };
      } catch (error) {
        if (deviceDirectoryKeyRef.current !== key) {
          return { status: 'error', message: '登录状态已变化，请重新操作' };
        }
        if (error instanceof ApiClientError) {
          if (error.status === 409) {
            void refreshOwnerDevices();
            return {
              status: 'conflict',
              message:
                '设备状态已变化（可能刚被停用或重新配对），已重新读取已配对电脑列表，请核对后再操作。',
            };
          }
          if (error.status === 404) {
            void refreshOwnerDevices();
            return {
              status: 'conflict',
              message: '这台电脑的配对记录已不存在，已重新读取已配对电脑列表。',
            };
          }
          if (error.status === 401) {
            return {
              status: 'error',
              message: '登录状态已变化，请重新登录主人账号后再操作。',
            };
          }
          if (error.status === 403) {
            return { status: 'error', message: '需要主人登录后才能管理已配对电脑。' };
          }
          if (error.userMessage) {
            return { status: 'error', message: error.userMessage };
          }
        }
        return { status: 'error', message: '停用这台电脑失败，请稍后重试。' };
      }
    },
    [apiClient, refreshOwnerDevices]
  );

  // 旧版单测/脱离 AuthProvider 的桌面入口保持既有本地边车探针；正式 Provider 内一律走新窄命令。
  useEffect(() => {
    if (!legacyDesktopMode || !open) return;
    let active = true;
    void getWorkerRuntimeStatus().then((st) => {
      if (active) setSidecarStatus(st);
    });
    return () => {
      active = false;
    };
  }, [legacyDesktopMode, open]);

  const effectiveStatus = localMode ? worker?.hubStatus ?? null : status;
  const online = localMode
    ? Boolean(worker?.localOnline && effectiveStatus?.online)
    : Boolean(status?.online);
  // V5-WIN-02 r9：写入许可门禁与在线展示分离；未传 dispatchReady 时保持既有按 online 行为（兼容旧测试/入口）。
  const canStartWork = typeof dispatchReady === 'boolean' ? online && dispatchReady : online;
  const showPermitPending = online && !canStartWork;
  const projects = effectiveStatus?.projects ?? [];
  // 选中项目若因切换电脑/撤销授权已不存在，回到当前列表首个有效项目，避免提交陈旧 projectId。
  const effectiveProjectId = projects.some((p) => p.id === selectedProjectId)
    ? selectedProjectId
    : projects[0]?.id || '';

  const readyAgentIds = CODE_AGENT_IDS.filter(
    (id) => effectiveStatus?.agents?.[id]?.ready
  );
  const effectiveAgentId: CodeAgentId = readyAgentIds.includes(selectedAgentId)
    ? selectedAgentId
    : readyAgentIds[0] ?? 'codex';

  const handleCreate = async () => {
    if (!canStartWork || !effectiveProjectId || creatingRef.current) return;
    creatingRef.current = true;
    setCreating(true);
    setErrorMsg(null);
    try {
      await onCreateSession({
        projectId: effectiveProjectId,
        agentId: effectiveAgentId,
      });
      setOpen(false);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError
          ? err.userMessage
          : '创建 Code 会话失败，请重试'
      );
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  const handleAuthorizeLocalDir = async () => {
    if (!onAuthorizeLocalDir || authorizingDir) return;
    // S11 回修：每次点击与提交回包都按最新本机确认状态复核，未确认/离线时零选择器、零请求并明确提示。
    const liveTarget = resolveLocalDirectoryTarget(workerRef.current, desktopEnvRef.current);
    if (desktopEnvRef.current && liveTarget.kind === 'blocked') {
      setErrorMsg(liveTarget.message);
      return;
    }
    setAuthorizingDir(true);
    setErrorMsg(null);
    try {
      const targetInstallId =
        liveTarget.kind === 'ready'
          ? liveTarget.installId
          : workerRef.current?.status?.installId;
      await onAuthorizeLocalDir(
        targetInstallId ? { installId: targetInstallId } : undefined
      );
    } catch (err) {
      setErrorMsg(
        err instanceof LocalDirectoryTargetBlockedError
          ? err.message
          : err instanceof ApiClientError
            ? err.userMessage
            : '授权本地项目目录失败，请重试'
      );
    } finally {
      setAuthorizingDir(false);
    }
  };

  // 旧版边车重启仅服务于脱离 Provider 的兼容入口；新桌面流程使用 worker.restart。
  const handleRestartSidecar = async () => {
    if (!desktopEnv || restartingSidecar) return;
    setRestartingSidecar(true);
    setErrorMsg(null);
    try {
      const next = await restartWorkerRuntime();
      if (next) setSidecarStatus(next);
    } finally {
      setRestartingSidecar(false);
    }
  };

  const renderAgentGrid = (wsStatus: CodeWorkspaceStatusDto | null, wsOnline: boolean) => (
    <div className="flex flex-col gap-1">
      <span className="font-semibold">7 大外部代码助手本机状态</span>
      <div className="grid grid-cols-2 gap-1.5">
        {CODE_AGENT_IDS.map((id) => {
          const st = wsStatus?.agents?.[id];
          const ready = Boolean(wsOnline && st?.ready);
          const selected = effectiveAgentId === id;
          return (
            <button
              key={id}
              type="button"
              disabled={!ready}
              title={!ready ? st?.reason : st?.version}
              onClick={() => setSelectedAgentId(id)}
              className="flex flex-col gap-0.5 px-2.5 py-1.5 rounded-xl border text-left cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
              style={{
                backgroundColor: selected
                  ? 'var(--active-row)'
                  : 'var(--subtle-bg)',
                borderColor: selected
                  ? 'var(--ink-btn)'
                  : 'var(--border-soft)',
              }}
            >
              <div className="w-full flex items-center justify-between gap-1">
                <span className="font-semibold truncate">
                  {st?.name ?? id}
                </span>
                <span
                  className="text-[10px] font-semibold shrink-0"
                  style={{
                    color: ready ? 'var(--green)' : 'var(--muted)',
                  }}
                >
                  {ready ? '就绪' : '不可用'}
                </span>
              </div>
              {!ready && st?.reason && (
                <span
                  className="text-[10px] truncate w-full"
                  style={{ color: 'var(--muted)' }}
                >
                  {st.reason}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );

  const renderProjects = (
    wsStatus: CodeWorkspaceStatusDto | null,
    allowAuthorize: boolean
  ) => {
    const wsProjects = wsStatus?.projects ?? [];
    if (wsProjects.length === 0) {
      return (
        <div
          className="pt-2 border-t text-[11px] leading-relaxed flex flex-col gap-2"
          style={{
            borderColor: 'var(--border-soft)',
            color: 'var(--muted)',
          }}
        >
          <span>
            尚未授权任何本地项目目录。请先在目标电脑的桌面端选择并授权首个本地项目目录，授权后手机端即可随时远程派活。
          </span>
          {allowAuthorize && onAuthorizeLocalDir && (
            <button
              type="button"
              disabled={authorizingDir}
              onClick={() => void handleAuthorizeLocalDir()}
              className="inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-full font-semibold cursor-pointer disabled:opacity-50"
              style={{
                backgroundColor: 'var(--ink-btn)',
                color: 'var(--ink-btn-text)',
              }}
            >
              <FolderPlus size={13} />
              <span>
                {authorizingDir ? '正在授权...' : '选择并授权本地项目目录'}
              </span>
            </button>
          )}
        </div>
      );
    }
    return (
      <div
        className="pt-2 border-t flex flex-col gap-2"
        style={{ borderColor: 'var(--border-soft)' }}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold">已授权本地项目目录</span>
          {allowAuthorize && onAuthorizeLocalDir && (
            <button
              type="button"
              disabled={authorizingDir}
              onClick={() => void handleAuthorizeLocalDir()}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] font-semibold cursor-pointer disabled:opacity-50"
              style={{
                backgroundColor: 'var(--subtle-bg)',
                borderColor: 'var(--border)',
              }}
            >
              <FolderPlus size={11} />
              <span>{authorizingDir ? '授权中...' : '授权新目录'}</span>
            </button>
          )}
        </div>
        <select
          aria-label="选择已授权项目目录"
          value={effectiveProjectId}
          onChange={(e) => setSelectedProjectId(e.target.value)}
          className="px-2.5 py-1.5 rounded-xl border text-xs"
          style={{
            backgroundColor: 'var(--canvas-bg)',
            borderColor: 'var(--border)',
          }}
        >
          {wsProjects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.activeSessionCount > 0
                ? `（${p.activeSessionCount} 活跃）`
                : ''}
            </option>
          ))}
        </select>

        <button
          type="button"
          disabled={!canStartWork || readyAgentIds.length === 0 || creating}
          onClick={() => void handleCreate()}
          className="inline-flex items-center justify-center gap-1 px-3 py-2 rounded-full font-semibold cursor-pointer disabled:opacity-40"
          style={{
            backgroundColor: 'var(--ink-btn)',
            color: 'var(--ink-btn-text)',
          }}
        >
          <Plus size={13} />
          <span>
            {creating ? '创建中...' : '在所选目录新建并行 Code 会话'}
          </span>
        </button>
      </div>
    );
  };

  const renderError = () =>
    errorMsg ? (
      <div
        role="alert"
        className="rounded-xl px-2.5 py-1.5 text-[11px]"
        style={{
          backgroundColor: 'var(--red-soft)',
          color: 'var(--red)',
        }}
      >
        {errorMsg}
      </div>
    ) : null;

  const renderDirectoryBlockedNotice = () =>
    desktopEnv && localDirectoryTarget.kind === 'blocked' ? (
      <p
        role="status"
        className="text-[11px] leading-relaxed"
        style={{ color: 'var(--warn-text)' }}
      >
        {localDirectoryTarget.message}
      </p>
    ) : null;

  const localSummary =
    localMode && worker ? localWorkerSummary(worker) : null;
  const shellStatus = localSummary?.status ?? null;
  const localOnline = localSummary?.localOnline ?? false;
  const hubCheck = localSummary?.hubCheck ?? 'idle';
  const windowStale = Boolean(localMode && worker?.windowStale);
  const missingBase = Boolean(localMode && auth && !auth.apiBase.trim());
  const localStatusText = localSummary
    ? windowStale
      ? '窗口会话已失效'
      : localStatusLabel(shellStatus, localOnline, hubCheck)
    : '';
  const localHint = localSummary
    ? windowStale
      ? '当前窗口会话已失效，请刷新页面后重试；旧窗口不能覆盖新窗口。'
      : missingBase && !shellStatus
        ? '尚未配置当前中枢地址，请先在登录页填写当前中枢后再试。'
        : localStatusHint(shellStatus, localOnline, hubCheck, worker?.hubError ?? null)
    : '';
  const installId = shellStatus?.installId ?? null;
  const localDeviceLabels = visibleDevices
    ? buildWorkerInstallIdLabels(visibleDevices.map((device) => device.installId))
    : null;
  const localInstallLabel = installId
    ? localDeviceLabels?.get(installId.trim().toLowerCase()) ?? null
    : null;
  const installShort = installId
    ? localInstallLabel?.shortId ?? installId.slice(-4).toUpperCase()
    : null;
  const localInstallPhrase = installId
    ? localInstallLabel?.phrase ?? `安装编号末四位 ${installShort}`
    : null;
  const localHostname =
    localMode &&
    worker?.hubStatus?.hostname &&
    worker.hubStatus.hostname !== UNCONNECTED_HOSTNAME_PLACEHOLDER
      ? worker.hubStatus.hostname
      : null;
  // V5-WIN-02 远程模式：当前选中的已配对电脑与在线数（浮层内可切换操作目标电脑）。
  const remoteDeviceList = remoteDevices ?? [];
  const activeRemoteDevices = remoteDeviceList.filter(
    (device) => device.phase === 'active'
  );
  const normalizedSelectedRemoteId = selectedRemoteInstallId
    ? normalizeCodeInstallId(selectedRemoteInstallId)
    : null;
  const selectedRemoteDevice = normalizedSelectedRemoteId
    ? activeRemoteDevices.find(
        (device) =>
          normalizeCodeInstallId(device.installId) === normalizedSelectedRemoteId
      ) ?? null
    : null;
  const remoteStatusHostname =
    status?.hostname && status.hostname !== UNCONNECTED_HOSTNAME_PLACEHOLDER
      ? status.hostname
      : null;
  const remoteDisplayHostname =
    selectedRemoteDevice?.hostname || remoteStatusHostname || null;
  const remoteOnlineDevices = activeRemoteDevices.filter(
    (device) => device.online === true
  ).length;
  const effectiveRemoteOnlineCount =
    typeof remoteOnlineCount === 'number'
      ? remoteOnlineCount
      : remoteOnlineDevices;
  const showRemoteSwitcher = Boolean(
    auth &&
      !localMode &&
      (onSelectRemoteDevice ||
        remoteDevicesLoading ||
        remoteDevicesError ||
        remoteDevices !== null)
  );
  const localConfirmedAt = formatConfirmedAt(shellStatus?.lastConfirmedAt);
  const hubText = formatHubAddress(auth?.apiBase ?? '');
  const confirmBusy = localMode && worker?.busyAction === 'confirm';
  const restartBusy = localMode && worker?.busyAction === 'restart';
  const showConfirmButton =
    localMode &&
    ((shellStatus?.state === 'needs_repair' &&
      shellStatus.reasonCode !== 'device_not_found') ||
      shellStatus?.state === 'revoked');
  const confirmButtonLabel =
    shellStatus?.reasonCode === 'first_pairing_pending_confirm' ||
    shellStatus?.reasonCode === 'pairing_confirm_required'
      ? '确认取消原申请并重新配对'
      : '确认重新配对本机';
  const showRestart = Boolean(localMode && worker?.canRestart);
  const showRefresh = Boolean(
    localMode &&
      worker?.canRefresh &&
      shellStatus?.state === 'online' &&
      !localOnline &&
      hubCheck !== 'pending' &&
      hubCheck !== 'idle'
  );
  const restartLabel = shellStatus && shellStatus.state !== 'online' &&
    shellStatus.state !== 'offline' &&
    shellStatus.state !== 'error' &&
    shellStatus.state !== 'storage_error'
    ? '重试本机连接'
    : shellStatus?.state === 'online'
      ? '重启本机代理'
      : '重试本机连接';

  let panelContent: ReactNode = null;
  if (auth && authHydrating) {
    panelContent = (
      <div className="text-[11px]" role="status" aria-live="polite" style={{ color: 'var(--muted)' }}>
        正在读取登录状态…
      </div>
    );
  } else if (auth && isDeniedAuth) {
    panelContent = (
      <div className="flex flex-col gap-1" role="status" aria-live="polite">
        <span className="font-bold text-sm">需主人登录</span>
        {auth.apiBase.trim() && (
          <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
            当前中枢：{hubText}
          </span>
        )}
        <span className="text-[11px] leading-relaxed" style={{ color: 'var(--muted)' }}>
          {auth.user?.role === 'family'
            ? '当前使用家人账号，本机代理不会启动，也不显示主人设备详情。'
            : '请先登录主人账号后再管理这台电脑。'}
        </span>
      </div>
    );
  } else if (localMode && worker && auth) {
    panelContent = (
      <>
        <div className="flex flex-col gap-2" aria-live="polite">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex flex-col gap-0.5">
              <span className="font-bold text-sm truncate" title={installId ?? undefined}>
                本机{localHostname ? ` · ${localHostname}` : ''}
                {installShort ? ` · ${installShort}` : ''}
              </span>
              <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                当前中枢：{hubText}
              </span>
            </div>
            <span
              className="px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0"
              style={badgeToneStyles[windowStale ? 'danger' : localBadgeTone(shellStatus, localOnline, hubCheck)]}
            >
              {localStatusText}
            </span>
          </div>

          <div
            className="rounded-2xl px-2.5 py-2 flex flex-col gap-1 text-[11px]"
            style={{ backgroundColor: 'var(--subtle-bg)' }}
          >
            <div className="flex items-center justify-between gap-2">
              <span style={{ color: 'var(--muted)' }}>本机识别</span>
              <span className="font-semibold" title={installId ?? undefined}>
                {installId
                  ? `已识别 · ${localInstallPhrase}`
                  : shellStatus?.state === 'needs_owner'
                    ? '尚未识别（需主人登录）'
                    : '正在识别这台电脑…'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span style={{ color: 'var(--muted)' }}>连接状态</span>
              <span className="font-semibold">{localStatusText}</span>
            </div>
            {localConfirmedAt && (
              <div style={{ color: 'var(--muted)' }}>
                上次中枢确认：{localConfirmedAt}
              </div>
            )}
          </div>

          <p className="text-[11px] leading-relaxed" style={{ color: 'var(--muted)' }}>
            {localHint}
          </p>

          {confirmBusy && (
            <div
              role="status"
              className="rounded-xl px-2.5 py-1.5 text-[11px]"
              style={{ backgroundColor: 'var(--warn-bg)', color: 'var(--warn-text)' }}
            >
              正在提交重新配对申请，等待中枢确认…
            </div>
          )}

          {worker.actionError && (
            <div
              role="alert"
              className="rounded-xl px-2.5 py-1.5 text-[11px]"
              style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
            >
              {worker.actionError}
            </div>
          )}

          {(showConfirmButton || showRestart || showRefresh) && (
            <div className="flex flex-wrap items-center gap-2">
              {showConfirmButton && (
                <button
                  type="button"
                  disabled={!worker.canConfirmPairing || confirmBusy}
                  onClick={() => worker.confirmPairing()}
                  className="inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-full font-semibold cursor-pointer disabled:opacity-50"
                  style={{
                    backgroundColor: 'var(--ink-btn)',
                    color: 'var(--ink-btn-text)',
                  }}
                >
                  <span>{confirmBusy ? '正在等待中枢确认…' : confirmButtonLabel}</span>
                </button>
              )}
              {showRefresh && (
                <button
                  type="button"
                  disabled={restartBusy || confirmBusy}
                  onClick={() => worker.refresh()}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                  style={{
                    backgroundColor: 'var(--card-bg)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <RefreshCw size={10} />
                  <span>重新检查本机连接</span>
                </button>
              )}
              {showRestart && (
                <button
                  type="button"
                  disabled={restartBusy || confirmBusy}
                  onClick={() => worker.restart()}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                  style={{
                    backgroundColor: 'var(--card-bg)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <RefreshCw size={10} />
                  <span>{restartBusy ? '处理中…' : restartLabel}</span>
                </button>
              )}
            </div>
          )}
        </div>

        <WorkerDeviceList
          key={ownerDeviceIdentityKey ?? 'owner-device-list'}
          devices={visibleDevices}
          loading={visibleDeviceLoading}
          error={visibleDeviceError}
          localInstallId={shellStatus?.installId ?? null}
          onRefresh={() => void refreshOwnerDevices()}
          onRevoke={handleRevokeDevice}
        />

        {effectiveStatus ? (
          <>
            {renderAgentGrid(effectiveStatus, online)}
            {renderProjects(effectiveStatus, localDirectoryTarget.kind === 'ready')}
            {renderDirectoryBlockedNotice()}
          </>
        ) : (
          <div
            className="pt-2 border-t text-[11px] leading-relaxed flex flex-col gap-1.5"
            style={{ borderColor: 'var(--border-soft)', color: 'var(--muted)' }}
          >
            <span>本机被当前中枢确认在线后，这里会显示本机已就绪的代码助手与已授权目录。</span>
            {renderDirectoryBlockedNotice()}
          </div>
        )}
        {renderError()}
      </>
    );
  } else {
    // 非桌面（手机/纯 Web）或脱离 AuthProvider 的既有入口：展示远端在线态、可切换已配对电脑与 7 大助手。
    panelContent = (
      <>
        <div className="flex items-center justify-between">
          <span className="font-bold text-sm truncate">
            {remoteDisplayHostname || UNCONNECTED_HOSTNAME_PLACEHOLDER}
          </span>
          <span
            className="px-2 py-0.5 rounded-full text-[11px] font-semibold"
            style={{
              backgroundColor: online
                ? 'var(--green-soft)'
                : 'var(--red-soft)',
              color: online ? 'var(--green)' : 'var(--red)',
            }}
          >
            {online ? '在线' : '离线'}
          </span>
        </div>

        {status?.lastSeenAt && (
          <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
            上次心跳：{new Date(status.lastSeenAt).toLocaleString('zh-CN')}
          </div>
        )}

        {!online && (
          <p
            role="status"
            className="text-[11px] leading-relaxed"
            style={{ color: 'var(--muted)' }}
          >
            {REMOTE_NO_ONLINE_COMPUTER_HINT}
          </p>
        )}

        {showPermitPending && (
          <p
            role="status"
            className="rounded-xl px-2.5 py-1.5 text-[11px] leading-relaxed"
            style={{ backgroundColor: 'var(--warn-bg)', color: 'var(--warn-text)' }}
          >
            {WORKER_PERMIT_PENDING_HINT}
          </p>
        )}

        {showRemoteSwitcher && (
          <div
            className="pt-2 border-t flex flex-col gap-1.5"
            style={{ borderColor: 'var(--border-soft)' }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold">
                已配对电脑
                {effectiveRemoteOnlineCount > 0
                  ? `（${effectiveRemoteOnlineCount} 台在线）`
                  : ''}
              </span>
              {onRefreshRemoteDevices && (
                <button
                  type="button"
                  disabled={remoteDevicesLoading}
                  onClick={onRefreshRemoteDevices}
                  aria-label="刷新已配对电脑"
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                  style={{
                    backgroundColor: 'var(--subtle-bg)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <RefreshCw size={10} />
                  <span>{remoteDevicesLoading ? '刷新中…' : '刷新'}</span>
                </button>
              )}
            </div>
            {remoteDevicesError && (
              <p role="alert" className="text-[11px]" style={{ color: 'var(--red)' }}>
                {remoteDevicesError}
              </p>
            )}
            {remoteDevicesLoading && activeRemoteDevices.length === 0 ? (
              <span role="status" className="text-[11px]" style={{ color: 'var(--muted)' }}>
                正在读取已配对电脑…
              </span>
            ) : activeRemoteDevices.length === 0 ? (
              <span className="text-[11px] leading-relaxed" style={{ color: 'var(--muted)' }}>
                尚未配对任何电脑，请先在电脑端打开并登录 NBot 完成自动配对。
              </span>
            ) : (
              <div className="flex flex-col gap-1">
                {activeRemoteDevices.map((device) => {
                  const normalizedId = normalizeCodeInstallId(device.installId);
                  const selected =
                    Boolean(normalizedSelectedRemoteId) &&
                    normalizedId === normalizedSelectedRemoteId;
                  const hostname = device.hostname || '未命名电脑';
                  const deviceOnline = device.online === true;
                  const deviceDispatchable = deviceOnline && device.canDispatch === true;
                  return (
                    <div
                      key={device.installId}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl border"
                      style={{
                        backgroundColor: selected
                          ? 'var(--active-row)'
                          : 'var(--subtle-bg)',
                        borderColor: selected
                          ? 'var(--ink-btn)'
                          : 'var(--border-soft)',
                      }}
                    >
                      <div className="min-w-0 flex flex-col">
                        <span className="font-semibold truncate">{hostname}</span>
                        <span
                          className="text-[10px]"
                          style={{
                            color: deviceDispatchable
                              ? 'var(--green)'
                              : deviceOnline
                                ? 'var(--warn-text)'
                                : 'var(--muted)',
                          }}
                        >
                          {deviceDispatchable
                            ? '在线，可派活'
                            : deviceOnline
                              ? '在线，正在确认执行许可'
                              : '离线'}
                        </span>
                      </div>
                      {onSelectRemoteDevice && (
                        <button
                          type="button"
                          aria-label={`选择电脑 ${hostname}`}
                          aria-pressed={selected}
                          aria-current={selected ? 'true' : undefined}
                          onClick={() => {
                            if (selected) return;
                            onSelectRemoteDevice(device.installId);
                          }}
                          className="shrink-0 px-2.5 py-1 rounded-full border text-[11px] font-semibold cursor-pointer"
                          style={{
                            backgroundColor: 'var(--card-bg)',
                            borderColor: selected ? 'var(--ink-btn)' : 'var(--border)',
                            opacity: selected ? 0.75 : 1,
                          }}
                        >
                          {selected ? '当前操作' : '切换'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Tauri 2 桌面端旧入口：脱离 AuthProvider 时保留本地 Worker 边车状态与重启入口 */}
        {legacyDesktopMode && sidecarStatus && (
          <div
            className="rounded-2xl px-2.5 py-2 flex flex-col gap-1 text-[11px]"
            style={{ backgroundColor: 'var(--subtle-bg)' }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold">
                本机代理边车：
                {sidecarStatus.state === 'running'
                  ? '运行中'
                  : sidecarStatus.state === 'starting'
                    ? '启动中'
                    : sidecarStatus.state === 'error'
                      ? '异常退避中'
                      : '未启动'}
              </span>
              <button
                type="button"
                disabled={restartingSidecar}
                onClick={() => void handleRestartSidecar()}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border cursor-pointer disabled:opacity-50"
                style={{
                  backgroundColor: 'var(--card-bg)',
                  borderColor: 'var(--border)',
                }}
              >
                <RefreshCw size={10} />
                <span>{restartingSidecar ? '重启中...' : '重启代理'}</span>
              </button>
            </div>
            {sidecarStatus.lastError && (
              <div style={{ color: 'var(--red)' }}>
                {sidecarStatus.lastError}
              </div>
            )}
          </div>
        )}

        {renderAgentGrid(status, online)}
        {renderProjects(status, desktopEnv && localDirectoryTarget.kind === 'ready')}
        {renderDirectoryBlockedNotice()}
        {renderError()}
      </>
    );
  }

  const pillTone: BadgeTone = auth
    ? authHydrating
      ? 'neutral'
      : isDeniedAuth
        ? 'danger'
        : localMode
          ? windowStale
            ? 'danger'
            : localBadgeTone(shellStatus, localOnline, hubCheck)
          : online
            ? 'ok'
            : 'danger'
    : online
      ? 'ok'
      : 'danger';
  const pillLabel = auth
    ? authHydrating
      ? '正在读取登录状态'
      : isDeniedAuth
        ? '需主人登录'
        : localMode
          ? windowStale
            ? '本机连接异常'
            : localPillLabel(shellStatus, localOnline, hubCheck)
          : online
            ? workerOnlinePillLabel('remote', effectiveRemoteOnlineCount)
            : workerOfflinePillLabel('remote')
    : online
      ? workerOnlinePillLabel('remote', effectiveRemoteOnlineCount)
      : workerOfflinePillLabel('remote');
  const pillDotColor =
    pillTone === 'ok'
      ? 'var(--green)'
      : pillTone === 'warn'
        ? 'var(--warn-text)'
        : pillTone === 'neutral'
          ? 'var(--muted)'
          : 'var(--red)';

  // V5-WIN-02：浮层挂到 body 并用 fixed 相对触发按钮向上/向右展开，侧栏与窄高度窗口都不裁切。
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [panelStyle, setPanelStyle] = useState<CSSProperties>({
    position: 'fixed',
    visibility: 'hidden',
    width: 340,
    maxWidth: 'calc(100vw - 16px)',
    maxHeight: 'calc(100vh - 16px)',
  });

  const updatePanelPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === 'undefined') return;
    const rect = trigger.getBoundingClientRect();
    const margin = 8;
    const gap = 8;
    const viewportWidth = window.innerWidth || 1024;
    const viewportHeight = window.innerHeight || 768;
    const width = Math.min(340, Math.max(220, viewportWidth - margin * 2));
    const left = Math.min(
      Math.max(margin, rect.left),
      Math.max(margin, viewportWidth - width - margin)
    );
    const spaceAbove = rect.top - gap - margin;
    const spaceBelow = viewportHeight - rect.bottom - gap - margin;
    // 优先向上展开（左下角头像旁）；上方空间确实不足时才改为向下，保证面板不越界。
    if (spaceAbove >= 220 || spaceAbove >= spaceBelow) {
      setPanelStyle({
        position: 'fixed',
        left,
        bottom: Math.max(margin, viewportHeight - rect.top + gap),
        width,
        maxWidth: `calc(100vw - ${margin * 2}px)`,
        maxHeight: Math.max(160, Math.min(560, spaceAbove)),
        visibility: 'visible',
      });
    } else {
      setPanelStyle({
        position: 'fixed',
        left,
        top: rect.bottom + gap,
        width,
        maxWidth: `calc(100vw - ${margin * 2}px)`,
        maxHeight: Math.max(160, Math.min(560, spaceBelow)),
        visibility: 'visible',
      });
    }
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePanelPosition();
    window.addEventListener('resize', updatePanelPosition);
    window.addEventListener('scroll', updatePanelPosition, true);
    return () => {
      window.removeEventListener('resize', updatePanelPosition);
      window.removeEventListener('scroll', updatePanelPosition, true);
    };
  }, [open, updatePanelPosition]);

  // V5-WIN-02 r10（M3-ENG-10）：接管确认模态框接管弹层控制权时立即收起浮层面板；
  // 焦点由模态框接管，浮层不在此时调用 trigger.focus()。
  useEffect(() => {
    if (!suspendDismiss) return;
    if (open) setOpen(false);
  }, [suspendDismiss, open]);

  // Escape 关闭并把焦点还给触发按钮；点击浮层与按钮之外关闭。
  // V5-WIN-02 r10（M3-ENG-10）：suspendDismiss 期间彻底不注册 document 监听，避免与模态框在
  // 同一节点上的 Escape / mousedown 监听冲突而关闭浮层或把焦点抢回背景触发按钮。
  useEffect(() => {
    if (!open || suspendDismiss) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (suspendDismissRef.current) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const handlePointerDown = (event: MouseEvent) => {
      if (suspendDismissRef.current) return;
      const target = event.target as Node | null;
      if (!target) return;
      if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handlePointerDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handlePointerDown);
    };
  }, [open, suspendDismiss]);

  // V5-WIN-02 r9（M3-ENG-10）：打开时焦点移入浮层（首个可聚焦控件，否则面板容器）；
  // 关闭（Escape / 点击外部 / 操作后）焦点准确还原到触发按钮。
  // V5-WIN-02 r10：suspendDismiss 期间挂起移焦与复焦，绝不抢占接管确认模态框的焦点。
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (suspendDismiss) {
      wasOpenRef.current = false;
      return;
    }
    if (open) {
      wasOpenRef.current = true;
      const panel = panelRef.current;
      if (!panel) return;
      const focusable = panel.querySelector<HTMLElement>(POPOVER_FOCUSABLE_SELECTOR);
      if (focusable) focusable.focus();
      else panel.focus();
      return;
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      triggerRef.current?.focus();
    }
  }, [open, suspendDismiss]);

  return (
    <div className="relative min-w-0 max-w-full" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label="电脑与 7 大外部助手状态"
        title={pillLabel}
        className="inline-flex items-center gap-1.5 max-w-full px-2 py-1 rounded-full border text-[11px] font-semibold cursor-pointer"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-pill)',
        }}
      >
        <Laptop size={12} className="shrink-0" />
        <span
          className="w-2 h-2 rounded-full shrink-0"
          style={{
            backgroundColor: pillDotColor,
          }}
        />
        <span className="truncate">{pillLabel}</span>
        <ChevronDown size={12} className="shrink-0" />
      </button>

      {open &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label="电脑与 7 大外部助手状态详情"
            tabIndex={-1}
            className="rounded-3xl border p-4 flex flex-col gap-3 text-xs focus-visible:outline-2 focus-visible:outline-offset-2"
            style={{
              ...panelStyle,
              backgroundColor: 'var(--card-bg)',
              borderColor: 'var(--border)',
              boxShadow: 'var(--shadow-pill)',
              outlineColor: 'var(--ink-btn)',
              overflowY: 'auto',
              overscrollBehavior: 'contain',
            }}
          >
            {panelContent}
          </div>,
          document.body
        )}
    </div>
  );
}
