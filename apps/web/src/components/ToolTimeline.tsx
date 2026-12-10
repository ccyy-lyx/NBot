/**
 * Code 工具时间线（apps/web）
 * 职责：把一轮里的工具/文件/错误事件按 providerItemId 合并成稳定行，
 * 渲染分类、状态、耗时与结果卡入口；不在此处请求后端。
 */
import { AlertTriangle, CheckCircle2, Loader2, XCircle } from 'lucide-react';
import type {
  CodeMessageEventItem,
  CodeStreamEventDto,
  CodeToolMeta,
} from '@nbot/shared';
import { ToolResultCard } from './ToolResultCard';

export interface ToolRow {
  key: string;
  kind: CodeToolMeta['kind'] | 'error';
  title: string;
  detail: string;
  commandText?: string;
  diffText?: string;
  targetPath?: string;
  eventId?: string;
  timestamp: string;
  tool?: CodeToolMeta;
  contentKind?: 'text' | 'binary' | 'utf16';
  status: NonNullable<CodeToolMeta['status']> | 'failed';
}

function eventKindToToolKind(event: CodeMessageEventItem): ToolRow['kind'] {
  if (event.kind === 'diff') return 'file';
  if (event.kind === 'error') return 'error';
  return event.tool?.kind ?? 'other';
}

function eventStatus(event: CodeMessageEventItem): ToolRow['status'] {
  if (event.kind === 'error') return 'failed';
  return event.tool?.status ?? 'completed';
}

/** 合并 started/completed：completed/failed 覆盖 running，保留最大耗时与最新内容 */
export function buildToolRows(events: CodeMessageEventItem[]): ToolRow[] {
  const rows = new Map<string, ToolRow>();
  events.forEach((event, index) => {
    if (
      event.kind !== 'tool_call' &&
      event.kind !== 'diff' &&
      event.kind !== 'error'
    ) {
      return;
    }
    const key =
      event.providerItemId ?? event.eventId ?? `${event.timestamp}-${index}`;
    const next: ToolRow = {
      key,
      kind: eventKindToToolKind(event),
      title:
        event.title ??
        event.tool?.name ??
        (event.kind === 'diff' ? '文件改动' : '工具调用'),
      detail: event.detail ?? '',
      commandText: event.commandText,
      diffText: event.diffText,
      targetPath: event.targetPath,
      eventId: event.eventId,
      timestamp: event.timestamp,
      tool: event.tool,
      contentKind: event.contentKind,
      status: eventStatus(event),
    };
    const existing = rows.get(key);
    if (!existing) {
      rows.set(key, next);
      return;
    }
    const rank = (status: ToolRow['status']): number => {
      if (status === 'failed') return 3;
      if (status === 'completed') return 2;
      if (status === 'cancelled') return 1;
      return 0;
    };
    const winner =
      rank(next.status) >= rank(existing.status) ? next : existing;
    rows.set(key, {
      ...existing,
      ...winner,
      detail: winner.detail || existing.detail,
      commandText: winner.commandText ?? existing.commandText,
      diffText: winner.diffText ?? existing.diffText,
      targetPath: winner.targetPath ?? existing.targetPath,
      tool: winner.tool ?? existing.tool,
      timestamp: existing.timestamp,
    });
  });
  return [...rows.values()].sort(
    (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
  );
}

function formatDuration(value?: number): string | null {
  if (value === undefined || !Number.isFinite(value) || value < 0) return null;
  if (value < 1000) return `${Math.max(1, Math.round(value))} 毫秒`;
  const seconds = Math.round(value / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

const KIND_LABELS: Record<ToolRow['kind'], string> = {
  command: '命令',
  file: '文件',
  mcp: 'MCP',
  search: '搜索',
  subagent: '子代理',
  other: '工具',
  error: '错误',
};

function StatusIcon({ status }: { status: ToolRow['status'] }) {
  if (status === 'running') {
    return (
      <Loader2
        size={12}
        className="animate-spin shrink-0"
        style={{ color: 'var(--muted)' }}
        aria-label="运行中"
      />
    );
  }
  if (status === 'failed' || status === 'cancelled') {
    return (
      <XCircle
        size={12}
        className="shrink-0"
        style={{ color: 'var(--red)' }}
        aria-label="失败或取消"
      />
    );
  }
  return (
    <CheckCircle2
      size={12}
      className="shrink-0"
      style={{ color: 'var(--green)' }}
      aria-label="已完成"
    />
  );
}

export function ToolTimeline({
  rows,
  onLoadEvent,
}: {
  rows: ToolRow[];
  onLoadEvent?: (eventId: string) => Promise<CodeStreamEventDto | null>;
}) {
  if (rows.length === 0) {
    return (
      <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
        本轮还没有工具调用。
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5" aria-label="本轮工具时间线">
      {rows.map((row) => {
        const duration = formatDuration(row.tool?.durationMs);
        return (
          <div
            key={row.key}
            className="rounded-xl border px-2.5 py-2"
            style={{
              borderColor:
                row.status === 'failed' ? 'var(--red-border)' : 'var(--border)',
              backgroundColor: 'var(--card-bg)',
            }}
          >
            <div className="flex items-center gap-1.5 text-[11px] min-w-0">
              <StatusIcon status={row.status} />
              <span
                className="font-semibold min-w-0 truncate"
                style={{
                  color: row.status === 'failed' ? 'var(--red)' : 'var(--text)',
                }}
                title={row.title}
              >
                {row.title}
              </span>
              <span
                className="ml-auto shrink-0 text-[9.5px]"
                style={{ color: 'var(--muted)' }}
              >
                {KIND_LABELS[row.kind]}
                {duration ? ` · ${duration}` : ''}
                {row.status === 'failed' ? ' · 失败' : ''}
              </span>
            </div>
            {row.status === 'failed' && (
              <div
                className="mt-1 flex items-start gap-1 text-[10px]"
                style={{ color: 'var(--red)' }}
              >
                <AlertTriangle size={10} className="mt-0.5 shrink-0" />
                <span>失败原因见下方结果卡；不会显示为成功。</span>
              </div>
            )}
            <ToolResultCard row={row} onLoadEvent={onLoadEvent} />
          </div>
        );
      })}
    </div>
  );
}
