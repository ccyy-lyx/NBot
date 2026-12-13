/**
 * B2-3：会话级 worktree 面板（状态 / 合并 / 保留 / 清理）。
 */
import { Bookmark, FolderGit2, GitBranch, GitMerge, RefreshCw, Trash2 } from 'lucide-react';
import type { CodeWorktreeStatusDto } from '@nbot/shared';

const STATUS_LABEL: Record<CodeWorktreeStatusDto['status'], string> = {
  none: '主目录',
  creating: '创建中',
  ready: '就绪',
  dirty: '有未提交',
  unpushed: '未合并',
  merged: '已合并',
  conflict: '有冲突',
  cleanup_failed: '清理失败',
  removed: '已清理',
  failed: '创建失败',
};

const STATUS_COLOR: Record<CodeWorktreeStatusDto['status'], string> = {
  none: 'var(--muted)',
  creating: 'var(--orange, #b45309)',
  ready: 'var(--green)',
  dirty: 'var(--orange, #b45309)',
  unpushed: 'var(--orange, #b45309)',
  merged: 'var(--green)',
  conflict: 'var(--red)',
  cleanup_failed: 'var(--red)',
  removed: 'var(--muted)',
  failed: 'var(--red)',
};

export interface CodeWorktreePanelProps {
  worktree: CodeWorktreeStatusDto;
  busy?: boolean;
  onRefresh?: () => void;
  onMerge?: () => void;
  onKeep?: (keep: boolean) => void;
  onCleanup?: () => void;
}

export function CodeWorktreePanel({
  worktree: rawWorktree,
  busy = false,
  onRefresh,
  onMerge,
  onKeep,
  onCleanup,
}: CodeWorktreePanelProps) {
  const worktree = {
    ...rawWorktree,
    status: rawWorktree.status ?? 'ready',
    dirtyFiles: rawWorktree.dirtyFiles ?? [],
    conflictFiles: rawWorktree.conflictFiles ?? [],
    referencedBy: rawWorktree.referencedBy ?? [],
    unpushedCommits: rawWorktree.unpushedCommits ?? 0,
  };
  if (worktree.status === 'none') return null;
  const active = worktree.status !== 'removed';
  return (
    <section
      aria-label="隔离工作树"
      className="mx-4 mt-2 rounded-2xl border p-3 flex flex-col gap-2"
      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--card-bg)' }}
    >
      <div className="flex items-center gap-2 flex-wrap">
        <FolderGit2 size={14} style={{ color: 'var(--accent)' }} />
        <span className="text-xs font-semibold">隔离工作树</span>
        <span
          className="text-[10px] px-1.5 py-0.5 rounded-full"
          style={{
            color: STATUS_COLOR[worktree.status],
            backgroundColor: 'var(--subtle-bg)',
          }}
        >
          {STATUS_LABEL[worktree.status]}
        </span>
        {worktree.branch ? (
          <span
            className="text-[10px] inline-flex items-center gap-1 min-w-0 break-all"
            style={{ color: 'var(--muted)' }}
          >
            <GitBranch size={10} />
            {worktree.branch}
          </span>
        ) : null}
        {onRefresh ? (
          <button
            type="button"
            className="ml-auto inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full border cursor-pointer"
            style={{ borderColor: 'var(--border)' }}
            onClick={onRefresh}
            disabled={busy}
          >
            <RefreshCw size={10} />
            刷新
          </button>
        ) : null}
      </div>
      {worktree.path ? (
        <div
          className="text-[10px] break-all"
          style={{ color: 'var(--muted)' }}
          title={worktree.path}
        >
          {worktree.path}
        </div>
      ) : null}
      {active && worktree.keep ? (
        <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
          已保留（合并后不自动清理）
        </div>
      ) : null}
      {worktree.dirtyFiles.length > 0 ? (
        <div className="text-[10.5px]" style={{ color: 'var(--orange, #b45309)' }}>
          未提交 {worktree.dirtyFiles.length} 个文件
        </div>
      ) : null}
      {worktree.unpushedCommits > 0 && !worktree.merged ? (
        <div className="text-[10.5px]" style={{ color: 'var(--orange, #b45309)' }}>
          未合并提交 {worktree.unpushedCommits} 个
        </div>
      ) : null}
      {worktree.conflictFiles.length > 0 ? (
        <div className="text-[10.5px] break-all" style={{ color: 'var(--red)' }}>
          冲突：{worktree.conflictFiles.slice(0, 6).join('、')}
          {worktree.conflictFiles.length > 6 ? ' 等' : ''}
        </div>
      ) : null}
      {worktree.error ? (
        <div className="text-[10.5px] break-words" style={{ color: 'var(--red)' }}>
          {worktree.error}
        </div>
      ) : null}
      {active ? (
        <div className="flex items-center gap-2 flex-wrap">
          {onMerge ? (
            <button
              type="button"
              className="inline-flex items-center gap-1 text-[10.5px] px-2 py-1 rounded-full border font-semibold cursor-pointer"
              style={{
                borderColor: 'var(--border)',
                backgroundColor: 'var(--card-bg)',
              }}
              disabled={busy || worktree.status === 'conflict'}
              onClick={() => {
                if (
                  window.confirm(
                    `将把 ${worktree.branch ?? '隔离分支'} 合并到 ${
                      worktree.baseBranch ?? '基线分支'
                    }；主项目必须干净。冲突会中止合并并保留 worktree。继续？`
                  )
                ) {
                  onMerge();
                }
              }}
            >
              <GitMerge size={11} />
              合并回主分支
            </button>
          ) : null}
          {onKeep ? (
            <button
              type="button"
              className="inline-flex items-center gap-1 text-[10.5px] px-2 py-1 rounded-full border font-semibold cursor-pointer"
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--card-bg)' }}
              disabled={busy}
              aria-pressed={Boolean(worktree.keep)}
              onClick={() => onKeep(!worktree.keep)}
            >
              <Bookmark size={11} />
              {worktree.keep ? '取消保留' : '保留'}
            </button>
          ) : null}
          {onCleanup ? (
            <button
              type="button"
              className="inline-flex items-center gap-1 text-[10.5px] px-2 py-1 rounded-full border font-semibold cursor-pointer"
              style={{
                borderColor: 'var(--border)',
                color: 'var(--red)',
              }}
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    `${worktree.keep ? '当前目录已标记保留；手动清理仍会尝试删除。' : ''}清理会删除该 worktree 与分支；有未提交/未合并/被引用时会保留。继续？`
                  )
                ) {
                  onCleanup();
                }
              }}
            >
              <Trash2 size={11} />
              清理 worktree
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
