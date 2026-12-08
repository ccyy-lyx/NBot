/**
 * 极简灵偶风左侧会话栏（apps/web）
 * 职责：严格按主人 / 家人角色隔离入口（家人端彻底不渲染 Code 与系统技术配置入口），支持手机窄屏与深浅色切换。
 * 底部胶囊切换「全部 / 单聊 / 群聊 / Bot」，左下角头像弹出「个人信息 / 设置 / 退出登录」小菜单。
 */
import {
  ChevronLeft,
  LogOut,
  Moon,
  Plus,
  Settings,
  Sun,
  Terminal,
  UserRound,
  Users,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { BotDto, UserSummary } from '@nbot/shared';
import logoUrl from '../assets/nbot-logo.png';
import type { ThemeMode } from '../hooks/useTheme';
import { BotAvatar } from './BotAvatar';
import { GroupAvatar, type GroupAvatarItem } from './GroupAvatar';

export interface SidebarItem {
  id: string;
  title: string;
  subtitle: string;
  badge?: string;
  attention?: boolean;
  groupBots?: GroupAvatarItem[];
  /** 会话类型；旧调用方未传时按是否带群助手头像回退判断 */
  kind?: 'dm' | 'group';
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
  onToggleTheme: () => void;
  onSelectNav: (nav: 'chat' | 'code' | 'settings') => void;
  onSelectItem: (id: string) => void;
  onSelectBot?: (bot: BotDto) => void;
  onNewConversation?: () => void;
  onNewGroup?: () => void;
  onLogout: () => void;
  workerOnline?: boolean;
}

type ConversationFilter = 'all' | 'dm' | 'group' | 'bot';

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
  onToggleTheme,
  onSelectNav,
  onSelectItem,
  onSelectBot,
  onNewConversation,
  onNewGroup,
  onLogout,
  workerOnline = false,
}: SidebarProps) {
  const isOwner = user.role === 'owner';
  const [filter, setFilter] = useState<ConversationFilter>(readStoredFilter);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuView, setMenuView] = useState<'menu' | 'profile'>('menu');
  const menuRef = useRef<HTMLDivElement>(null);

  const chatItems = items.filter((item) => item.group === 'chat');
  const groupItems = chatItems.filter((item) => itemKind(item) === 'group');
  const dmItems = chatItems.filter((item) => itemKind(item) === 'dm');
  const pendingItems = isOwner
    ? items.filter((item) => item.group === 'code_pending')
    : [];
  const activeItems = isOwner
    ? items.filter((item) => item.group === 'active')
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
    <button
      key={item.id}
      type="button"
      onClick={() => onSelectItem(item.id)}
      className="w-full text-left px-2.5 py-2 rounded-xl cursor-pointer flex items-center gap-2"
      style={{
        backgroundColor:
          activeItemId === item.id ? 'var(--active-row)' : 'transparent',
      }}
    >
      {item.groupBots && item.groupBots.length > 0 && (
        <GroupAvatar bots={item.groupBots} size={20} />
      )}
      <div className="min-w-0 flex-1">
        <div className="text-xs font-semibold truncate">{item.title}</div>
        <div
          className="text-[11px] truncate"
          style={{ color: 'var(--muted)' }}
        >
          {item.subtitle}
        </div>
      </div>
    </button>
  );

  const renderBotRow = (bot: BotDto) => (
    <button
      key={`bot-${bot.id}`}
      type="button"
      onClick={() => onSelectBot?.(bot)}
      className="w-full flex items-center gap-2 text-left px-2.5 py-2 rounded-xl cursor-pointer hover:opacity-90"
    >
      <BotAvatar color={bot.avatarColor} size={26} label={bot.name} />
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
        ? groupItems.length === 0
        : filter === 'dm'
          ? dmItems.length === 0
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
          {onNewGroup && (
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

      {/* 新会话主入口：点开选择「助手」或「裸模型」 */}
      {onNewConversation && (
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

      {/* 主人专属 Code 工作台快捷入口（家人端严禁挂载到 DOM） */}
      {isOwner && (
        <button
          type="button"
          onClick={() => onSelectNav('code')}
          className="w-full flex items-center justify-between px-3 py-2 rounded-2xl text-xs font-semibold border cursor-pointer"
          style={{
            backgroundColor:
              activeNav === 'code' ? 'var(--ink-btn)' : 'var(--card-bg)',
            color:
              activeNav === 'code' ? 'var(--ink-btn-text)' : 'var(--text)',
            borderColor: 'var(--border)',
          }}
        >
          <span className="inline-flex items-center gap-2">
            <Terminal size={14} />
            <span>Code 远程工作台</span>
          </span>
          <span
            className="inline-flex items-center gap-1 text-[11px]"
            style={{
              color:
                activeNav === 'code'
                  ? 'var(--ink-btn-text)'
                  : workerOnline
                    ? 'var(--green)'
                    : 'var(--muted)',
            }}
          >
            <span
              className="w-1.5 h-1.5 rounded-full"
              style={{
                backgroundColor: workerOnline ? 'var(--green)' : 'var(--red)',
              }}
            />
            {workerOnline ? '主机在线' : '主机离线'}
          </span>
        </button>
      )}

      {/* 会话列表：Code 待办常驻，聊天按底部胶囊分类过滤 */}
      <div className="flex-1 overflow-y-auto flex flex-col gap-3 pr-0.5">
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
      </div>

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
                  backgroundColor: selected ? 'var(--ink-btn)' : 'transparent',
                  color: selected ? 'var(--ink-btn-text)' : 'var(--text-2)',
                }}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>
    </aside>
  );
}
