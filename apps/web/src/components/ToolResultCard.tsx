/**
 * Code 工具结果卡（apps/web）
 * 职责：按命令/文件/MCP/搜索/错误分类渲染可读结果；默认只展示截断预览，
 * 用户点「展开完整输出」时按 eventId 读取单条事件；二进制/UTF-16 只做附件下载。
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

function downloadText(text: string, name: string): void {
  if (typeof document === 'undefined') return;
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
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

  const command = row.commandText?.trim() ?? '';
  const output = row.detail?.trim() ?? '';
  const baseText =
    row.diffText ?? row.tool?.resultPreview ?? output ?? command;
  const text = fullText ?? baseText;
  const contentKind = row.contentKind ?? 'text';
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

  if (!text && !command) return null;

  const isError = row.status === 'failed' || row.kind === 'error';
  const title =
    row.kind === 'mcp' && row.tool?.server
      ? `${row.tool.server} · ${row.tool.name ?? row.title}`
      : row.title;

  if (contentKind !== 'text') {
    return (
      <div className="mt-1.5 flex flex-col gap-1">
        <div
          className="rounded-lg border px-2 py-1.5 text-[10.5px] leading-relaxed"
          style={{
            borderColor: isError ? 'var(--red-border)' : 'var(--border-soft)',
            backgroundColor: isError ? 'var(--red-soft)' : 'var(--subtle-bg)',
            color: isError ? 'var(--red)' : 'var(--text-2)',
          }}
        >
          该输出为 {contentKind === 'utf16' ? 'UTF-16' : '二进制'} 内容，已按附件处理，不在正文渲染。
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => {
              if (fullText) {
                downloadText(fullText, `${row.title || 'tool-output'}.txt`);
                return;
              }
              void loadFull();
            }}
            disabled={loading}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-semibold cursor-pointer disabled:opacity-50"
            style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
          >
            {loading ? <Loader2 size={10} className="animate-spin" /> : <Download size={10} />}
            {loading ? '读取中…' : fullText ? '下载原始输出' : '读取并下载'}
          </button>
          {error ? (
            <span role="alert" className="text-[10px]" style={{ color: 'var(--red)' }}>
              {error}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="mt-1.5 flex flex-col gap-1">
      {row.kind === 'mcp' || row.kind === 'search' ? (
        <div className="text-[10px] font-semibold" style={{ color: 'var(--text-2)' }}>
          {title}
        </div>
      ) : null}
      {row.kind === 'file' && row.diffText ? (
        <pre
          className="max-h-40 overflow-auto rounded-lg px-2 py-1.5 text-[10px] leading-relaxed whitespace-pre-wrap break-words"
          style={{ backgroundColor: 'var(--code-bg)', color: 'var(--code-text)' }}
        >
          {fullText ?? previewOf(row.diffText, 4000)}
        </pre>
      ) : row.kind === 'command' ? (
        <div className="flex flex-col gap-1">
          {command ? (
            <pre
              className="max-h-24 overflow-auto rounded-lg px-2 py-1.5 text-[10px] leading-relaxed whitespace-pre-wrap break-words"
              style={{ backgroundColor: 'var(--code-bg)', color: 'var(--code-text)' }}
            >
              {command}
            </pre>
          ) : null}
          {output || fullText ? (
            <div
              className="rounded-lg border px-2 py-1.5 text-[10.5px] leading-relaxed whitespace-pre-wrap break-words max-h-40 overflow-auto"
              style={{
                borderColor: isError ? 'var(--red-border)' : 'var(--border-soft)',
                backgroundColor: isError ? 'var(--red-soft)' : 'var(--subtle-bg)',
                color: isError ? 'var(--red)' : 'var(--text-2)',
              }}
            >
              {fullText ?? previewOf(output || baseText, 1200)}
            </div>
          ) : null}
        </div>
      ) : (
        <div
          className="rounded-lg border px-2 py-1.5 text-[10.5px] leading-relaxed whitespace-pre-wrap break-words max-h-40 overflow-auto"
          style={{
            borderColor: isError ? 'var(--red-border)' : 'var(--border-soft)',
            backgroundColor: isError ? 'var(--red-soft)' : 'var(--subtle-bg)',
            color: isError ? 'var(--red)' : 'var(--text-2)',
          }}
        >
          {fullText ?? previewOf(baseText, 1200)}
        </div>
      )}
      <div className="flex items-center gap-2 flex-wrap">
        {row.eventId && onLoadEvent && fullText === null ? (
          <button
            type="button"
            onClick={() => void loadFull()}
            disabled={loading}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-semibold cursor-pointer disabled:opacity-50"
            style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
          >
            {loading ? <Loader2 size={10} className="animate-spin" /> : null}
            {loading ? '读取中…' : isLong ? '展开完整输出' : '读取完整输出'}
          </button>
        ) : null}
        {row.tool?.truncated || text.includes('已截断') ? (
          <span className="text-[9.5px] font-semibold" style={{ color: 'var(--orange)' }}>
            已截断
          </span>
        ) : null}
        <button
          type="button"
          onClick={() => copyText(text || command)}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-semibold cursor-pointer"
          style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
        >
          <Clipboard size={10} /> 复制
        </button>
        <button
          type="button"
          onClick={() => downloadText(text || command, `${row.title || 'tool-output'}.txt`)}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-semibold cursor-pointer"
          style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
        >
          <Download size={10} /> 下载
        </button>
        {row.kind === 'file' && row.targetPath ? (
          <span className="text-[9.5px] break-all" style={{ color: 'var(--muted)' }}>
            {row.targetPath}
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
