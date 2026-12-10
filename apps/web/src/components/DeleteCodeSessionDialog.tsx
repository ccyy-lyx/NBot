/**
 * Code 会话永久删除确认弹窗（apps/web）
 * 职责：二次确认并写明影响范围；运行中/未归档由服务端拒绝后显示人话原因。
 */
import { X } from 'lucide-react';

export function DeleteCodeSessionDialog({
  open,
  sessionTitle,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  sessionTitle: string;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center px-4"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.32)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-code-session-title"
        className="w-full max-w-[430px] rounded-2xl border p-5"
        style={{ backgroundColor: 'var(--card-bg)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h3 id="delete-code-session-title" className="text-sm font-extrabold">
              永久删除「{sessionTitle}」？
            </h3>
            <p className="mt-2 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
              删除后不可恢复。会话消息、事件、审批与提问记录都会一并清理。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭删除弹窗"
            onClick={onCancel}
            disabled={busy}
            className="w-7 h-7 rounded-full flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' }}
          >
            <X size={13} />
          </button>
        </div>
        <div
          className="mt-3 rounded-xl border px-3 py-2 text-[11px] leading-relaxed"
          style={{
            borderColor: 'var(--red-border)',
            backgroundColor: 'var(--red-soft)',
            color: 'var(--red)',
          }}
        >
          只清理 NBot 记录；助手本机原生历史不受影响。若会话正在运行，必须先停止当前任务。
        </div>
        {error ? (
          <div role="alert" className="mt-2 text-[11px]" style={{ color: 'var(--red)' }}>
            {error}
          </div>
        ) : null}
        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="px-3.5 py-2 rounded-xl border text-[11.5px] font-semibold cursor-pointer disabled:opacity-50"
            style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className="px-3.5 py-2 rounded-xl text-[11.5px] font-bold cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--red)', color: '#fff' }}
          >
            {busy ? '删除中…' : '永久删除'}
          </button>
        </div>
      </div>
    </div>
  );
}
