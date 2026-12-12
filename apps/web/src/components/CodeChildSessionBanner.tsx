/**
 * B2-6：子会话身份条。
 * 明确当前是子任务，并提供返回父会话入口；不进入左侧主列表。
 */
import { ArrowLeft, Waypoints } from 'lucide-react';

export interface CodeChildSessionBannerProps {
  parentTitle?: string | null;
  onBackToParent?: () => void;
}

export function CodeChildSessionBanner({
  parentTitle,
  onBackToParent,
}: CodeChildSessionBannerProps) {
  return (
    <div
      role="status"
      className="px-3 min-[900px]:px-4 py-2 border-b flex items-center gap-2 flex-wrap text-[11px]"
      style={{
        borderColor: 'var(--border-soft)',
        backgroundColor: 'var(--subtle-bg)',
        color: 'var(--text-2)',
      }}
    >
      <Waypoints size={13} style={{ color: 'var(--accent)' }} />
      <span className="min-w-0 break-words">
        子任务{parentTitle ? ` · 父会话《${parentTitle}》` : ''}
      </span>
      {onBackToParent ? (
        <button
          type="button"
          className="ml-auto inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10.5px] font-semibold cursor-pointer"
          style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
          onClick={onBackToParent}
        >
          <ArrowLeft size={10} />
          返回父会话
        </button>
      ) : null}
    </div>
  );
}
