/**
 * 底部轻提示（apps/web）
 * 职责：为复制、置顶、归档、恢复、删除等会话操作提供统一的即时反馈；支持一个撤销动作。
 */
import { Check } from 'lucide-react';
import { useEffect } from 'react';

export interface ToastState {
  id: number;
  title: string;
  detail?: string;
  actionLabel?: string;
  onAction?: () => void;
}

export interface ToastHostProps {
  toast: ToastState | null;
  onDismiss: () => void;
}

export function ToastHost({ toast, onDismiss }: ToastHostProps) {
  useEffect(() => {
    if (!toast) return;
    // 带撤销动作的提示多停留一会，避免用户还没点到就消失
    const timer = window.setTimeout(
      onDismiss,
      toast.actionLabel ? 5200 : 3600
    );
    return () => window.clearTimeout(timer);
  }, [toast, onDismiss]);

  if (!toast) return null;

  return (
    <div className="fixed left-1/2 bottom-20 md:bottom-6 z-[80] w-full max-w-md -translate-x-1/2 px-4 pointer-events-none">
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="pointer-events-auto flex items-center gap-2.5 rounded-2xl px-3 py-2.5 shadow-lg"
        style={{
          backgroundColor: 'var(--ink-btn)',
          color: 'var(--ink-btn-text)',
          boxShadow: 'var(--shadow-pop)',
        }}
      >
        <span
          className="w-5 h-5 rounded-full flex items-center justify-center shrink-0"
          style={{ backgroundColor: 'rgba(127, 127, 127, 0.22)' }}
        >
          <Check size={12} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[11.5px] font-semibold truncate">
            {toast.title}
          </div>
          {toast.detail && (
            <div className="text-[9.5px] opacity-70 truncate">
              {toast.detail}
            </div>
          )}
        </div>
        {toast.actionLabel && toast.onAction && (
          <button
            type="button"
            onClick={() => {
              // 先关闭当前提示，再执行动作；动作里若弹出新提示不会被这里清掉
              onDismiss();
              toast.onAction?.();
            }}
            className="shrink-0 text-[11px] font-extrabold underline underline-offset-2 cursor-pointer"
          >
            {toast.actionLabel}
          </button>
        )}
      </div>
    </div>
  );
}
