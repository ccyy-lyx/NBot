/**
 * B1-1：Chat 历史检索弹层（apps/web）
 * 按当前会话或全部会话搜索中文历史，点击结果跳到原消息并高亮。
 */
import { Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ChatSearchHitDto } from '@nbot/shared';
import type { NBotApiClient } from '../lib/api';
import { ApiClientError } from '../lib/api';

export interface ChatSearchModalProps {
  api: NBotApiClient;
  conversationId?: string;
  onClose: () => void;
  onSelect: (hit: ChatSearchHitDto) => void;
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function ChatSearchModal({
  api,
  conversationId,
  onClose,
  onSelect,
}: ChatSearchModalProps) {
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<ChatSearchHitDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setItems([]);
      setError(null);
      setLoading(false);
      return;
    }
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    const timer = window.setTimeout(() => {
      api
        .searchChatMessages(trimmed, conversationId)
        .then((res) => {
          if (seqRef.current !== seq) return;
          setItems(res.items ?? []);
          setLoading(false);
        })
        .catch((err) => {
          if (seqRef.current !== seq) return;
          setLoading(false);
          setError(
            err instanceof ApiClientError
              ? err.userMessage
              : '搜索失败，请稍后重试'
          );
        });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [api, conversationId, query]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center px-3 pt-[8vh]"
      style={{ backgroundColor: 'rgba(0,0,0,0.35)' }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="搜索聊天记录"
        className="w-full max-w-xl max-h-[76vh] flex flex-col rounded-3xl border shadow-2xl overflow-hidden"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          color: 'var(--text)',
        }}
        onClick={(event) => event.stopPropagation()}
      >
        <div
          className="flex items-center gap-2 px-4 py-3 border-b"
          style={{ borderColor: 'var(--border)' }}
        >
          <Search size={16} className="shrink-0 opacity-60" />
          <input
            ref={inputRef}
            value={query}
            maxLength={100}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索聊天记录，例如：上次约定的时间"
            className="flex-1 min-w-0 bg-transparent outline-none text-sm"
            style={{ color: 'var(--text)' }}
          />
          <button
            type="button"
            aria-label="关闭搜索"
            onClick={onClose}
            className="w-8 h-8 rounded-full flex items-center justify-center cursor-pointer"
            style={{ color: 'var(--muted)' }}
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-2">
          {loading && (
            <p className="px-3 py-6 text-xs text-center" style={{ color: 'var(--muted)' }}>
              正在搜索…
            </p>
          )}
          {!loading && error && (
            <p className="px-3 py-6 text-xs text-center" style={{ color: 'var(--red)' }}>
              {error}
            </p>
          )}
          {!loading && !error && query.trim() && items.length === 0 && (
            <p className="px-3 py-6 text-xs text-center" style={{ color: 'var(--muted)' }}>
              没有找到匹配的聊天记录
            </p>
          )}
          {!loading && !error && !query.trim() && (
            <p className="px-3 py-6 text-xs text-center" style={{ color: 'var(--muted)' }}>
              输入关键词搜索当前会话的完整历史；被压缩的早期消息也能搜到。
            </p>
          )}
          {items.map((item) => (
            <button
              key={item.messageId}
              type="button"
              onClick={() => onSelect(item)}
              className="w-full text-left px-3 py-2.5 rounded-2xl cursor-pointer hover:opacity-80"
              style={{ backgroundColor: 'transparent' }}
            >
              <div className="flex items-center gap-2 text-[11px]" style={{ color: 'var(--muted)' }}>
                <span className="font-semibold truncate">
                  {item.conversationTitle}
                </span>
                <span>·</span>
                <span className="truncate">{item.senderName}</span>
                <span className="ml-auto shrink-0">{formatTime(item.createdAt)}</span>
              </div>
              <p className="mt-1 text-xs leading-relaxed line-clamp-3">
                {item.snippet || item.content}
              </p>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
