/**
 * Code 本轮执行摘要（apps/web）
 * 职责：默认只显示一条折叠摘要；展开后按时间线展示命令/文件/MCP/搜索/错误。
 * 计数口径见 02 §5：命令/文件/其他工具按合并后的行去重，缺失不伪造 0。
 */
import { useMemo, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight } from 'lucide-react';
import type {
  CodeMessageEventItem,
  CodeStreamEventDto,
} from '@nbot/shared';
import { buildToolRows, ToolTimeline } from './ToolTimeline';

export interface TurnSummaryMetrics {
  durationMs: number | null;
  commands: number;
  files: number;
  otherTools: number;
  failed: number;
}

export function summarizeTurn(
  events: CodeMessageEventItem[],
  endedAt?: string
): TurnSummaryMetrics {
  const rows = buildToolRows(events);
  const processed = events.filter(
    (event) => event.kind !== 'text' && event.kind !== 'approval'
  );
  const timestamps = processed
    .map((event) => Date.parse(event.timestamp))
    .filter((value) => Number.isFinite(value));
  const endTimestamp = endedAt ? Date.parse(endedAt) : NaN;
  const durationMs =
    timestamps.length > 0 && Number.isFinite(endTimestamp)
      ? Math.max(0, endTimestamp - timestamps[0])
      : timestamps.length >= 2
        ? Math.max(0, timestamps[timestamps.length - 1] - timestamps[0])
        : null;
  const filePaths = new Set(
    rows
      .filter((row) => row.kind === 'file' && row.targetPath)
      .map((row) => row.targetPath as string)
  );
  const otherTools = rows.filter(
    (row) =>
      ['mcp', 'search', 'subagent', 'other'].includes(row.kind) ||
      (row.kind === 'file' && !row.targetPath)
  );
  return {
    durationMs,
    commands: rows.filter(
      (row) => row.kind === 'command' && row.status !== 'cancelled'
    ).length,
    files: filePaths.size,
    otherTools: otherTools.length,
    failed: rows.filter(
      (row) => row.status === 'failed' || row.kind === 'error'
    ).length,
  };
}

export function formatTurnDuration(value: number | null): string {
  if (value === null) return '未记录';
  if (value < 1000) return `${Math.max(1, Math.round(value))} 毫秒`;
  const seconds = Math.round(value / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

export function CodeTurnSummary({
  events,
  live = false,
  endedAt,
  onLoadEvent,
}: {
  events: CodeMessageEventItem[];
  live?: boolean;
  endedAt?: string;
  onLoadEvent?: (eventId: string) => Promise<CodeStreamEventDto | null>;
}) {
  const [open, setOpen] = useState(false);
  const rows = useMemo(() => buildToolRows(events), [events]);
  const metrics = useMemo(() => summarizeTurn(events, endedAt), [events, endedAt]);
  const latest = rows[rows.length - 1];

  if (rows.length === 0 && !live) return null;

  const parts = [
    `工作了 ${formatTurnDuration(metrics.durationMs)}`,
    `运行 ${metrics.commands} 条命令`,
    `修改 ${metrics.files} 个文件`,
    `${metrics.otherTools} 个其他工具`,
  ];

  return (
    <div
      className="w-full max-w-[640px] rounded-2xl border overflow-hidden"
      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--card-bg)' }}
    >
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="w-full flex items-center gap-2 px-3 py-2 text-left cursor-pointer"
        style={{ backgroundColor: 'var(--card-bg)' }}
      >
        <span style={{ color: 'var(--muted)' }}>
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </span>
        <span className="text-[11.5px] font-bold" style={{ color: 'var(--text)' }}>
          {live ? '正在执行' : '本轮执行摘要'}
        </span>
        <span
          className="text-[10.5px] min-w-0 truncate"
          style={{ color: 'var(--muted)' }}
        >
          {live && latest ? `当前：${latest.title}` : parts.join(' · ')}
        </span>
        {metrics.failed > 0 ? (
          <span
            className="ml-auto shrink-0 inline-flex items-center gap-1 text-[10px] font-semibold"
            style={{ color: 'var(--red)' }}
          >
            <AlertTriangle size={10} /> {metrics.failed} 个失败
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          className="px-3 pb-2.5 pt-0.5 border-t"
          style={{ borderColor: 'var(--border)' }}
        >
          <ToolTimeline rows={rows} onLoadEvent={onLoadEvent} />
        </div>
      ) : null}
    </div>
  );
}
