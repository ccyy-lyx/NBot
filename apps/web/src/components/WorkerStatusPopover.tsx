/**
 * 主力电脑在线态与 7 大外部代码助手状态悬浮浮层（apps/web，仅主人挂载）
 * 职责：顶部展示主力电脑在线/离线状态与上次在线时间；点击展开展示全部 7 大外部助手（Codex/Claude Code/Cursor/WorkBuddy/agy/dsh/OpenCode）
 * 在本机的就绪/不可用状态，并支持一键基于已授权项目 + 就绪助手创建新 Code 会话。
 */
import { ChevronDown, FolderPlus, Laptop, Plus, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  CODE_AGENT_IDS,
  type CodeAgentId,
  type CodeWorkspaceStatusDto,
} from '@nbot/shared';
import { ApiClientError } from '../lib/api';
import {
  getWorkerRuntimeStatus,
  isTauriDesktop,
  restartWorkerRuntime,
  type DesktopWorkerRuntimeStatus,
} from '../lib/desktopBridge';

export interface WorkerStatusPopoverProps {
  status: CodeWorkspaceStatusDto | null;
  onCreateSession: (params: {
    projectId: string;
    agentId: CodeAgentId;
    title?: string;
  }) => Promise<void>;
  /** S14 仅在 Tauri 2 桌面壳环境触发系统原生文件夹选择器授权本地项目目录 */
  onAuthorizeLocalDir?: () => Promise<void>;
}

export function WorkerStatusPopover({
  status,
  onCreateSession,
  onAuthorizeLocalDir,
}: WorkerStatusPopoverProps) {
  const [open, setOpen] = useState(false);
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

  // 在 Tauri 2 桌面壳中展开浮层时拉取本地 Worker 边车运行状态（同步呈现退避/报错与手动重启入口）
  useEffect(() => {
    if (!desktopEnv || !open) return;
    let active = true;
    void getWorkerRuntimeStatus().then((st) => {
      if (active) setSidecarStatus(st);
    });
    return () => {
      active = false;
    };
  }, [desktopEnv, open]);

  const online = Boolean(status?.online);
  const projects = status?.projects ?? [];
  const effectiveProjectId = selectedProjectId || projects[0]?.id || '';

  const readyAgentIds = CODE_AGENT_IDS.filter(
    (id) => status?.agents?.[id]?.ready
  );
  const effectiveAgentId: CodeAgentId = readyAgentIds.includes(selectedAgentId)
    ? selectedAgentId
    : readyAgentIds[0] ?? 'codex';

  const handleCreate = async () => {
    if (!online || !effectiveProjectId || creatingRef.current) return;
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
    setAuthorizingDir(true);
    setErrorMsg(null);
    try {
      await onAuthorizeLocalDir();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError
          ? err.userMessage
          : '授权本地项目目录失败，请重试'
      );
    } finally {
      setAuthorizingDir(false);
    }
  };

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

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label="主力电脑与 7 大外部助手状态"
        className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full border text-xs font-semibold cursor-pointer"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-pill)',
        }}
      >
        <Laptop size={13} />
        <span
          className="w-2 h-2 rounded-full"
          style={{
            backgroundColor: online ? 'var(--green)' : 'var(--red)',
          }}
        />
        <span>{online ? '主力电脑在线' : '主力电脑离线'}</span>
        <ChevronDown size={13} />
      </button>

      {open && (
        <div
          className="absolute right-0 top-full mt-2 w-80 max-w-[92vw] rounded-3xl border p-4 z-40 flex flex-col gap-3 text-xs"
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--border)',
            boxShadow: 'var(--shadow-pill)',
          }}
        >
          <div className="flex items-center justify-between">
            <span className="font-bold text-sm">
              {status?.hostname || '主力开发电脑'}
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

          {/* Tauri 2 桌面端同步展示本地 Worker 边车进程托管状态与重启入口 */}
          {desktopEnv && sidecarStatus && (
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

          {/* 完整列齐 7 大外部代码助手就绪 / 不可用状态 */}
          <div className="flex flex-col gap-1">
            <span className="font-semibold">7 大外部代码助手本机状态</span>
            <div className="grid grid-cols-2 gap-1.5">
              {CODE_AGENT_IDS.map((id) => {
                const st = status?.agents?.[id];
                const ready = Boolean(online && st?.ready);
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

          {/* 快捷开启新 Code 会话（允许同目录多会话并行）；无授权目录时呈现明确空态引导 */}
          {projects.length === 0 ? (
            <div
              className="pt-2 border-t text-[11px] leading-relaxed flex flex-col gap-2"
              style={{
                borderColor: 'var(--border-soft)',
                color: 'var(--muted)',
              }}
            >
              <span>
                尚未授权任何本地项目目录。请先在主力电脑桌面端选择并授权首个本地项目目录，授权后手机端即可随时远程派活。
              </span>
              {desktopEnv && onAuthorizeLocalDir && (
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
          ) : (
            <div
              className="pt-2 border-t flex flex-col gap-2"
              style={{ borderColor: 'var(--border-soft)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">已授权本地项目目录</span>
                {desktopEnv && onAuthorizeLocalDir && (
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
                {projects.map((p) => (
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
                disabled={!online || readyAgentIds.length === 0 || creating}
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
          )}

          {/* 空目录态与已有目录态共用错误提示，确保首次授权失败也清晰可见 */}
          {errorMsg && (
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
          )}
        </div>
      )}
    </div>
  );
}
