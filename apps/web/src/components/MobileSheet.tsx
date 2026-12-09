/**
 * 手机端底部弹层（apps/web）
 * 职责：统一的 fixed 底部面板与遮罩，供模型/工作流/工作区选择复用；
 * 宽 372px、最大高 620px，内容内部滚动，关闭按钮与 Esc 均可收起。
 */
import { X } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';

export interface MobileSheetProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** 底部固定操作区（如「应用设置」），不随内容滚动 */
  footer?: ReactNode;
  /** 自定义内容自带标题与关闭按钮时隐藏默认头部 */
  hideHeader?: boolean;
}

export function MobileSheet({
  open,
  title,
  onClose,
  children,
  footer,
  hideHeader = false,
}: MobileSheetProps) {
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end justify-center"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.36)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid="mobile-sheet"
        className="w-[372px] max-w-[calc(100vw-16px)] max-h-[620px] flex flex-col rounded-t-3xl border border-b-0"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: '0 -18px 54px rgba(0, 0, 0, 0.2)',
          maxHeight: 'min(620px, calc(100vh - 16px))',
        }}
      >
        {!hideHeader && (
          <div
            className="flex items-center justify-between gap-2 px-4 py-3 border-b shrink-0"
            style={{ borderColor: 'var(--border-soft)' }}
          >
            <b className="text-sm">{title}</b>
            <button
              type="button"
              aria-label="关闭底部弹层"
              onClick={onClose}
              className="w-7 h-7 rounded-full flex items-center justify-center cursor-pointer"
              style={{
                backgroundColor: 'var(--subtle-bg)',
                color: 'var(--text-2)',
              }}
            >
              <X size={14} />
            </button>
          </div>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3">
          {children}
        </div>

        {footer && (
          <div
            className="shrink-0 px-4 py-3 border-t"
            style={{ borderColor: 'var(--border-soft)' }}
          >
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
