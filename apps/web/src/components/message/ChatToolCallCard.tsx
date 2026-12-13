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

// 旧消息可能存有外部错误详情，仅展示服务端约定的固定文案。
const SAFE_FAILURE_PREVIEWS = new Set([
  '工具返回业务失败，未获取到有效结果。',
  '工具调用失败：工具响应超时，请稍后重试。',
  '工具调用失败：外部工具服务暂时不可用，请稍后重试。',
  '工具调用失败：外部工具返回错误，未获取到结果。',
  '工具调用失败：外部工具响应格式异常，请稍后重试。',
  '工具调用失败：工具调用已取消。',
  '工具调用失败：工具调用失败，请稍后重试。',
  '该工具不在当前用户可用的只读工具目录中，未执行。',
  '本轮工具调用次数已达上限，未执行。',
  '工具参数不是合法的 JSON 对象，未执行。',
  '本轮工具执行已超过 60 秒，未执行。',
]);

function detailText(call: ChatToolCallInfo): string | undefined {
  if (call.status === 'ok' || call.status === 'running') {
    return call.resultPreview;
  }
  const preview = call.resultPreview?.trim();
  if (preview && SAFE_FAILURE_PREVIEWS.has(preview)) return preview;
  if (call.status === 'timeout') return '工具响应超时，请稍后重试。';
  if (call.status === 'denied') return '当前无法使用该工具。';
  if (call.status === 'cancelled') return '工具调用已取消。';
  return '工具调用失败，请稍后重试。';
}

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
  const detail = detailText(call);
  const hasDetail = Boolean(detail);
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
        <span className="truncate min-w-0 flex-1 font-medium" style={{ color: 'var(--text-2)' }}>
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
          {detail && (
            <pre
              className="whitespace-pre-wrap break-words max-h-48 overflow-y-auto text-[10.5px]"
              style={{ color: 'var(--text-2)' }}
            >
              {detail}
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
