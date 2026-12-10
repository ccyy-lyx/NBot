/**
 * Code 工具结果卡（apps/web）
 * 职责：按命令/文件/MCP/搜索/错误分类渲染可读结果；默认只展示截断预览，
 * 用户点「展开完整输出」时按 eventId 读取单条事件，避免大输出撑爆消息区。
 */
import { useState } from 'react';
import { Clipboard, Download, Loader2 } from 'lucide-react';
import type { CodeStreamEventDto } from '@nbot/shared';
import type { ToolRow } from './ToolTimeline';

function previewOf(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…`;
}

function copyText(text: string): void {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => undefined);
  }
}

export function ToolResultCard({
  row,
  onLoadEvent,
}: {
  row: ToolRow;
  onLoadEvent?: (eventId: string) => Promise<CodeStreamEventDto | null>;
}) {
  const [fullText, setFullText] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const baseText =
    row.commandText ??
    row.diffText ??
    row.detail ??
    row.tool?.resultPreview ??
    '';
  const text = fullText ?? baseText;
  const isLong = text.length > 600 || row.tool?.truncated === true;

  const loadFull = async () => {
    if (!row.eventId || !onLoadEvent) return;
    setLoading(true);
    setError(null);
    try {
      const event = await onLoadEvent(row.eventId);
      const loaded =
        event?.content ?? event?.diffText ?? event?.commandText ?? null;
      if (loaded) {
        setFullText(loaded);
      } else {
        setError('没有可读取的完整内容');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取完整内容失败');
    } finally {
      setLoading(false);
    }
  };

  if (!text) return null;

  const isError = row.status === 'failed' || row.kind === 'error';
  const title =
    row.kind === 'mcp' && row.tool?.server
      ? `${row.tool.server} · ${row.tool.name ?? row.title}`
      : row.title;

  return (
    <div className="mt-1.5 flex flex-col gap-1">
      {row.kind === 'mcp' || row.kind === 'search' ? (
        <div
          className="text-[10px] font-semibold"
          style={{ color: 'var(--text-2)' }}
        >
          {title}
        </div>
      ) : null}
      {row.kind === 'file' && row.diffText ? (
        <pre
          className="max-h-40 overflow-auto rounded-lg px-2 py-1.5 text-[10px] leading-relaxed whitespace-pre-wrap break-words"
          style={{ backgroundColor: 'var(--code-bg)', color: 'var(--code-text)' }}
        >
          {previewOf(text, 4000)}
        </pre>
      ) : (
        <div
          className="rounded-lg border px-2 py-1.5 text-[10.5px] leading-relaxed whitespace-pre-wrap break-words max-h-40 overflow-auto"
          style={{
            borderColor: isError ? 'var(--red-border)' : 'var(--border-soft)',
            backgroundColor: isError ? 'var(--red-soft)' : 'var(--subtle-bg)',
            color: isError ? 'var(--red)' : 'var(--text-2)',
          }}
        >
          {previewOf(text, 1200)}
        </div>
      )}
      <div className="flex items-center gap-2 flex-wrap">
        {isLong && row.eventId && onLoadEvent && fullText === null ? (
          <button
            type="button"
            onClick={() => void loadFull()}
            disabled={loading}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-semibold cursor-pointer disabled:opacity-50"
            style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
          >
            {loading ? <Loader2 size={10} className="animate-spin" /> : null}
            {loading ? '读取中…' : '展开完整输出'}
          </button>
        ) : null}
        {row.tool?.truncated || text.includes('已截断') ? (
          <span className="text-[9.5px] font-semibold" style={{ color: 'var(--orange)' }}>
            已截断
          </span>
        ) : null}
        <button
          type="button"
          onClick={() => copyText(text)}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-semibold cursor-pointer"
          style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
        >
          <Clipboard size={10} /> 复制
        </button>
        {row.kind === 'file' && row.targetPath ? (
          <span
            className="text-[9.5px] break-all"
            style={{ color: 'var(--muted)' }}
          >
            {row.targetPath}
          </span>
        ) : null}
        {isLong ? (
          <span className="inline-flex items-center gap-1 text-[9.5px]" style={{ color: 'var(--muted)' }}>
            <Download size={9} /> 展开后可复制
          </span>
        ) : null}
      </div>
      {error ? (
        <div role="alert" className="text-[10px]" style={{ color: 'var(--red)' }}>
          {error}
        </div>
      ) : null}
    </div>
  );
}
