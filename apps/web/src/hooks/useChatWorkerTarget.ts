/**
 * S11：普通聊天读取本机文件的目标电脑选择状态（apps/web，M2/DR-03）
 * 职责：
 * 1. 以主人身份键隔离设备候选与选择；旧身份/退出/家人立即清空同帧视图，迟到响应不得写入新身份；
 * 2. 只把服务端确认 active 且带节点号的桌面安装列为候选（附带安装号与缩写），
 *    旧调用方/CLI 的稳定节点仅在确认不是桌面安装后作为命令行候选；
 * 3. 选定电脑按会话保留并贯穿发送：桌面目标同时携带完整 targetNodeId 与 installId，CLI 仅节点号；
 *    取消指定后不再携带目标字段（由服务端沿用已确认绑定或唯一电脑）。
 * 4. 目标失效/离线只给通俗中文提示并保留显式目标（服务端拒绝），绝不静默改选其他电脑。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CHAT_READ_ERROR_CODES,
  ErrorCode,
  WORKER_DEVICE_ERROR_CODES,
  type UserRole,
  type WorkerDeviceStatus,
} from '@nbot/shared';
import { ApiClientError, type NBotApiClient } from '../lib/api';

const WORKER_TARGET_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface InstallIdAbbreviation {
  shortId: string;
  length: number;
  /** 例如「末 4 位 AAAA」或冲突时的「末 5 位 A3A71」 */
  label: string;
  /** 例如「安装编号末四位 AAAA」或「安装编号末 5 位 A3A71」 */
  phrase: string;
}

function compactWorkerInstallId(value: string): string {
  return value.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
}

/** 将完整安装号缩写为末尾 N 位（默认 4 位）；仅用于界面显示，任何请求始终使用完整 UUID。 */
export function abbreviateWorkerInstallId(
  installId: string,
  length = 4
): InstallIdAbbreviation {
  const compact = compactWorkerInstallId(installId);
  const safeLength = Math.max(1, Math.min(length, compact.length || 4));
  const shortId = compact.slice(-safeLength) || '----';
  return {
    shortId,
    length: safeLength,
    label: `末 ${safeLength} 位 ${shortId}`,
    phrase:
      safeLength === 4
        ? `安装编号末四位 ${shortId}`
        : `安装编号末 ${safeLength} 位 ${shortId}`,
  };
}

/**
 * 为整组设备生成唯一缩写：默认末 4 位；若任意两台电脑的缩写冲突（含同名设备、相同尾部编号），
 * 自动多显示几位直到在全部设备中互不相同（最多到完整编号长度）。调用方始终保留完整 installId。
 */
export function buildWorkerInstallIdLabels(
  installIds: readonly string[]
): Map<string, InstallIdAbbreviation> {
  const normalized = installIds.map((id) =>
    typeof id === 'string' ? id.trim().toLowerCase() : ''
  );
  const nonEmpty = normalized.filter(Boolean);
  if (nonEmpty.length === 0) return new Map();
  const maxCompactLength = Math.max(
    4,
    ...nonEmpty.map((id) => compactWorkerInstallId(id).length)
  );
  let length = Math.min(4, maxCompactLength);
  while (length < maxCompactLength) {
    const seen = new Set<string>();
    let collision = false;
    for (const id of normalized) {
      if (!id) continue;
      const key = compactWorkerInstallId(id).slice(-length);
      if (seen.has(key)) {
        collision = true;
        break;
      }
      seen.add(key);
    }
    if (!collision) break;
    length += 1;
  }
  const result = new Map<string, InstallIdAbbreviation>();
  for (const id of normalized) {
    if (!id) continue;
    result.set(id, abbreviateWorkerInstallId(id, length));
  }
  return result;
}

export type ChatWorkerTargetKind = 'desktop' | 'cli';

export interface ChatWorkerTargetOption {
  key: string;
  kind: ChatWorkerTargetKind;
  nodeId: string;
  installId: string | null;
  hostname: string;
  shortId: string;
  shortLabel: string;
  isLocal: boolean;
  online: boolean;
  canDispatch: boolean | null;
}

export interface ChatWorkerTargetSelection {
  key: string;
  kind: ChatWorkerTargetKind;
  nodeId: string;
  installId: string | null;
  hostname: string;
  shortId: string;
  shortLabel: string;
}

/** 当前会话选中目标的状态：未选/未知/就绪/未就绪/离线/已停用/等待确认/已不在列表 */
export type ChatWorkerTargetState =
  | 'none'
  | 'unknown'
  | 'ready'
  | 'not_ready'
  | 'offline'
  | 'revoked'
  | 'pending'
  | 'missing';

export interface ChatWorkerTargetFallbackNode {
  nodeId: string | null;
  hostname: string;
  online: boolean;
}

export interface UseChatWorkerTargetInput {
  /** 当前主人登录身份键；非主人、未登录或身份未确认时传 null。 */
  identityKey: string | null;
  role: UserRole | null;
  /** 当前聊天会话；仅单聊支持读取本机文件。 */
  conversationId: string | null;
  api: Pick<NBotApiClient, 'listWorkerDevices'>;
  /** 桌面主窗口当前本机安装号，仅用于标注「本机」；Web/手机端为 null。 */
  localInstallId?: string | null;
  /** 既有默认目标（来自无选择器状态查询），确认不是桌面设备后作为命令行候选。 */
  fallbackNode?: ChatWorkerTargetFallbackNode | null;
}

export interface SendWorkerTargetSelector {
  targetNodeId?: string;
  installId?: string;
}

export interface UseChatWorkerTargetResult {
  options: ChatWorkerTargetOption[];
  selected: ChatWorkerTargetSelection | null;
  selectedState: ChatWorkerTargetState;
  loaded: boolean;
  loading: boolean;
  loadError: string | null;
  notice: string | null;
  refreshDevices: () => Promise<void>;
  selectTarget: (option: ChatWorkerTargetOption) => void;
  clearSelection: () => void;
  getSendTarget: (conversationId: string) => SendWorkerTargetSelector;
  handleSendError: (conversationId: string, error: unknown) => void;
  handleSendSuccess: (conversationId: string) => void;
}

interface ChatTargetStore {
  identityKey: string | null;
  devices: WorkerDeviceStatus[] | null;
  devicesLoading: boolean;
  devicesLoaded: boolean;
  devicesError: string | null;
  selections: Record<string, ChatWorkerTargetSelection>;
  notices: Record<string, string | null>;
}

const EMPTY_STORE: ChatTargetStore = {
  identityKey: null,
  devices: null,
  devicesLoading: false,
  devicesLoaded: false,
  devicesError: null,
  selections: {},
  notices: {},
};

function chineseUserMessage(error: ApiClientError): string | null {
  const message = error.userMessage?.trim();
  return message && /[\u4e00-\u9fff]/.test(message) ? message : null;
}

/** 设备列表读取失败只给通俗中文原因，不暴露 HTTP 细节。 */
export function describeWorkerDeviceListError(error: unknown): string {
  if (error instanceof ApiClientError) {
    if (error.status === 401) return '登录状态已变化，请重新登录主人账号后再查看已配对电脑';
    if (error.status === 403) return '需要主人登录后才能查看已配对电脑';
    const chinese = chineseUserMessage(error);
    if (chinese) return chinese;
  }
  return '暂时无法读取已配对电脑列表，请稍后重试';
}

/**
 * 聊天发送后服务端对读取目标的拒绝原因映射；返回 null 表示不是目标选择类错误（沿用原错误提示）。
 * 优先保留服务端通俗中文（如带主机名的离线提示），否则使用固定中文兜底。
 */
export function describeChatTargetSendError(error: unknown): string | null {
  if (!(error instanceof ApiClientError)) return null;
  const serverMessage = chineseUserMessage(error);
  switch (error.code) {
    case CHAT_READ_ERROR_CODES.TARGET_REQUIRED:
      return (
        serverMessage ??
        '检测到多台已登记的电脑，请先选择要从哪台电脑读取本机文件。'
      );
    case CHAT_READ_ERROR_CODES.TARGET_NOT_CONFIGURED:
      return (
        serverMessage ??
        '还没有配置可读取本机文件的电脑，请先让一台电脑上线并授权目录。'
      );
    case CHAT_READ_ERROR_CODES.TARGET_INVALID:
      return (
        serverMessage ??
        '所选电脑已失效或不属于当前可访问的电脑，请重新选择电脑后再读取本机文件。'
      );
    case CHAT_READ_ERROR_CODES.TARGET_OFFLINE:
      return (
        serverMessage ??
        '所选电脑当前离线，请先在那台电脑上线后再读取本机文件；不会改用其他电脑。'
      );
    case CHAT_READ_ERROR_CODES.TARGET_CHANGED:
      return (
        serverMessage ??
        '目标电脑的连接或目录授权已变化，本次读取已取消；请核对后重新发送。'
      );
    case WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_REVOKED:
      return (
        serverMessage ??
        '所选电脑的配对已停用，请重新配对后再读取本机文件；不会改用其他电脑。'
      );
    case ErrorCode.NOT_FOUND:
      if (error.status === 404) {
        return (
          serverMessage ??
          '所选电脑的配对记录不存在，请重新选择电脑后再读取本机文件。'
        );
      }
      return null;
    default:
      return null;
  }
}

/** 与 Hub 普通聊天 `/read` 命令口径一致：仅当内容以 /read 或 /读取 开头（非 PDF 草稿）时解析目标。 */
export function isLocalFileReadCommand(
  content: string,
  pdfDraftId?: string
): boolean {
  if (pdfDraftId) return false;
  return /^\/(?:read|读取)\s+(.+)$/i.test(content.trim());
}

const TARGET_ERROR_REFRESH_CODES = new Set<string>([
  CHAT_READ_ERROR_CODES.TARGET_REQUIRED,
  CHAT_READ_ERROR_CODES.TARGET_NOT_CONFIGURED,
  CHAT_READ_ERROR_CODES.TARGET_INVALID,
  CHAT_READ_ERROR_CODES.TARGET_OFFLINE,
  CHAT_READ_ERROR_CODES.TARGET_CHANGED,
  WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_REVOKED,
]);

export function useChatWorkerTarget(
  input: UseChatWorkerTargetInput
): UseChatWorkerTargetResult {
  const {
    identityKey: inputIdentityKey,
    role,
    conversationId,
    localInstallId = null,
    fallbackNode = null,
  } = input;
  const currentKey =
    role === 'owner' && typeof inputIdentityKey === 'string' && inputIdentityKey
      ? inputIdentityKey
      : null;

  const inputRef = useRef(input);
  inputRef.current = input;
  const activeKeyRef = useRef<string | null>(currentKey);
  activeKeyRef.current = currentKey;
  const conversationIdRef = useRef<string | null>(conversationId);
  conversationIdRef.current = conversationId;
  const identityEpochRef = useRef(0);
  const lastRenderedKeyRef = useRef<string | null>(currentKey);
  if (lastRenderedKeyRef.current !== currentKey) {
    // 身份切换同帧递增代际并作废旧请求，旧身份结果不得写入新身份列表或选择。
    lastRenderedKeyRef.current = currentKey;
    identityEpochRef.current += 1;
  }

  const [store, setStore] = useState<ChatTargetStore>(() => ({
    ...EMPTY_STORE,
    identityKey: currentKey,
  }));

  useEffect(() => {
    if (currentKey === null) {
      setStore((previous) =>
        previous.identityKey === null
          ? previous
          : { ...EMPTY_STORE, identityKey: null }
      );
      return;
    }
    setStore((previous) =>
      previous.identityKey === currentKey
        ? previous
        : { ...EMPTY_STORE, identityKey: currentKey }
    );
  }, [currentKey]);

  const visible: ChatTargetStore =
    currentKey !== null && store.identityKey === currentKey
      ? store
      : { ...EMPTY_STORE, identityKey: currentKey };

  const refreshSeqRef = useRef(0);
  const refreshDevices = useCallback(async (): Promise<void> => {
    const key = activeKeyRef.current;
    if (!key) return;
    const epoch = identityEpochRef.current;
    const seq = ++refreshSeqRef.current;
    const apiClient = inputRef.current.api;
    setStore((previous) =>
      previous.identityKey === key
        ? { ...previous, devicesLoading: true, devicesError: null }
        : { ...EMPTY_STORE, identityKey: key, devicesLoading: true }
    );
    try {
      const result = await apiClient.listWorkerDevices();
      if (
        activeKeyRef.current !== key ||
        identityEpochRef.current !== epoch ||
        refreshSeqRef.current !== seq
      ) {
        return;
      }
      const items = Array.isArray(result?.items) ? result.items : [];
      setStore((previous) =>
        previous.identityKey === key
          ? {
              ...previous,
              devices: items,
              devicesLoading: false,
              devicesLoaded: true,
              devicesError: null,
            }
          : previous
      );
    } catch (error) {
      if (
        activeKeyRef.current !== key ||
        identityEpochRef.current !== epoch ||
        refreshSeqRef.current !== seq
      ) {
        return;
      }
      const message = describeWorkerDeviceListError(error);
      setStore((previous) =>
        previous.identityKey === key
          ? {
              ...previous,
              devicesLoading: false,
              devicesError: message,
            }
          : previous
      );
    }
  }, []);

  const devices = visible.devices;
  const labels = useMemo(
    () => buildWorkerInstallIdLabels((devices ?? []).map((device) => device.installId)),
    [devices]
  );

  const options = useMemo<ChatWorkerTargetOption[]>(() => {
    if (!devices) return [];
    const activeDevices = devices.filter(
      (device) =>
        device.phase === 'active' &&
        typeof device.workerNodeId === 'string' &&
        WORKER_TARGET_UUID_PATTERN.test(device.workerNodeId)
    );
    const nextOptions: ChatWorkerTargetOption[] = activeDevices.map((device) => {
      const abbreviation =
        labels.get(device.installId.trim().toLowerCase()) ??
        abbreviateWorkerInstallId(device.installId);
      return {
        key: `desktop:${device.installId}`,
        kind: 'desktop',
        nodeId: device.workerNodeId!.trim().toLowerCase(),
        installId: device.installId.trim().toLowerCase(),
        hostname: device.hostname,
        shortId: abbreviation.shortId,
        shortLabel: abbreviation.label,
        isLocal: Boolean(
          localInstallId &&
            localInstallId.trim().toLowerCase() === device.installId.trim().toLowerCase()
        ),
        online: device.online === true,
        canDispatch:
          typeof device.canDispatch === 'boolean' ? device.canDispatch : null,
      };
    });
    if (
      fallbackNode &&
      typeof fallbackNode.nodeId === 'string' &&
      WORKER_TARGET_UUID_PATTERN.test(fallbackNode.nodeId)
    ) {
      const nodeId = fallbackNode.nodeId.trim().toLowerCase();
      const matchesDesktop = devices.some(
        (device) =>
          typeof device.workerNodeId === 'string' &&
          device.workerNodeId.trim().toLowerCase() === nodeId
      );
      if (!matchesDesktop) {
        nextOptions.push({
          key: `cli:${nodeId}`,
          kind: 'cli',
          nodeId,
          installId: null,
          hostname: fallbackNode.hostname.trim() || '命令行电脑',
          shortId: '命令行',
          shortLabel: '命令行',
          isLocal: false,
          online: fallbackNode.online === true,
          canDispatch: null,
        });
      }
    }
    return nextOptions;
  }, [devices, labels, localInstallId, fallbackNode]);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const selected =
    currentKey !== null && conversationId
      ? visible.selections[conversationId] ?? null
      : null;
  const notice =
    currentKey !== null && conversationId
      ? visible.notices[conversationId] ?? null
      : null;

  const selectedState = useMemo<ChatWorkerTargetState>(() => {
    if (!selected) return 'none';
    if (!visible.devicesLoaded || !visible.devices) return 'unknown';
    if (selected.kind === 'desktop') {
      const device = visible.devices.find(
        (item) =>
          item.installId.trim().toLowerCase() ===
          (selected.installId ?? '').toLowerCase()
      );
      if (!device) return 'missing';
      if (device.phase === 'revoked') return 'revoked';
      if (device.phase === 'pending') return 'pending';
      if (!device.online) return 'offline';
      if (device.canDispatch === false) return 'not_ready';
      return 'ready';
    }
    const cli = options.find(
      (option) => option.kind === 'cli' && option.nodeId === selected.nodeId
    );
    if (!cli) return 'missing';
    return cli.online ? 'ready' : 'offline';
  }, [selected, visible.devices, visible.devicesLoaded, options]);

  const selectTarget = useCallback((option: ChatWorkerTargetOption) => {
    const key = activeKeyRef.current;
    const conversation = conversationIdRef.current;
    if (!key || !conversation) return;
    const match = optionsRef.current.find(
      (candidate) =>
        candidate.key === option.key &&
        candidate.kind === option.kind &&
        candidate.nodeId === option.nodeId &&
        (candidate.installId ?? null) === (option.installId ?? null)
    );
    if (!match) return;
    const nodeId = match.nodeId.trim().toLowerCase();
    const installId =
      match.kind === 'desktop' && match.installId
        ? match.installId.trim().toLowerCase()
        : null;
    if (
      !WORKER_TARGET_UUID_PATTERN.test(nodeId) ||
      (match.kind === 'desktop' &&
        (!installId || !WORKER_TARGET_UUID_PATTERN.test(installId)))
    ) {
      return;
    }
    const selection: ChatWorkerTargetSelection = {
      key: match.key,
      kind: match.kind,
      nodeId,
      installId,
      hostname: match.hostname,
      shortId: match.shortId,
      shortLabel: match.shortLabel,
    };
    const epoch = identityEpochRef.current;
    setStore((previous) => {
      if (
        activeKeyRef.current !== key ||
        identityEpochRef.current !== epoch ||
        previous.identityKey !== key
      ) {
        return previous;
      }
      const notices = { ...previous.notices };
      delete notices[conversation];
      return {
        ...previous,
        selections: { ...previous.selections, [conversation]: selection },
        notices,
      };
    });
  }, []);

  const clearSelection = useCallback(() => {
    const key = activeKeyRef.current;
    const conversation = conversationIdRef.current;
    if (!key || !conversation) return;
    const epoch = identityEpochRef.current;
    setStore((previous) => {
      if (
        activeKeyRef.current !== key ||
        identityEpochRef.current !== epoch ||
        previous.identityKey !== key
      ) {
        return previous;
      }
      const selections = { ...previous.selections };
      delete selections[conversation];
      const notices = { ...previous.notices };
      delete notices[conversation];
      return { ...previous, selections, notices };
    });
  }, []);

  const storeRef = useRef(store);
  storeRef.current = store;
  const getSendTarget = useCallback(
    (conversation: string): SendWorkerTargetSelector => {
      const key = activeKeyRef.current;
      if (!key) return {};
      const currentStore = storeRef.current;
      if (currentStore.identityKey !== key) return {};
      const selection = currentStore.selections[conversation];
      if (!selection) return {};
      if (!WORKER_TARGET_UUID_PATTERN.test(selection.nodeId)) return {};
      if (selection.kind === 'desktop') {
        if (
          !selection.installId ||
          !WORKER_TARGET_UUID_PATTERN.test(selection.installId)
        ) {
          return {};
        }
        return {
          targetNodeId: selection.nodeId,
          installId: selection.installId,
        };
      }
      return { targetNodeId: selection.nodeId };
    },
    []
  );

  const handleSendError = useCallback(
    (conversation: string, error: unknown) => {
      const key = activeKeyRef.current;
      if (!key || !conversation || !(error instanceof ApiClientError)) return;
      const message = describeChatTargetSendError(error);
      if (!message) return;
      const epoch = identityEpochRef.current;
      setStore((previous) =>
        previous.identityKey === key &&
        activeKeyRef.current === key &&
        identityEpochRef.current === epoch
          ? {
              ...previous,
              notices: { ...previous.notices, [conversation]: message },
            }
          : previous
      );
      if (
        TARGET_ERROR_REFRESH_CODES.has(error.code) ||
        (error.code === ErrorCode.NOT_FOUND && error.status === 404)
      ) {
        void refreshDevices();
      }
    },
    [refreshDevices]
  );

  const handleSendSuccess = useCallback((conversation: string) => {
    const key = activeKeyRef.current;
    if (!key || !conversation) return;
    const epoch = identityEpochRef.current;
    setStore((previous) => {
      if (
        previous.identityKey !== key ||
        activeKeyRef.current !== key ||
        identityEpochRef.current !== epoch ||
        !(conversation in previous.notices)
      ) {
        return previous;
      }
      const notices = { ...previous.notices };
      delete notices[conversation];
      return { ...previous, notices };
    });
  }, []);

  return {
    options,
    selected,
    selectedState,
    loaded: visible.devicesLoaded,
    loading: visible.devicesLoading,
    loadError: visible.devicesError,
    notice,
    refreshDevices,
    selectTarget,
    clearSelection,
    getSendTarget,
    handleSendError,
    handleSendSuccess,
  };
}
