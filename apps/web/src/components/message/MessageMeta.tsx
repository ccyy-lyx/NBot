/**
 * MessageMeta（apps/web）
 * 职责：助手消息 hover 时显示复制与时间；触屏常显，不占用正文空间。
 */
import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { copyTextToClipboard } from '../../lib/clipboard';

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function MessageMeta({
  text,
  timestamp,
  className,
}: {
  text: string;
  timestamp?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const time = timestamp ? formatTime(timestamp) : '';

  const copy = async () => {
    if (!text.trim()) return;
    try {
      await copyTextToClipboard(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // 剪贴板不可用时不打断阅读
    }
  };

  return (
    <div
      className={['message-meta', className].filter(Boolean).join(' ')}
      aria-label="消息操作"
    >
      <button type="button" onClick={() => void copy()} disabled={!text.trim()}>
        {copied ? <Check size={12} /> : <Copy size={12} />}
        <span>{copied ? '已复制' : '复制'}</span>
      </button>
      {time ? (
        <>
          <span className="message-meta-dot">·</span>
          <span className="message-meta-time">{time}</span>
        </>
      ) : null}
    </div>
  );
}
