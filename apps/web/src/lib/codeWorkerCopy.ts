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
