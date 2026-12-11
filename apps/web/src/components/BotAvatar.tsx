/**
 * 内置 3D 机器人头像组件（apps/web）
 * 职责：优先渲染 30 款内置机器人头像；历史助手未选头像时按名称稳定兜底，并保留配色矢量头像作为最终降级。
 */
import type { AvatarColor, BotAvatarId } from '@nbot/shared';
import { BOT_AVATAR_IDS } from '@nbot/shared';

interface Palette {
  body: string;
  visor: string;
  accent: string;
}

const PALETTES: Record<AvatarColor, Palette> = {
  teal: { body: '#2DD4BF', visor: '#0F172A', accent: '#99F6E4' },
  blue: { body: '#3B82F6', visor: '#0F172A', accent: '#BFDBFE' },
  purple: { body: '#8B5CF6', visor: '#1E1B4B', accent: '#DDD6FE' },
  amber: { body: '#F59E0B', visor: '#1C1917', accent: '#FDE68A' },
  mint: { body: '#10B981', visor: '#064E3B', accent: '#A7F3D0' },
  slate: { body: '#64748B', visor: '#0F172A', accent: '#CBD5E1' },
};

/** Vite 会把内置头像打包为带哈希的静态资源，三端（Web / Tauri / Capacitor）共用 */
const AVATAR_MODULES = import.meta.glob('../assets/bot-avatars/bot_*.png', {
  eager: true,
  import: 'default',
}) as Record<string, string>;

const AVATAR_URLS = {} as Partial<Record<BotAvatarId, string>>;
for (const [path, url] of Object.entries(AVATAR_MODULES)) {
  const matched = path.match(/(bot_\d{2})\.png$/);
  if (matched) {
    AVATAR_URLS[matched[1] as BotAvatarId] = url;
  }
}

/** 未手动选择头像的历史助手：按名称做稳定哈希，保证同一助手每次都显示同一款头像 */
export function resolveBotAvatarId(seed: string): BotAvatarId {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return BOT_AVATAR_IDS[(hash >>> 0) % BOT_AVATAR_IDS.length];
}

export function getBotAvatarUrl(avatarId: BotAvatarId): string | undefined {
  return AVATAR_URLS[avatarId];
}

export interface BotAvatarProps {
  color?: AvatarColor | string;
  /** 内置机器人头像编号；为空时按 label 稳定兜底 */
  avatarId?: BotAvatarId | string | null;
  size?: number;
  label?: string;
}

export function BotAvatar({
  color = 'teal',
  avatarId,
  size = 34,
  label,
}: BotAvatarProps) {
  const resolvedId =
    avatarId && AVATAR_URLS[avatarId as BotAvatarId]
      ? (avatarId as BotAvatarId)
      : resolveBotAvatarId(label ?? color ?? 'NBot');
  const avatarUrl = AVATAR_URLS[resolvedId];

  if (avatarUrl) {
    return (
      <img
        src={avatarUrl}
        width={size}
        height={size}
        alt={label ?? 'AI 机器人头像'}
        draggable={false}
        className="shrink-0 select-none"
        style={{ width: size, height: size, objectFit: 'contain' }}
      />
    );
  }

  // 最终降级：内置资源缺失时仍保留统一风格的矢量灵偶
  const palette = PALETTES[color as AvatarColor] ?? PALETTES.teal;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      fill="none"
      role="img"
      aria-label={label ?? 'AI 灵偶头像'}
      className="shrink-0 select-none"
    >
      <rect x="4" y="6" width="28" height="24" rx="11" fill={palette.body} />
      <rect x="15.5" y="2" width="5" height="5" rx="2.5" fill={palette.accent} />
      <rect x="8.5" y="12" width="19" height="11" rx="5.5" fill={palette.visor} />
      <rect x="12.2" y="15" width="4.2" height="5.2" rx="2.1" fill="#F8FAFC" />
      <rect
        x="19.8"
        y="14.2"
        width="4.2"
        height="6.8"
        rx="2.1"
        fill="#F8FAFC"
        transform="rotate(-14 21.9 17.6)"
      />
    </svg>
  );
}
