/**
 * ChatMessageRow（apps/web）
 * 职责：Chat 助手消息全宽 Markdown，头像与名字保留在正文上方；用户消息仍由 ChatThread 渲染气泡。
 * 不引入思考过程；流式时按块渲染。
 */
import type { ReactNode } from 'react';
import { FileText } from 'lucide-react';
import type {
  AvatarColor,
  BotAvatarId,
  ChatPdfCardDto,
  ChatToolCallInfo,
} from '@nbot/shared';
import { BotAvatar } from '../BotAvatar';
import { MessageMeta } from './MessageMeta';
import { MessageMarkdown } from './MessageMarkdown';
import { ChatToolCallCard } from './ChatToolCallCard';

/** 历史与实时消息共用同一张附件卡，只呈现服务端允许公开的字段。 */
export function ChatPdfCard({ pdf }: { pdf: ChatPdfCardDto }) {
  return (
    <div
      className="flex items-start gap-2 mb-1.5 rounded-xl border px-3 py-2 text-xs"
      style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
    >
      <FileText size={16} className="shrink-0" aria-hidden="true" />
      <div className="min-w-0">
        <p className="font-semibold [overflow-wrap:anywhere]">{pdf.displayName}</p>
        <p style={{ color: 'var(--muted)' }}>本地上传 · {pdf.pageCount} 页 · 可读</p>
        {pdf.truncated && <p>只读取了前一部分</p>}
      </div>
    </div>
  );
}

export function ChatMessageRow({
  senderName,
  avatarColor,
  avatarId,
  content,
  createdAt,
  streaming = false,
  streamingId,
  headerExtra,
  toolCalls,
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
  toolCalls?: ChatToolCallInfo[];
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
        {toolCalls && toolCalls.length > 0 && (
          <div className="flex flex-col gap-1.5 mb-1.5">
            {toolCalls.map((call) => (
              <ChatToolCallCard key={call.callId} call={call} />
            ))}
          </div>
        )}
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
