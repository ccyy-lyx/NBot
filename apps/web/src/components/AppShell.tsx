/**
 * 双视角响应式主框架（apps/web）
 * 职责：组合极简淡灰左侧栏与纯白主画布；支持桌面两栏与手机 390px 列表↔详情切换；
 * 强制落地前端路由守卫（家人直访 /code 或 /settings/system 直接展示无访问权限页）。
 */
import { ArrowLeft, Lock, Menu } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { BotDto } from '@nbot/shared';
import { isPathForbiddenForUser, useAuth } from '../context/AuthContext';
import { useIsCompactViewport } from '../hooks/useIsCompactViewport';
import type { ThemeMode } from '../hooks/useTheme';
import type { WorkerSurfaceMode } from '../lib/codeWorkerCopy';
import { ForbiddenPage } from '../pages/ForbiddenPage';
import { SettingsPage } from '../pages/SettingsPage';
import { BotAvatar } from './BotAvatar';
import { MobileCodeDrawer } from './MobileCodeDrawer';
import { Sidebar, type SidebarItem } from './Sidebar';

export interface AppShellProps {
  theme: ThemeMode;
  onToggleTheme: () => void;
  /** 当前浏览器路径（可由测试显式传入以验证路由越权拦截） */
  currentPath: string;
  onNavigate: (path: string) => void;
  sidebarItems?: SidebarItem[];
  availableBots?: BotDto[];
  activeItemId?: string | null;
  onSelectItem?: (id: string) => void;
  onSelectBot?: (bot: BotDto) => void;
  onNewConversation?: () => void;
  onNewGroup?: () => void;
  /** Code 模式侧栏：工作区 + 会话列表由 App 组合后传入 */
  codeSidebar?: ReactNode;
  onNewCodeSession?: () => void;
  /** Code 手机端顶部紧凑面包屑与锁定/主机状态 */
  codeMobileHeader?: {
    projectName: string;
    title: string;
    locked: boolean;
    online: boolean;
    /** V5-WIN-02：统一的在线文案（本机在线 / 电脑在线 / N 台电脑在线 等）。 */
    onlineLabel?: string;
  };
  /** 新建草稿后自动收起手机抽屉 */
  codeDraftOpen?: boolean;
  workerOnline?: boolean;
  /** V5-WIN-02 r9：同快照写入许可（online && canDispatch===true），用于置灰新建会话等写入入口。 */
  workerDispatchReady?: boolean;
  /** V5-WIN-02：桌面本地模式用「本机」口径，远程模式用「电脑」口径。 */
  workerSurface?: WorkerSurfaceMode;
  /** V5-WIN-02：左下角头像旁的可点击电脑状态浮层。 */
  codeWorkerStatusSlot?: ReactNode;
  /** Code 待审批/待回答的全局未读数量；>0 时显示铃铛 */
  codeAttentionCount?: number;
  onOpenCodeAttention?: () => void;
  /** 侧栏会话右键菜单与已归档入口（由 App 统一持有状态） */
  archivedCount?: number;
  /** Code 模式已归档入口（O2：固定在侧栏 footer） */
  codeArchivedCount?: number;
  onOpenCodeArchived?: () => void;
  onCopyConversationId?: (id: string) => void;
  onRequestRename?: (id: string) => void;
  onPinConversation?: (id: string, pinned: boolean) => void;
  onArchiveConversation?: (id: string) => void;
  onRequestDelete?: (id: string) => void;
  onOpenArchived?: () => void;
  /** 可选自定义主内容区（S4/S6/S8/S11 接入对应业务视图） */
  renderMain?: (nav: 'chat' | 'code' | 'settings') => ReactNode;
}

export function AppShell({
  theme,
  onToggleTheme,
  currentPath,
  onNavigate,
  sidebarItems = [],
  availableBots = [],
  activeItemId = null,
  onSelectItem,
  onSelectBot,
  onNewConversation,
  onNewGroup,
  codeSidebar,
  onNewCodeSession,
  codeMobileHeader,
  codeDraftOpen = false,
  workerOnline = false,
  workerDispatchReady,
  workerSurface = 'remote',
  codeWorkerStatusSlot,
  codeAttentionCount = 0,
  onOpenCodeAttention,
  archivedCount = 0,
  codeArchivedCount = 0,
  onOpenCodeArchived,
  onCopyConversationId,
  onRequestRename,
  onPinConversation,
  onArchiveConversation,
  onRequestDelete,
  onOpenArchived,
  renderMain,
}: AppShellProps) {
  const { user, logout, forbiddenNotice, clearForbiddenNotice } = useAuth();
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const compact = useIsCompactViewport();
  const isCodePath = currentPath.startsWith('/code');

  // 新建群聊或编程式切换选中会话时，手机窄屏自动进入聊天详情页
  useEffect(() => {
    if (activeItemId) {
      setMobileDetailOpen(true);
    }
  }, [activeItemId]);

  // 手机 Code 抽屉：切会话、进新会话草稿或离开 Code 时自动收起
  useEffect(() => {
    setMobileDrawerOpen(false);
  }, [currentPath, activeItemId, codeDraftOpen]);

  useEffect(() => {
    if (!compact || !isCodePath) setMobileDrawerOpen(false);
  }, [compact, isCodePath]);

  if (!user) {
    return null;
  }

  const isOwner = user.role === 'owner';
  const forbidden =
    isPathForbiddenForUser(currentPath, user) || Boolean(forbiddenNotice);

  const activeNav: 'chat' | 'code' | 'settings' = currentPath.startsWith('/code')
    ? 'code'
    : currentPath.startsWith('/settings')
      ? 'settings'
      : 'chat';
  const isCodeMode = isOwner && activeNav === 'code';

  // 手机窄屏下若命中无权拦截或直访非首页深链接，必须展示主区而非藏在侧栏后
  const showDetailOnMobile =
    mobileDetailOpen || forbidden || activeNav !== 'chat';

  const handleGoHome = () => {
    clearForbiddenNotice();
    setMobileDetailOpen(false);
    setMobileDrawerOpen(false);
    onNavigate('/');
  };

  const handleSelectNav = (nav: 'chat' | 'code' | 'settings') => {
    clearForbiddenNotice();
    setMobileDrawerOpen(false);
    if (nav === 'code') {
      onNavigate('/code');
    } else if (nav === 'settings') {
      onNavigate(isOwner ? '/settings/system' : '/settings/memory');
    } else {
      onNavigate('/');
    }
    setMobileDetailOpen(true);
  };

  const handleSelectItem = (id: string) => {
    clearForbiddenNotice();
    setMobileDrawerOpen(false);
    onSelectItem?.(id);
    setMobileDetailOpen(true);
  };

  const handleSelectBot = (bot: BotDto) => {
    clearForbiddenNotice();
    setMobileDrawerOpen(false);
    onSelectBot?.(bot);
    setMobileDetailOpen(true);
  };

  const defaultMain = () => {
    if (activeNav === 'settings') {
      return <SettingsPage />;
    }

    if (activeNav === 'code' && isOwner) {
      return (
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="max-w-md text-center flex flex-col items-center gap-3">
            <BotAvatar color="slate" size={44} label="Code 工作台" />
            <h2 className="text-base font-bold">Code 远程工作台</h2>
            <p className="text-xs leading-relaxed" style={{ color: 'var(--muted)' }}>
              电脑在线后即可在此选择已授权本地项目目录与 7 大外部代码助手开展远程开发。
            </p>
          </div>
        </div>
      );
    }

    // 默认新成员冷启动友好空态（绝不伪造假聊天历史）
    return (
      <div className="flex-1 flex items-center justify-center p-6">
        <div className="max-w-sm text-center flex flex-col items-center gap-3">
          <BotAvatar color="teal" size={48} label="家庭生活助理" />
          <h2 className="text-base font-bold">欢迎来到 NBot，{user.displayName}</h2>
          <p className="text-xs leading-relaxed" style={{ color: 'var(--muted)' }}>
            当前暂无聊天记录。选择左侧对家人开放的助手或新建家庭群，即可开始文字或语音对话。
          </p>
        </div>
      </div>
    );
  };

  const renderSidebar = () => (
    <Sidebar
      user={user}
      theme={theme}
      activeNav={activeNav}
      activeItemId={activeItemId}
      items={sidebarItems}
      availableBots={availableBots}
      onToggleTheme={onToggleTheme}
      onSelectNav={handleSelectNav}
      onSelectItem={handleSelectItem}
      onSelectBot={onSelectBot ? handleSelectBot : undefined}
      onNewConversation={
        onNewConversation
          ? () => {
              setMobileDrawerOpen(false);
              onNewConversation();
            }
          : undefined
      }
      onNewGroup={
        onNewGroup
          ? () => {
              setMobileDrawerOpen(false);
              onNewGroup();
            }
          : undefined
      }
      codeSidebar={codeSidebar}
      onNewCodeSession={
        onNewCodeSession
          ? () => {
              setMobileDrawerOpen(false);
              onNewCodeSession();
            }
          : undefined
      }
      onCloseMobileNav={() => setMobileDrawerOpen(false)}
      onLogout={() => logout(null)}
      workerOnline={workerOnline}
      workerDispatchReady={workerDispatchReady}
      workerSurface={workerSurface}
      codeWorkerStatusSlot={codeWorkerStatusSlot}
      archivedCount={archivedCount}
      codeArchivedCount={codeArchivedCount}
      onOpenCodeArchived={
        onOpenCodeArchived
          ? () => {
              setMobileDrawerOpen(false);
              onOpenCodeArchived();
            }
          : undefined
      }
      onCopyConversationId={onCopyConversationId}
      onRequestRename={onRequestRename}
      onPinConversation={onPinConversation}
      onArchiveConversation={onArchiveConversation}
      onRequestDelete={onRequestDelete}
      onOpenArchived={onOpenArchived}
    />
  );

  return (
    <div
      className="h-screen w-full grid grid-cols-1 min-[900px]:grid-cols-[260px_minmax(0,1fr)] overflow-hidden"
      style={{ backgroundColor: 'var(--canvas-bg)', color: 'var(--text)' }}
    >
      {/* 左侧栏：手机 Code 用抽屉；聊天详情或无权限页在窄屏隐藏 */}
      {!(compact && isCodeMode) && (
        <div
          className={`${showDetailOnMobile ? 'hidden min-[900px]:block' : 'block'} h-full overflow-hidden`}
        >
          {renderSidebar()}
        </div>
      )}

      {compact && isCodeMode && (
        <MobileCodeDrawer
          open={mobileDrawerOpen}
          onClose={() => setMobileDrawerOpen(false)}
        >
          {renderSidebar()}
        </MobileCodeDrawer>
      )}

      {/* 主画布区：若普通家人越权访问主人路径，直接渲染无访问权限拦截页 */}
      <main
        className={`${showDetailOnMobile ? 'flex' : 'hidden min-[900px]:flex'} flex-col h-full min-w-0 overflow-hidden relative`}
        style={{ backgroundColor: 'var(--canvas-bg)' }}
      >
        {compact && (
        <div
          className="flex items-center gap-2 px-3 py-2 border-b"
          style={{ borderColor: 'var(--border)' }}
        >
          {isCodeMode && !forbidden ? (
            <>
              <button
                type="button"
                onClick={() => setMobileDrawerOpen(true)}
                aria-label="打开 Code 导航"
                className="w-8 h-8 rounded-full border flex items-center justify-center shrink-0 cursor-pointer"
                style={{ borderColor: 'var(--border)' }}
              >
                <Menu size={14} />
              </button>
              <div className="min-w-0 flex-1 flex items-center gap-1 text-[11px]">
                <span style={{ color: 'var(--muted)' }}>Code</span>
                <span style={{ color: 'var(--muted)' }}>/</span>
                <span
                  className="truncate max-w-[76px]"
                  style={{ color: 'var(--text-2)' }}
                >
                  {codeMobileHeader?.projectName ?? '工作区'}
                </span>
                <span style={{ color: 'var(--muted)' }}>/</span>
                <b className="truncate">
                  {codeMobileHeader?.title ?? '新会话'}
                </b>
              </div>
              {codeMobileHeader?.locked && (
                <span
                  role="img"
                  aria-label="工作区已锁定"
                  className="shrink-0"
                  style={{ color: 'var(--text-2)' }}
                >
                  <Lock size={12} />
                </span>
              )}
              <span
                role="status"
                aria-label="手机端电脑状态"
                className="shrink-0 inline-flex items-center gap-1 text-[10px] font-semibold"
                style={{
                  color: codeMobileHeader?.online
                    ? 'var(--green)'
                    : 'var(--muted)',
                }}
              >
                <span
                  className="w-1.5 h-1.5 rounded-full"
                  style={{
                    backgroundColor: codeMobileHeader?.online
                      ? 'var(--green)'
                      : 'var(--red)',
                  }}
                />
                {codeMobileHeader?.onlineLabel ??
                  (codeMobileHeader?.online ? '电脑在线' : '电脑离线')}
              </span>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={handleGoHome}
                aria-label="返回会话列表"
                className="w-8 h-8 rounded-full border flex items-center justify-center cursor-pointer"
                style={{ borderColor: 'var(--border)' }}
              >
                <ArrowLeft size={14} />
              </button>
              <span className="text-xs font-semibold">返回列表</span>
            </>
          )}
          {isOwner && codeAttentionCount > 0 && onOpenCodeAttention ? (
            <button
              type="button"
              onClick={onOpenCodeAttention}
              aria-label={`Code 待办 ${codeAttentionCount} 条`}
              className="relative shrink-0 w-7 h-7 rounded-full border flex items-center justify-center cursor-pointer"
              style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
            >
              <span style={{ fontSize: 12 }}>🔔</span>
              <span
                className="absolute -top-1 -right-1 min-w-[15px] h-[15px] px-0.5 rounded-full text-[9px] font-bold flex items-center justify-center"
                style={{ backgroundColor: 'var(--red)', color: '#fff' }}
              >
                {codeAttentionCount > 99 ? '99+' : codeAttentionCount}
              </span>
            </button>
          ) : null}
        </div>
        )}

        {!compact && isOwner && codeAttentionCount > 0 && onOpenCodeAttention ? (
          <button
            type="button"
            onClick={onOpenCodeAttention}
            aria-label={`Code 待办 ${codeAttentionCount} 条`}
            className="absolute top-2.5 right-3 z-30 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-[11px] font-bold cursor-pointer"
            style={{
              backgroundColor: 'var(--card-bg)',
              borderColor: 'var(--orange)',
              color: 'var(--orange)',
              boxShadow: 'var(--shadow-pill)',
            }}
          >
            <span>🔔</span>
            <span>Code 待办 {codeAttentionCount}</span>
          </button>
        ) : null}

        {forbidden ? (
          <ForbiddenPage onGoHome={handleGoHome} />
        ) : renderMain ? (
          renderMain(activeNav)
        ) : (
          defaultMain()
        )}
      </main>
    </div>
  );
}
