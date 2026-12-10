/**
 * Code 会话操作菜单项（apps/web）
 * 职责：统一「归档 / 复制会话 ID / 删除」三个动作；由侧栏行与会话顶部共用。
 */
import { Archive, Copy, Trash2 } from 'lucide-react';
import type { CodeSessionDto } from '@nbot/shared';

export function CodeSessionMenu({
  session,
  onArchive,
  onDelete,
  onCopy,
}: {
  session: CodeSessionDto;
  onArchive: () => void;
  onDelete: () => void;
  onCopy: () => void;
}) {
  const cannotOperate =
    session.status === 'running' || session.status === 'waiting_approval';
  const operationTip = cannotOperate ? '请先停止当前任务' : undefined;

  return (
    <div role="menu" aria-label="会话操作" className="flex flex-col">
      {session.externalSessionRef ? (
        <div
          className="px-2.5 pt-1.5 pb-1 text-[9.5px] leading-relaxed break-all"
          style={{ color: 'var(--muted)' }}
          title="助手原生会话 ID，只读"
        >
          原生会话：{session.externalSessionRef}
        </div>
      ) : null}
      <button
        type="button"
        role="menuitem"
        disabled={cannotOperate}
        title={operationTip}
        onClick={onArchive}
        className="w-full text-left px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer hover:bg-[var(--subtle-bg)] disabled:opacity-40 disabled:cursor-not-allowed"
      >
        <Archive size={12} />
        <span>{session.archivedAt ? '恢复会话' : '归档会话'}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={onCopy}
        className="w-full text-left px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer hover:bg-[var(--subtle-bg)]"
      >
        <Copy size={12} />
        <span>复制会话 ID</span>
      </button>
      <div className="h-px mx-2 my-1" style={{ backgroundColor: 'var(--border)' }} />
      <button
        type="button"
        role="menuitem"
        disabled={cannotOperate || !session.archivedAt}
        title={
          cannotOperate
            ? operationTip
            : !session.archivedAt
              ? '请先归档，再从「已归档」中永久删除'
              : undefined
        }
        onClick={onDelete}
        className="w-full text-left px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer hover:bg-[var(--subtle-bg)] disabled:opacity-40 disabled:cursor-not-allowed"
        style={{ color: 'var(--red)' }}
      >
        <Trash2 size={12} />
        <span>{session.archivedAt ? '永久删除' : '永久删除（请先归档）'}</span>
      </button>
    </div>
  );
}
