/**
 * V5-WIN-02：旧命令行遗留同路径工作区接管确认弹窗（apps/web，仅主人挂载）
 * 职责：
 * 1. 添加目录命中 409 LEGACY_PROJECT_CLAIMABLE 时，用大白话说明「发现旧连接留下的同路径工作区」并请主人确认；
 * 2. 确认后由上层调用 POST /api/v1/code/projects/:id/claim { installId }；取消时不做任何改动；
 * 3. 接管失败时在弹窗内保留通俗原因，不自动改号、不自动重试或改为其他电脑。
 */
import { FolderGit2, X } from 'lucide-react';
import { useEffect } from 'react';

export interface LegacyProjectClaimDialogProps {
  open: boolean;
  projectName: string;
  absPath: string;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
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
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onCancel();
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
        role="dialog"
        aria-modal="true"
        aria-label="接管旧工作区"
        className="w-full max-w-md rounded-3xl border p-5 flex flex-col gap-4"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.2)',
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
