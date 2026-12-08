/**
 * 会话重命名弹窗（apps/web）
 * 职责：侧栏右键菜单的重命名入口；回车保存、Esc 取消，保存期间禁用按钮并展示错误。
 */
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';

export interface RenameConversationDialogProps {
  open: boolean;
  initialTitle: string;
  saving: boolean;
  error: string | null;
  onClose: () => void;
  onSave: (title: string) => void;
}

export function RenameConversationDialog({
  open,
  initialTitle,
  saving,
  error,
  onClose,
  onSave,
}: RenameConversationDialogProps) {
  const [draft, setDraft] = useState(initialTitle);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setDraft(initialTitle);
    // 打开后聚焦并全选，方便直接输入新名字
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open, initialTitle]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, saving, onClose]);

  if (!open) return null;

  const trimmed = draft.trim();
  const canSave = trimmed.length > 0 && trimmed.length <= 80 && !saving;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-5"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.34)', backdropFilter: 'blur(3px)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="rename-conversation-title"
        className="w-full max-w-[430px] rounded-[20px] border p-5"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-pop)',
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (canSave) onSave(trimmed);
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2
              id="rename-conversation-title"
              className="text-sm font-extrabold"
            >
              重命名会话
            </h2>
            <p className="mt-1 text-[11px] leading-relaxed" style={{ color: 'var(--muted)' }}>
              只改显示名称，不影响聊天记录和定时任务。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭重命名弹窗"
            onClick={() => {
              if (!saving) onClose();
            }}
            className="w-7 h-7 rounded-full flex items-center justify-center shrink-0 cursor-pointer"
            style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' }}
          >
            <X size={14} />
          </button>
        </div>

        <div className="mt-4">
          <input
            ref={inputRef}
            type="text"
            aria-label="会话名称"
            value={draft}
            maxLength={80}
            disabled={saving}
            onChange={(event) => setDraft(event.target.value)}
            className="w-full rounded-xl border px-3 py-2.5 text-xs outline-none"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
              color: 'var(--text)',
            }}
          />
          {error && (
            <div
              role="alert"
              className="mt-2 rounded-lg px-2.5 py-1.5 text-[11px]"
              style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
            >
              {error}
            </div>
          )}
        </div>

        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="px-3.5 py-1.5 rounded-lg border text-[11px] font-semibold cursor-pointer disabled:opacity-50"
            style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
          >
            取消
          </button>
          <button
            type="submit"
            disabled={!canSave}
            className="px-3.5 py-1.5 rounded-lg text-[11px] font-semibold cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--ink-btn)', color: 'var(--ink-btn-text)' }}
          >
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </form>
    </div>
  );
}
