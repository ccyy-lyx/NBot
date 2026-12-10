/**
 * Code 工作日志（apps/web，纯函数）
 * 把一轮事件整理成 T3 风格的行式工作项：思考、命令、文件、搜索、MCP、错误。
 * 计数沿用 CodeTurnSummary 口径；不伪造缺失数据。
 */
import type { CodeMessageEventItem } from '@nbot/shared';
import { buildToolRows, type ToolRow } from '../components/ToolTimeline';
import { formatTurnDuration } from '../components/CodeTurnSummary';
import { normalizeLegacyEvents } from './codeEvents';

export type WorkItemKind =
  | 'reasoning'
  | 'command'
  | 'file'
  | 'search'
  | 'mcp'
  | 'subagent'
  | 'other'
  | 'error';

export interface WorkItem {
  id: string;
  kind: WorkItemKind;
  label: string;
  detail: string;
  status: ToolRow['status'] | 'completed';
  timestamp: string;
  eventIds: string[];
  eventCount: number;
  commandText?: string;
  diffText?: string;
  targetPath?: string;
  tool?: ToolRow['tool'];
}

export interface WorkLogSummary {
  label: string;
  durationMs: number | null;
  commands: number;
  files: number;
  other: number;
  failed: number;
}

export interface WorkLog {
  items: WorkItem[];
  summary: WorkLogSummary;
  hasTools: boolean;
}

function toolKind(row: ToolRow): WorkItemKind {
  if (row.kind === 'command') return 'command';
  if (row.kind === 'file') return 'file';
  if (row.kind === 'search') return 'search';
  if (row.kind === 'mcp') return 'mcp';
  if (row.kind === 'subagent') return 'subagent';
  if (row.kind === 'error') return 'error';
  return 'other';
}

function toolLabel(row: ToolRow): string {
  const raw =
    row.kind === 'error'
      ? row.title || '错误'
      : row.kind === 'mcp'
        ? [row.tool?.server, row.tool?.name ?? row.title].filter(Boolean).join(' · ')
        : row.kind === 'file'
          ? row.targetPath ?? row.title
          : row.title || row.tool?.name || '工具';
  return raw.length > 140 ? `${raw.slice(0, 137)}…` : raw;
}

export function buildWorkLog(
  events: CodeMessageEventItem[],
  endedAt?: string
): WorkLog {
  const normalizedEvents = normalizeLegacyEvents(events);
  const toolRows = buildToolRows(normalizedEvents);
  const toolByKey = new Map(toolRows.map((row) => [row.key, row]));
  const items: WorkItem[] = [];
  const seenTools = new Set<string>();

  for (const [index, event] of normalizedEvents.entries()) {
    if (event.kind === 'thought') {
      const detail = (event.detail ?? '').trim();
      if (!detail) continue;
      items.push({
        id: event.eventId ?? `thought-${items.length}`,
        kind: 'reasoning',
        label: '思考',
        detail,
        status: 'completed',
        timestamp: event.timestamp,
        eventIds: event.eventIds ?? (event.eventId ? [event.eventId] : []),
        eventCount: event.eventCount ?? 1,
      });
      continue;
    }
    if (
      event.kind !== 'tool_call' &&
      event.kind !== 'diff' &&
      event.kind !== 'error'
    ) {
      continue;
    }
    const key =
      event.providerItemId ?? event.eventId ?? `${event.timestamp}-${index}`;
    const row = toolByKey.get(key);
    if (!row || seenTools.has(key)) continue;
    seenTools.add(key);
    items.push({
      id: key,
      kind: toolKind(row),
      label: row.tool ? toolLabel(row) : `${toolLabel(row)}（旧记录）`,
      detail: row.detail,
      status: row.status,
      timestamp: row.timestamp,
      eventIds: row.eventId ? [row.eventId] : [],
      eventCount: 1,
      commandText: row.commandText,
      diffText: row.diffText,
      targetPath: row.targetPath,
      tool: row.tool,
    });
  }

  const filePaths = new Set(
    toolRows
      .filter((row) => row.kind === 'file' && row.targetPath)
      .map((row) => row.targetPath as string)
  );
  const commands = toolRows.filter(
    (row) => row.kind === 'command' && row.status !== 'cancelled'
  ).length;
  const other = toolRows.filter(
    (row) =>
      ['mcp', 'search', 'subagent', 'other'].includes(row.kind) ||
      (row.kind === 'file' && !row.targetPath)
  ).length;
  const failed = toolRows.filter(
    (row) => row.status === 'failed' || row.kind === 'error'
  ).length;

  const timestamps = normalizedEvents
    .filter((event) => event.kind !== 'text' && event.kind !== 'approval')
    .map((event) => Date.parse(event.timestamp))
    .filter((value) => Number.isFinite(value));
  const endTimestamp = endedAt ? Date.parse(endedAt) : NaN;
  const durationMs =
    timestamps.length > 0 && Number.isFinite(endTimestamp)
      ? Math.max(0, endTimestamp - timestamps[0])
      : timestamps.length >= 2
        ? Math.max(0, timestamps[timestamps.length - 1] - timestamps[0])
        : null;

  const parts = [
    durationMs !== null ? `工作了 ${formatTurnDuration(durationMs)}` : '本轮执行',
  ];
  if (commands > 0) parts.push(`运行 ${commands} 条命令`);
  if (filePaths.size > 0) parts.push(`修改 ${filePaths.size} 个文件`);
  if (other > 0) parts.push(`${other} 个其他操作`);

  return {
    items,
    summary: {
      label: parts.join(' · '),
      durationMs,
      commands,
      files: filePaths.size,
      other,
      failed,
    },
    hasTools: toolRows.length > 0,
  };
}

/** 思考首句：优先取第一行/加粗标题，最多返回 120 字 */
export function thoughtPreview(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const bold = /^\s*\*\*([^*\r\n]+)\*\*/.exec(trimmed)?.[1];
  const source = bold ?? trimmed.split(/\r?\n/, 1)[0] ?? '';
  const flattened = source
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/gm, '')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return flattened.length > 120
    ? `${flattened.slice(0, 117)}…`
    : flattened;
}
