/**
 * V5-WIN-02：Code 工作台在线状态与工作区数据源解析（apps/web）
 * 职责：
 * 1. 桌面本地模式由 App 直接以 `?installId=<本机>` 拉取，绝不读取无 installId 的旧 CLI 全局在线；
 * 2. 浏览器/手机远程模式结合 `worker-devices` 与无 installId 汇总的 `onlineDeviceInstallIds` /
 *    `preferredInstallId`，自动选中第一台 `phase==='active' && online && canDispatch` 的已配对电脑，
 *    并支持用户在状态浮层手动切换当前操作的电脑；
 * 3. 选中桌面设备后统一以 `?installId=<选定设备>` 拉取其 projects 与 agents；
 *    无已配对在线设备时回退旧 CLI/全局状态，保持既有远程入口兼容；
 * 4. 纯函数选择逻辑与异步解析分离，便于定向测试与复用。
 */
import type { CodeWorkspaceStatusDto, WorkerDeviceStatus } from '@nbot/shared';
import type { NBotApiClient } from './api';

/** 工作台状态来源：local=桌面本机；desktop=远程选中的已配对电脑；global=旧 CLI/默认全局回退。 */
export type CodeStatusSource = 'local' | 'desktop' | 'global';

export interface RemoteDeviceSelection {
  /** 最终生效的桌面设备安装号；null 表示未选桌面设备（回退全局状态）。 */
  selectedInstallId: string | null;
  selectedDevice: WorkerDeviceStatus | null;
  /** 自动选择时可派发的候选（按 preferredInstallId / onlineDeviceInstallIds 稳定排序）。 */
  dispatchable: WorkerDeviceStatus[];
  /** 当前 online 的 active 桌面设备数量（用于远程文案「N 台电脑在线」）。 */
  onlineDeviceCount: number;
  /** 手动选择已失效（设备被停用/移除）时为 true。 */
  manualSelectionInvalid: boolean;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 归一化安装号为小写完整 UUID；非法/空值返回 null。 */
export function normalizeCodeInstallId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return UUID_PATTERN.test(normalized) ? normalized : null;
}

/**
 * 稳定排序 active 设备：preferredInstallId 优先，其次按 summary.onlineDeviceInstallIds 顺序，
 * 再按 workerNodeId、installId 升序，保证多台候选时用户与测试都看到确定的默认目标。
 */
export function orderDevicesForCodeTarget(
  devices: readonly WorkerDeviceStatus[],
  summary: Pick<CodeWorkspaceStatusDto, 'onlineDeviceInstallIds' | 'preferredInstallId'> | null | undefined
): WorkerDeviceStatus[] {
  const preferred = normalizeCodeInstallId(summary?.preferredInstallId);
  const order = new Map<string, number>();
  const listed = Array.isArray(summary?.onlineDeviceInstallIds)
    ? summary!.onlineDeviceInstallIds
    : [];
  for (let index = 0; index < listed.length; index += 1) {
    const id = normalizeCodeInstallId(listed[index]);
    if (id && !order.has(id)) order.set(id, index);
  }
  return [...devices].sort((a, b) => {
    const aId = normalizeCodeInstallId(a.installId) ?? a.installId.trim().toLowerCase();
    const bId = normalizeCodeInstallId(b.installId) ?? b.installId.trim().toLowerCase();
    if (preferred) {
      if (aId === preferred && bId !== preferred) return -1;
      if (bId === preferred && aId !== preferred) return 1;
    }
    const aOrder = order.get(aId) ?? Number.MAX_SAFE_INTEGER;
    const bOrder = order.get(bId) ?? Number.MAX_SAFE_INTEGER;
    if (aOrder !== bOrder) return aOrder - bOrder;
    const aNode = (a.workerNodeId ?? '').trim().toLowerCase();
    const bNode = (b.workerNodeId ?? '').trim().toLowerCase();
    if (aNode !== bNode) return aNode < bNode ? -1 : 1;
    return aId < bId ? -1 : aId > bId ? 1 : 0;
  });
}

/**
 * 选择远程模式当前操作的桌面电脑：
 * - 手动选择仍在 active 设备中时尊重手动选择（即使暂离线，由严格单设备状态如实展示离线）；
 * - 否则自动选第一台 `active && online && canDispatch`（preferredInstallId 优先）；
 * - 若没有可派发设备但存在 online 的 active 设备，选它展示在线状态；
 * - 都没有则 selectedInstallId=null，由调用方回退全局/旧 CLI 状态。
 */
export function selectRemoteCodeDevice(
  devices: readonly WorkerDeviceStatus[] | null | undefined,
  summary: Pick<CodeWorkspaceStatusDto, 'onlineDeviceInstallIds' | 'preferredInstallId'> | null | undefined,
  manualInstallId: string | null | undefined
): RemoteDeviceSelection {
  const all = Array.isArray(devices) ? devices : [];
  const active = all.filter((device) => device.phase === 'active');
  const ordered = orderDevicesForCodeTarget(active, summary);
  const dispatchable = ordered.filter(
    (device) => device.online === true && device.canDispatch === true
  );
  const onlineActive = ordered.filter((device) => device.online === true);
  const manual = normalizeCodeInstallId(manualInstallId);
  let selected: WorkerDeviceStatus | null = null;
  let manualSelectionInvalid = false;
  if (manual) {
    const manualMatch = active.find(
      (device) => normalizeCodeInstallId(device.installId) === manual
    );
    if (manualMatch) selected = manualMatch;
    else manualSelectionInvalid = true;
  }
  if (!selected) {
    selected = dispatchable[0] ?? onlineActive[0] ?? null;
  }
  return {
    selectedInstallId: selected
      ? normalizeCodeInstallId(selected.installId) ?? selected.installId.trim().toLowerCase()
      : null,
    selectedDevice: selected,
    dispatchable,
    onlineDeviceCount: onlineActive.length,
    manualSelectionInvalid,
  };
}

export interface RemoteCodeStatusResult {
  source: 'desktop' | 'global';
  status: CodeWorkspaceStatusDto | null;
  targetInstallId: string | null;
  devices: WorkerDeviceStatus[] | null;
  devicesError: string | null;
  selectedInstallId: string | null;
  selectedDevice: WorkerDeviceStatus | null;
  onlineDeviceCount: number;
  manualSelectionInvalid: boolean;
}

/**
 * 远程模式解析当前工作台状态：
 * 1. 并行读取无 installId 汇总与已配对电脑列表；
 * 2. 选择目标桌面设备并以 `?installId=<选定设备>` 拉取该设备的 projects/agents；
 * 3. 无选中桌面设备时回退到无 installId 的全局/旧 CLI 状态（online 仍仅表示旧 CLI 通道）。
 * 汇总请求失败时向上抛出（由调用方按网络瞬断忽略）；设备列表失败时保留汇总回退并记录通俗错误。
 */
export async function resolveRemoteCodeStatus(params: {
  api: Pick<NBotApiClient, 'getCodeStatus' | 'listWorkerDevices'>;
  manualInstallId: string | null;
  describeDevicesError: (error: unknown) => string;
}): Promise<RemoteCodeStatusResult> {
  const { api, manualInstallId, describeDevicesError } = params;
  const [summaryResult, devicesResult] = await Promise.allSettled([
    api.getCodeStatus(),
    api.listWorkerDevices(),
  ]);
  if (summaryResult.status === 'rejected') throw summaryResult.reason;
  const summary = summaryResult.value;
  const devices =
    devicesResult.status === 'fulfilled'
      ? Array.isArray(devicesResult.value?.items)
        ? devicesResult.value.items
        : []
      : null;
  const devicesError =
    devicesResult.status === 'rejected' ? describeDevicesError(devicesResult.reason) : null;
  const selection = selectRemoteCodeDevice(devices, summary, manualInstallId);

  let selectedInstallId = selection.selectedInstallId;
  let selectedDevice = selection.selectedDevice;
  if (!selectedInstallId && devices === null) {
    // 设备列表暂不可用但汇总已给出确定性首选：仍按该 installId 查询，不省略目标。
    selectedInstallId =
      normalizeCodeInstallId(summary.preferredInstallId) ??
      normalizeCodeInstallId(summary.onlineDeviceInstallIds?.[0]) ??
      null;
    selectedDevice = null;
  }

  // 设备列表可用时以 active 设备的真实在线数为准；仅列表不可用时退回汇总里的在线安装号数量。
  const onlineDeviceCount =
    devices === null
      ? Array.isArray(summary.onlineDeviceInstallIds)
        ? summary.onlineDeviceInstallIds.length
        : 0
      : selection.onlineDeviceCount;

  if (selectedInstallId) {
    const scoped = await api.getCodeStatus(selectedInstallId);
    return {
      source: 'desktop',
      status: scoped,
      targetInstallId: selectedInstallId,
      devices,
      devicesError,
      selectedInstallId,
      selectedDevice,
      onlineDeviceCount,
      manualSelectionInvalid: selection.manualSelectionInvalid,
    };
  }
  return {
    source: 'global',
    status: summary,
    targetInstallId: null,
    devices,
    devicesError,
    selectedInstallId: null,
    selectedDevice: null,
    onlineDeviceCount,
    manualSelectionInvalid: selection.manualSelectionInvalid,
  };
}
