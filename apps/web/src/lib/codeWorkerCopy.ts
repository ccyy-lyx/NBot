/**
 * V5-WIN-02：Code 工作台电脑状态与离线文案统一口径（apps/web）
 * 职责：
 * 1. 桌面本地模式统一用「本机在线 / 本机离线」；浏览器、手机远程模式统一用「电脑在线 / N 台电脑在线 / 电脑离线」；
 * 2. 集中输出离线门禁提示，避免各组件继续出现旧称谓或口径漂移；
 * 3. 纯函数、无副作用，供 App、Sidebar、AppShell、检查清单与弹窗共用。
 */
export type WorkerSurfaceMode = 'local' | 'remote';

/** 服务端与前端共用的「尚未连接任何电脑」主机名占位。 */
export const UNCONNECTED_HOSTNAME_PLACEHOLDER = '未连接电脑';

export function workerSurfaceFromLocal(localMode: boolean): WorkerSurfaceMode {
  return localMode ? 'local' : 'remote';
}

/** 状态胶囊/手机顶栏的在线文案。 */
export function workerOnlinePillLabel(
  mode: WorkerSurfaceMode,
  onlineDeviceCount = 1
): string {
  if (mode === 'local') return '本机在线';
  return onlineDeviceCount > 1 ? `${onlineDeviceCount} 台电脑在线` : '电脑在线';
}

/** 状态胶囊/手机顶栏的离线文案。 */
export function workerOfflinePillLabel(mode: WorkerSurfaceMode): string {
  return mode === 'local' ? '本机离线' : '电脑离线';
}

/** 侧栏「新建会话」离线提示。 */
export function workerNewSessionOfflineHint(mode: WorkerSurfaceMode): string {
  return mode === 'local'
    ? '本机离线，连接后才能新建会话'
    : '当前暂无在线电脑，请先在电脑端打开并登录 NBot';
}

/** 工作区列表 / 添加入口的离线提示。 */
export function workerWorkspaceOfflineHint(mode: WorkerSurfaceMode): string {
  return mode === 'local'
    ? '本机离线，连接后才能添加工作区或新建会话'
    : '当前暂无在线电脑，请先在电脑端打开并登录 NBot';
}

/** 仅「添加工作区」按钮的离线 title 提示。 */
export function workerAddWorkspaceOfflineHint(mode: WorkerSurfaceMode): string {
  return mode === 'local'
    ? '本机离线，连接后才能添加工作区'
    : '当前暂无在线电脑，请先在电脑端打开并登录 NBot';
}

/** 草稿页 / 输入框离线引导首句（必须与主提示保持一致）。 */
export function workerOfflineDraftLead(mode: WorkerSurfaceMode): string {
  return mode === 'local'
    ? '本机离线，连接后才能新建会话'
    : '当前暂无在线电脑，请先在电脑端打开并登录 NBot';
}

/** 草稿页离线提示条。 */
export function workerOfflineDraftBanner(mode: WorkerSurfaceMode): string {
  return `${workerOfflineDraftLead(mode)}；当前可以查看工作区与历史，但暂时不能添加工作区或发送任务。`;
}

/** 会话输入框禁用提示。 */
export function workerOfflineComposerHint(mode: WorkerSurfaceMode): string {
  return `${workerOfflineDraftLead(mode)}（当前仅可浏览历史记录）`;
}

/** 离线门禁 toast 标题：桌面端「本机离线」，远程端「当前暂无在线电脑」。 */
export function workerOfflineGateTitle(mode: WorkerSurfaceMode): string {
  return mode === 'local' ? '本机离线' : '当前暂无在线电脑';
}

/** 离线门禁 toast 说明。 */
export function workerOfflineGateDetail(mode: WorkerSurfaceMode): string {
  return mode === 'local'
    ? '连接后才能添加工作区或新建会话'
    : '请先在电脑端打开并登录 NBot';
}

/** 远程模式浮层/空态的离线说明。 */
export const REMOTE_NO_ONLINE_COMPUTER_HINT =
  '当前暂无在线电脑，请先在电脑端打开并登录 NBot';

/**
 * V5-WIN-02 r9：电脑已连接（online=true）但执行许可尚未确认（canDispatch 非 true 或未知）时的等待提示。
 * 在线展示与历史只读浏览保留，新建会话 / 添加工作区 / 草稿提交 / 发消息统一禁用并给出大白话原因。
 */
export const WORKER_PERMIT_PENDING_HINT = '电脑已连接，正在确认执行许可，请稍候';

export function workerPermitPendingHint(mode: WorkerSurfaceMode): string {
  return mode === 'local' ? '本机正在确认执行许可，请稍候' : WORKER_PERMIT_PENDING_HINT;
}

export function workerPermitPendingDraftBanner(mode: WorkerSurfaceMode): string {
  return `${workerPermitPendingHint(mode)}；当前可以查看工作区与历史，确认完成前暂时不能添加工作区或发送任务。`;
}

export function workerPermitPendingComposerHint(mode: WorkerSurfaceMode): string {
  return `${workerPermitPendingHint(mode)}（当前仅可浏览历史记录）`;
}

export function workerPermitPendingGateTitle(mode: WorkerSurfaceMode): string {
  return mode === 'local' ? '正在确认本机执行许可' : '正在确认执行许可';
}

export function workerPermitPendingGateDetail(mode: WorkerSurfaceMode): string {
  return workerPermitPendingHint(mode);
}

export function workerPermitPendingWorkspaceHint(mode: WorkerSurfaceMode): string {
  return workerPermitPendingHint(mode);
}

/**
 * V5-WIN-02 r10（M3-SPEC-09）：当前打开的历史会话所属项目不在当前选中/已确认目标电脑名下时的只读提示。
 * 保留历史浏览，但发送、重试、入队等写动作必须由该会话实际归属电脑的在线与执行许可决定，
 * 绝不借用当前选中电脑的许可放行（文案不含任何旧称谓）。
 */
export const WORKER_SESSION_NOT_ON_TARGET_HINT =
  '该会话所属电脑当前未就绪，请切回对应电脑并等待确认后再发送';

/** V5-WIN-02 r10（M3-ENG-09/M3-SPEC-09）：接管确认弹窗的目标快照或执行许可已变化时的失效提示。 */
export const LEGACY_CLAIM_TARGET_CHANGED_NOTICE =
  '目标电脑状态已变化，请重新确认后再接管';
