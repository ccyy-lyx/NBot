/**
 * 会话右键菜单（apps/web）
 * 职责：在侧栏会话行上提供复制 ID、重命名、置顶、归档、删除入口；
 * 通过 portal 挂到 body，按视口边界定位，支持外部点击 / Esc / 滚动关闭和键盘上下导航。
 */
import {
  Archive,
  Copy,
  Pencil,
  Pin,
  Trash2,
} from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

export interface ConversationContextMenuProps {
  open: boolean;
  x: number;
  y: number;
  title: string;
  kind: 'dm' | 'group';
  pinned: boolean;
  onClose: () => void;
  onCopy?: () => void;
  onRename?: () => void;
  onTogglePin?: () => void;
  onArchive?: () => void;
  onDelete?: () => void;
}

interface MenuEntry {
  key: string;
  label: string;
  hint?: string;
  danger?: boolean;
  icon: ReactNode;
  onClick: () => void;
}

export function ConversationContextMenu({
  open,
  x,
  y,
  title,
  kind,
  pinned,
  onClose,
  onCopy,
  onRename,
  onTogglePin,
  onArchive,
  onDelete,
}: ConversationContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: x, top: y, ready: false });

  // 先渲染再量尺寸，避免菜单贴到屏幕右/下边缘时被裁掉
  useLayoutEffect(() => {
    if (!open) {
      setPosition({ left: x, top: y, ready: false });
      return;
    }
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const left = Math.min(
      Math.max(pad, x),
      Math.max(pad, window.innerWidth - rect.width - pad)
    );
    const top = Math.min(
      Math.max(pad, y),
      Math.max(pad, window.innerHeight - rect.height - pad)
    );
    setPosition({ left, top, ready: true });
  }, [open, x, y]);

  useEffect(() => {
    if (!open) return;
    // 打开后把焦点交给第一个菜单项，键盘用户可以继续用方向键
    const focusTimer = window.setTimeout(() => {
      menuRef.current
        ?.querySelector<HTMLButtonElement>('[role="menuitem"]')
        ?.focus();
    }, 0);

    const handlePointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    const handleCloseOnViewportChange = () => onClose();

    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('scroll', handleCloseOnViewportChange, true);
    window.addEventListener('resize', handleCloseOnViewportChange);

    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('scroll', handleCloseOnViewportChange, true);
      window.removeEventListener('resize', handleCloseOnViewportChange);
    };
  }, [open, onClose]);

  if (!open) return null;

  const sections: MenuEntry[][] = [];

  if (onCopy || onRename) {
    const entries: MenuEntry[] = [];
    if (onCopy) {
      entries.push({
        key: 'copy',
        label: '复制会话 ID',
        icon: <Copy size={14} />,
        onClick: onCopy,
      });
    }
    if (onRename) {
      entries.push({
        key: 'rename',
        label: '重命名',
        icon: <Pencil size={14} />,
        onClick: onRename,
      });
    }
    sections.push(entries);
  }

  if (onTogglePin) {
    sections.push([
      {
        key: 'pin',
        label: pinned ? '取消置顶' : '置顶',
        hint: pinned ? '已置顶' : undefined,
        icon: <Pin size={14} />,
        onClick: onTogglePin,
      },
    ]);
  }

  if (onArchive || onDelete) {
    const entries: MenuEntry[] = [];
    if (onArchive) {
      entries.push({
        key: 'archive',
        label: '归档',
        hint: '可恢复',
        icon: <Archive size={14} />,
        onClick: onArchive,
      });
    }
    if (onDelete) {
      entries.push({
        key: 'delete',
        label: '删除',
        hint: '永久',
        danger: true,
        icon: <Trash2 size={14} />,
        onClick: onDelete,
      });
    }
    sections.push(entries);
  }

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ??
        []
    );
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(index + 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    } else if (event.key === 'Tab') {
      // 菜单不抢页面 Tab 焦点：让焦点回到页面并收起菜单
      event.preventDefault();
      onClose();
    }
  };

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={`${title} 的会话操作`}
      aria-orientation="vertical"
      className="fixed z-[70] w-52 rounded-2xl border p-1"
      style={{
        left: position.left,
        top: position.top,
        visibility: position.ready ? 'visible' : 'hidden',
        backgroundColor: 'var(--card-bg)',
        borderColor: 'var(--border)',
        boxShadow: 'var(--shadow-pop)',
      }}
      onKeyDown={handleMenuKeyDown}
    >
      <div
        className="flex items-center justify-between gap-2 border-b px-2.5 py-2 mb-1"
        style={{ borderColor: 'var(--border-soft)' }}
      >
        <span className="min-w-0 truncate text-[11px] font-bold">{title}</span>
        <span
          className="shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px] font-semibold"
          style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--muted)' }}
        >
          {kind === 'group' ? '群聊' : '单聊'}
        </span>
      </div>

      {sections.map((entries, sectionIndex) => (
        <div key={sectionIndex}>
          {sectionIndex > 0 && (
            <div
              className="mx-2 my-1 h-px"
              style={{ backgroundColor: 'var(--border-soft)' }}
            />
          )}
          {entries.map((entry) => (
            <button
              key={entry.key}
              type="button"
              role="menuitem"
              onClick={() => {
                entry.onClick();
                onClose();
              }}
              className={`w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-semibold cursor-pointer ${
                entry.danger
                  ? 'hover:bg-[var(--red-soft)]'
                  : 'hover:bg-[var(--subtle-bg)]'
              }`}
              style={{ color: entry.danger ? 'var(--red)' : 'var(--text)' }}
            >
              <span
                className="shrink-0"
                style={{ color: entry.danger ? 'var(--red)' : 'var(--text-2)' }}
              >
                {entry.icon}
              </span>
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
              {entry.hint && (
                <span
                  className="shrink-0 text-[9.5px] font-medium"
                  style={{
                    color: entry.danger ? 'var(--red)' : 'var(--muted)',
                    opacity: entry.danger ? 0.8 : 1,
                  }}
                >
                  {entry.hint}
                </span>
              )}
            </button>
          ))}
        </div>
      ))}
    </div>,
    document.body
  );
}
