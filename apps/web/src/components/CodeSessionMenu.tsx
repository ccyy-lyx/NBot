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
  return (
    <div role="menu" aria-label="会话操作" className="flex flex-col">
      <button
        type="button"
        role="menuitem"
        onClick={onArchive}
        className="w-full text-left px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer hover:bg-[var(--subtle-bg)]"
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
        onClick={onDelete}
        className="w-full text-left px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer hover:bg-[var(--subtle-bg)]"
        style={{ color: 'var(--red)' }}
      >
        <Trash2 size={12} />
        <span>删除会话</span>
      </button>
    </div>
  );
}
