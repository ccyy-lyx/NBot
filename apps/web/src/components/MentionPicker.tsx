/**
 * 群聊 @ 助手提及浮层与气泡内彩色灵偶高亮渲染工具（apps/web）
 * 职责：输入 @ 时弹出群内助手快速选择列表，并在用户消息气泡内高亮渲染被 @ 的助手名与彩色小灵偶图标。
 */
import type { ReactNode } from 'react';
import type { AvatarColor, ConversationMemberSummary } from '@nbot/shared';
import { BotAvatar } from './BotAvatar';

export interface MentionPickerProps {
  bots: ConversationMemberSummary[];
  visible: boolean;
  onSelect: (bot: ConversationMemberSummary) => void;
}

export function MentionPicker({ bots, visible, onSelect }: MentionPickerProps) {
  if (!visible || bots.length === 0) return null;

  return (
    <div
      role="listbox"
      aria-label="选择要 @ 的群内助手"
      className="w-full max-w-3xl mx-auto mb-1 rounded-2xl border p-1.5 flex flex-wrap gap-1.5"
      style={{
        backgroundColor: 'var(--card-bg)',
        borderColor: 'var(--border)',
        boxShadow: 'var(--shadow-pill)',
      }}
    >
      {bots.map((bot) => (
        <button
          key={bot.id}
          type="button"
          role="option"
          aria-selected={false}
          aria-label={`@${bot.name}`}
          onClick={() => onSelect(bot)}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-xs font-semibold cursor-pointer"
          style={{
            backgroundColor: 'var(--subtle-bg)',
            borderColor: 'var(--border)',
            color: 'var(--text)',
          }}
        >
          <BotAvatar
            avatarId={bot.avatarId}
            color={(bot.avatarColor as AvatarColor) ?? 'teal'}
            size={18}
            label={bot.name}
          />
          <span>@{bot.name}</span>
        </button>
      ))}
    </div>
  );
}

/** 将消息正文中的 `@助手名` 高亮渲染为带彩色小灵偶头像的微胶囊 */
export function renderContentWithMentions(
  content: string,
  bots: ConversationMemberSummary[]
): ReactNode {
  if (bots.length === 0 || !content.includes('@')) {
    return content;
  }

  const sorted = [...bots].sort((a, b) => b.name.length - a.name.length);
  const escaped = sorted.map((b) =>
    b.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  );
  const regex = new RegExp(`(@(?:${escaped.join('|')}))`, 'g');
  const parts = content.split(regex);
  if (parts.length <= 1) {
    return content;
  }

  return parts.map((part, idx) => {
    if (part.startsWith('@')) {
      const targetName = part.slice(1);
      const matched = sorted.find((b) => b.name === targetName);
      if (matched) {
        return (
          <span
            key={`${matched.id}-${idx}`}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 mx-0.5 rounded-full text-xs font-semibold align-baseline bg-white/15"
          >
            <BotAvatar
              avatarId={matched.avatarId}
              color={(matched.avatarColor as AvatarColor) ?? 'teal'}
              size={14}
              label={matched.name}
            />
            <span>{part}</span>
          </span>
        );
      }
    }
    return <span key={`txt-${idx}`}>{part}</span>;
  });
}
