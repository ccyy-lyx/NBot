/**
 * 极简灵偶风左侧会话栏（apps/web）
 * 职责：严格按主人 / 家人角色隔离入口（家人端彻底不渲染 Code 与系统技术配置入口），支持手机窄屏与深浅色切换。
 * 底部胶囊切换「全部 / 单聊 / 群聊 / Bot」，左下角头像弹出「个人信息 / 设置 / 退出登录」小菜单。
 */
import {
  Archive,
  ChevronLeft,
  LogOut,
  Moon,
  MoreHorizontal,
  Pin,
  Plus,
  Settings,
  Sun,
  UserRound,
  Users,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type { BotDto, UserSummary } from '@nbot/shared';
import {
  workerNewSessionOfflineHint,
  workerOfflinePillLabel,
  workerOnlinePillLabel,
  workerPermitPendingHint,
  type WorkerSurfaceMode,
} from '../lib/codeWorkerCopy';
import logoUrl from '../assets/nbot-logo.png';
import type { ThemeMode } from '../hooks/useTheme';
import { BotAvatar } from './BotAvatar';
import { ConversationContextMenu } from './ConversationContextMenu';
import { GroupAvatar, type GroupAvatarItem } from './GroupAvatar';
import { ModeSwitcher } from './ModeSwitcher';

export interface SidebarItem {
  id: string;
  title: string;
  subtitle: string;
  badge?: string;
  attention?: boolean;
  groupBots?: GroupAvatarItem[];
  /** 会话类型；旧调用方未传时按是否带群助手头像回退判断 */
  kind?: 'dm' | 'group';
  /** 该条目属于哪个模式；Chat 只显示 chat，Code 只显示 code */
  mode?: 'chat' | 'code';
  /** 当前用户自己的置顶时间；为空表示未置顶（每人独立） */
  pinnedAt?: string | null;
  group: 'code_pending' | 'active' | 'chat';
}

export interface SidebarProps {
  user: UserSummary;
  theme: ThemeMode;
  activeNav: 'chat' | 'code' | 'settings';
  activeItemId: string | null;
  items: SidebarItem[];
  /** 可随时发起单聊的可见助手列表（支持 390px 手机端与桌面端随时点开任意助手） */
  availableBots?: BotDto[];
  /** 侧栏底部「已归档」入口；未传时不渲染 */
  archivedCount?: number;
  /** Code 模式专用已归档数量与打开回调（O2：固定在账号栏上方） */
  codeArchivedCount?: number;
  onOpenCodeArchived?: () => void;
  onToggleTheme: () => void;
  onSelectNav: (nav: 'chat' | 'code' | 'settings') => void;
  onSelectItem: (id: string) => void;
  onSelectBot?: (bot: BotDto) => void;
  onNewConversation?: () => void;
  onNewGroup?: () => void;
  /** Code 模式：由 App 组合的工作区 + 会话列表 */
  codeSidebar?: ReactNode;
  /** Code 模式：新建 Code 会话（草稿页） */
  onNewCodeSession?: () => void;
  /** 手机抽屉：点击会话/新建等导航动作后收起 */
  onCloseMobileNav?: () => void;
  onLogout: () => void;
  workerOnline?: boolean;
  /** V5-WIN-02 r9：同快照写入许可（online && canDispatch===true）；仅在线未确认时新建会话置灰并提示等待。 */
  workerDispatchReady?: boolean;
  /** V5-WIN-02：桌面本地模式用「本机」口径，远程模式用「电脑」口径。 */
  workerSurface?: WorkerSurfaceMode;
  /** V5-WIN-02：Code 模式左下角头像旁的可点击电脑状态浮层（由 App 注入 WorkerStatusPopover）。 */
  codeWorkerStatusSlot?: ReactNode;
  /** 会话右键菜单动作；未传的动作会自动隐藏对应菜单项 */
  onCopyConversationId?: (id: string) => void;
  onRequestRename?: (id: string) => void;
  onPinConversation?: (id: string, pinned: boolean) => void;
  onArchiveConversation?: (id: string) => void;
  onRequestDelete?: (id: string) => void;
  onOpenArchived?: () => void;
}

type ConversationFilter = 'all' | 'dm' | 'group' | 'bot';

/** 只保留当前模式可见的条目；旧条目没有 mode 时保持兼容 */
export function filterSidebarItemsByMode(
  items: SidebarItem[],
  activeNav: 'chat' | 'code' | 'settings'
): SidebarItem[] {
  const mode: 'chat' | 'code' = activeNav === 'code' ? 'code' : 'chat';
  return items.filter((item) => !item.mode || item.mode === mode);
}

const FILTER_STORAGE_KEY = 'nbot.sidebar.conversationFilter';

const FILTER_TABS: Array<{ id: ConversationFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'dm', label: '单聊' },
  { id: 'group', label: '群聊' },
  { id: 'bot', label: 'Bot' },
];

/** 读取上次选中的分类；损坏或被手工改过的值一律回落到「全部」 */
function readStoredFilter(): ConversationFilter {
  try {
    const raw = window.localStorage.getItem(FILTER_STORAGE_KEY);
    return FILTER_TABS.some((tab) => tab.id === raw)
      ? (raw as ConversationFilter)
      : 'all';
  } catch {
    return 'all';
  }
}

function itemKind(item: SidebarItem): 'dm' | 'group' {
  if (item.kind) return item.kind;
  return item.groupBots && item.groupBots.length > 0 ? 'group' : 'dm';
}

export function Sidebar({
  user,
  theme,
  activeNav,
  activeItemId,
  items,
  availableBots = [],
  archivedCount = 0,
  codeArchivedCount = 0,
  onOpenCodeArchived,
  onToggleTheme,
  onSelectNav,
  onSelectItem,
  onSelectBot,
  onNewConversation,
  onNewGroup,
  codeSidebar,
  onNewCodeSession,
  onCloseMobileNav,
  onLogout,
  workerOnline = false,
  workerDispatchReady,
  workerSurface = 'remote',
  codeWorkerStatusSlot,
  onCopyConversationId,
  onRequestRename,
  onPinConversation,
  onArchiveConversation,
  onRequestDelete,
  onOpenArchived,
}: SidebarProps) {
  const isOwner = user.role === 'owner';
  const isCodeMode = isOwner && activeNav === 'code';
  const codePermitPending =
    workerOnline && typeof workerDispatchReady === 'boolean' && !workerDispatchReady;
  const codeWriteBlocked = !workerOnline || codePermitPending;
  const newSessionBlockedHint = !workerOnline
    ? workerNewSessionOfflineHint(workerSurface)
    : codePermitPending
      ? workerPermitPendingHint(workerSurface)
      : undefined;
  const [filter, setFilter] = useState<ConversationFilter>(readStoredFilter);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuView, setMenuView] = useState<'menu' | 'profile'>('menu');
  const [contextMenu, setContextMenu] = useState<{
    item: SidebarItem;
    x: number;
    y: number;
  } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const contextTriggerRef = useRef<HTMLElement | null>(null);
  const pressTimerRef = useRef<number | null>(null);
  const pressStartRef = useRef<{ x: number; y: number } | null>(null);
  const pressItemRef = useRef<SidebarItem | null>(null);
  const suppressSelectUntilRef = useRef(0);

  const cancelLongPress = useCallback(() => {
    if (pressTimerRef.current !== null) {
      window.clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
    pressStartRef.current = null;
    pressItemRef.current = null;
  }, []);

  useEffect(() => cancelLongPress, [cancelLongPress]);

  // 右键 / 长按 / 行尾 ⋯ 共用同一个菜单；关闭时把焦点还给触发元素
  const openContextMenu = useCallback(
    (
      item: SidebarItem,
      x: number,
      y: number,
      trigger?: HTMLElement | null
    ) => {
      contextTriggerRef.current = trigger ?? null;
      setContextMenu({ item, x, y });
    },
    []
  );

  const closeContextMenu = useCallback(() => {
    const trigger = contextTriggerRef.current;
    contextTriggerRef.current = null;
    setContextMenu(null);
    if (trigger) {
      window.requestAnimationFrame(() => trigger.focus());
    }
  }, []);

  const startLongPress = (
    event: ReactPointerEvent<HTMLDivElement>,
    item: SidebarItem
  ) => {
    if (event.pointerType !== 'touch') return;
    cancelLongPress();
    const { clientX, clientY } = event;
    pressStartRef.current = { x: clientX, y: clientY };
    pressItemRef.current = item;
    pressTimerRef.current = window.setTimeout(() => {
      pressTimerRef.current = null;
      // 长按已打开菜单，松手后的 click 不应再切换会话
      suppressSelectUntilRef.current = Date.now() + 900;
      openContextMenu(item, clientX, clientY);
      navigator.vibrate?.(10);
    }, 520);
  };

  const moveLongPress = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pressTimerRef.current === null || !pressStartRef.current) return;
    const deltaX = event.clientX - pressStartRef.current.x;
    const deltaY = event.clientY - pressStartRef.current.y;
    if (Math.hypot(deltaX, deltaY) > 8) {
      cancelLongPress();
    }
  };

  const handleSelectItem = (id: string) => {
    if (Date.now() < suppressSelectUntilRef.current) return;
    onSelectItem(id);
  };

  const visibleItems = filterSidebarItemsByMode(items, activeNav);
  const chatItems = visibleItems.filter((item) => item.group === 'chat');
  const pinnedChatItems = chatItems
    .filter((item) => Boolean(item.pinnedAt))
    .sort(
      (a, b) =>
        (Date.parse(b.pinnedAt ?? '') || 0) -
        (Date.parse(a.pinnedAt ?? '') || 0)
    );
  const unpinnedChatItems = chatItems.filter((item) => !item.pinnedAt);
  const groupItems = unpinnedChatItems.filter(
    (item) => itemKind(item) === 'group'
  );
  const dmItems = unpinnedChatItems.filter((item) => itemKind(item) === 'dm');
  const visiblePinnedItems =
    filter === 'bot'
      ? []
      : pinnedChatItems.filter(
          (item) => filter === 'all' || itemKind(item) === filter
        );
  const pendingItems = isOwner
    ? visibleItems.filter((item) => item.group === 'code_pending')
    : [];
  const activeItems = isOwner
    ? visibleItems.filter((item) => item.group === 'active')
    : [];

  useEffect(() => {
    try {
      window.localStorage.setItem(FILTER_STORAGE_KEY, filter);
    } catch {
      // 隐私模式下写入可能失败，筛选仍在本页生效
    }
  }, [filter]);

  useEffect(() => {
    if (!menuOpen) return;
    const handleMouseDown = (event: MouseEvent) => {
      const root = menuRef.current;
      if (root && !root.contains(event.target as Node)) {
        setMenuOpen(false);
        setMenuView('menu');
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
        setMenuView('menu');
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  const closeMenu = () => {
    setMenuOpen(false);
    setMenuView('menu');
  };

  const handleSelectNav = (nav: 'chat' | 'code' | 'settings') => {
    closeMenu();
    onSelectNav(nav);
  };

  const handleLogout = () => {
    closeMenu();
    onLogout();
  };

  const avatarBackground = isOwner ? '#E4E4E7' : '#8B5CF6';
  const avatarColor = isOwner ? '#27272A' : '#FFFFFF';
  const initial = user.displayName.slice(0, 1);

  const renderChatRow = (item: SidebarItem) => (
    <div
      key={item.id}
      className="nbot-conv-row relative"
      onContextMenu={(event) => {
        event.preventDefault();
        openContextMenu(item, event.clientX, event.clientY);
      }}
      onPointerDown={(event) => startLongPress(event, item)}
      onPointerMove={moveLongPress}
      onPointerUp={cancelLongPress}
      onPointerCancel={cancelLongPress}
      onPointerLeave={cancelLongPress}
    >
      <button
        type="button"
        onClick={() => handleSelectItem(item.id)}
        onKeyDown={(event) => {
          if (
            event.key === 'ContextMenu' ||
            (event.shiftKey && event.key === 'F10')
          ) {
            event.preventDefault();
            const rect = event.currentTarget.getBoundingClientRect();
            openContextMenu(
              item,
              rect.left + 24,
              rect.top + 8,
              event.currentTarget
            );
          }
        }}
        className="w-full text-left pl-2.5 pr-8 py-2 rounded-xl cursor-pointer flex items-center gap-2"
        style={{
          backgroundColor:
            activeItemId === item.id ? 'var(--active-row)' : 'transparent',
        }}
      >
        {item.groupBots && item.groupBots.length > 0 && (
          <GroupAvatar bots={item.groupBots} size={20} />
        )}
        <div className="min-w-0 flex-1">
          <div className="text-xs font-semibold flex items-center gap-1 min-w-0">
            <span className="truncate">{item.title}</span>
            {item.pinnedAt && (
              <Pin
                size={10}
                className="shrink-0"
                style={{ color: 'var(--text-2)', opacity: 0.65 }}
                aria-label="已置顶"
              />
            )}
          </div>
          <div
            className="text-[11px] truncate"
            style={{ color: 'var(--muted)' }}
          >
            {item.subtitle}
          </div>
        </div>
      </button>

      <button
        type="button"
        aria-label={`${item.title} 更多操作`}
        aria-haspopup="menu"
        aria-expanded={contextMenu?.item.id === item.id}
        title="更多操作"
        onClick={(event) => {
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          openContextMenu(
            item,
            rect.right - 4,
            rect.bottom + 4,
            event.currentTarget
          );
        }}
        className="nbot-row-more absolute right-1 top-1/2 -translate-y-1/2 w-6 h-6 rounded-lg flex items-center justify-center cursor-pointer"
        style={{ color: 'var(--muted)' }}
      >
        <MoreHorizontal size={14} />
      </button>
    </div>
  );

  const renderBotRow = (bot: BotDto) => (
    <button
      key={`bot-${bot.id}`}
      type="button"
      onClick={() => onSelectBot?.(bot)}
      className="w-full flex items-center gap-2 text-left px-2.5 py-2 rounded-xl cursor-pointer hover:opacity-90"
    >
      <BotAvatar
        avatarId={bot.avatarId}
        color={bot.avatarColor}
        size={26}
        label={bot.name}
      />
      <div className="min-w-0 flex-1">
        <div className="text-xs font-semibold truncate">{bot.name}</div>
        <div
          className="text-[11px] truncate"
          style={{ color: 'var(--muted)' }}
        >
          {bot.roleDesc || '点击开始新会话'}
        </div>
      </div>
    </button>
  );

  const sectionLabel = (label: string) => (
    <div
      className="text-[11px] font-semibold px-2 pt-1 pb-0.5"
      style={{ color: 'var(--muted)' }}
    >
      {label}
    </div>
  );

  const emptyHint =
    filter === 'group'
      ? '还没有群聊，点右上角的按钮新建一个。'
      : filter === 'dm'
        ? '还没有单聊，切到「Bot」点一个助手开始。'
        : filter === 'bot'
          ? '还没有可用的助手，先在设置里添加。'
          : '暂无历史对话，随时可以开始你的第一条消息。';

  const showEmpty =
    filter === 'all'
      ? chatItems.length === 0 && availableBots.length === 0
      : filter === 'group'
        ? groupItems.length === 0 && visiblePinnedItems.length === 0
        : filter === 'dm'
          ? dmItems.length === 0 && visiblePinnedItems.length === 0
          : availableBots.length === 0 || !onSelectBot;

  return (
    <aside
      className="h-full flex flex-col p-3 gap-3 border-r select-none"
      style={{
        backgroundColor: 'var(--sidebar-bg)',
        borderColor: 'var(--border)',
      }}
    >
      {/* 顶部品牌与快捷圆钮 */}
      <div className="flex items-center justify-between px-1">
        <div className="flex items-center gap-2 font-extrabold text-sm">
          <img
            src={logoUrl}
            alt="NBot Logo"
            className="w-7 h-7 rounded-lg shadow-xs"
          />
          <span>NBot</span>
        </div>

        <div className="flex items-center gap-1.5">
          {!isCodeMode && onNewGroup && (
            <button
              type="button"
              onClick={onNewGroup}
              aria-label="新建群聊"
              title="新建群聊"
              className="relative w-8 h-8 rounded-full border flex items-center justify-center cursor-pointer"
              style={{
                backgroundColor: 'var(--card-bg)',
                borderColor: 'var(--border)',
                color: 'var(--text)',
              }}
            >
              <Users size={14} />
              <span
                aria-hidden="true"
                className="absolute -right-0.5 -bottom-0.5 w-3.5 h-3.5 rounded-full flex items-center justify-center"
                style={{
                  backgroundColor: 'var(--ink-btn)',
                  color: 'var(--ink-btn-text)',
                }}
              >
                <Plus size={9} strokeWidth={3} />
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label="切换深浅色主题"
            title="切换深浅色"
            className="w-8 h-8 rounded-full border flex items-center justify-center cursor-pointer"
            style={{
              backgroundColor: 'var(--card-bg)',
              borderColor: 'var(--border)',
              color: 'var(--text)',
            }}
          >
            {theme === 'light' ? <Moon size={14} /> : <Sun size={14} />}
          </button>
        </div>
      </div>

      {/* 主人专属「聊天 / 编程」模式切换；家人端不渲染 Code 入口 */}
      {isOwner && (
        <ModeSwitcher
          mode={activeNav === 'code' ? 'code' : 'chat'}
          onSelectMode={(mode) => onSelectNav(mode)}
        />
      )}

      {/* 新会话主入口：聊天模式选助手/裸模型；Code 模式进入新会话草稿页 */}
      {isCodeMode
        ? onNewCodeSession && (
            <>
              <button
                type="button"
                onClick={onNewCodeSession}
                disabled={codeWriteBlocked}
                aria-label="新建会话"
                title={
                  codeWriteBlocked
                    ? newSessionBlockedHint
                    : undefined
                }
                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-2xl text-xs font-bold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                style={{
                  backgroundColor: 'var(--ink-btn)',
                  color: 'var(--ink-btn-text)',
                }}
              >
                <Plus size={14} strokeWidth={2.5} />
                <span>新建会话</span>
              </button>
              {codeWriteBlocked && (
                <p
                  role="status"
                  className="px-1 pt-1 text-[10.5px] leading-relaxed"
                  style={{ color: 'var(--muted)' }}
                >
                  {newSessionBlockedHint}
                </p>
              )}
            </>
          )
        : onNewConversation && (
            <button
              type="button"
              onClick={onNewConversation}
              aria-label="新建会话"
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-2xl text-xs font-bold cursor-pointer"
              style={{
                backgroundColor: 'var(--ink-btn)',
                color: 'var(--ink-btn-text)',
              }}
            >
              <Plus size={14} strokeWidth={2.5} />
              <span>新会话</span>
            </button>
          )}

      {/* 会话列表：Code 模式为工作区 + 会话；聊天模式按底部胶囊分类过滤 */}
      <div className="flex-1 overflow-y-auto flex flex-col gap-3 pr-0.5">
        {isCodeMode ? (
          <div
            onClickCapture={(event) => {
              const target = event.target as HTMLElement;
              if (target.closest('[data-nav-action]')) {
                onCloseMobileNav?.();
              }
            }}
          >
            {codeSidebar ?? (
              <div
                className="px-3 py-4 rounded-2xl text-xs leading-relaxed"
                style={{
                  backgroundColor: 'var(--card-bg)',
                  color: 'var(--muted)',
                }}
              >
                还没有工作区。添加一个本地项目目录后即可新建 Code 会话。
              </div>
            )}
          </div>
        ) : (
          <>
        {isOwner && pendingItems.length > 0 && (
          <div>
            <div
              className="text-[11px] font-semibold px-2 mb-1 flex justify-between"
              style={{ color: 'var(--muted)' }}
            >
              <span>待处理 · Code 审批</span>
            </div>
            <div className="flex flex-col gap-0.5">
              {pendingItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectItem(item.id)}
                  className="w-full text-left px-2.5 py-2 rounded-xl cursor-pointer"
                  style={{
                    backgroundColor:
                      activeItemId === item.id
                        ? 'var(--active-row)'
                        : 'transparent',
                  }}
                >
                  <div className="text-xs font-semibold truncate">
                    {item.title}
                  </div>
                  <div
                    className="text-[11px] truncate"
                    style={{ color: 'var(--orange)' }}
                  >
                    {item.subtitle}
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

        {isOwner && activeItems.length > 0 && (
          <div>
            <div
              className="text-[11px] font-semibold px-2 mb-1"
              style={{ color: 'var(--muted)' }}
            >
              进行中 · 协作与多会话
            </div>
            <div className="flex flex-col gap-0.5">
              {activeItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectItem(item.id)}
                  className="w-full text-left px-2.5 py-2 rounded-xl cursor-pointer"
                  style={{
                    backgroundColor:
                      activeItemId === item.id
                        ? 'var(--active-row)'
                        : 'transparent',
                  }}
                >
                  <div className="text-xs font-semibold truncate">
                    {item.title}
                  </div>
                  <div
                    className="text-[11px] truncate"
                    style={{ color: 'var(--muted)' }}
                  >
                    {item.subtitle}
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="flex flex-col gap-0.5">
          {visiblePinnedItems.length > 0 && (
            <div className="flex flex-col gap-0.5">
              <div
                className="text-[11px] font-semibold px-2 pt-1 pb-0.5 flex items-center gap-1"
                style={{ color: 'var(--muted)' }}
              >
                <Pin size={10} />
                <span>置顶</span>
              </div>
              {visiblePinnedItems.map(renderChatRow)}
            </div>
          )}

          {filter === 'all' ? (
            <>
              {groupItems.length > 0 && sectionLabel('群聊')}
              {groupItems.map(renderChatRow)}
              {dmItems.length > 0 && sectionLabel('单聊')}
              {dmItems.map(renderChatRow)}
              {onSelectBot && availableBots.length > 0 && sectionLabel('助手')}
              {onSelectBot && availableBots.length > 0
                ? availableBots.map(renderBotRow)
                : null}
            </>
          ) : filter === 'group' ? (
            groupItems.map(renderChatRow)
          ) : filter === 'dm' ? (
            dmItems.map(renderChatRow)
          ) : onSelectBot ? (
            availableBots.map(renderBotRow)
          ) : null}

          {showEmpty && (
            <div
              className="px-3 py-4 rounded-2xl text-xs leading-relaxed mt-1"
              style={{
                backgroundColor: 'var(--card-bg)',
                color: 'var(--muted)',
              }}
            >
              {emptyHint}
            </div>
          )}
        </div>
          </>
        )}
      </div>

      {/* O2：Code 与 Chat 的「已归档」都固定在滚动区外、账号栏上方；Code 保留 0 徽标现状 */}
      {isCodeMode && onOpenCodeArchived && (
        <button
          type="button"
          onClick={onOpenCodeArchived}
          data-nav-action="open-code-archived"
          className="w-full shrink-0 flex items-center gap-2 px-2.5 py-2 rounded-xl border border-dashed text-[11px] font-semibold cursor-pointer"
          style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
        >
          <Archive size={13} />
          <span>已归档</span>
          <span
            className="ml-auto rounded-full px-1.5 py-0.5 text-[9.5px] font-bold"
            style={{
              backgroundColor: 'var(--subtle-bg)',
              color: 'var(--text-2)',
            }}
          >
            {codeArchivedCount}
          </span>
        </button>
      )}

      {!isCodeMode && onOpenArchived && (
        <button
          type="button"
          onClick={onOpenArchived}
          className="w-full shrink-0 flex items-center gap-2 px-2.5 py-2 rounded-xl border border-dashed text-[11px] font-semibold cursor-pointer"
          style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
        >
          <Archive size={13} />
          <span>已归档</span>
          {archivedCount > 0 && (
            <span
              className="ml-auto rounded-full px-1.5 py-0.5 text-[9.5px] font-bold"
              style={{
                backgroundColor: 'var(--subtle-bg)',
                color: 'var(--text-2)',
              }}
            >
              {archivedCount}
            </span>
          )}
        </button>
      )}

      {/* 底部：头像菜单 + 会话分类胶囊 */}
      <div
        className="pt-2.5 border-t flex items-center gap-2"
        style={{ borderColor: 'var(--border-soft)' }}
      >
        <div ref={menuRef} className="relative shrink-0">
          <button
            type="button"
            onClick={() => {
              setMenuOpen((open) => !open);
              setMenuView('menu');
            }}
            aria-label="打开个人菜单"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title={user.displayName}
            className="w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold cursor-pointer"
            style={{
              backgroundColor: avatarBackground,
              color: avatarColor,
              border: menuOpen
                ? '2px solid var(--ink-btn)'
                : '1px solid var(--border)',
            }}
          >
            {initial}
          </button>

          {menuOpen && (
            <div
              role="menu"
              aria-label="个人菜单"
              className="absolute left-0 bottom-full mb-2 w-44 rounded-2xl border p-1 z-30"
              style={{
                backgroundColor: 'var(--card-bg)',
                borderColor: 'var(--border)',
                boxShadow: '0 12px 36px rgba(0, 0, 0, 0.12)',
              }}
            >
              {menuView === 'menu' ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => setMenuView('profile')}
                    className="w-full text-left px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer hover:opacity-80"
                    style={{ color: 'var(--text)' }}
                  >
                    <UserRound size={13} />
                    <span>个人信息</span>
                  </button>
                  <div
                    className="h-px mx-2 my-1"
                    style={{ backgroundColor: 'var(--border)' }}
                  />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => handleSelectNav('settings')}
                    className="w-full text-left px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer hover:opacity-80"
                    style={{ color: 'var(--text)' }}
                  >
                    <Settings size={13} />
                    <span>设置</span>
                  </button>
                  <div
                    className="h-px mx-2 my-1"
                    style={{ backgroundColor: 'var(--border)' }}
                  />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={handleLogout}
                    className="w-full text-left px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer hover:opacity-80"
                    style={{ color: 'var(--red)' }}
                  >
                    <LogOut size={13} />
                    <span>退出登录</span>
                  </button>
                </>
              ) : (
                <div className="px-1 py-1">
                  <button
                    type="button"
                    onClick={() => setMenuView('menu')}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold px-1.5 py-1 rounded-lg cursor-pointer"
                    style={{ color: 'var(--muted)' }}
                  >
                    <ChevronLeft size={12} />
                    <span>个人信息</span>
                  </button>
                  <div className="flex items-center gap-2 px-1.5 pt-2 pb-1">
                    <div
                      className="w-9 h-9 rounded-full flex items-center justify-center text-sm font-bold shrink-0"
                      style={{
                        backgroundColor: avatarBackground,
                        color: avatarColor,
                      }}
                    >
                      {initial}
                    </div>
                    <div className="min-w-0">
                      <div className="text-xs font-bold truncate">
                        {user.displayName}
                      </div>
                      <div
                        className="text-[11px] truncate"
                        style={{ color: 'var(--muted)' }}
                      >
                        @{user.username}
                      </div>
                    </div>
                  </div>
                  <div
                    className="px-1.5 pt-1 text-[11px]"
                    style={{ color: 'var(--muted)' }}
                  >
                    身份 · {isOwner ? '主人' : '家庭成员'}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {isCodeMode ? (
          codeWorkerStatusSlot ? (
            <div className="flex-1 min-w-0 flex items-center">
              {codeWorkerStatusSlot}
            </div>
          ) : (
            <div
              role="status"
              aria-label="Code 电脑状态"
              className="flex-1 min-w-0 flex items-center gap-1.5 px-2.5 py-1.5 rounded-full border text-[11px] font-semibold"
              style={{
                backgroundColor: 'var(--card-bg)',
                borderColor: 'var(--border)',
                color: workerOnline ? 'var(--green)' : 'var(--muted)',
              }}
            >
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{
                  backgroundColor: workerOnline
                    ? 'var(--green)'
                    : 'var(--red)',
                }}
              />
              <span className="truncate">
                {workerOnline
                  ? workerOnlinePillLabel(workerSurface)
                  : workerOfflinePillLabel(workerSurface)}
              </span>
            </div>
          )
        ) : (
          <div
            role="tablist"
            aria-label="会话分类"
            className="flex-1 min-w-0 flex items-center p-0.5 rounded-full border"
            style={{
              backgroundColor: 'var(--card-bg)',
              borderColor: 'var(--border)',
            }}
          >
            {FILTER_TABS.map((tab) => {
              const selected = filter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setFilter(tab.id)}
                  className="flex-1 min-w-0 py-1.5 px-1 rounded-full text-[11px] font-bold cursor-pointer truncate"
                  style={{
                    backgroundColor: selected
                      ? 'var(--ink-btn)'
                      : 'transparent',
                    color: selected ? 'var(--ink-btn-text)' : 'var(--text-2)',
                  }}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <ConversationContextMenu
        open={Boolean(contextMenu)}
        x={contextMenu?.x ?? 0}
        y={contextMenu?.y ?? 0}
        title={contextMenu?.item.title ?? ''}
        kind={contextMenu ? itemKind(contextMenu.item) : 'dm'}
        pinned={Boolean(contextMenu?.item.pinnedAt)}
        onClose={closeContextMenu}
        onCopy={
          contextMenu && onCopyConversationId
            ? () => onCopyConversationId(contextMenu.item.id)
            : undefined
        }
        onRename={
          contextMenu &&
          onRequestRename &&
          (itemKind(contextMenu.item) === 'dm' || isOwner)
            ? () => onRequestRename(contextMenu.item.id)
            : undefined
        }
        onTogglePin={
          contextMenu && onPinConversation
            ? () =>
                onPinConversation(
                  contextMenu.item.id,
                  !contextMenu.item.pinnedAt
                )
            : undefined
        }
        onArchive={
          contextMenu &&
          onArchiveConversation &&
          (itemKind(contextMenu.item) === 'dm' || isOwner)
            ? () => onArchiveConversation(contextMenu.item.id)
            : undefined
        }
        onDelete={
          contextMenu &&
          onRequestDelete &&
          (itemKind(contextMenu.item) === 'dm' || isOwner)
            ? () => onRequestDelete(contextMenu.item.id)
            : undefined
        }
      />
    </aside>
  );
}
