/**
 * ChatMessageRow（apps/web）
 * 职责：Chat 助手消息全宽 Markdown，头像与名字保留在正文上方；用户消息仍由 ChatThread 渲染气泡。
 * 不引入思考过程；流式时按块渲染。
 */
import type { ReactNode } from 'react';
import type { AvatarColor, BotAvatarId } from '@nbot/shared';
import { BotAvatar } from '../BotAvatar';
import { MessageMeta } from './MessageMeta';
import { MessageMarkdown } from './MessageMarkdown';

export function ChatMessageRow({
  senderName,
  avatarColor,
  avatarId,
  content,
  createdAt,
  streaming = false,
  streamingId,
  headerExtra,
  children,
}: {
  senderName: string;
  avatarColor: AvatarColor;
  avatarId?: BotAvatarId | string | null;
  content: string;
  createdAt?: string;
  streaming?: boolean;
  streamingId?: string;
  headerExtra?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="chat-assistant-row self-start w-full flex flex-col gap-1.5">
      <div className="chat-assistant-head">
        <BotAvatar
          avatarId={avatarId}
          color={avatarColor}
          size={28}
          label={senderName}
        />
        <span className="chat-assistant-name">{senderName}</span>
        {headerExtra ? <div className="chat-assistant-extra">{headerExtra}</div> : null}
      </div>
      <div className="chat-assistant-content">
        {children}
        <MessageMarkdown
          text={content}
          isStreaming={streaming}
          streamingId={streamingId}
        />
      </div>
      {!streaming ? (
        <MessageMeta text={content} timestamp={createdAt} />
      ) : null}
    </div>
  );
}
