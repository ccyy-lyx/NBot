/**
 * 三灵偶叠放群头像组件（apps/web）
 * 职责：将群内最多 3 位 AI 助手灵偶以微叠放方式呈现，用于侧栏群聊项与顶部居中悬浮胶囊。
 */
import type { AvatarColor, BotAvatarId } from '@nbot/shared';
import { BotAvatar } from './BotAvatar';

export interface GroupAvatarItem {
  id: string;
  name: string;
  avatarColor: AvatarColor | string;
  avatarId?: BotAvatarId | string | null;
}

export interface GroupAvatarProps {
  bots: GroupAvatarItem[];
  size?: number;
}

export function GroupAvatar({ bots, size = 22 }: GroupAvatarProps) {
  const display = bots.slice(0, 3);
  if (display.length === 0) {
    return <BotAvatar color="teal" size={size} label="群聊头像" />;
  }

  return (
    <span
      className="inline-flex items-center shrink-0"
      aria-label={`群聊灵偶组合（${display.map((b) => b.name).join('、')}）`}
    >
      {display.map((bot, idx) => (
        <span
          key={bot.id}
          className="inline-flex rounded-full ring-2"
          style={{
            marginLeft: idx === 0 ? 0 : -Math.round(size * 0.34),
            zIndex: display.length - idx,
            ['--tw-ring-color' as string]: 'var(--card-bg)',
          }}
        >
          <BotAvatar
            avatarId={bot.avatarId}
            color={bot.avatarColor}
            size={size}
            label={bot.name}
          />
        </span>
      ))}
    </span>
  );
}
