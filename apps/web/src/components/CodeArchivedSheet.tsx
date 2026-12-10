/**
 * Code 已归档会话抽屉（apps/web）
 * 职责：展示已归档 Code 会话，支持恢复与永久删除；空态明确，不显示假数据。
 */
import { Archive, Eye, RotateCcw, Trash2, X } from 'lucide-react';
import {
  CODE_AGENT_DISPLAY_NAMES,
  type CodeSessionDto,
} from '@nbot/shared';

function formatTime(value?: string | null): string {
  if (!value) return '未知时间';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '未知时间'
    : date.toLocaleString('zh-CN', { hour12: false });
}

export function CodeArchivedSheet({
  open,
  items,
  busyId,
  error,
  onClose,
  onRestore,
  onPurge,
  onOpen,
}: {
  open: boolean;
  items: CodeSessionDto[];
  busyId?: string | null;
  error?: string | null;
  onClose: () => void;
  onRestore: (session: CodeSessionDto) => void;
  onPurge: (session: CodeSessionDto) => void;
  onOpen?: (session: CodeSessionDto) => void;
}) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.28)', backdropFilter: 'blur(2px)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-labelledby="code-archived-title"
        className="absolute right-0 top-0 bottom-0 w-full max-w-[430px] flex flex-col border-l"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: '-22px 0 60px rgba(0, 0, 0, 0.18)',
        }}
      >
        <div
          className="flex items-start justify-between gap-3 border-b px-5 py-4"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          <div className="min-w-0">
            <h2 id="code-archived-title" className="text-sm font-extrabold">
              已归档的 Code 会话
            </h2>
            <p className="mt-1 text-[10.5px] leading-relaxed" style={{ color: 'var(--muted)' }}>
              归档只从主列表收起，历史仍可只读查看；永久删除只在这里提供。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭已归档"
            autoFocus
            onClick={onClose}
            className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer"
            style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' }}
          >
            <X size={15} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3.5 flex flex-col gap-2.5">
          {error ? (
            <div
              role="alert"
              className="rounded-xl border px-3 py-2 text-[11px]"
              style={{
                borderColor: 'var(--red-border)',
                backgroundColor: 'var(--red-soft)',
                color: 'var(--red)',
              }}
            >
              {error}
            </div>
          ) : null}
          {items.length === 0 ? (
            <div
              className="flex flex-col items-center gap-2.5 px-5 py-12 text-center text-[11.5px] leading-relaxed"
              style={{ color: 'var(--muted)' }}
            >
              <div
                className="w-12 h-12 rounded-2xl flex items-center justify-center"
                style={{ backgroundColor: 'var(--subtle-bg)' }}
              >
                <Archive size={22} />
              </div>
              <div>还没有归档会话。在会话「⋯」菜单里点「归档会话」就会出现在这里。</div>
            </div>
          ) : (
            items.map((session) => {
              const busy = busyId === session.id;
              return (
                <div
                  key={session.id}
                  className="rounded-xl border px-3 py-2.5 flex flex-col gap-1.5"
                  style={{ borderColor: 'var(--border)', backgroundColor: 'var(--card-bg)' }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-xs font-bold truncate" title={session.title}>
                      {session.title}
                    </span>
                  </div>
                  <div className="text-[10px]" style={{ color: 'var(--muted)' }}>
                    归档于 {formatTime(session.archivedAt)} ·{' '}
                    {CODE_AGENT_DISPLAY_NAMES[session.agentId] ?? session.agentId} ·{' '}
                    {session.projectName ?? 'Code'}
                  </div>
                  <div className="flex items-center gap-2 justify-end">
                    {onOpen ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onOpen(session)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[10.5px] font-semibold cursor-pointer disabled:opacity-50"
                        style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
                      >
                        <Eye size={11} /> 查看历史
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onRestore(session)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[10.5px] font-semibold cursor-pointer disabled:opacity-50"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
                    >
                      <RotateCcw size={11} /> 恢复
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onPurge(session)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[10.5px] font-semibold cursor-pointer disabled:opacity-50"
                      style={{ borderColor: 'var(--red-border)', color: 'var(--red)' }}
                    >
                      <Trash2 size={11} /> 永久删除
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </aside>
    </div>
  );
}
