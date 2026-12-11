/**
 * Code 会话顶部轻量模式菜单（O9 / S5、S7）
 * 桌面为就地下拉，手机为底部弹层；只负责展示与选择，PATCH 与失败回滚由父组件处理。
 */
import { Check, ChevronDown } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useIsCompactViewport } from '../hooks/useIsCompactViewport';
import { ApiClientError } from '../lib/api';
import { MobileSheet } from './MobileSheet';

export interface SessionModeOption<T extends string> {
  value: T;
  label: string;
  desc: string;
}

export interface SessionModeMenuProps<T extends string> {
  label: string;
  value: T;
  options: SessionModeOption<T>[];
  onChange: (value: T) => Promise<void> | void;
  disabled?: boolean;
  disabledReason?: string | null;
  pending?: boolean;
}

export function SessionModeMenu<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
  disabledReason,
  pending = false,
}: SessionModeMenuProps<T>) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const isCompact = useIsCompactViewport();
  const current = options.find((option) => option.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const choose = async (next: T) => {
    if (next === value) {
      setOpen(false);
      return;
    }
    setError(null);
    try {
      await onChange(next);
      setOpen(false);
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.userMessage
          : err instanceof Error && err.message
            ? err.message
            : '设置保存失败，请稍后重试'
      );
    }
  };

  const optionList = (
    <div className="flex flex-col gap-1">
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            disabled={pending}
            onClick={() => void choose(option.value)}
            className="w-full text-left px-2.5 py-2 rounded-xl border flex items-start gap-2 cursor-pointer disabled:opacity-50"
            style={{
              backgroundColor: active ? 'var(--active-row)' : 'transparent',
              borderColor: active ? 'var(--ink-btn)' : 'var(--border-soft)',
            }}
          >
            <span className="mt-0.5 w-3 shrink-0">
              {active ? <Check size={11} /> : null}
            </span>
            <span className="min-w-0 flex flex-col gap-0.5">
              <span className="text-[11px] font-semibold">{option.label}</span>
              <span className="text-[9.5px] leading-snug" style={{ color: 'var(--muted)' }}>
                {option.desc}
              </span>
            </span>
          </button>
        );
      })}
      {error && (
        <div
          role="alert"
          className="rounded-xl px-2.5 py-1.5 text-[10px]"
          style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
        >
          {error}
        </div>
      )}
    </div>
  );

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled || pending}
        title={disabled ? disabledReason ?? undefined : `${label}：${current?.label}`}
        onClick={() => {
          setError(null);
          setOpen((value) => !value);
        }}
        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-semibold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed max-w-[170px]"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          color: 'var(--text-2)',
        }}
      >
        <span className="truncate">
          {label}：{pending ? '保存中…' : current?.label}
        </span>
        <ChevronDown size={11} className="shrink-0" />
      </button>

      {open && !isCompact && (
        <div
          role="dialog"
          aria-label={label}
          className="absolute right-0 top-full mt-2 w-64 rounded-2xl border p-2 z-40"
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--border)',
            boxShadow: 'var(--shadow-pop)',
          }}
        >
          {optionList}
        </div>
      )}

      {isCompact && (
        <MobileSheet
          open={open}
          title={label}
          onClose={() => setOpen(false)}
        >
          {optionList}
        </MobileSheet>
      )}
    </div>
  );
}
