/**
 * V5-WIN-02：Code 工作台在线状态与工作区数据源解析（apps/web）
 * 职责：
 * 1. 桌面本地模式由 App 直接以 `?installId=<本机>` 拉取，绝不读取无 installId 的旧 CLI 全局在线；
 * 2. 浏览器/手机远程模式结合 `worker-devices` 与无 installId 汇总的 `onlineDeviceInstallIds` /
 *    `preferredInstallId`，自动选中第一台 `phase==='active' && online && canDispatch` 的已配对电脑，
 *    并支持用户在状态浮层手动切换当前操作的电脑；
 * 3. 选中桌面设备后统一以 `?installId=<选定设备>` 拉取其 projects 与 agents；
 *    无已配对在线设备时回退旧 CLI/全局状态，保持既有远程入口兼容；
 * 4. 展示在线（online）与写入许可（同快照 canDispatch）分开：只有选定设备同快照 online && canDispatch
 *    且定向状态在线时才允许新建会话/草稿提交/发消息；设备列表读取失败（canDispatch 未知）时只读禁用；
 * 5. 纯函数选择逻辑与异步解析分离，便于定向测试与复用。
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

/** V5-WIN-02 r9：远程刷新在切换电脑/身份后已过期（由调用方按瞬断忽略，不得提交旧结果）。 */
export class CodeStatusRequestStaleError extends Error {
  constructor() {
    super('Code status request is stale');
    this.name = 'CodeStatusRequestStaleError';
  }
}

/**
 * V5-WIN-02 r9：同快照可派发门禁——仅 active、在线且 canDispatch 明确为 true 的远程设备可解锁写入。
 * online=true 但 canDispatch=false / 未知只保留在线展示与历史浏览，不得据此放行提交。
 */
export function isRemoteDeviceDispatchReady(
  device: WorkerDeviceStatus | null | undefined
): boolean {
  return Boolean(
    device &&
      device.phase === 'active' &&
      device.online === true &&
      device.canDispatch === true
  );
}

/**
 * V5-WIN-02 r10（M3-SPEC-09）：判断 Code 会话是否归属当前选中/已确认的目标电脑。
 * 只有会话所属项目在当前目标节点的已授权项目列表内，才允许使用该目标电脑的执行许可写入；
 * 切到电脑 B 后仍可浏览电脑 A 的历史会话，但绝不能借用 B 的在线/可派发状态放行 A 的发送、重试或入队。
 */
export function isCodeSessionOnTargetDevice(
  sessionProjectId: string | null | undefined,
  status: Pick<CodeWorkspaceStatusDto, 'projects'> | null | undefined
): boolean {
  if (typeof sessionProjectId !== 'string' || !sessionProjectId) return false;
  const projects = status?.projects;
  if (!Array.isArray(projects) || projects.length === 0) return false;
  return projects.some((project) => project?.id === sessionProjectId);
}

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
  /** 写入许可门禁：仅同快照选定设备 online && canDispatch===true 且定向状态在线，或兼容回退旧 CLI 在线时为 true。 */
  dispatchReady: boolean;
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
  /** 切换电脑、身份或发起新一轮刷新后返回 false；在每次 await 后检查，过期立即中止。 */
  isCurrent?: () => boolean;
  /**
   * V5-WIN-02 r11（M3-ENG-09）：任一初始读失败、设备列表格式未知、旧目标缺失/失许可，
   * 或选中候选发生变化时立即通知 App 同步撤销旧许可；完整新状态到齐并提交前不再放行。
   */
  onPermitUnavailable?: () => void;
  /** V5-WIN-02 r11：本次刷新开始前已确认的远程目标安装号（无目标为 null），用于判断候选是否变化。 */
  previousTargetInstallId?: string | null;
}): Promise<RemoteCodeStatusResult> {
  const {
    api,
    manualInstallId,
    describeDevicesError,
    isCurrent,
    onPermitUnavailable,
    previousTargetInstallId,
  } = params;
  const assertCurrent = () => {
    if (isCurrent && !isCurrent()) throw new CodeStatusRequestStaleError();
  };
  const notifyPermitUnavailable = () => {
    if (isCurrent && !isCurrent()) return;
    try {
      onPermitUnavailable?.();
    } catch {
      // 通知回调失败绝不改变状态解析结果；调用方仍会在失败分支同步撤销许可。
    }
  };

  // 两条初始读各自包成异步任务并先挂 reject 处理：同步抛错也会转成 reject，任一失败一经观察立即撤销旧许可，
  // 即使另一条仍挂起也不会让旧确认框继续提交。
  const summaryPromise = (async () => api.getCodeStatus())();
  const devicesPromise = (async () => api.listWorkerDevices())();
  summaryPromise.catch(() => notifyPermitUnavailable());
  // V5-WIN-02 r12（M3-ENG-09）：设备列表一旦先行返回就立即核对已确认目标/手动目标是否仍可派发，
  // 绝不等待仍在挂起的汇总；旧目标缺失、非 active、离线、canDispatch 非 true 或列表格式无效时当场撤销旧许可，
  // 使已打开的接管确认在汇总返回前即禁用并保持零 /claim。真实空数组 [] + 旧 CLI 在线（无已确认桌面目标/手动目标）
  // 不触发撤销，保持全局回退正例。
  const confirmedTargetId = normalizeCodeInstallId(previousTargetInstallId);
  const manualTargetId = normalizeCodeInstallId(manualInstallId);
  void devicesPromise.then(
    (value) => {
      try {
        const items = value && Array.isArray(value.items) ? value.items : null;
        if (items === null) {
          notifyPermitUnavailable();
          return;
        }
        const findDevice = (installId: string) =>
          items.find(
            (device) => Boolean(device) && normalizeCodeInstallId(device.installId) === installId
          ) ?? null;
        if (confirmedTargetId && !isRemoteDeviceDispatchReady(findDevice(confirmedTargetId))) {
          notifyPermitUnavailable();
          return;
        }
        if (manualTargetId && !isRemoteDeviceDispatchReady(findDevice(manualTargetId))) {
          notifyPermitUnavailable();
        }
      } catch {
        // 列表条目畸形导致无法核对许可：按未知处理并立即撤销旧许可。
        notifyPermitUnavailable();
      }
    },
    () => notifyPermitUnavailable()
  );
  const [summaryResult, devicesResult] = await Promise.allSettled([
    summaryPromise,
    devicesPromise,
  ]);
  assertCurrent();
  if (summaryResult.status === 'rejected') {
    notifyPermitUnavailable();
    throw summaryResult.reason;
  }
  const summary = summaryResult.value;
  let devices: WorkerDeviceStatus[] | null = null;
  let devicesError: string | null = null;
  if (devicesResult.status === 'rejected') {
    devicesError = describeDevicesError(devicesResult.reason);
  } else {
    const value = devicesResult.value;
    // 真实空数组 [] 是成功的“没有已配对电脑”；格式未知按读取失败处理（unknown），绝不当作空列表放行。
    if (value && Array.isArray(value.items)) {
      devices = value.items;
    } else {
      devicesError = describeDevicesError(new Error('Worker device list payload is invalid'));
    }
  }
  if (devices === null) {
    notifyPermitUnavailable();
  } else {
    const expectedTargetId =
      normalizeCodeInstallId(manualInstallId) ?? normalizeCodeInstallId(previousTargetInstallId);
    if (expectedTargetId) {
      const previousDevice = devices.find(
        (device) => normalizeCodeInstallId(device.installId) === expectedTargetId
      );
      // 设备列表已证明旧目标缺失、非 active、离线或 canDispatch 非 true：立即撤销旧快照，不等新目标查询。
      if (!previousDevice || !isRemoteDeviceDispatchReady(previousDevice)) {
        notifyPermitUnavailable();
      }
    }
  }
  const selection = selectRemoteCodeDevice(devices, summary, manualInstallId);
  const previousId = normalizeCodeInstallId(previousTargetInstallId);
  // 设备列表已到齐而自动选机改选到不同候选（切到 B、无目标或回退 CLI）时，也在定向查询前撤销旧许可；
  // 只有完整 B 状态到齐并提交后才会赋予 B 许可。自动改选本身不递增 selectionEpoch，避免本次请求自废。
  if (devices !== null && selection.selectedInstallId !== previousId) {
    notifyPermitUnavailable();
  }

  let selectedInstallId = selection.selectedInstallId;
  let selectedDevice = selection.selectedDevice;
  if (!selectedInstallId && devices === null) {
    // 设备列表暂不可用但汇总已给出确定性首选：仍按该 installId 查询，不省略目标。
    // 注意此时 selectedDevice=null，canDispatch 未知，dispatchReady 保持 false（只读禁发）。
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
    assertCurrent();
    let scoped: CodeWorkspaceStatusDto;
    try {
      scoped = await api.getCodeStatus(selectedInstallId);
    } catch (error) {
      if (!isCurrent || isCurrent()) notifyPermitUnavailable();
      throw error;
    }
    assertCurrent();
    // 写入许可必须同时满足：同快照选定设备 online && canDispatch===true（不是列表里的其它设备），
    // 且定向状态在线；设备列表失败（selectedDevice=null）导致 canDispatch 未知时同样不解锁。
    const dispatchReady =
      isRemoteDeviceDispatchReady(selectedDevice) && scoped.online === true;
    if (!dispatchReady) notifyPermitUnavailable();
    return {
      source: 'desktop',
      status: scoped,
      targetInstallId: selectedInstallId,
      devices,
      devicesError,
      selectedInstallId,
      selectedDevice,
      dispatchReady,
      onlineDeviceCount,
      manualSelectionInvalid: selection.manualSelectionInvalid,
    };
  }
  assertCurrent();
  // 兼容回退：只有真实拿到设备列表（含成功空数组）且旧 CLI 汇总在线时才可写；
  // 设备列表读取失败（devices=null）时即使 summary.online=true 也绝不误放行。
  const globalDispatchReady = devices !== null && summary.online === true;
  return {
    source: 'global',
    status: summary,
    targetInstallId: null,
    devices,
    devicesError,
    selectedInstallId: null,
    selectedDevice: null,
    dispatchReady: globalDispatchReady,
    onlineDeviceCount,
    manualSelectionInvalid: selection.manualSelectionInvalid,
  };
}
