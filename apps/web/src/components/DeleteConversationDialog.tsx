/**
 * 永久删除会话确认弹窗（apps/web）
 * 职责：高风险动作必须勾选「我明白无法恢复」后才能提交；服务端仍会二次校验权限并级联清理。
 */
import { useEffect, useState } from 'react';
import { Trash2, X } from 'lucide-react';

export interface DeleteConversationDialogProps {
  open: boolean;
  title: string;
  kind: 'dm' | 'group';
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}

export function DeleteConversationDialog({
  open,
  title,
  kind,
  busy,
  error,
  onClose,
  onConfirm,
}: DeleteConversationDialogProps) {
  const [confirmed, setConfirmed] = useState(false);

  useEffect(() => {
    if (open) setConfirmed(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, busy, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-5"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.34)', backdropFilter: 'blur(3px)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-conversation-title"
        className="w-full max-w-[430px] rounded-[20px] border p-5"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-pop)',
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div
            className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
            style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
          >
            <Trash2 size={18} />
          </div>
          <button
            type="button"
            aria-label="关闭删除弹窗"
            onClick={() => {
              if (!busy) onClose();
            }}
            className="w-7 h-7 rounded-full flex items-center justify-center shrink-0 cursor-pointer"
            style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' }}
          >
            <X size={14} />
          </button>
        </div>

        <h2
          id="delete-conversation-title"
          className="mt-3 text-sm font-extrabold"
        >
          永久删除这个会话？
        </h2>
        <p className="mt-1 text-[11px] leading-relaxed" style={{ color: 'var(--muted)' }}>
          聊天记录、图片和该会话的定时任务都会一并清除，无法恢复。
          {kind === 'group' ? '群内其他成员也会失去这个会话。' : ''}
        </p>

        <div
          className="mt-3 rounded-xl border px-3 py-2.5 text-[11.5px]"
          style={{
            borderColor: 'var(--border)',
            backgroundColor: 'var(--subtle-bg)',
          }}
        >
          <div className="flex items-center justify-between gap-3 py-0.5">
            <span style={{ color: 'var(--muted)' }}>会话</span>
            <span className="min-w-0 truncate font-semibold">{title}</span>
          </div>
          <div className="flex items-center justify-between gap-3 py-0.5">
            <span style={{ color: 'var(--muted)' }}>类型</span>
            <span className="font-semibold">{kind === 'group' ? '群聊' : '单聊'}</span>
          </div>
        </div>

        <label className="mt-3 flex items-start gap-2 text-[11.5px] leading-relaxed cursor-pointer" style={{ color: 'var(--text-2)' }}>
          <input
            type="checkbox"
            checked={confirmed}
            disabled={busy}
            autoFocus
            onChange={(event) => setConfirmed(event.target.checked)}
            className="mt-0.5"
            style={{ accentColor: 'var(--red)' }}
          />
          <span>我明白删除后无法恢复，确认永久删除。</span>
        </label>

        {error && (
          <div
            role="alert"
            className="mt-3 rounded-lg px-2.5 py-1.5 text-[11px]"
            style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
          >
            {error}
          </div>
        )}

        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="px-3.5 py-1.5 rounded-lg border text-[11px] font-semibold cursor-pointer disabled:opacity-50"
            style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={!confirmed || busy}
            className="px-3.5 py-1.5 rounded-lg text-[11px] font-semibold cursor-pointer disabled:opacity-40"
            style={{ backgroundColor: 'var(--red)', color: '#fff' }}
          >
            {busy ? '删除中…' : '永久删除'}
          </button>
        </div>
      </div>
    </div>
  );
}
