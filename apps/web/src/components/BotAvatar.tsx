/**
 * 彩色有机机甲灵偶头像组件（apps/web）
 * 职责：依据助手配色枚举渲染统一风格的矢量灵偶头像，用于单聊、侧栏、群聊提及与 Code 助手状态展示。
 */
import type { AvatarColor } from '@nbot/shared';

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

export interface BotAvatarProps {
  color?: AvatarColor | string;
  size?: number;
  label?: string;
}

export function BotAvatar({ color = 'teal', size = 34, label }: BotAvatarProps) {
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
      <rect
        x="12.2"
        y="15"
        width="4.2"
        height="5.2"
        rx="2.1"
        fill="#F8FAFC"
      />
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
