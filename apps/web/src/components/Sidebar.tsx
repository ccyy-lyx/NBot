/**
 * 极简灵偶风左侧会话栏（apps/web）
 * 职责：严格按主人 / 家人角色隔离入口（家人端彻底不渲染 Code 与系统技术配置入口），支持手机窄屏与深浅色切换。
 */
import { LogOut, Moon, Settings, Sun, Terminal, Users } from 'lucide-react';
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
  onNewGroup?: () => void;
  onLogout: () => void;
  workerOnline?: boolean;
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
  onNewGroup,
  onLogout,
  workerOnline = false,
}: SidebarProps) {
  const isOwner = user.role === 'owner';
  const chatItems = items.filter((item) => item.group === 'chat');
  const pendingItems = isOwner
    ? items.filter((item) => item.group === 'code_pending')
    : [];
  const activeItems = isOwner
    ? items.filter((item) => item.group === 'active')
    : [];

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
              className="w-8 h-8 rounded-full border flex items-center justify-center cursor-pointer"
              style={{
                backgroundColor: 'var(--card-bg)',
                borderColor: 'var(--border)',
                color: 'var(--text)',
              }}
            >
              <Users size={14} />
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

      {/* 会话分组滚动列表 */}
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

        <div>
          <div
            className="text-[11px] font-semibold px-2 mb-1 flex justify-between"
            style={{ color: 'var(--muted)' }}
          >
            <span>家庭群与助手</span>
            <span>{isOwner ? '全部' : '仅对家人开放'}</span>
          </div>
          {chatItems.length === 0 && availableBots.length === 0 ? (
            <div
              className="px-3 py-4 rounded-2xl text-xs leading-relaxed"
              style={{
                backgroundColor: 'var(--card-bg)',
                color: 'var(--muted)',
              }}
            >
              暂无历史对话，随时可以开始你的第一条消息。
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {chatItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectItem(item.id)}
                  className="w-full text-left px-2.5 py-2 rounded-xl cursor-pointer flex items-center gap-2"
                  style={{
                    backgroundColor:
                      activeItemId === item.id
                        ? 'var(--active-row)'
                        : 'transparent',
                  }}
                >
                  {item.groupBots && item.groupBots.length > 0 && (
                    <GroupAvatar bots={item.groupBots} size={20} />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-semibold truncate">
                      {item.title}
                    </div>
                    <div
                      className="text-[11px] truncate"
                      style={{ color: 'var(--muted)' }}
                    >
                      {item.subtitle}
                    </div>
                  </div>
                </button>
              ))}

              {/* 直接列出全部可用助手，确保手机 390px 与桌面端均可一键开启任意助手单聊 */}
              {availableBots.length > 0 && onSelectBot && (
                <div className="pt-1 flex flex-col gap-0.5">
                  {chatItems.length > 0 && (
                    <div
                      className="text-[10px] font-semibold px-2 pt-1"
                      style={{ color: 'var(--muted)' }}
                    >
                      发起单聊
                    </div>
                  )}
                  {availableBots.map((bot) => (
                    <button
                      key={`bot-${bot.id}`}
                      type="button"
                      onClick={() => onSelectBot(bot)}
                      className="w-full flex items-center gap-2 text-left px-2.5 py-2 rounded-xl cursor-pointer hover:opacity-90"
                    >
                      <BotAvatar
                        color={bot.avatarColor}
                        size={26}
                        label={bot.name}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold truncate">
                          {bot.name}
                        </div>
                        <div
                          className="text-[11px] truncate"
                          style={{ color: 'var(--muted)' }}
                        >
                          {bot.roleDesc || '点击开始单聊'}
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 底部个人头像与记忆/设置入口 */}
      <div
        className="pt-2.5 border-t flex items-center gap-2"
        style={{ borderColor: 'var(--border-soft)' }}
      >
        <div
          className="w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold shrink-0"
          style={{
            backgroundColor: isOwner ? '#E4E4E7' : '#8B5CF6',
            color: isOwner ? '#27272A' : '#FFFFFF',
          }}
        >
          {user.displayName.slice(0, 1)}
        </div>
        <button
          type="button"
          onClick={() => onSelectNav('settings')}
          className="flex-1 h-8 rounded-full border text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
          style={{
            backgroundColor:
              activeNav === 'settings' ? 'var(--active-row)' : 'var(--card-bg)',
            borderColor: 'var(--border)',
            color: 'var(--text)',
          }}
        >
          <Settings size={13} />
          <span>{isOwner ? '记忆与中枢设置' : '我的记忆与设置'}</span>
        </button>
        <button
          type="button"
          onClick={onLogout}
          aria-label="退出登录"
          title="退出登录"
          className="w-8 h-8 rounded-full border flex items-center justify-center cursor-pointer shrink-0"
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--border)',
            color: 'var(--text-2)',
          }}
        >
          <LogOut size={13} />
        </button>
      </div>
    </aside>
  );
}
