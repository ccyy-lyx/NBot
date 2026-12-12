/**
 * B1-4 S5：Chat 工具调用卡（apps/web）
 * 展示服务器/工具、运行状态、耗时与脱敏结果摘要；默认折叠结果。
 */
import {
  CheckCircle2,
  ChevronDown,
  Clock3,
  Loader2,
  ShieldAlert,
  Wrench,
  XCircle,
} from 'lucide-react';
import { useState } from 'react';
import type { ChatToolCallInfo, ChatToolCallStatus } from '@nbot/shared';

const STATUS_LABEL: Record<ChatToolCallStatus, string> = {
  running: '运行中',
  ok: '成功',
  error: '失败',
  timeout: '超时',
  denied: '未授权',
  cancelled: '已取消',
};

function statusColor(status: ChatToolCallStatus): string {
  if (status === 'ok') return 'var(--green)';
  if (status === 'running') return 'var(--link-blue)';
  if (status === 'cancelled') return 'var(--muted)';
  return 'var(--red)';
}

function StatusIcon({ status }: { status: ChatToolCallStatus }) {
  if (status === 'running') {
    return <Loader2 size={12} className="animate-spin" />;
  }
  if (status === 'ok') return <CheckCircle2 size={12} />;
  if (status === 'timeout') return <Clock3 size={12} />;
  if (status === 'denied') return <ShieldAlert size={12} />;
  return <XCircle size={12} />;
}

export function ChatToolCallCard({ call }: { call: ChatToolCallInfo }) {
  const [open, setOpen] = useState(false);
  const hasDetail = Boolean(call.resultPreview || call.errorCode);
  return (
    <div
      className="rounded-xl border text-[11px]"
      style={{ borderColor: 'var(--border-soft, var(--border))' }}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-label={`工具调用 ${call.serverName} ${call.toolName}，${STATUS_LABEL[call.status]}`}
        onClick={() => {
          if (hasDetail) setOpen((value) => !value);
        }}
        className="w-full flex items-center gap-1.5 px-2.5 py-1.5 text-left cursor-pointer"
        style={{ cursor: hasDetail ? 'pointer' : 'default' }}
      >
        <Wrench size={12} style={{ color: 'var(--muted)' }} />
        <span className="truncate font-medium" style={{ color: 'var(--text-2)' }}>
          {call.serverName} / {call.toolName}
        </span>
        <span
          className="inline-flex items-center gap-1 shrink-0"
          style={{ color: statusColor(call.status) }}
        >
          <StatusIcon status={call.status} />
          {STATUS_LABEL[call.status]}
        </span>
        {typeof call.durationMs === 'number' && (
          <span className="shrink-0" style={{ color: 'var(--muted)' }}>
            {call.durationMs}ms
          </span>
        )}
        {hasDetail && (
          <ChevronDown
            size={12}
            className="ml-auto shrink-0 transition-transform"
            style={{
              color: 'var(--muted)',
              transform: open ? 'rotate(180deg)' : undefined,
            }}
          />
        )}
      </button>
      {open && hasDetail && (
        <div
          className="border-t px-2.5 py-1.5 flex flex-col gap-1"
          style={{ borderColor: 'var(--border-soft, var(--border))' }}
        >
          {call.errorCode && (
            <p style={{ color: 'var(--red)' }}>错误码：{call.errorCode}</p>
          )}
          {call.resultPreview && (
            <pre
              className="whitespace-pre-wrap break-words max-h-48 overflow-y-auto text-[10.5px]"
              style={{ color: 'var(--text-2)' }}
            >
              {call.resultPreview}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/** 从 message.meta.toolCalls 还原工具卡；坏数据直接忽略 */
export function readChatToolCalls(value: unknown): ChatToolCallInfo[] {
  if (!Array.isArray(value)) return [];
  const statuses = new Set<ChatToolCallStatus>([
    'running',
    'ok',
    'error',
    'timeout',
    'denied',
    'cancelled',
  ]);
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const row = item as Record<string, unknown>;
    if (
      typeof row.callId !== 'string' ||
      typeof row.serverName !== 'string' ||
      typeof row.toolName !== 'string' ||
      typeof row.status !== 'string' ||
      !statuses.has(row.status as ChatToolCallStatus)
    ) {
      return [];
    }
    return [
      {
        callId: row.callId,
        serverName: row.serverName,
        toolName: row.toolName,
        status: row.status as ChatToolCallStatus,
        ...(typeof row.durationMs === 'number'
          ? { durationMs: row.durationMs }
          : {}),
        ...(typeof row.resultPreview === 'string'
          ? { resultPreview: row.resultPreview }
          : {}),
        ...(typeof row.errorCode === 'string'
          ? { errorCode: row.errorCode }
          : {}),
        ...(typeof row.startedAt === 'string'
          ? { startedAt: row.startedAt }
          : {}),
      },
    ];
  });
}
