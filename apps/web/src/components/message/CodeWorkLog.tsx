/**
 * CodeWorkLog（apps/web）
 * 职责：T3 风格的一行工作日志 + 展开后的行式明细；结果卡只在展开时出现。
 */
import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileText,
  Loader2,
  Search,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { CodeMessageEventItem } from '@nbot/shared';
import type { CodeStreamEventDto } from '@nbot/shared';
import { buildWorkLog, type WorkItem } from '../../lib/codeWorkLog';
import { ToolResultCard } from '../ToolResultCard';
import type { ToolRow } from '../ToolTimeline';

function ItemIcon({ item }: { item: WorkItem }) {
  if (item.status === 'running') {
    return <Loader2 size={12} className="animate-spin" aria-label="运行中" />;
  }
  if (item.status === 'failed' || item.kind === 'error') {
    return <XCircle size={12} aria-label="失败" />;
  }
  if (item.kind === 'command') return <Terminal size={12} />;
  if (item.kind === 'file') return <FileText size={12} />;
  if (item.kind === 'search') return <Search size={12} />;
  if (item.kind === 'mcp' || item.kind === 'other') return <Wrench size={12} />;
  return <CheckCircle2 size={12} />;
}

function formatDuration(value?: number): string | null {
  if (value === undefined || !Number.isFinite(value) || value < 0) return null;
  if (value < 1000) return `${Math.max(1, Math.round(value))} 毫秒`;
  const seconds = Math.round(value / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function toToolRow(item: WorkItem): ToolRow {
  return {
    key: item.id,
    kind:
      item.kind === 'error'
        ? 'error'
        : item.kind === 'file'
          ? 'file'
          : item.kind === 'command'
            ? 'command'
            : item.kind === 'mcp'
              ? 'mcp'
              : item.kind === 'search'
                ? 'search'
                : item.kind === 'subagent'
                  ? 'subagent'
                  : 'other',
    title: item.label,
    detail: item.detail,
    commandText: item.commandText,
    diffText: item.diffText,
    targetPath: item.targetPath,
    eventId: item.eventIds[0],
    timestamp: item.timestamp,
    tool: item.tool,
    status: item.status,
  };
}

export function CodeWorkLog({
  events,
  endedAt,
  live = false,
  onLoadEvent,
}: {
  events: CodeMessageEventItem[];
  endedAt?: string;
  live?: boolean;
  onLoadEvent?: (eventId: string) => Promise<CodeStreamEventDto | null>;
}) {
  const [open, setOpen] = useState(false);
  const workLog = useMemo(() => buildWorkLog(events, endedAt), [events, endedAt]);
  const tools = workLog.items.filter((item) => item.kind !== 'reasoning');
  if (tools.length === 0 && !live) return null;

  const failed = tools.filter(
    (item) => item.status === 'failed' || item.kind === 'error'
  ).length;

  return (
    <section className="code-worklog" aria-label="本轮工作日志">
      <button
        type="button"
        className="code-worklog-toggle"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="code-worklog-chevron">
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
        <span className="code-worklog-summary">
          {live ? (tools.length > 0 ? workLog.summary.label : '正在执行') : workLog.summary.label}
        </span>
        {failed > 0 ? (
          <span className="code-worklog-failed">
            <AlertTriangle size={11} /> {failed} 个失败
          </span>
        ) : null}
      </button>
      {open ? (
        <div className="code-worklog-detail">
          {tools.length === 0 ? (
            <div className="code-worklog-empty">本轮还没有工具调用。</div>
          ) : (
            tools.map((item) => {
              const duration = formatDuration(item.tool?.durationMs);
              const failedRow = item.status === 'failed' || item.kind === 'error';
              return (
                <div
                  key={item.id}
                  className={`code-worklog-row${failedRow ? ' failed' : ''}`}
                >
                  <div className="code-worklog-row-head">
                    <span className="code-worklog-row-icon">
                      <ItemIcon item={item} />
                    </span>
                    <span className="code-worklog-row-label" title={item.label}>
                      {item.label}
                    </span>
                    <span className="code-worklog-row-tail">
                      {duration ? `${duration}` : ''}
                    </span>
                  </div>
                  {item.targetPath ? (
                    <div className="code-worklog-row-path">{item.targetPath}</div>
                  ) : null}
                  <ToolResultCard row={toToolRow(item)} onLoadEvent={onLoadEvent} />
                </div>
              );
            })
          )}
        </div>
      ) : null}
    </section>
  );
}
