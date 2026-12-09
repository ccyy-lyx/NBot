/**
 * 双视角响应式主框架（apps/web）
 * 职责：组合极简淡灰左侧栏与纯白主画布；支持桌面两栏与手机 390px 列表↔详情切换；
 * 强制落地前端路由守卫（家人直访 /code 或 /settings/system 直接展示无访问权限页）。
 */
import { ArrowLeft } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { BotDto } from '@nbot/shared';
import { isPathForbiddenForUser, useAuth } from '../context/AuthContext';
import type { ThemeMode } from '../hooks/useTheme';
import { ForbiddenPage } from '../pages/ForbiddenPage';
import { SettingsPage } from '../pages/SettingsPage';
import { BotAvatar } from './BotAvatar';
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
  workerOnline?: boolean;
  /** 侧栏会话右键菜单与已归档入口（由 App 统一持有状态） */
  archivedCount?: number;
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
  workerOnline = false,
  archivedCount = 0,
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

  // 新建群聊或编程式切换选中会话时，手机窄屏自动进入聊天详情页
  useEffect(() => {
    if (activeItemId) {
      setMobileDetailOpen(true);
    }
  }, [activeItemId]);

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

  // 手机窄屏下若命中无权拦截或直访非首页深链接，必须展示主区而非藏在侧栏后
  const showDetailOnMobile =
    mobileDetailOpen || forbidden || activeNav !== 'chat';

  const handleGoHome = () => {
    clearForbiddenNotice();
    setMobileDetailOpen(false);
    onNavigate('/');
  };

  const handleSelectNav = (nav: 'chat' | 'code' | 'settings') => {
    clearForbiddenNotice();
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
    onSelectItem?.(id);
    setMobileDetailOpen(true);
  };

  const handleSelectBot = (bot: BotDto) => {
    clearForbiddenNotice();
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
              主力电脑连接后即可在此选择已授权本地项目目录与 7 大外部代码助手开展远程开发。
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

  return (
    <div
      className="h-screen w-full grid grid-cols-1 md:grid-cols-[260px_minmax(0,1fr)] overflow-hidden"
      style={{ backgroundColor: 'var(--canvas-bg)', color: 'var(--text)' }}
    >
      {/* 左侧栏：移动端在详情、深链接或无权拦截打开时隐藏 */}
      <div className={`${showDetailOnMobile ? 'hidden md:block' : 'block'} h-full overflow-hidden`}>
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
          onNewConversation={onNewConversation}
          onNewGroup={onNewGroup}
          codeSidebar={codeSidebar}
          onNewCodeSession={onNewCodeSession}
          onLogout={() => logout(null)}
          workerOnline={workerOnline}
          archivedCount={archivedCount}
          onCopyConversationId={onCopyConversationId}
          onRequestRename={onRequestRename}
          onPinConversation={onPinConversation}
          onArchiveConversation={onArchiveConversation}
          onRequestDelete={onRequestDelete}
          onOpenArchived={onOpenArchived}
        />
      </div>

      {/* 主画布区：若普通家人越权访问主人路径，直接渲染无访问权限拦截页 */}
      <main
        className={`${showDetailOnMobile ? 'flex' : 'hidden md:flex'} flex-col h-full min-w-0 overflow-hidden`}
        style={{ backgroundColor: 'var(--canvas-bg)' }}
      >
        <div
          className="md:hidden flex items-center gap-2 px-4 py-2.5 border-b"
          style={{ borderColor: 'var(--border)' }}
        >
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
        </div>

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
