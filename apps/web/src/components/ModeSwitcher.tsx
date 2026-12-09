/**
 * 顶部「聊天 / 编程」模式切换下拉（apps/web，仅主人挂载）
 * 职责：当前模式由路由决定；点选后跳到 `/`（聊天）或 `/code`（编程），
 * 侧栏内容随模式整体切换。家人端不渲染本组件，避免暴露 Code 入口。
 */
import { Check, ChevronDown, Code2, MessageSquare } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

export type WorkspaceMode = 'chat' | 'code';

export interface ModeSwitcherProps {
  mode: WorkspaceMode;
  onSelectMode: (mode: WorkspaceMode) => void;
}

const MODE_META: Record<
  WorkspaceMode,
  { title: string; subtitle: string; icon: typeof MessageSquare }
> = {
  chat: {
    title: '聊天 Chat',
    subtitle: '和助手、家人、群聊日常对话',
    icon: MessageSquare,
  },
  code: {
    title: '编程 Code',
    subtitle: '选工作区，派活给 7 大外部代码助手',
    icon: Code2,
  },
};

export function ModeSwitcher({ mode, onSelectMode }: ModeSwitcherProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const current = MODE_META[mode];
  const CurrentIcon = current.icon;

  useEffect(() => {
    if (!open) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const choose = (next: WorkspaceMode) => {
    setOpen(false);
    if (next !== mode) onSelectMode(next);
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-label="切换工作模式"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-2xl border text-left cursor-pointer"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
        }}
      >
        <span
          className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0"
          style={{
            backgroundColor:
              mode === 'code' ? 'var(--ink-btn)' : 'var(--subtle-bg)',
            color:
              mode === 'code' ? 'var(--ink-btn-text)' : 'var(--text-2)',
          }}
        >
          <CurrentIcon size={15} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-xs font-bold truncate">
            {current.title}
          </span>
          <span
            className="block text-[10.5px] truncate"
            style={{ color: 'var(--muted)' }}
          >
            {current.subtitle}
          </span>
        </span>
        <ChevronDown
          size={14}
          className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
          style={{ color: 'var(--muted)' }}
        />
      </button>

      {open && (
        <div
          role="menu"
          aria-label="切换工作模式"
          className="absolute left-0 right-0 top-full mt-1.5 rounded-2xl border p-1 z-40"
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--border)',
            boxShadow: '0 12px 36px rgba(0, 0, 0, 0.12)',
          }}
        >
          {(Object.keys(MODE_META) as WorkspaceMode[]).map((id) => {
            const meta = MODE_META[id];
            const Icon = meta.icon;
            const selected = id === mode;
            return (
              <button
                key={id}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => choose(id)}
                className="w-full text-left px-2.5 py-2 rounded-xl flex items-center gap-2 cursor-pointer"
                style={{
                  backgroundColor: selected
                    ? 'var(--active-row)'
                    : 'transparent',
                }}
              >
                <span
                  className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
                  style={{
                    backgroundColor:
                      id === 'code'
                        ? 'var(--ink-btn)'
                        : 'var(--subtle-bg)',
                    color:
                      id === 'code'
                        ? 'var(--ink-btn-text)'
                        : 'var(--text-2)',
                  }}
                >
                  <Icon size={13} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-semibold">
                    {meta.title}
                  </span>
                  <span
                    className="block text-[10.5px] leading-snug"
                    style={{ color: 'var(--muted)' }}
                  >
                    {meta.subtitle}
                  </span>
                </span>
                <Check
                  size={13}
                  className="shrink-0"
                  style={{
                    color: 'var(--text)',
                    visibility: selected ? 'visible' : 'hidden',
                  }}
                />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
