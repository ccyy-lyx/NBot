/**
 * Code 模式侧栏：工作区 + 会话列表（apps/web，仅主人挂载）
 * 职责：
 * 1) 每个工作区一行，支持折叠、行尾「更多」与「+ 新建会话」；
 * 2) 会话按工作区嵌套，展示运行/待审批/失败状态点与活跃高亮；
 * 3) 没有工作区时给出添加引导，添加入口只保留标题右侧方形按钮（O2：去掉底部重复长条，已归档移到 Sidebar footer）。
 */
import {
  ChevronDown,
  Folder,
  FolderGit2,
  FolderPlus,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CODE_AGENT_DISPLAY_NAMES,
  type AuthorizedProjectDto,
  type CodeAgentActivityDto,
  type CodeAgentQueueStateDto,
  type CodeSessionDto,
} from '@nbot/shared';
import {
  workerPermitPendingWorkspaceHint,
  workerWorkspaceOfflineHint,
  type WorkerSurfaceMode,
} from '../lib/codeWorkerCopy';
import { CodeSessionMenu } from './CodeSessionMenu';

const COLLAPSED_STORAGE_KEY = 'nbot.code.collapsedWorkspaces';

function readCollapsed(): Set<string> {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((id): id is string => typeof id === 'string')
        : []
    );
  } catch {
    return new Set();
  }
}

function formatSessionTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
    });
  }
  return date.toLocaleDateString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
  });
}

function statusDotColor(status: CodeSessionDto['status']): string {
  if (status === 'waiting_approval' || status === 'waiting_subagent') {
    return 'var(--orange, #D97706)';
  }
  if (status === 'running') return 'var(--green, #16A34A)';
  if (status === 'failed' || status === 'aborted') return 'var(--red, #DC2626)';
  return 'var(--border)';
}

export interface CodeWorkspaceListProps {
  workspaces: AuthorizedProjectDto[];
  sessions: CodeSessionDto[];
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onNewSession: (projectId?: string) => void;
  onAddWorkspace: () => void;
  onInjectWorkflow: (projectId: string) => Promise<void>;
  /** 打开「升级已接入工作流」预览弹窗 */
  onUpgradeWorkflow?: (projectId: string) => void;
  onRemoveWorkspace: (projectId: string) => Promise<void>;
  /** 归档 / 删除 / 复制会话 ID */
  onArchiveSession?: (sessionId: string) => void;
  onDeleteSession?: (sessionId: string) => void;
  onCopySessionId?: (sessionId: string) => void;
  /** 旧版 Code 侧栏归档入口；O2 起由 Sidebar footer 统一渲染，保留字段兼容旧调用方 */
  archivedCount?: number;
  onOpenArchived?: () => void;
  /** 目标电脑离线时置灰新建会话 / 添加工作区入口；历史浏览不受影响 */
  workerOnline?: boolean;
  /** V5-WIN-02 r9：同快照写入许可（online && canDispatch===true）；仅在线未确认许可时也置灰写入入口。 */
  workerDispatchReady?: boolean;
  /** V5-WIN-02：桌面本地模式用「本机」口径，远程模式用「电脑」口径。 */
  workerSurface?: WorkerSurfaceMode;
  /** B2-2：agy 等活动锁状态；用于会话行「运行中」徽标 */
  agentActivity?: CodeAgentActivityDto | null;
  /** B2-2 S3：按会话的 agy 排队态 */
  agentQueueBySession?: Record<string, CodeAgentQueueStateDto>;
}

export function CodeWorkspaceList({
  workspaces,
  sessions,
  activeSessionId,
  onSelectSession,
  onNewSession,
  onAddWorkspace,
  onInjectWorkflow,
  onUpgradeWorkflow,
  onRemoveWorkspace,
  onArchiveSession,
  onDeleteSession,
  onCopySessionId,
  workerOnline = true,
  workerDispatchReady,
  workerSurface = 'remote',
  agentActivity = null,
  agentQueueBySession = {},
}: CodeWorkspaceListProps) {
  const offline = !workerOnline;
  const permitPending =
    workerOnline && typeof workerDispatchReady === 'boolean' && !workerDispatchReady;
  const writeBlocked = offline || permitPending;
  const offlineHint = workerWorkspaceOfflineHint(workerSurface);
  const blockedHint = offline ? offlineHint : workerPermitPendingWorkspaceHint(workerSurface);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(readCollapsed);
  const [menuWorkspaceId, setMenuWorkspaceId] = useState<string | null>(null);
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const sessionMenuRef = useRef<HTMLDivElement>(null);

  const sessionsByProject = useMemo(() => {
    const map = new Map<string, CodeSessionDto[]>();
    for (const session of sessions) {
      const list = map.get(session.projectId) ?? [];
      list.push(session);
      map.set(session.projectId, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    }
    return map;
  }, [sessions]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        COLLAPSED_STORAGE_KEY,
        JSON.stringify([...collapsedIds])
      );
    } catch {
      // 隐私模式下写入失败不影响本次折叠
    }
  }, [collapsedIds]);

  useEffect(() => {
    if (!menuWorkspaceId) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) {
        setMenuWorkspaceId(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuWorkspaceId(null);
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuWorkspaceId]);

  useEffect(() => {
    if (!menuSessionId) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (!sessionMenuRef.current?.contains(event.target as Node)) {
        setMenuSessionId(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuSessionId(null);
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuSessionId]);

  const toggleCollapsed = (projectId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const handleRemove = (workspace: AuthorizedProjectDto) => {
    setMenuWorkspaceId(null);
    const sessionCount = sessionsByProject.get(workspace.id)?.length ?? 0;
    const warning =
      sessionCount > 0
        ? `取消授权「${workspace.name}」会同时删除该工作区的 ${sessionCount} 个会话与历史记录，且无法恢复。确定继续吗？`
        : `确定取消授权工作区「${workspace.name}」吗？`;
    if (!window.confirm(warning)) return;
    void onRemoveWorkspace(workspace.id);
  };

  return (
    <nav
      aria-label="Code 工作区与会话"
      className="flex flex-col gap-0.5"
    >
      <div
        className="flex items-center justify-between px-2 pt-1 pb-0.5"
        style={{ color: 'var(--muted)' }}
      >
        <span className="text-[11px] font-semibold">工作区</span>
        <button
          type="button"
          aria-label="添加工作区"
          title={writeBlocked ? blockedHint : '添加工作区'}
          data-nav-action="add-workspace"
          onClick={onAddWorkspace}
          disabled={writeBlocked}
          className="w-6 h-6 rounded-lg flex items-center justify-center cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          style={{ color: 'var(--text-2)' }}
        >
          <FolderPlus size={13} />
        </button>
      </div>

      {writeBlocked && (
        <p
          role="status"
          className="mx-1 mb-1 px-2 py-1.5 rounded-xl text-[10.5px] leading-relaxed"
          style={{
            backgroundColor: 'var(--warn-bg)',
            color: 'var(--warn-text)',
            border: '1px solid var(--warn-border)',
          }}
        >
          {blockedHint}
        </p>
      )}

      {workspaces.length === 0 ? (
        <div
          className="mx-1 px-3 py-3 rounded-2xl text-[11px] leading-relaxed flex flex-col gap-2"
          style={{
            backgroundColor: 'var(--card-bg)',
            color: 'var(--muted)',
          }}
        >
          <b className="text-xs" style={{ color: 'var(--text)' }}>
            还没有工作区
          </b>
          <span>
            该安装尚未授权任何工作区；添加一个本地项目目录后，就能在这里新建 Code
            会话。仅主人可授权目录。
          </span>
          <button
            type="button"
            data-nav-action="add-workspace"
            onClick={onAddWorkspace}
            disabled={writeBlocked}
            title={writeBlocked ? blockedHint : undefined}
            className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-full text-[11px] font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            style={{
              backgroundColor: 'var(--ink-btn)',
              color: 'var(--ink-btn-text)',
            }}
          >
            <FolderPlus size={12} />
            <span>添加第一个工作区</span>
          </button>
        </div>
      ) : (
        workspaces.map((workspace) => {
          const collapsed = collapsedIds.has(workspace.id);
          const workspaceSessions = sessionsByProject.get(workspace.id) ?? [];
          const menuOpen = menuWorkspaceId === workspace.id;
          return (
            <div key={workspace.id} className="flex flex-col">
              <div
                className="relative flex items-center gap-1 px-1.5 py-1.5 rounded-xl"
                style={{ backgroundColor: 'transparent' }}
              >
                <button
                  type="button"
                  aria-label={`${workspace.name} 工作区，点击${collapsed ? '展开' : '折叠'}`}
                  aria-expanded={!collapsed}
                  onClick={() => toggleCollapsed(workspace.id)}
                  className="flex-1 min-w-0 flex items-center gap-1.5 text-left cursor-pointer"
                  title={workspace.absPath}
                >
                  <ChevronDown
                    size={13}
                    className="shrink-0 transition-transform"
                    style={{
                      color: 'var(--muted)',
                      transform: collapsed ? 'rotate(-90deg)' : 'none',
                    }}
                  />
                  <Folder
                    size={14}
                    className="shrink-0"
                    style={{ color: 'var(--text-2)' }}
                  />
                  <span className="text-xs font-semibold truncate">
                    {workspace.name}
                  </span>
                  <span
                    className="ml-auto shrink-0 rounded-full px-1.5 text-[9.5px] font-semibold"
                    style={{
                      backgroundColor: 'var(--subtle-bg)',
                      color: 'var(--muted)',
                    }}
                  >
                    {workspaceSessions.length}
                  </span>
                </button>

                <button
                  type="button"
                  aria-label={`在 ${workspace.name} 新建会话`}
                  title={writeBlocked ? blockedHint : '在此工作区新建会话'}
                  data-nav-action="new-session"
                  onClick={() => onNewSession(workspace.id)}
                  disabled={writeBlocked}
                  className="w-6 h-6 rounded-lg flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  style={{ color: 'var(--text-2)' }}
                >
                  <Plus size={13} />
                </button>
                <button
                  type="button"
                  aria-label={`${workspace.name} 工作区菜单`}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() =>
                    setMenuWorkspaceId((current) =>
                      current === workspace.id ? null : workspace.id
                    )
                  }
                  className="w-6 h-6 rounded-lg flex items-center justify-center shrink-0 cursor-pointer"
                  style={{ color: 'var(--muted)' }}
                >
                  <MoreHorizontal size={14} />
                </button>

                {menuOpen && (
                  <div
                    ref={menuRef}
                    role="menu"
                    aria-label={`${workspace.name} 工作区菜单`}
                    className="absolute right-1 top-full mt-1 w-48 rounded-2xl border p-1 z-40"
                    style={{
                      backgroundColor: 'var(--card-bg)',
                      borderColor: 'var(--border)',
                      boxShadow: '0 12px 36px rgba(0, 0, 0, 0.12)',
                    }}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      data-nav-action="new-session"
                      disabled={writeBlocked}
                      title={writeBlocked ? blockedHint : undefined}
                      onClick={() => {
                        setMenuWorkspaceId(null);
                        onNewSession(workspace.id);
                      }}
                      className="w-full text-left px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <Plus size={12} />
                      <span>在此工作区新建会话</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuWorkspaceId(null);
                        void onInjectWorkflow(workspace.id);
                      }}
                      className="w-full text-left px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer"
                    >
                      <FolderGit2 size={12} />
                      <span>接入工作流到项目</span>
                    </button>
                    {onUpgradeWorkflow ? (
                      <button
                        type="button"
                        role="menuitem"
                        data-nav-action="upgrade-workflow"
                        disabled={writeBlocked}
                        title={writeBlocked ? blockedHint : undefined}
                        onClick={() => {
                          setMenuWorkspaceId(null);
                          onUpgradeWorkflow(workspace.id);
                        }}
                        className="w-full text-left px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <RefreshCw size={12} />
                        <span>升级已接入工作流</span>
                      </button>
                    ) : null}
                    <div
                      className="h-px mx-2 my-1"
                      style={{ backgroundColor: 'var(--border)' }}
                    />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => handleRemove(workspace)}
                      className="w-full text-left px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer"
                      style={{ color: 'var(--red)' }}
                    >
                      <Trash2 size={12} />
                      <span>取消授权工作区</span>
                    </button>
                  </div>
                )}
              </div>

              {!collapsed && (
                <div className="flex flex-col gap-0.5 pb-0.5">
                  {workspaceSessions.length === 0 ? (
                    <button
                      type="button"
                      onClick={() => onNewSession(workspace.id)}
                      disabled={writeBlocked}
                      title={writeBlocked ? blockedHint : undefined}
                      className="mx-2 ml-7 px-2 py-1.5 rounded-lg text-left text-[10.5px] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                      style={{ color: 'var(--muted)' }}
                    >
                      暂无会话，点 + 新建
                    </button>
                  ) : (
                    workspaceSessions.map((session) => {
                      const active = activeSessionId === session.id;
                      const queue = agentQueueBySession[session.id];
                      return (
                        <div key={session.id} className="relative">
                          <div
                            className="mx-1 ml-5 rounded-lg flex items-center gap-2"
                            style={{
                              backgroundColor: active ? 'var(--active-row)' : 'transparent',
                            }}
                          >
                            <button
                              type="button"
                              aria-current={active ? 'page' : undefined}
                              data-nav-action="select-session"
                              onClick={() => {
                                setMenuSessionId(null);
                                onSelectSession(session.id);
                              }}
                              className="flex-1 min-w-0 px-2 py-1.5 flex items-center gap-2 text-left cursor-pointer"
                              style={{
                                color: active ? 'var(--text)' : 'var(--text-2)',
                              }}
                              title={`${session.title} · ${
                                CODE_AGENT_DISPLAY_NAMES[session.agentId] ??
                                session.agentId
                              }`}
                            >
                              <span
                                aria-hidden="true"
                                className="w-1.5 h-1.5 rounded-full shrink-0"
                                style={{
                                  backgroundColor:
                                    queue && !queue.full
                                      ? 'var(--warn-text)'
                                      : statusDotColor(session.status),
                                }}
                              />
                              <span
                                className={`flex-1 min-w-0 truncate text-[11.5px] ${
                                  active ? 'font-semibold' : ''
                                }`}
                              >
                                {session.title}
                              </span>
                              {session.status === 'waiting_subagent' && (
                                <span
                                  className="text-[9px] px-1 py-0.5 rounded-full shrink-0"
                                  aria-label="等待子任务"
                                  style={{
                                    backgroundColor:
                                      'var(--warn-bg)',
                                    color: 'var(--warn-text)',
                                  }}
                                >
                                  等待中
                                </span>
                              )}
                              {agentActivity?.sessionId === session.id &&
                                (agentActivity.state === 'running' ||
                                  agentActivity.state === 'stale') && (
                                  <span
                                    className="text-[9px] px-1 py-0.5 rounded-full shrink-0"
                                    aria-label={
                                      agentActivity.state === 'stale'
                                        ? `${agentActivity.agentId} 状态未知`
                                        : `${agentActivity.agentId} 正在运行`
                                    }
                                    style={{
                                      backgroundColor:
                                        agentActivity.state === 'stale'
                                          ? 'var(--red-soft, #fee2e2)'
                                          : 'var(--green-soft, #dcfce7)',
                                      color:
                                        agentActivity.state === 'stale'
                                          ? 'var(--red)'
                                          : 'var(--green)',
                                    }}
                                    title={
                                      agentActivity.state === 'stale'
                                        ? `${CODE_AGENT_DISPLAY_NAMES[agentActivity.agentId]} 运行状态未知`
                                        : `${CODE_AGENT_DISPLAY_NAMES[agentActivity.agentId]} 正在运行`
                                    }
                                  >
                                    {CODE_AGENT_DISPLAY_NAMES[agentActivity.agentId]}
                                    {agentActivity.state === 'stale' ? ' 未知' : ''}
                                  </span>
                                )}
                              {queue && (
                                <span
                                  className="text-[9px] px-1 py-0.5 rounded-full shrink-0"
                                  aria-label={
                                    queue.full
                                      ? 'agy 队列已满'
                                      : `agy 排队第 ${queue.position ?? 1} 位`
                                  }
                                  style={{
                                    backgroundColor: queue.full
                                      ? 'var(--red-soft, #fee2e2)'
                                      : 'var(--warn-bg)',
                                    color: queue.full
                                      ? 'var(--red)'
                                      : 'var(--warn-text)',
                                  }}
                                >
                                  {queue.full
                                    ? '队列满'
                                    : `排队 ${queue.position ?? 1}`}
                                </span>
                              )}
                              <span
                                className="text-[9.5px] shrink-0"
                                style={{ color: 'var(--muted)' }}
                              >
                                {formatSessionTime(session.updatedAt)}
                              </span>
                            </button>
                            <button
                              type="button"
                              aria-label="会话操作"
                              aria-haspopup="menu"
                              onClick={(event) => {
                                event.stopPropagation();
                                setMenuSessionId((current) =>
                                  current === session.id ? null : session.id
                                );
                              }}
                              className="w-6 h-6 mr-1 rounded-md flex items-center justify-center shrink-0 cursor-pointer"
                              style={{ color: 'var(--muted)' }}
                            >
                              <MoreHorizontal size={13} />
                            </button>
                          </div>
                          {menuSessionId === session.id ? (
                            <div
                              ref={sessionMenuRef}
                              className="absolute right-2 top-8 z-20 min-w-[150px] rounded-xl border p-1 shadow-lg"
                              style={{
                                backgroundColor: 'var(--card-bg)',
                                borderColor: 'var(--border)',
                                boxShadow: 'var(--shadow-pop)',
                              }}
                            >
                              <CodeSessionMenu
                                session={session}
                                onArchive={() => {
                                  setMenuSessionId(null);
                                  onArchiveSession?.(session.id);
                                }}
                                onDelete={() => {
                                  setMenuSessionId(null);
                                  onDeleteSession?.(session.id);
                                }}
                                onCopy={() => {
                                  setMenuSessionId(null);
                                  onCopySessionId?.(session.id);
                                }}
                              />
                            </div>
                          ) : null}
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          );
        })
      )}
    </nav>
  );
}
