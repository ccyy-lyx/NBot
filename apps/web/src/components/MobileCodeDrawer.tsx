/**
 * Code 手机端侧栏抽屉（apps/web，仅主人挂载）
 * 职责：<900px 时用汉堡按钮打开左侧工作区/会话导航，遮罩点击、关闭按钮与 Esc 均可收起；
 * 桌面端不渲染该抽屉，复用同一份 Sidebar 组件，不维护第二套业务逻辑。
 */
import { X } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';

export interface MobileCodeDrawerProps {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
}

export function MobileCodeDrawer({
  open,
  onClose,
  children,
}: MobileCodeDrawerProps) {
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
      className="fixed inset-0 z-50 min-[900px]:hidden"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.36)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Code 导航"
        data-testid="mobile-code-drawer"
        className="h-full w-[280px] max-w-[86vw] flex flex-col"
        style={{ backgroundColor: 'var(--sidebar-bg)' }}
      >
        <div
          className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-b"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          <b className="text-xs">Code 导航</b>
          <button
            type="button"
            aria-label="关闭 Code 导航"
            onClick={onClose}
            className="w-7 h-7 rounded-full flex items-center justify-center cursor-pointer"
            style={{
              backgroundColor: 'var(--card-bg)',
              color: 'var(--text-2)',
              border: '1px solid var(--border)',
            }}
          >
            <X size={13} />
          </button>
        </div>
        <div className="flex-1 min-h-0">{children}</div>
      </div>
    </div>
  );
}
