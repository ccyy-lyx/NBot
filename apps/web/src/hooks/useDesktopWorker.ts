/**
 * 桌面端内置本机 Worker 同步 Hook（apps/web，事项 74 · M1/S4）
 * 职责：
 * 1. 仅在 Tauri 桌面主窗口内把 AuthContext 当前已装载的登录快照交给窄命令；同一主体同 sid 的令牌续期
 *    只走 `sync_worker_session` 续期，不断连、不清在线、不重置壳内 Worker；
 * 2. 换号、退出、切服、角色降级、权限代或数据代变化时立即 `invalidate_worker_session` 并清空旧状态；
 *    过代 `generation` 事件、身份切换后的旧 401/旧探测结果与他机在线状态一律不覆盖当前窗口；
 * 3. 本机在线只认「壳状态 online 且带 installId/connectionId」+「以该 installId 查询当前中枢返回 online」
 *    两项同时成立；`needs_repair` / `revoked` 只能由主人显式确认重配后等待中枢确认。
 * 安全口径：壳返回的本机凭证从不到达前端；窗口桥接令牌只保存在本 Hook 闭包内，不写入 AuthContext 或存储。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CodeWorkspaceStatusDto } from '@nbot/shared';
import { ApiClientError, type NBotApiClient } from '../lib/api';
import {
  confirmWorkerPairing,
  getWorkerRuntimeStatus,
  invalidateWorkerSession,
  isDesktopWorkerSupported,
  restartWorkerRuntime,
  subscribeWorkerStatus,
  syncWorkerSession,
  type BridgeToken,
  type WorkerCommandFailure,
  type WorkerSessionSnapshotInput,
  type WorkerShellStatus,
} from '../lib/desktopWorker';

/** AuthContext 能提供给桌面本机代理的最小登录快照；不包含任何本机设备凭证或一次性票。 */
export interface DesktopWorkerAuthInput {
  authHydrating: boolean;
  accessToken: string | null;
  apiBase: string;
  serviceGeneration: number;
  userId: string | null;
  role: 'owner' | 'family' | null;
  sid: string | null;
  dataEpoch: string | null;
  permissionGeneration: string | null;
  loginInstanceId: string | null;
  credentialRevision: number;
  authGeneration: number;
  api: Pick<NBotApiClient, 'getCodeStatus'>;
}

export type DesktopWorkerHubCheck = 'idle' | 'pending' | 'verified' | 'mismatch' | 'error';

/** 供浮层渲染的脱敏视图：不含窗口桥接令牌、access token、设备凭证或连接票。 */
export interface DesktopWorkerView {
  supported: boolean;
  /** 桌面端本地模式：壳支持且当前登录身份为已完成装载的主人（Web/手机/家人为 false）。 */
  localMode: boolean;
  /** 属于当前登录身份且已被接受的壳状态；身份切换、退出或未核验完成时立即为 null。 */
  status: WorkerShellStatus | null;
  /** 仅当壳状态 online（带 installId/connectionId）且本安装专属中枢查询返回 online 时为 true。 */
  localOnline: boolean;
  hubCheck: DesktopWorkerHubCheck;
  /** 以本机 installId 查询到的已授权目录/助手状态（仅主人、仅本安装）。 */
  hubStatus: CodeWorkspaceStatusDto | null;
  hubError: string | null;
  actionError: string | null;
  busyAction: 'restart' | 'confirm' | null;
  /** 当前窗口令牌已被壳判定失效（另有新窗口接管等）；禁止再以新握手覆盖新代。 */
  windowStale: boolean;
  canRestart: boolean;
  canRefresh: boolean;
  canConfirmPairing: boolean;
  refresh: () => void;
  restart: () => void;
  confirmPairing: () => void;
}

type PreparedOwner = {
  kind: 'owner';
  snapshot: WorkerSessionSnapshotInput;
  identityKey: string;
};

type PreparedAuth =
  | PreparedOwner
  | { kind: 'hydrating' }
  | { kind: 'family' }
  | { kind: 'no_session' }
  | { kind: 'missing_base' }
  | { kind: 'waiting_auth' };

interface HubPendingStamp {
  identityKey: string;
  generation: number;
  installId: string;
  connectionId: string;
  /** 发起本次核验时使用的 access token；同 sid 续期后旧探测的 401 不得覆盖新令牌结果。 */
  accessToken: string;
}

type HubVerifiedStamp = HubPendingStamp;

function hasText(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 与壳侧快照校验保持同一口径：权限代只接受 1–64 位数字/连字符/下划线。 */
function isWorkerPermissionGeneration(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^[0-9_-]{1,64}$/.test(value);
}

function prepareDesktopWorkerAuth(input: DesktopWorkerAuthInput): PreparedAuth {
  if (input.authHydrating) return { kind: 'hydrating' };
  if (!hasText(input.accessToken) || !hasText(input.userId) || !input.role) {
    return { kind: 'no_session' };
  }
  if (input.role === 'family') return { kind: 'family' };
  if (!hasText(input.apiBase)) return { kind: 'missing_base' };
  if (
    !hasText(input.loginInstanceId) ||
    !hasText(input.sid) ||
    !hasText(input.dataEpoch) ||
    !isWorkerPermissionGeneration(input.permissionGeneration) ||
    !Number.isSafeInteger(input.serviceGeneration) ||
    input.serviceGeneration < 0
  ) {
    return { kind: 'waiting_auth' };
  }
  const base = input.apiBase.trim();
  const userId = input.userId.trim();
  const sid = input.sid.trim();
  const dataEpoch = input.dataEpoch.trim();
  const loginInstanceId = input.loginInstanceId.trim();
  const permissionGeneration = input.permissionGeneration;
  const identityKey = JSON.stringify([
    base,
    input.serviceGeneration,
    loginInstanceId,
    userId,
    sid,
    'owner',
    dataEpoch,
    permissionGeneration,
  ]);
  return {
    kind: 'owner',
    identityKey,
    snapshot: {
      base,
      accessToken: input.accessToken,
      userId,
      sid,
      role: 'owner',
      dataEpoch,
      permissionGeneration,
      loginInstanceId,
      serviceGeneration: input.serviceGeneration,
    },
  };
}

function commandErrorMessage(failure: WorkerCommandFailure): string {
  if (failure.code === 'unsupported') return '';
  if (failure.code === 'stale_window') return '当前窗口会话已失效，请刷新页面后重试';
  if (failure.code === 'invalid_response') return '本机代理返回了无法识别的状态，请稍后重试';
  return failure.message || '本机代理暂时无法响应，请稍后重试';
}

function hubProbeErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    if (error.status === 401) return '登录状态需要刷新，请重新登录';
    if (error.status === 403) return '需要主人登录后才能确认本机在线状态';
    if (error.status === 404) return '当前中枢没有找到这台电脑的配对记录';
    if (error.status === 0) return '暂时无法连接当前中枢，请稍后重试';
    if (error.userMessage) return error.userMessage;
  }
  return '暂时无法确认本机连接，请稍后重试';
}

export function useDesktopWorker(input: DesktopWorkerAuthInput): DesktopWorkerView {
  const supported = isDesktopWorkerSupported();
  const inputRef = useRef(input);
  inputRef.current = input;
  const authSignature = JSON.stringify([
    input.authHydrating,
    input.accessToken,
    input.apiBase,
    input.serviceGeneration,
    input.userId,
    input.role,
    input.sid,
    input.dataEpoch,
    input.permissionGeneration,
    input.loginInstanceId,
    input.credentialRevision,
    input.authGeneration,
  ]);
  const preparedRender = prepareDesktopWorkerAuth(input);
  const ownerReadyForEvents = supported && preparedRender.kind === 'owner';

  const [status, setStatus] = useState<WorkerShellStatus | null>(null);
  const [hubStatus, setHubStatus] = useState<CodeWorkspaceStatusDto | null>(null);
  const [hubCheck, setHubCheck] = useState<DesktopWorkerHubCheck>('idle');
  const [hubError, setHubError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<'restart' | 'confirm' | null>(null);
  const [windowStale, setWindowStale] = useState(false);

  const mountedRef = useRef(true);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const bridgeRef = useRef<BridgeToken | null>(null);
  const desiredIdentityKeyRef = useRef<string | null>(null);
  const syncedIdentityKeyRef = useRef<string | null>(null);
  const lastSyncedTokenRef = useRef<string | null>(null);
  const statusIdentityRef = useRef<string | null>(null);
  const statusRef = useRef<WorkerShellStatus | null>(null);
  const hubIdentityRef = useRef<string | null>(null);
  const hubVerifiedRef = useRef<HubVerifiedStamp | null>(null);
  const hubPendingRef = useRef<HubPendingStamp | null>(null);
  const hubProbeSeqRef = useRef(0);
  const generationFloorRef = useRef(0);
  const eventsEnabledRef = useRef(false);
  const epochRef = useRef(0);
  const actionSeqRef = useRef(0);
  const busyActionRef = useRef<'restart' | 'confirm' | null>(null);
  const windowStaleRef = useRef(false);
  const actionErrorKeyRef = useRef<string | null>(null);
  const handleShellEventRef = useRef<(event: WorkerShellStatus) => void>(() => undefined);

  const applyActionError = useCallback(
    (message: string | null, identityKey: string | null = desiredIdentityKeyRef.current) => {
      if (!message) {
        actionErrorKeyRef.current = null;
        setActionError(null);
        return;
      }
      actionErrorKeyRef.current = identityKey;
      setActionError(message);
    },
    []
  );

  const updateBridgeFrom = useCallback((bridge: BridgeToken) => {
    // 空句柄表示壳已清空窗口桥接（例如 invalidate 成功后），后续同步需重新握手。
    if (bridge.handle) {
      bridgeRef.current = { handle: bridge.handle, sequence: bridge.sequence };
    } else {
      bridgeRef.current = null;
    }
  }, []);

  const setBusy = useCallback((value: 'restart' | 'confirm' | null) => {
    busyActionRef.current = value;
    setBusyAction(value);
  }, []);

  const markWindowStale = useCallback((value: boolean) => {
    windowStaleRef.current = value;
    setWindowStale(value);
  }, []);

  /** 旧窗口令牌已被壳作废：立即清空可见状态并保留通俗错误，之后禁止再自动握手抢回窗口。 */
  const markWindowStaleAndClear = useCallback(
    (identityKey: string | null) => {
      bridgeRef.current = null;
      eventsEnabledRef.current = false;
      syncedIdentityKeyRef.current = null;
      lastSyncedTokenRef.current = null;
      windowStaleRef.current = true;
      setWindowStale(true);
      statusRef.current = null;
      statusIdentityRef.current = null;
      hubProbeSeqRef.current += 1;
      hubVerifiedRef.current = null;
      hubPendingRef.current = null;
      hubIdentityRef.current = null;
      if (mountedRef.current) {
        setStatus(null);
        setHubStatus(null);
        setHubCheck('idle');
        setHubError(null);
        applyActionError('当前窗口会话已失效，请刷新页面后重试', identityKey);
      }
    },
    [applyActionError]
  );

  const clearHubState = useCallback(() => {
    hubProbeSeqRef.current += 1;
    hubVerifiedRef.current = null;
    hubPendingRef.current = null;
    hubIdentityRef.current = null;
    setHubStatus(null);
    setHubCheck('idle');
    setHubError(null);
  }, []);

  const triggerHubProbe = useCallback((target: WorkerShellStatus, identityKey: string) => {
    if (!target.installId || !target.connectionId) {
      hubProbeSeqRef.current += 1;
      hubVerifiedRef.current = null;
      hubPendingRef.current = null;
      hubIdentityRef.current = identityKey;
      setHubStatus(null);
      setHubCheck('mismatch');
      setHubError('在线状态缺少安装或连接标识，等待中枢确认');
      return;
    }
    const installId = target.installId;
    const connectionId = target.connectionId;
    const generation = target.generation;
    const accessToken = inputRef.current.accessToken ?? '';
    const probeSeq = ++hubProbeSeqRef.current;
    hubVerifiedRef.current = null;
    hubPendingRef.current = { identityKey, generation, installId, connectionId, accessToken };
    hubIdentityRef.current = identityKey;
    setHubStatus(null);
    setHubCheck('pending');
    setHubError(null);

    const isCurrent = () => {
      if (!mountedRef.current || probeSeq !== hubProbeSeqRef.current) return false;
      if (desiredIdentityKeyRef.current !== identityKey || syncedIdentityKeyRef.current !== identityKey) {
        return false;
      }
      if ((inputRef.current.accessToken ?? '') !== accessToken) return false;
      const current = statusRef.current;
      return Boolean(
        current &&
          current.state === 'online' &&
          current.generation === generation &&
          current.installId === installId &&
          current.connectionId === connectionId
      );
    };

    let pending: Promise<CodeWorkspaceStatusDto>;
    try {
      pending = Promise.resolve(inputRef.current.api.getCodeStatus(installId));
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending
      .then((data) => {
        if (!isCurrent()) return;
        hubPendingRef.current = null;
        if (!data || typeof data !== 'object' || typeof data.online !== 'boolean') {
          hubVerifiedRef.current = null;
          hubIdentityRef.current = identityKey;
          setHubStatus(null);
          setHubCheck('error');
          setHubError('中枢返回的状态无法识别，请稍后重试');
          return;
        }
        hubIdentityRef.current = identityKey;
        setHubStatus(data);
        if (data.online === true) {
          hubVerifiedRef.current = {
            identityKey,
            generation,
            installId,
            connectionId,
            accessToken,
          };
          setHubCheck('verified');
          setHubError(null);
        } else {
          hubVerifiedRef.current = null;
          setHubCheck('mismatch');
          setHubError('当前中枢尚未确认这台电脑在线，请稍候或重新检查');
        }
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        hubPendingRef.current = null;
        hubVerifiedRef.current = null;
        hubIdentityRef.current = identityKey;
        setHubStatus(null);
        setHubCheck('error');
        setHubError(hubProbeErrorMessage(error));
      });
  }, []);

  const acceptShellStatus = useCallback(
    (next: WorkerShellStatus, identityKey: string, forceProbe = false) => {
      if (desiredIdentityKeyRef.current !== identityKey) return;
      // 过代 generation 状态一律丢弃，绝不回退当前窗口。
      if (next.generation < generationFloorRef.current) return;
      generationFloorRef.current = Math.max(generationFloorRef.current, next.generation);
      // 收到当前身份的有效状态即视为壳已响应，清除上一次操作遗留的错误提示。
      applyActionError(null, identityKey);
      const previous = statusRef.current;
      const sameOnlineConnection = Boolean(
        previous &&
          previous.state === 'online' &&
          next.state === 'online' &&
          previous.generation === next.generation &&
          previous.installId === next.installId &&
          previous.connectionId === next.connectionId
      );
      statusRef.current = next;
      statusIdentityRef.current = identityKey;
      setStatus(next);

      if (next.state !== 'online') {
        // 非在线态立即撤销本机在线见证与在途核验，旧 ready 不会复活。
        hubProbeSeqRef.current += 1;
        hubVerifiedRef.current = null;
        hubPendingRef.current = null;
        hubIdentityRef.current = identityKey;
        setHubStatus(null);
        setHubCheck('idle');
        setHubError(null);
        return;
      }

      if (!next.installId || !next.connectionId) {
        triggerHubProbe(next, identityKey);
        return;
      }

      if (!forceProbe && sameOnlineConnection) {
        const verified = hubVerifiedRef.current;
        if (
          verified &&
          verified.identityKey === identityKey &&
          verified.generation === next.generation &&
          verified.installId === next.installId &&
          verified.connectionId === next.connectionId &&
          hubIdentityRef.current === identityKey
        ) {
          // 同连接重复在线（如同 sid 续期）：保留已核验的本机在线，不闪烁重置。
          return;
        }
        const pending = hubPendingRef.current;
        if (
          pending &&
          pending.identityKey === identityKey &&
          pending.generation === next.generation &&
          pending.installId === next.installId &&
          pending.connectionId === next.connectionId &&
          pending.accessToken === (inputRef.current.accessToken ?? '')
        ) {
          return;
        }
      }
      // 新连接/新代、首次在线或显式重新检查：必须重新经过本安装专属的中枢在线查询。
      triggerHubProbe(next, identityKey);
    },
    [applyActionError, triggerHubProbe]
  );

  const performSync = useCallback(
    async (epoch: number, prepared: PreparedOwner) => {
      if (!mountedRef.current || epoch !== epochRef.current) return;
      if (windowStaleRef.current) return;
      const latest = prepareDesktopWorkerAuth(inputRef.current);
      if (latest.kind !== 'owner' || latest.identityKey !== prepared.identityKey) return;
      if (latest.snapshot.accessToken !== prepared.snapshot.accessToken) {
        // 已有更新令牌的续期任务排队，旧令牌不再发往壳。
        return;
      }
      if (
        syncedIdentityKeyRef.current === prepared.identityKey &&
        lastSyncedTokenRef.current === prepared.snapshot.accessToken &&
        bridgeRef.current
      ) {
        return;
      }
      const res = await syncWorkerSession(prepared.snapshot, bridgeRef.current);
      if (res.ok) {
        // 即使等待期间身份切换，也先记下壳返回的最新窗口令牌，供随后失效指令使用。
        updateBridgeFrom(res.value.bridge);
      }
      if (!mountedRef.current || epoch !== epochRef.current) return;
      if (desiredIdentityKeyRef.current !== prepared.identityKey) return;
      if (res.ok) {
        generationFloorRef.current = Math.max(
          generationFloorRef.current,
          res.value.status.generation
        );
        eventsEnabledRef.current = true;
        syncedIdentityKeyRef.current = prepared.identityKey;
        lastSyncedTokenRef.current = prepared.snapshot.accessToken;
        markWindowStale(false);
        applyActionError(null, prepared.identityKey);
        acceptShellStatus(res.value.status, prepared.identityKey);
      } else if (res.code === 'stale_window') {
        markWindowStaleAndClear(prepared.identityKey);
      } else if (res.code !== 'unsupported') {
        applyActionError(commandErrorMessage(res), prepared.identityKey);
      }
    },
    [acceptShellStatus, applyActionError, markWindowStale, markWindowStaleAndClear, updateBridgeFrom]
  );

  const enqueue = useCallback(
    (task: () => Promise<void>) => {
      const run = queueRef.current.then(task, task).catch(() => {
        if (mountedRef.current) {
          applyActionError('本机代理操作失败，请稍后重试');
        }
      });
      queueRef.current = run.then(
        () => undefined,
        () => undefined
      );
    },
    [applyActionError]
  );

  const handleShellEvent = useCallback(
    (incoming: WorkerShellStatus) => {
      if (!eventsEnabledRef.current) return;
      const identityKey = desiredIdentityKeyRef.current;
      if (!identityKey || syncedIdentityKeyRef.current !== identityKey) return;
      if (incoming.generation < generationFloorRef.current) return;
      acceptShellStatus(incoming, identityKey);
    },
    [acceptShellStatus]
  );
  handleShellEventRef.current = handleShellEvent;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!ownerReadyForEvents) return;
    const unsubscribe = subscribeWorkerStatus((event) => {
      handleShellEventRef.current(event);
    });
    return unsubscribe;
  }, [ownerReadyForEvents]);

  useEffect(() => {
    if (!supported) return;
    const prepared = prepareDesktopWorkerAuth(inputRef.current);
    if (prepared.kind === 'owner') {
      const nextKey = prepared.identityKey;
      const previousKey = desiredIdentityKeyRef.current;
      if (nextKey !== previousKey) {
        const hadPrior =
          previousKey !== null ||
          syncedIdentityKeyRef.current !== null ||
          bridgeRef.current !== null;
        const epoch = ++epochRef.current;
        actionSeqRef.current += 1;
        desiredIdentityKeyRef.current = nextKey;
        syncedIdentityKeyRef.current = null;
        lastSyncedTokenRef.current = null;
        statusIdentityRef.current = null;
        eventsEnabledRef.current = false;
        if (mountedRef.current) {
          statusRef.current = null;
          setStatus(null);
          clearHubState();
          applyActionError(null);
          setBusy(null);
        }
        if (windowStaleRef.current) {
          // 本窗口已被新窗口取代：只清旧状态并提示刷新，绝不再握手覆盖新窗口。
          applyActionError('当前窗口会话已失效，请刷新页面后重试', nextKey);
          return;
        }
        enqueue(async () => {
          if (!mountedRef.current || epoch !== epochRef.current) return;
          if (windowStaleRef.current) return;
          if (hadPrior) {
            const inv = await invalidateWorkerSession(bridgeRef.current, 'identity_changed');
            if (inv.ok) {
              updateBridgeFrom(inv.value.bridge);
              if (mountedRef.current && epoch === epochRef.current) {
                generationFloorRef.current = Math.max(
                  generationFloorRef.current,
                  inv.value.status.generation
                );
              }
            } else if (inv.code === 'stale_window') {
              if (mountedRef.current && epoch === epochRef.current) {
                markWindowStaleAndClear(nextKey);
              }
              // 旧窗口令牌失效后不得再发起新握手抢回窗口。
              return;
            }
          }
          if (!mountedRef.current || epoch !== epochRef.current) return;
          await performSync(epoch, prepared);
        });
      } else {
        if (windowStaleRef.current) return;
        const needsSync =
          lastSyncedTokenRef.current !== prepared.snapshot.accessToken ||
          !bridgeRef.current ||
          syncedIdentityKeyRef.current !== nextKey;
        if (needsSync) {
          const epoch = epochRef.current;
          enqueue(async () => {
            if (!mountedRef.current || epoch !== epochRef.current) return;
            await performSync(epoch, prepared);
          });
        }
      }
      return;
    }

    // 未登录、家人、等待登录核验或未配置中枢：撤销并清空上一身份的所有本机状态。
    const previousKey = desiredIdentityKeyRef.current;
    const hadPrior =
      previousKey !== null ||
      syncedIdentityKeyRef.current !== null ||
      bridgeRef.current !== null;
    eventsEnabledRef.current = false;
    if (!hadPrior) return;
    const epoch = ++epochRef.current;
    actionSeqRef.current += 1;
    desiredIdentityKeyRef.current = null;
    syncedIdentityKeyRef.current = null;
    lastSyncedTokenRef.current = null;
    statusIdentityRef.current = null;
    statusRef.current = null;
    setStatus(null);
    clearHubState();
    applyActionError(null);
    setBusy(null);
    if (windowStaleRef.current) return;
    const reason =
      prepared.kind === 'family'
        ? 'role_not_owner'
        : prepared.kind === 'missing_base'
          ? 'hub_changed'
          : 'session_ended';
    enqueue(async () => {
      if (!mountedRef.current || epoch !== epochRef.current) return;
      if (windowStaleRef.current) return;
      const inv = await invalidateWorkerSession(bridgeRef.current, reason);
      if (inv.ok) {
        updateBridgeFrom(inv.value.bridge);
        if (mountedRef.current && epoch === epochRef.current) {
          generationFloorRef.current = Math.max(
            generationFloorRef.current,
            inv.value.status.generation
          );
        }
      } else if (inv.code === 'stale_window') {
        if (mountedRef.current && epoch === epochRef.current) {
          markWindowStaleAndClear(null);
        }
      }
    });
  }, [
    supported,
    authSignature,
    applyActionError,
    clearHubState,
    enqueue,
    markWindowStaleAndClear,
    performSync,
    setBusy,
    updateBridgeFrom,
  ]);

  const refresh = useCallback(() => {
    if (!isDesktopWorkerSupported()) return;
    if (busyActionRef.current || windowStaleRef.current) return;
    const key = desiredIdentityKeyRef.current;
    if (!key || inputRef.current.role !== 'owner') return;
    const epoch = epochRef.current;
    const actionSeq = ++actionSeqRef.current;
    setBusy('restart');
    applyActionError(null, key);
    enqueue(async () => {
      if (
        !mountedRef.current ||
        epoch !== epochRef.current ||
        desiredIdentityKeyRef.current !== key ||
        actionSeq !== actionSeqRef.current ||
        windowStaleRef.current
      ) {
        if (mountedRef.current && actionSeq === actionSeqRef.current) setBusy(null);
        return;
      }
      if (!bridgeRef.current) {
        const latest = prepareDesktopWorkerAuth(inputRef.current);
        if (latest.kind !== 'owner' || latest.identityKey !== key) {
          if (mountedRef.current && epoch === epochRef.current && actionSeq === actionSeqRef.current) {
            setBusy(null);
          }
          return;
        }
        await performSync(epoch, latest);
        if (mountedRef.current && epoch === epochRef.current && actionSeq === actionSeqRef.current) {
          setBusy(null);
        }
        return;
      }
      const res = await getWorkerRuntimeStatus(bridgeRef.current);
      if (res.ok) updateBridgeFrom(res.value.bridge);
      if (
        !mountedRef.current ||
        epoch !== epochRef.current ||
        desiredIdentityKeyRef.current !== key
      ) {
        return;
      }
      if (res.ok) {
        applyActionError(null, key);
        // 显式重新检查时强制重新做本安装专属中枢核验，即使此前已核验过。
        acceptShellStatus(res.value.status, key, true);
      } else if (res.code === 'stale_window') {
        markWindowStaleAndClear(key);
      } else if (res.code !== 'unsupported') {
        applyActionError(commandErrorMessage(res), key);
      }
      if (actionSeq === actionSeqRef.current) setBusy(null);
    });
  }, [
    acceptShellStatus,
    applyActionError,
    enqueue,
    markWindowStaleAndClear,
    performSync,
    setBusy,
    updateBridgeFrom,
  ]);

  const restart = useCallback(() => {
    if (!isDesktopWorkerSupported()) return;
    if (busyActionRef.current || windowStaleRef.current) return;
    const key = desiredIdentityKeyRef.current;
    if (!key || inputRef.current.role !== 'owner') return;
    const epoch = epochRef.current;
    const actionSeq = ++actionSeqRef.current;
    setBusy('restart');
    applyActionError(null, key);
    enqueue(async () => {
      if (
        !mountedRef.current ||
        epoch !== epochRef.current ||
        desiredIdentityKeyRef.current !== key ||
        actionSeq !== actionSeqRef.current ||
        windowStaleRef.current
      ) {
        if (mountedRef.current && actionSeq === actionSeqRef.current) setBusy(null);
        return;
      }
      if (!bridgeRef.current) {
        // 首次同步尚未成功时，重试只作为本窗口的首次握手，不做普通重启。
        const latest = prepareDesktopWorkerAuth(inputRef.current);
        if (latest.kind !== 'owner' || latest.identityKey !== key) {
          if (mountedRef.current && epoch === epochRef.current && actionSeq === actionSeqRef.current) {
            setBusy(null);
          }
          return;
        }
        await performSync(epoch, latest);
        if (mountedRef.current && epoch === epochRef.current && actionSeq === actionSeqRef.current) {
          setBusy(null);
        }
        return;
      }
      const res = await restartWorkerRuntime(bridgeRef.current);
      if (res.ok) updateBridgeFrom(res.value.bridge);
      if (
        !mountedRef.current ||
        epoch !== epochRef.current ||
        desiredIdentityKeyRef.current !== key
      ) {
        return;
      }
      if (res.ok) {
        applyActionError(null, key);
        acceptShellStatus(res.value.status, key);
      } else if (res.code === 'stale_window') {
        markWindowStaleAndClear(key);
      } else if (res.code !== 'unsupported') {
        applyActionError(commandErrorMessage(res), key);
      }
      if (actionSeq === actionSeqRef.current) setBusy(null);
    });
  }, [
    acceptShellStatus,
    applyActionError,
    enqueue,
    markWindowStaleAndClear,
    performSync,
    setBusy,
    updateBridgeFrom,
  ]);

  const confirmPairing = useCallback(() => {
    if (!isDesktopWorkerSupported()) return;
    if (busyActionRef.current || windowStaleRef.current) return;
    const key = desiredIdentityKeyRef.current;
    const currentStatus = statusRef.current;
    if (!key || inputRef.current.role !== 'owner') return;
    if (
      !currentStatus ||
      (currentStatus.state !== 'needs_repair' && currentStatus.state !== 'revoked')
    ) {
      return;
    }
    if (!bridgeRef.current) {
      applyActionError('需要主人登录后才能重新配对本机', key);
      return;
    }
    const epoch = epochRef.current;
    const actionSeq = ++actionSeqRef.current;
    setBusy('confirm');
    applyActionError(null, key);
    enqueue(async () => {
      if (
        !mountedRef.current ||
        epoch !== epochRef.current ||
        desiredIdentityKeyRef.current !== key ||
        actionSeq !== actionSeqRef.current ||
        windowStaleRef.current
      ) {
        if (mountedRef.current && actionSeq === actionSeqRef.current) setBusy(null);
        return;
      }
      const res = await confirmWorkerPairing(bridgeRef.current);
      if (res.ok) updateBridgeFrom(res.value.bridge);
      if (
        !mountedRef.current ||
        epoch !== epochRef.current ||
        desiredIdentityKeyRef.current !== key
      ) {
        return;
      }
      if (res.ok) {
        applyActionError(null, key);
        acceptShellStatus(res.value.status, key);
      } else if (res.code === 'stale_window') {
        markWindowStaleAndClear(key);
      } else if (res.code !== 'unsupported') {
        applyActionError(commandErrorMessage(res), key);
      }
      if (actionSeq === actionSeqRef.current) setBusy(null);
    });
  }, [
    acceptShellStatus,
    applyActionError,
    enqueue,
    markWindowStaleAndClear,
    setBusy,
    updateBridgeFrom,
  ]);

  const currentIdentityKey = preparedRender.kind === 'owner' ? preparedRender.identityKey : null;
  const visibleStatus =
    supported && currentIdentityKey !== null && statusIdentityRef.current === currentIdentityKey
      ? status
      : null;
  const hubIdentityCurrent =
    visibleStatus !== null && hubIdentityRef.current === currentIdentityKey;
  const visibleHubStatus = hubIdentityCurrent ? hubStatus : null;
  const visibleHubCheck: DesktopWorkerHubCheck = hubIdentityCurrent ? hubCheck : 'idle';
  const visibleHubError = hubIdentityCurrent ? hubError : null;
  const verified = hubVerifiedRef.current;
  const localOnline = Boolean(
    supported &&
      currentIdentityKey !== null &&
      visibleStatus?.state === 'online' &&
      visibleStatus.installId &&
      visibleStatus.connectionId &&
      visibleHubCheck === 'verified' &&
      visibleHubStatus?.online === true &&
      verified &&
      verified.identityKey === currentIdentityKey &&
      verified.generation === visibleStatus.generation &&
      verified.installId === visibleStatus.installId &&
      verified.connectionId === visibleStatus.connectionId
  );
  const visibleActionError =
    actionError &&
    (actionErrorKeyRef.current === currentIdentityKey || currentIdentityKey === null)
      ? actionError
      : null;

  const ownerPrepared = currentIdentityKey !== null;
  const localMode = supported && input.role === 'owner' && !input.authHydrating;
  const canRestart =
    supported &&
    ownerPrepared &&
    !windowStale &&
    busyAction === null &&
    (visibleStatus === null ||
      ['online', 'connecting', 'offline', 'error', 'storage_error'].includes(
        visibleStatus.state
      ));
  const canRefresh =
    supported &&
    ownerPrepared &&
    !windowStale &&
    busyAction === null &&
    visibleStatus !== null;
  const canConfirmPairing =
    supported &&
    ownerPrepared &&
    !windowStale &&
    busyAction === null &&
    visibleStatus !== null &&
    (visibleStatus.state === 'needs_repair' || visibleStatus.state === 'revoked');

  return useMemo<DesktopWorkerView>(
    () => ({
      supported,
      localMode,
      status: visibleStatus,
      localOnline,
      hubCheck: visibleHubCheck,
      hubStatus: visibleHubStatus,
      hubError: visibleHubError,
      actionError: visibleActionError,
      busyAction,
      windowStale,
      canRestart,
      canRefresh,
      canConfirmPairing,
      refresh,
      restart,
      confirmPairing,
    }),
    [
      supported,
      localMode,
      visibleStatus,
      localOnline,
      visibleHubCheck,
      visibleHubStatus,
      visibleHubError,
      visibleActionError,
      busyAction,
      windowStale,
      canRestart,
      canRefresh,
      canConfirmPairing,
      refresh,
      restart,
      confirmPairing,
    ]
  );
}
