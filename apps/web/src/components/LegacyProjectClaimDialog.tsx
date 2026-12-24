/**
 * V5-WIN-02：旧命令行遗留同路径工作区接管确认弹窗（apps/web，仅主人挂载）
 * 职责：
 * 1. 添加目录命中 409 LEGACY_PROJECT_CLAIMABLE 时，用大白话说明「发现旧连接留下的同路径工作区」并请主人确认；
 * 2. 确认后由上层调用 POST /api/v1/code/projects/:id/claim { installId }；取消时不做任何改动；
 * 3. 接管失败时在弹窗内保留通俗原因，不自动改号、不自动重试或改为其他电脑；
 * 4. V5-WIN-02 r9（M3-ENG-10）：完整模态焦点管理——打开初始焦点落入弹窗、Tab/Shift+Tab 在弹窗内循环不逃逸、
 *    非 busy 时 Escape 关闭、关闭后焦点还原到触发元素。
 */
import { FolderGit2, X } from 'lucide-react';
import { useEffect, useRef } from 'react';

export interface LegacyProjectClaimDialogProps {
  open: boolean;
  projectName: string;
  absPath: string;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

/** 模态框内可聚焦控件选择器（排除禁用项与显式移出 Tab 顺序的容器）。 */
const DIALOG_FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** 关闭后原触发元素已被卸载（如添加工作区弹窗同时关闭）时的可访问回退目标。 */
function claimDialogFocusFallback(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  return document.querySelector<HTMLElement>(
    '[data-nav-action="add-workspace"], button[aria-label="电脑与 7 大外部助手状态"]'
  );
}

export function LegacyProjectClaimDialog({
  open,
  projectName,
  absPath,
  busy = false,
  error = null,
  onConfirm,
  onCancel,
}: LegacyProjectClaimDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  // 在弹窗提交前（旧触发元素仍存活时）捕获触发焦点；若开关同一批提交导致旧弹窗卸载，仍保留引用用于判断回退。
  if (open && !wasOpenRef.current && typeof document !== 'undefined') {
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
    ) {
      returnFocusRef.current = active;
    }
  }

  useEffect(() => {
    if (!open) {
      if (!wasOpenRef.current) return;
      wasOpenRef.current = false;
      const captured = returnFocusRef.current;
      returnFocusRef.current = null;
      const target =
        captured && captured.isConnected ? captured : claimDialogFocusFallback();
      target?.focus();
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      if (!returnFocusRef.current && typeof document !== 'undefined') {
        const active = document.activeElement;
        if (
          active instanceof HTMLElement &&
          active !== document.body &&
          active !== document.documentElement &&
          !dialogRef.current?.contains(active)
        ) {
          returnFocusRef.current = active;
        }
      }
    }
    const dialog = dialogRef.current;
    // 打开或 busy 变化（按钮被禁用导致焦点掉落）时确保焦点在弹窗内。
    if (dialog && !dialog.contains(document.activeElement)) {
      dialog.focus();
    }
  }, [open, busy]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (!busy) {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE_SELECTOR)
      ).filter(
        (element) =>
          !element.hasAttribute('disabled') &&
          element.getAttribute('aria-hidden') !== 'true' &&
          element.tabIndex !== -1
      );
      if (focusable.length === 0) {
        // busy 时全部按钮禁用：焦点仍锁在弹窗容器内，绝不逃逸到被遮罩背景。
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement as HTMLElement | null;
      if (!active || !dialog.contains(active) || active === dialog) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, busy, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.32)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="接管旧工作区"
        tabIndex={-1}
        className="w-full max-w-md rounded-3xl border p-5 flex flex-col gap-4 focus-visible:outline-2 focus-visible:outline-offset-2"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.2)',
          outlineColor: 'var(--ink-btn)',
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex items-start gap-2">
            <FolderGit2
              size={18}
              className="shrink-0 mt-0.5"
              style={{ color: 'var(--warn-text)' }}
            />
            <div className="min-w-0">
              <h2 className="text-sm font-bold">发现旧连接留下的同路径工作区</h2>
              <p
                className="text-xs leading-relaxed mt-1"
                style={{ color: 'var(--muted)' }}
              >
                发现旧连接留下的同路径工作区，是否由当前电脑接管继续使用？原有历史记录会保留。
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭接管确认"
            disabled={busy}
            onClick={onCancel}
            className="w-7 h-7 rounded-full flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40"
            style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' }}
          >
            <X size={14} />
          </button>
        </div>

        <div
          className="rounded-2xl border px-3 py-2.5 text-[11px] leading-relaxed flex flex-col gap-1"
          style={{
            backgroundColor: 'var(--subtle-bg)',
            borderColor: 'var(--border-soft)',
            color: 'var(--text-2)',
          }}
        >
          <span className="font-semibold truncate" title={projectName}>
            工作区：{projectName}
          </span>
          <span className="break-all" title={absPath}>
            目录：{absPath}
          </span>
        </div>

        <p className="text-[11px] leading-relaxed m-0" style={{ color: 'var(--muted)' }}>
          接管后，这个工作区会归到当前操作的电脑继续使用，原来的会话记录和历史都会保留；
          选择「取消」不会做任何改动。
        </p>

        {error && (
          <div
            role="alert"
            className="rounded-2xl border px-3 py-2 text-[11px] leading-relaxed"
            style={{
              backgroundColor: 'var(--red-soft)',
              color: 'var(--red)',
              borderColor: 'var(--red-border)',
            }}
          >
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="px-3 py-1.5 rounded-full border text-xs font-semibold cursor-pointer disabled:opacity-40"
            style={{
              borderColor: 'var(--border)',
              color: 'var(--text-2)',
            }}
          >
            取消
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-full text-xs font-semibold cursor-pointer disabled:opacity-40"
            style={{
              backgroundColor: 'var(--ink-btn)',
              color: 'var(--ink-btn-text)',
            }}
          >
            <span>{busy ? '正在接管…' : '确认接管'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
